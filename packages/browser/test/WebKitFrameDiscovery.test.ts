/** Deterministic tests of per-target frame discovery on stock WebKit (`webkitAdapter/frameDiscovery.ts`). */
import { assert, describe, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Stream from "effect/Stream"
import * as Deadline from "../src/Deadline.ts"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BoundedAdapter from "../src/internal/boundedAdapter.ts"
import * as Browser from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Model from "../src/internal/model.ts"
import * as Operation from "../src/internal/operation.ts"
import * as ProtocolClient from "../src/internal/protocolClient.ts"
import * as WebKitAdapter from "../src/internal/webkitAdapter.ts"
import type * as WebKitAutomation from "../src/internal/webkitAutomation.ts"
import * as WebKitWire from "../src/internal/webkitWire.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import { makeBrowser, type Sent } from "./utils/FakeBrowser.ts"

interface TreeRequest {
  readonly id: number
  readonly targetId: string
  readonly reply: (frameTree: object) => Effect.Effect<void>
  readonly fail: (message?: string) => Effect.Effect<void>
}

interface RawCommand {
  readonly id: number
  readonly targetId: string
  readonly method: string
  readonly params: Record<string, unknown> | undefined
}

const makeFrame = (
  id: string,
  url: string,
  options: { readonly parentId?: string; readonly loaderId?: string; readonly name?: string } = {}
) => ({
  id,
  ...(options.parentId === undefined ? {} : { parentId: options.parentId }),
  loaderId: options.loaderId ?? `L-${id}`,
  ...(options.name === undefined ? {} : { name: options.name }),
  url,
  securityOrigin: url.startsWith("http") ? new URL(url).origin : "",
  mimeType: "text/html"
})

const requestWillBeSent = (options: {
  readonly requestId: string
  readonly frameId: string
  readonly loaderId: string
  readonly url: string
  readonly documentURL?: string
  readonly type?: string
  readonly headers?: Record<string, string>
  readonly redirectResponse?: object
  readonly targetId?: string
}) => ({
  method: "Network.requestWillBeSent",
  params: {
    requestId: options.requestId,
    frameId: options.frameId,
    loaderId: options.loaderId,
    documentURL: options.documentURL ?? options.url,
    request: {
      url: options.url,
      method: "GET",
      headers: options.headers ?? {}
    },
    timestamp: 1,
    walltime: 1_700_000_000,
    initiator: { type: "other" },
    ...(options.type === undefined ? {} : { type: options.type }),
    ...(options.redirectResponse === undefined ? {} : { redirectResponse: options.redirectResponse }),
    ...(options.targetId === undefined ? {} : { targetId: options.targetId })
  }
})

const responseReceived = (options: {
  readonly requestId: string
  readonly frameId: string
  readonly loaderId: string
  readonly url: string
  readonly status?: number
  readonly type?: string
}) => ({
  method: "Network.responseReceived",
  params: {
    requestId: options.requestId,
    frameId: options.frameId,
    loaderId: options.loaderId,
    timestamp: 1.1,
    type: options.type ?? "Document",
    response: {
      url: options.url,
      status: options.status ?? 200,
      statusText: "OK",
      headers: { "content-type": "text/html" },
      mimeType: "text/html",
      source: "network"
    }
  }
})

const loadingFinished = (requestId: string) => ({
  method: "Network.loadingFinished",
  params: { requestId, timestamp: 1.2 }
})

const loadingFailed = (requestId: string, errorText = "Load failed", canceled = false) => ({
  method: "Network.loadingFailed",
  params: { requestId, timestamp: 1.2, errorText, canceled }
})

const makeHarness = Effect.fnUntraced(function*(options: {
  readonly initialTree?: object
  readonly holdDiscoveryTrees?: boolean
  readonly onEvaluate?: (
    sent: Sent,
    reply: (message: object) => Effect.Effect<void>
  ) => Effect.Effect<void> | undefined
  /** A method the page's target never answers. With it, the harness doesn't wait for the page to be ready. */
  readonly unanswered?: string | undefined
  /** `newPage`'s deadline, by default 300 ms for an unanswered target or withheld proxy and 5 s otherwise. */
  readonly deadline?: "20 seconds" | undefined
  /** A method the page's target answers 80 ms late. */
  readonly delayed?: string | undefined
  /** Announce a popup before the requested window, leaving its announcement to the test. */
  readonly popupFirst?: boolean | undefined
  /** Use a real protocol session for the requested window's focus command. */
  readonly focus?: Protocol.ProtocolSession | undefined
  /** Create the page through UserContext.newPage, including the scope that owns the result. */
  readonly publicPage?: boolean | undefined
  /** No window shows the page's mark, so the requested page stays unpaired. */
  readonly unmarked?: boolean | undefined
  /** Automation returns a handle while the inspector has yet to report the page. */
  readonly holdProxy?: boolean | undefined
  /** An Automation method never answered, with `newPage`'s deadline 20 s. */
  readonly holdAutomation?: string | undefined
  /** Leave the provisional target's Page.enable unanswered. */
  readonly stallProvisional?: boolean | undefined
  /** A launched browser whose Automation session makes the first page, in place of an attached one's. */
  readonly launched?: boolean | undefined
} = {}) {
  const fake = yield* makeBrowser
  // Automation stops listing the requested window once its page proxy, "5", is destroyed
  let listings = 0
  let listed = true
  const browser: typeof fake = {
    ...fake,
    receive: (message) =>
      Effect.suspend(() => {
        const sent = message as { method?: string; params?: { pageProxyId?: string } }
        if (sent.method === "Envelope.pageProxyDestroyed" && sent.params?.pageProxyId === "5") listed = false
        return fake.receive(message)
      })
  }
  const initialTree = options.initialTree ?? {
    frame: makeFrame("0.1", "http://localhost/main", { loaderId: "L-main" }),
    resources: []
  }
  const seenTargets = new Set<string>()
  const treeRequests = yield* Queue.unbounded<TreeRequest>()
  const resumed = yield* Deferred.make<void>()
  const commands: Array<RawCommand> = []
  let discoveryTreeCount = 0

  const fromTarget = (targetId: string, message: object) =>
    browser.receive({
      pageProxyId: "5",
      method: "Target.dispatchMessageFromTarget",
      params: { targetId, message: JSON.stringify(message) }
    })

  const answerTarget = (
    targetId: string,
    sent: Sent,
    reply: (message: object) => Effect.Effect<void>
  ): Effect.Effect<void> => {
    commands.push({ id: sent.id, targetId, method: sent.method, params: sent.params })
    if (targetId === "t2" && sent.method === "Page.enable" && options.stallProvisional) return Effect.void
    if (sent.method === options.unanswered) return Effect.void
    if (sent.method === options.delayed) {
      return BrowserClock.live.sleep(80).pipe(
        Effect.andThen(reply({ id: sent.id, result: {} })),
        Effect.forkDetach,
        Effect.asVoid
      )
    }
    switch (sent.method) {
      case "Worker.sendMessageToWorker": {
        const inner = JSON.parse(sent.params!.message as string) as Sent
        return answerTarget(targetId, inner, (message) =>
          reply({
            method: "Worker.dispatchMessageFromWorker",
            params: { workerId: sent.params!.workerId, message: JSON.stringify(message) }
          }))
      }
      case "Page.getResourceTree": {
        if (!seenTargets.has(targetId)) {
          seenTargets.add(targetId)
          return reply({ id: sent.id, result: { frameTree: initialTree } })
        }
        discoveryTreeCount++
        if (options.holdDiscoveryTrees === false) {
          return reply({ id: sent.id, result: { frameTree: initialTree } })
        }
        return Queue.offer(treeRequests, {
          id: sent.id,
          targetId,
          reply: (frameTree) => reply({ id: sent.id, result: { frameTree } }),
          fail: (message = "Failed") => reply({ id: sent.id, error: { code: -32000, message } })
        }).pipe(Effect.asVoid)
      }
      case "Runtime.evaluate": {
        if (String(sent.params?.expression).includes("__strider_page_")) {
          return reply({ id: sent.id, result: { result: { type: "boolean", value: true } } })
        }
        const custom = options.onEvaluate?.(sent, reply)
        if (custom !== undefined) return custom
        if (typeof sent.params?.expression === "string" && sent.params.expression.includes("document.readyState")) {
          return reply({ id: sent.id, result: { result: { type: "string", value: "complete" } } })
        }
        return reply({ id: sent.id, result: { result: { type: "object", objectId: "helper:1" } } })
      }
      case "Runtime.callFunctionOn": {
        const custom = options.onEvaluate?.(sent, reply)
        if (custom !== undefined) return custom
        return reply({
          id: sent.id,
          result: {
            result: {
              type: "string",
              value: JSON.stringify({ batch: 0, value: { type: "string", value: "ok" } })
            }
          }
        })
      }
      case "Console.getLoggingChannels":
        return reply({ id: sent.id, result: { channels: [] } })
      default:
        return reply({ id: sent.id, result: {} })
    }
  }

  yield* browser.next.pipe(
    Effect.flatMap((sent) => {
      if (sent.method === "Target.resume") Deferred.doneUnsafe(resumed, Effect.void)
      if (sent.method === "Target.sendMessageToTarget") {
        const targetId = sent.params!.targetId as string
        const inner = JSON.parse(sent.params!.message as string) as Sent
        return answerTarget(targetId, inner, (message) => fromTarget(targetId, message))
      }
      const reply = (message: object) =>
        browser.receive("pageProxyId" in sent ? { pageProxyId: sent.pageProxyId, ...message } : message)
      return reply({ id: sent.id, result: {} })
    }),
    Effect.forever,
    Effect.forkScoped
  )

  const facts = yield* Queue.unbounded<Adapter.Fact>()
  const seen: Array<Adapter.Fact> = []
  const until = Effect.fnUntraced(function*<Tag extends Adapter.Fact["_tag"]>(
    tag: Tag,
    predicate: (fact: Extract<Adapter.Fact, { _tag: Tag }>) => boolean = () => true
  ) {
    while (true) {
      const fact = yield* Queue.take(facts)
      seen.push(fact)
      if (fact._tag === tag && predicate(fact as Extract<Adapter.Fact, { _tag: Tag }>)) {
        return fact as Extract<Adapter.Fact, { _tag: Tag }>
      }
    }
  })

  const drainFacts = Effect.gen(function*() {
    for (const fact of yield* Queue.clear(facts)) seen.push(fact)
  })

  const report = browser.receive({
    method: "Envelope.pageProxyCreated",
    params: { browserContextId: "default", pageProxyId: "5" }
  }).pipe(Effect.andThen(browser.receive({
    pageProxyId: "5",
    method: "Target.targetCreated",
    params: { targetInfo: { targetId: "t1", type: "page" } }
  })))
  const popup = browser.receive({
    method: "Envelope.pageProxyCreated",
    params: { browserContextId: "default", pageProxyId: "4" }
  })
  const closed = yield* Deferred.make<void>()
  const created = yield* Deferred.make<Exit.Exit<unknown, unknown>>()
  const held = yield* Deferred.make<void>()
  let creating: Fiber.Fiber<unknown> | undefined
  const process = {
    browserName: "MiniBrowser",
    browserVersion: "1.0",
    key: "default",
    classifyDisconnect: Effect.never,
    contextEnd: () => undefined,
    automation: {
      subscribe: () => Effect.succeed(Stream.never),
      send: <M extends string, P, A>(command: Protocol.Command<M, P, A>) =>
        command.method === "Automation.switchToBrowsingContext" && options.focus !== undefined
          ? options.focus.send(command)
          : command.method === options.holdAutomation
          ? Deferred.succeed(held, undefined).pipe(Effect.andThen(Effect.never))
          : command.method === "Automation.closeBrowsingContext"
          ? Deferred.succeed(closed, undefined).pipe(
            Effect.andThen(browser.receive({ method: "Envelope.pageProxyDestroyed", params: { pageProxyId: "5" } })),
            Effect.as({})
          )
          : command.method === "Automation.createBrowsingContext"
          ? Effect.as(options.holdProxy ? Effect.void : options.popupFirst ? popup : report, { handle: "h1" })
          : command.method === "Automation.getBrowsingContexts"
          ? Effect.sync(() => {
            listings++
            return { contexts: listed ? [{ handle: "h1" }] : [] }
          })
          : command.method === "Automation.evaluateJavaScriptFunction"
          ? Effect.succeed({ result: options.unmarked ? "false" : "true" })
          : Effect.succeed({})
    }
  }
  const model = options.publicPage ? yield* Model.make() : undefined
  const connection = yield* WebKitAdapter.connect(browser.transport, {
    ownership: "attached",
    ...(options.launched === true
      ? { automation: { first: process, process: () => process } as unknown as WebKitAutomation.Group }
      : {}),
    sink: (fact) => Queue.offer(facts, fact).pipe(Effect.andThen(model?.sink(fact) ?? Effect.void))
  })

  if (options.launched === true) {
    if (options.focus !== undefined) {
      yield* connection.declare(
        { _tag: "UserContext", context: connection.defaultContext },
        { _tag: "Override", override: { _tag: "FocusEmulation", enabled: true } }
      )
    }
    if (model !== undefined) {
      const api = yield* Browser.make(yield* model.attach(connection))
      const context = yield* api.defaultContext.control
      creating = yield* context.newPage.pipe(Deadline.within("7 seconds"), Effect.exit, Effect.forkScoped)
    } else {
      creating = yield* BoundedAdapter.make(connection).createPage(connection.defaultContext).pipe(
        Operation.named("UserContext.newPage"),
        Deadline.within(
          options.holdAutomation !== undefined
            ? "20 seconds"
            : !options.holdProxy && options.unanswered === undefined
            ? options.deadline ?? "5 seconds"
            : options.deadline ?? "300 millis"
        ),
        Effect.exit,
        Effect.flatMap((exit) => Deferred.succeed(created, exit)),
        Effect.forkScoped
      )
    }
  } else {
    yield* report
  }
  let ready: Extract<Adapter.Fact, { _tag: "PageReady" }> | undefined
  while (
    !options.holdProxy && !options.popupFirst && options.holdAutomation === undefined && ready === undefined &&
    options.unanswered === undefined
  ) {
    const next = yield* Queue.take(facts).pipe(BrowserClock.timeoutOn(BrowserClock.live, 2000))
    assert(Option.isSome(next), "the new page was never ready")
    const fact = next.value
    seen.push(fact)
    assert.notStrictEqual(fact._tag, "NavigableRemoved", "the new page was removed")
    if (fact._tag === "PageReady") ready = fact
  }
  yield* drainFacts
  seen.length = 0

  return {
    browser,
    connection,
    pageId: ready?.page as Extract<Adapter.Fact, { _tag: "PageReady" }>["page"],
    closed,
    creating,
    held,
    report,
    resumed,
    created,
    contextId: connection.defaultContext,
    fromTarget: (message: object, targetId = "t1") => fromTarget(targetId, message),
    treeRequests,
    commands,
    listings: () => listings,
    discoveryTreeCount: () => discoveryTreeCount,
    seen,
    until,
    drainFacts,
    resetSeenTargets: (targetId: string) => seenTargets.delete(targetId)
  }
})

describe("A new stock WebKit page's setup", () => {
  it.live("closes the window at the deadline while the inspector has yet to announce it", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness({ launched: true, holdProxy: true })
      const error = Exit.findErrorOption(yield* Deferred.await(h.created))
      assert(Option.isSome(error) && Deadline.isTimeout(error.value), "newPage didn't time out")
      const closed = yield* Deferred.await(h.closed).pipe(BrowserClock.timeoutOn(BrowserClock.live, 1000))
      assert(Option.isSome(closed), "Automation never received the close for the window it created")
    }).pipe(Effect.scoped))

  for (
    const [during, method] of [
      ["the window's first load", "Automation.waitForNavigationToComplete"],
      ["the listing of windows to pair its page", "Automation.getBrowsingContexts"],
      ["the check of a window for its page's mark", "Automation.evaluateJavaScriptFunction"],
      ["giving the window focus", "Automation.switchToBrowsingContext"]
    ] as const
  ) {
    it.live(`closes the window at once when newPage is interrupted during ${during}`, () =>
      Effect.gen(function*() {
        const h = yield* makeHarness({ launched: true, holdAutomation: method })
        yield* Deferred.await(h.held)
        yield* Fiber.interrupt(h.creating!)
        const closed = yield* Deferred.await(h.closed).pipe(BrowserClock.timeoutOn(BrowserClock.live, 1000))
        assert(Option.isSome(closed), "the window was still open 1 s after newPage was interrupted")
      }).pipe(Effect.scoped))
  }

  it.live("keeps looking for the requested window when a popup closes before its announcement", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness({ launched: true, popupFirst: true })
      yield* h.until("PageAdded")
      yield* BrowserClock.live.sleep(100)
      yield* h.browser.receive({ method: "Envelope.pageProxyDestroyed", params: { pageProxyId: "4" } })
      yield* BrowserClock.live.sleep(100)
      yield* h.report
      const exit = yield* Deferred.await(h.created)
      assert(Exit.isSuccess(exit), String(Option.getOrUndefined(Exit.findErrorOption(exit))))
    }).pipe(Effect.scoped))

  it.live(
    "stops searching for an unpaired window when the caller interrupts UserContext.newPage",
    () =>
      Effect.gen(function*() {
        const h = yield* makeHarness({ launched: true, publicPage: true, unmarked: true })
        const before = h.listings()
        yield* Fiber.interrupt(h.creating!).pipe(Effect.forkScoped)
        const closed = yield* Deferred.await(h.closed).pipe(BrowserClock.timeoutOn(BrowserClock.live, 1000))
        assert(
          Option.isSome(closed),
          `window still open 1 s after interruption, ${h.listings() - before} more listings`
        )
      }).pipe(Effect.scoped),
    10_000
  )

  it.live("keeps waiting for a listed window announced six seconds after a popup closes", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness({ launched: true, popupFirst: true, deadline: "20 seconds" })
      yield* h.until("PageAdded")
      yield* BrowserClock.live.sleep(100)
      yield* h.browser.receive({ method: "Envelope.pageProxyDestroyed", params: { pageProxyId: "4" } })
      yield* BrowserClock.live.sleep(6000)
      yield* h.report
      const exit = yield* Deferred.await(h.created)
      assert(Exit.isSuccess(exit), String(Option.getOrUndefined(Exit.findErrorOption(exit))))
    }).pipe(Effect.scoped), 25_000)

  it.live("fails as soon as the requested window is gone while its page is not yet paired", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness({ launched: true, unmarked: true, deadline: "20 seconds" })
      yield* h.browser.receive({ method: "Envelope.pageProxyDestroyed", params: { pageProxyId: "5" } })
      const exit = yield* Deferred.await(h.created).pipe(BrowserClock.timeoutOn(BrowserClock.live, 1000))
      assert(Option.isSome(exit), "newPage was still waiting 1 s after its window was gone")
      const error = Exit.findErrorOption(exit.value)
      assert(Option.isSome(error) && !Deadline.isTimeout(error.value), "newPage didn't fail for the gone window")
    }).pipe(Effect.scoped))

  it.live("waits for slow focus setup of the requested window announced after a popup", () =>
    Effect.gen(function*() {
      const automation = yield* makeBrowser
      const client = yield* ProtocolClient.make(automation.transport, WebKitWire.wire)
      const h = yield* makeHarness({ launched: true, popupFirst: true, focus: client.root })
      yield* h.until("PageAdded")
      yield* h.report
      // While the search waits on the popup, the requested window starts its own focus setup.
      const sent = yield* automation.next
      assert.strictEqual(sent.method, "Automation.switchToBrowsingContext")
      yield* BrowserClock.live.sleep(200)
      yield* automation.receive({ id: sent.id, result: {} })
      yield* h.browser.receive({ method: "Envelope.pageProxyDestroyed", params: { pageProxyId: "4" } })
      const exit = yield* Deferred.await(h.created)
      assert(Exit.isSuccess(exit), String(Option.getOrUndefined(Exit.findErrorOption(exit))))
    }).pipe(Protocol.withCommandTimeout("100 millis"), Effect.scoped))

  it.live("waits for slow setup of the requested window announced after a popup", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness({ launched: true, popupFirst: true, delayed: "Page.enable" })
      yield* h.until("PageAdded")
      yield* h.report
      yield* h.until("PageAdded")
      yield* h.browser.receive({ method: "Envelope.pageProxyDestroyed", params: { pageProxyId: "4" } })
      const ready = yield* h.until("PageReady").pipe(BrowserClock.timeoutOn(BrowserClock.live, 1000))
      assert(Option.isSome(ready), "the requested window never became ready")
    }).pipe(Protocol.withCommandTimeout("20 millis"), Effect.scoped), 15_000)

  it.live(
    "bounds a later provisional target by the command timeout after newPage returns",
    () =>
      Effect.gen(function*() {
        const h = yield* makeHarness({ launched: true, stallProvisional: true })
        assert(Exit.isSuccess(yield* Deferred.await(h.created)))
        yield* h.browser.receive({
          pageProxyId: "5",
          method: "Target.targetCreated",
          params: { targetInfo: { targetId: "t2", type: "page", isProvisional: true, isPaused: true } }
        })
        const resumed = yield* Deferred.await(h.resumed).pipe(BrowserClock.timeoutOn(BrowserClock.live, 1000))
        assert(h.commands.some((c) => c.targetId === "t2" && c.method === "Page.enable"))
        assert(Option.isSome(resumed), "the unanswered Page.enable still held the provisional target paused")
      }).pipe(Protocol.withCommandTimeout("100 millis"), Effect.scoped),
    15_000
  )

  it.live("waits for a reply past the command timeout, until newPage's deadline", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness({ launched: true, delayed: "Page.enable" })
      assert.isDefined(h.pageId)
    }).pipe(Protocol.withCommandTimeout("20 millis"), Effect.scoped))

  it.live("closes the page at newPage's deadline when its setup is never answered", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness({ launched: true, unanswered: "Page.enable" })
      const exit = yield* Deferred.await(h.created)
      const error = Exit.findErrorOption(exit)
      assert(Option.isSome(error) && Deadline.isTimeout(error.value), "newPage didn't time out")
      const closed = yield* Deferred.await(h.closed).pipe(BrowserClock.timeoutOn(BrowserClock.live, 1000))
      assert(Option.isSome(closed), "the unfinished page was never closed")
    }).pipe(Protocol.withCommandTimeout("20 millis"), Effect.scoped))

  it.live("fails newPage at once with its page's end when the page closes during setup", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness({ launched: true, unanswered: "Page.enable", deadline: "20 seconds" })
      yield* h.until("PageAdded")
      yield* BrowserClock.live.sleep(200)
      yield* h.browser.receive({ method: "Envelope.pageProxyDestroyed", params: { pageProxyId: "5" } })
      const exit = yield* Deferred.await(h.created).pipe(BrowserClock.timeoutOn(BrowserClock.live, 2000))
      assert(Option.isSome(exit), "newPage was still waiting 2 s after its page closed")
      const error = Option.getOrThrow(Exit.findErrorOption(exit.value)) as Adapter.AdapterError
      assert(error.reason._tag === "Gone", String(error.reason._tag))
      assert.strictEqual(error.reason.target._tag, "Page")
      assert.strictEqual(error.reason.reason._tag, "PageClosed")
    }).pipe(Protocol.withCommandTimeout("30 seconds"), Effect.scoped), 15_000)
})

describe("WebKit per-target frame discovery", () => {
  it.effect("discovers an initial child frame before Page.frameNavigated without emitting InitialBlank", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness()
      const childUrl = "http://localhost/child"

      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-child",
        frameId: "0.2",
        loaderId: "L-child",
        url: childUrl,
        type: "Document"
      }))
      yield* h.fromTarget(responseReceived({
        requestId: "r-child",
        frameId: "0.2",
        loaderId: "L-child",
        url: childUrl
      }))
      yield* h.fromTarget({
        method: "Page.frameNavigated",
        params: { frame: makeFrame("0.2", childUrl, { parentId: "0.1", loaderId: "L-child" }) }
      })
      yield* h.fromTarget(loadingFinished("r-child"))

      const treeReq = yield* Queue.take(h.treeRequests)
      assert.strictEqual(h.discoveryTreeCount(), 1)
      yield* treeReq.reply({
        frame: makeFrame("0.1", "http://localhost/main", { loaderId: "L-main" }),
        resources: [],
        childFrames: [{
          frame: makeFrame("0.2", "about:blank", { parentId: "0.1", loaderId: "L-blank" }),
          resources: []
        }]
      })

      yield* h.until("RequestFinished")
      yield* h.drainFacts

      const added = h.seen.filter((f): f is Extract<Adapter.Fact, { _tag: "FrameAdded" }> => f._tag === "FrameAdded")
      assert.strictEqual(added.length, 1)
      const childId = added[0]!.frame
      assert.strictEqual(added[0]!.parent, h.pageId)

      const commits = h.seen.filter(
        (f): f is Extract<Adapter.Fact, { _tag: "DocumentCommitted" }> => f._tag === "DocumentCommitted"
      )
      assert.strictEqual(commits.length, 1, "must not synthesize an InitialBlank document before commit")
      assert.strictEqual(commits[0]!.createdBy._tag, "Navigation")
      assert.strictEqual(commits[0]!.url, childUrl)

      const sent = h.seen.find((f): f is Extract<Adapter.Fact, { _tag: "RequestSent" }> => f._tag === "RequestSent")!
      assert.isDefined(sent)
      assert.strictEqual(sent.request.initiator._tag, "Document")
      if (sent.request.initiator._tag === "Document") {
        assert.strictEqual(sent.request.initiator.navigable, childId)
        assert.isTrue(Option.isSome(sent.request.initiator.navigation))
      }

      const ended = h.seen.find(
        (f): f is Extract<Adapter.Fact, { _tag: "NavigationEnded" }> => f._tag === "NavigationEnded"
      )!
      assert.isDefined(ended)
      assert.strictEqual(ended.outcome._tag, "Committed")
      if (ended.outcome._tag === "Committed") {
        assert(Option.isSome(ended.outcome.response))
        assert.strictEqual(ended.outcome.response.value, sent.request.hop)
      }
    }))

  it.effect("installs nested same-URL ancestry top-down for a grandchild request", () =>
    Effect.gen(function*() {
      const sameUrl = "http://localhost/same"
      const h = yield* makeHarness({
        initialTree: { frame: makeFrame("0.1", sameUrl, { loaderId: "L-main" }), resources: [] }
      })

      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-grand",
        frameId: "0.3",
        loaderId: "L-grand",
        url: sameUrl,
        type: "Document"
      }))
      const treeReq = yield* Queue.take(h.treeRequests)
      yield* treeReq.reply({
        frame: makeFrame("0.1", sameUrl, { loaderId: "L-main" }),
        resources: [],
        childFrames: [{
          frame: makeFrame("0.2", sameUrl, { parentId: "0.1", loaderId: "L-child" }),
          resources: [],
          childFrames: [{
            frame: makeFrame("0.3", "about:blank", { parentId: "0.2", loaderId: "L-grand-blank" }),
            resources: []
          }]
        }]
      })

      const sent = yield* h.until("RequestSent")
      yield* h.drainFacts

      const added = h.seen.filter((f): f is Extract<Adapter.Fact, { _tag: "FrameAdded" }> => f._tag === "FrameAdded")
      assert.strictEqual(added.length, 2)
      assert.strictEqual(added[0]!.parent, h.pageId)
      assert.strictEqual(added[1]!.parent, added[0]!.frame)
      assert.strictEqual(sent.request.initiator._tag, "Document")
      if (sent.request.initiator._tag === "Document") {
        assert.strictEqual(sent.request.initiator.navigable, added[1]!.frame)
        assert.isTrue(Option.isSome(sent.request.initiator.navigation))
      }
    }))

  it.effect("holds requestIntercepted and responseIntercepted during discovery and attributes both to the child", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness()
      const childUrl = "http://localhost/routed"

      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-route",
        frameId: "0.2",
        loaderId: "L-route",
        url: childUrl,
        type: "Document"
      }))
      yield* h.fromTarget({
        method: "Network.requestIntercepted",
        params: {
          requestId: "r-route",
          request: { url: childUrl, method: "GET", headers: {} }
        }
      })
      yield* h.fromTarget({
        method: "Network.responseIntercepted",
        params: {
          requestId: "r-route",
          response: {
            url: childUrl,
            status: 200,
            statusText: "OK",
            headers: { "content-type": "text/html" },
            mimeType: "text/html",
            source: "network"
          }
        }
      })

      const treeReq = yield* Queue.take(h.treeRequests)
      yield* treeReq.reply({
        frame: makeFrame("0.1", "http://localhost/main", { loaderId: "L-main" }),
        resources: [],
        childFrames: [{
          frame: makeFrame("0.2", "about:blank", { parentId: "0.1", loaderId: "L-blank" }),
          resources: []
        }]
      })

      const reqPause = yield* h.until(
        "ObligationOpened",
        (f) => f.subject._tag === "PausedRequest" && f.subject.phase === "request"
      )
      const resPause = yield* h.until(
        "ObligationOpened",
        (f) => f.subject._tag === "PausedRequest" && f.subject.phase === "response"
      )
      yield* h.drainFacts

      const added = h.seen.find((f): f is Extract<Adapter.Fact, { _tag: "FrameAdded" }> => f._tag === "FrameAdded")!
      assert.isDefined(added)
      for (const pause of [reqPause, resPause]) {
        assert(pause.subject._tag === "PausedRequest")
        assert.strictEqual(pause.subject.request.initiator._tag, "Document")
        if (pause.subject.request.initiator._tag === "Document") {
          assert.strictEqual(pause.subject.request.initiator.navigable, added.frame)
          assert.isTrue(Option.isSome(pause.subject.request.initiator.navigation))
        }
      }
    }))

  it.effect("resolves multiple simultaneous iframes with a single Page.getResourceTree", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness()

      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-a",
        frameId: "0.2",
        loaderId: "L-a",
        url: "http://localhost/a",
        type: "Document"
      }))
      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-b",
        frameId: "0.3",
        loaderId: "L-b",
        url: "http://localhost/b",
        type: "Document"
      }))

      const treeReq = yield* Queue.take(h.treeRequests)
      yield* treeReq.reply({
        frame: makeFrame("0.1", "http://localhost/main", { loaderId: "L-main" }),
        resources: [],
        childFrames: [
          { frame: makeFrame("0.2", "about:blank", { parentId: "0.1" }), resources: [] },
          { frame: makeFrame("0.3", "about:blank", { parentId: "0.1" }), resources: [] }
        ]
      })

      yield* h.until("RequestSent", (f) => f.request.url === "http://localhost/b")
      yield* h.drainFacts

      assert.strictEqual(h.discoveryTreeCount(), 1)
      const added = h.seen.filter((f): f is Extract<Adapter.Fact, { _tag: "FrameAdded" }> => f._tag === "FrameAdded")
      assert.strictEqual(added.length, 2)
      const sent = h.seen.filter((f): f is Extract<Adapter.Fact, { _tag: "RequestSent" }> => f._tag === "RequestSent")
      assert.strictEqual(sent.length, 2)
      assert.deepStrictEqual(
        sent.map((f) => f.request.initiator._tag === "Document" ? f.request.initiator.navigable : undefined),
        added.map((f) => f.frame)
      )
    }))

  it.effect("triggers a second Page.getResourceTree when a late iframe arrives with received > treeReceived", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness()

      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-first",
        frameId: "0.2",
        loaderId: "L-first",
        url: "http://localhost/first",
        type: "Document"
      }))

      const firstTree = yield* Queue.take(h.treeRequests)
      // Queue reply #1 (without 0.3) and immediately queue 0.3's request behind it so received(0.3) > treeReceived
      yield* firstTree.reply({
        frame: makeFrame("0.1", "http://localhost/main", { loaderId: "L-main" }),
        resources: [],
        childFrames: [{ frame: makeFrame("0.2", "about:blank", { parentId: "0.1" }), resources: [] }]
      })
      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-late",
        frameId: "0.3",
        loaderId: "L-late",
        url: "http://localhost/late",
        type: "Document"
      }))

      const secondTree = yield* Queue.take(h.treeRequests)
      assert.strictEqual(h.discoveryTreeCount(), 2)
      yield* secondTree.reply({
        frame: makeFrame("0.1", "http://localhost/main", { loaderId: "L-main" }),
        resources: [],
        childFrames: [
          { frame: makeFrame("0.2", "about:blank", { parentId: "0.1" }), resources: [] },
          { frame: makeFrame("0.3", "about:blank", { parentId: "0.1" }), resources: [] }
        ]
      })

      const lateSent = yield* h.until("RequestSent", (f) => f.request.url === "http://localhost/late")
      yield* h.drainFacts

      const added = h.seen.filter((f): f is Extract<Adapter.Fact, { _tag: "FrameAdded" }> => f._tag === "FrameAdded")
      assert.strictEqual(added.length, 2)
      assert.strictEqual(lateSent.request.initiator._tag, "Document")
      if (lateSent.request.initiator._tag === "Document") {
        assert.strictEqual(lateSent.request.initiator.navigable, added[1]!.frame)
      }
    }))

  it.effect("handles main-frame document replacement during discovery without eagerly detaching new children", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness()

      // Old document's child 0.2 triggers discovery, then main navigates to doc2 with new child 0.3
      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-old-child",
        frameId: "0.2",
        loaderId: "L-old-child",
        url: "http://localhost/old-child",
        type: "Document"
      }))
      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-doc2",
        frameId: "0.1",
        loaderId: "L-doc2",
        url: "http://localhost/doc2",
        type: "Document"
      }))
      yield* h.fromTarget({
        method: "Page.frameNavigated",
        params: { frame: makeFrame("0.1", "http://localhost/doc2", { loaderId: "L-doc2" }) }
      })
      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-new-child",
        frameId: "0.3",
        loaderId: "L-new-child",
        url: "http://localhost/new-child",
        type: "Document"
      }))

      const treeReq = yield* Queue.take(h.treeRequests)
      // By the time getResourceTree answers, the browser is already on doc2 with child 0.3 only
      yield* treeReq.reply({
        frame: makeFrame("0.1", "http://localhost/doc2", { loaderId: "L-doc2" }),
        resources: [],
        childFrames: [{ frame: makeFrame("0.3", "about:blank", { parentId: "0.1" }), resources: [] }]
      })

      const newChildSent = yield* h.until("RequestSent", (f) => f.request.url === "http://localhost/new-child")
      yield* h.drainFacts

      // 0.2 vanished before committing -> Unattributed page fallback, no FrameAdded for 0.2
      const oldChildSent = h.seen.find(
        (f): f is Extract<Adapter.Fact, { _tag: "RequestSent" }> =>
          f._tag === "RequestSent" && f.request.url === "http://localhost/old-child"
      )!
      assert.isDefined(oldChildSent)
      assert.strictEqual(oldChildSent.request.initiator._tag, "Unattributed")
      assert.strictEqual(oldChildSent.page, h.pageId)

      // 0.3 was installed ONLY after doc2 committed, so no NavigableRemoved ever detached 0.3
      const removed = h.seen.filter((f) => f._tag === "NavigableRemoved")
      assert.strictEqual(removed.length, 0)
      const doc2CommitIdx = h.seen.findIndex(
        (f) => f._tag === "DocumentCommitted" && f.url === "http://localhost/doc2"
      )
      const addedIdx = h.seen.findIndex((f) => f._tag === "FrameAdded")
      assert.isAbove(addedIdx, doc2CommitIdx)
      const added = h.seen[addedIdx] as Extract<Adapter.Fact, { _tag: "FrameAdded" }>
      assert.strictEqual(newChildSent.request.initiator._tag, "Document")
      if (newChildSent.request.initiator._tag === "Document") {
        assert.strictEqual(newChildSent.request.initiator.navigable, added.frame)
      }
    }))

  it.effect("reconstructs committed-then-detached frames from held Page.frameNavigated events", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness()

      // Child 0.2 and grandchild 0.3 both commit and detach before getResourceTree runs
      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-child",
        frameId: "0.2",
        loaderId: "L-child",
        url: "http://localhost/child",
        type: "Document"
      }))
      yield* h.fromTarget(responseReceived({
        requestId: "r-child",
        frameId: "0.2",
        loaderId: "L-child",
        url: "http://localhost/child"
      }))
      yield* h.fromTarget({
        method: "Page.frameNavigated",
        params: { frame: makeFrame("0.2", "http://localhost/child", { parentId: "0.1", loaderId: "L-child" }) }
      })
      yield* h.fromTarget(loadingFinished("r-child"))
      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-grand",
        frameId: "0.3",
        loaderId: "L-grand",
        url: "http://localhost/grand",
        type: "Document"
      }))
      yield* h.fromTarget(responseReceived({
        requestId: "r-grand",
        frameId: "0.3",
        loaderId: "L-grand",
        url: "http://localhost/grand"
      }))
      yield* h.fromTarget({
        method: "Page.frameNavigated",
        params: { frame: makeFrame("0.3", "http://localhost/grand", { parentId: "0.2", loaderId: "L-grand" }) }
      })
      yield* h.fromTarget(loadingFinished("r-grand"))
      yield* h.fromTarget({ method: "Page.frameDetached", params: { frameId: "0.3" } })
      yield* h.fromTarget({ method: "Page.frameDetached", params: { frameId: "0.2" } })

      const treeReq = yield* Queue.take(h.treeRequests)
      yield* treeReq.reply({
        frame: makeFrame("0.1", "http://localhost/main", { loaderId: "L-main" }),
        resources: []
      })

      yield* h.until("NavigableRemoved")
      yield* h.until("NavigableRemoved")
      yield* h.browser.delivered
      yield* h.drainFacts

      assert.strictEqual(h.discoveryTreeCount(), 1)
      const added = h.seen.filter((f): f is Extract<Adapter.Fact, { _tag: "FrameAdded" }> => f._tag === "FrameAdded")
      assert.strictEqual(added.length, 2)
      assert.strictEqual(added[0]!.parent, h.pageId)
      assert.strictEqual(added[1]!.parent, added[0]!.frame)

      const grandSent = h.seen.find(
        (f): f is Extract<Adapter.Fact, { _tag: "RequestSent" }> =>
          f._tag === "RequestSent" && f.request.url === "http://localhost/grand"
      )!
      assert.strictEqual(grandSent.request.initiator._tag, "Document")
      if (grandSent.request.initiator._tag === "Document") {
        assert.strictEqual(grandSent.request.initiator.navigable, added[1]!.frame)
      }

      const removed = h.seen.filter(
        (f): f is Extract<Adapter.Fact, { _tag: "NavigableRemoved" }> => f._tag === "NavigableRemoved"
      )
      assert.deepStrictEqual(removed.map((f) => f.navigable), [added[1]!.frame, added[0]!.frame])
    }))

  it.effect("falls back to page attribution for vanished in-flight iframes without loops, keeping SW downloads context-only", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness()

      // Service worker script download on known main frame stays context-only (no page)
      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-sw",
        frameId: "0.1",
        loaderId: "L-main",
        url: "http://localhost/sw.js",
        type: "Script",
        headers: { "Sec-Fetch-Dest": "serviceworker" }
      }))
      const swSent = yield* h.until("RequestSent")
      assert.strictEqual(swSent.request.initiator._tag, "Unattributed")
      assert.isUndefined(swSent.page)
      assert.strictEqual(swSent.context, h.contextId)

      // Vanished iframe removed in flight before committing and before getResourceTree ran
      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-vanished",
        frameId: "0.2",
        loaderId: "L-vanished",
        url: "http://localhost/vanished",
        type: "Document"
      }))
      yield* h.fromTarget(loadingFailed("r-vanished", "cancelled", true))
      yield* h.fromTarget({ method: "Page.frameDetached", params: { frameId: "0.2" } })

      const treeReq = yield* Queue.take(h.treeRequests)
      yield* treeReq.reply({
        frame: makeFrame("0.1", "http://localhost/main", { loaderId: "L-main" }),
        resources: []
      })

      yield* h.until("RequestFailed")
      yield* h.browser.delivered
      yield* h.drainFacts

      assert.strictEqual(h.discoveryTreeCount(), 1)
      assert.strictEqual(h.seen.filter((f) => f._tag === "FrameAdded").length, 0)
      const vanished = h.seen.find(
        (f): f is Extract<Adapter.Fact, { _tag: "RequestSent" }> =>
          f._tag === "RequestSent" && f.request.url === "http://localhost/vanished"
      )!
      assert.isDefined(vanished)
      assert.strictEqual(vanished.request.initiator._tag, "Unattributed")
      assert.strictEqual(vanished.page, h.pageId)
      assert.isUndefined(vanished.context)

      // Also verify getResourceTree failure falls back cleanly with no retry loop
      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-err",
        frameId: "0.9",
        loaderId: "L-err",
        url: "http://localhost/err",
        type: "Document"
      }))
      const failTree = yield* Queue.take(h.treeRequests)
      yield* failTree.fail("Target gone")
      const errSent = yield* h.until("RequestSent", (f) => f.request.url === "http://localhost/err")
      assert.strictEqual(h.discoveryTreeCount(), 2)
      assert.strictEqual(errSent.request.initiator._tag, "Unattributed")
      assert.strictEqual(errSent.page, h.pageId)
    }))

  it.effect("treats about:srcdoc as locally answered without calling Page.getResourceTree", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness()

      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-srcdoc",
        frameId: "0.2",
        loaderId: "L-srcdoc",
        url: "about:srcdoc",
        type: "Document"
      }))
      yield* h.fromTarget({
        method: "Network.requestIntercepted",
        params: {
          requestId: "r-srcdoc",
          request: { url: "about:srcdoc", method: "GET", headers: {} }
        }
      })
      yield* h.fromTarget(responseReceived({
        requestId: "r-srcdoc",
        frameId: "0.2",
        loaderId: "L-srcdoc",
        url: "about:srcdoc",
        status: 0
      }))
      yield* h.fromTarget({
        method: "Page.frameNavigated",
        params: { frame: makeFrame("0.2", "about:srcdoc", { parentId: "0.1", loaderId: "L-srcdoc" }) }
      })

      const commit = yield* h.until("DocumentCommitted")
      yield* h.browser.delivered
      yield* h.drainFacts

      assert.strictEqual(h.discoveryTreeCount(), 0)
      assert.strictEqual(commit.url, "about:srcdoc")
      assert.strictEqual(h.seen.filter((f) => f._tag === "RequestSent").length, 0)
      assert.strictEqual(h.seen.filter((f) => f._tag === "ObligationOpened").length, 0)
      assert.isTrue(
        h.commands.some((c) => c.method === "Network.interceptContinue" && c.params?.requestId === "r-srcdoc"),
        "locally answered intercepted request must be continued automatically"
      )
    }))

  it.effect("flushes held events on Target.didCommitProvisionalTarget and ignores late tree replies", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness()

      // Provisional target created (must not trigger discovery)
      yield* h.browser.receive({
        pageProxyId: "5",
        method: "Target.targetCreated",
        params: { targetInfo: { targetId: "t2", type: "page", isProvisional: true } }
      })
      yield* h.browser.delivered

      // Old target t1 starts discovery and holds a child request + commit
      yield* h.fromTarget(
        requestWillBeSent({
          requestId: "r-old",
          frameId: "0.2",
          loaderId: "L-old",
          url: "http://localhost/before-swap",
          type: "Document"
        }),
        "t1"
      )
      yield* h.fromTarget({
        method: "Page.frameNavigated",
        params: { frame: makeFrame("0.2", "http://localhost/before-swap", { parentId: "0.1", loaderId: "L-old" }) }
      }, "t1")
      const oldTree = yield* Queue.take(h.treeRequests)

      // Commit provisional target t2 while t1's getResourceTree is still pending
      yield* h.browser.receive({
        pageProxyId: "5",
        method: "Target.didCommitProvisionalTarget",
        params: { oldTargetId: "t1", newTargetId: "t2" }
      })

      const committed = yield* h.until("DocumentCommitted", (f) => f.url === "http://localhost/before-swap")
      assert.isDefined(committed)
      yield* h.drainFacts
      const countBeforeLateReply = h.seen.length

      // Late tree reply for t1 must be ignored
      yield* oldTree.reply({
        frame: makeFrame("0.1", "http://localhost/main", { loaderId: "L-main" }),
        resources: [],
        childFrames: [{ frame: makeFrame("0.2", "about:blank", { parentId: "0.1" }), resources: [] }]
      })
      yield* h.browser.delivered
      yield* h.drainFacts
      assert.strictEqual(h.seen.length, countBeforeLateReply)
    }))

  it.effect("flushes held events on endedEvent before target end", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness()

      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-end",
        frameId: "0.2",
        loaderId: "L-end",
        url: "http://localhost/before-end",
        type: "Document"
      }))
      const pendingTree = yield* Queue.take(h.treeRequests)

      yield* h.browser.receive({
        pageProxyId: "5",
        method: "Target.targetDestroyed",
        params: { targetId: "t1" }
      })

      const sent = yield* h.until("RequestSent", (f) => f.request.url === "http://localhost/before-end")
      assert.strictEqual(sent.page, h.pageId)
      yield* pendingTree.fail("Missing target for given targetId")
      yield* h.browser.delivered
    }))

  it.effect("cancels held discovery on lostEvent and rebuilds cleanly from snapshot", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness()

      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-lost",
        frameId: "0.2",
        loaderId: "L-lost",
        url: "http://localhost/lost",
        type: "Document"
      }))
      const pendingTree = yield* Queue.take(h.treeRequests)

      // Allow the snapshot resync's getResourceTree to answer automatically
      h.resetSeenTargets("t1")
      const workerEnableBefore = h.commands.filter((c) => c.method === "Worker.enable").length

      // Malformed required event triggers integrity loss -> lostEvent cancels discovery and resyncs
      yield* h.fromTarget({
        method: "Page.frameNavigated",
        params: { frame: "not-an-object" }
      })

      // Wait for the resync snapshot (which ends with Worker.enable) to complete before sending post-resync events
      while (h.commands.filter((c) => c.method === "Worker.enable").length <= workerEnableBefore) {
        yield* Effect.yieldNow
      }
      yield* h.browser.delivered
      // Confirm post-resync events fold normally without waiting on the canceled discovery
      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-after",
        frameId: "0.1",
        loaderId: "L-main",
        url: "http://localhost/after-resync",
        type: "Fetch"
      }))
      const after = yield* h.until("RequestSent", (f) => f.request.url === "http://localhost/after-resync")
      yield* h.drainFacts

      assert.isDefined(after)
      assert.isUndefined(
        h.seen.find((f) => f._tag === "RequestSent" && f.request.url === "http://localhost/lost"),
        "held events before integrity loss must be discarded"
      )
      yield* pendingTree.reply({
        frame: makeFrame("0.1", "http://localhost/main", { loaderId: "L-main" }),
        resources: []
      })
      yield* h.browser.delivered
    }))

  it.effect("bypasses frame discovery for worker sessions", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness()

      yield* h.fromTarget({
        method: "Worker.workerCreated",
        params: { workerId: "w-1", url: "http://localhost/worker.js", name: "" }
      })
      yield* h.until("RealmAdded")

      yield* h.fromTarget({
        method: "Worker.dispatchMessageFromWorker",
        params: {
          workerId: "w-1",
          message: JSON.stringify(requestWillBeSent({
            requestId: "r-worker",
            frameId: "0.99",
            loaderId: "L-worker",
            url: "http://localhost/from-worker",
            type: "Fetch"
          }))
        }
      })
      // Follow with a normal page event to prove the page target was not held
      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-main",
        frameId: "0.1",
        loaderId: "L-main",
        url: "http://localhost/main-fetch",
        type: "Fetch"
      }))

      yield* h.until("RequestSent", (f) => f.request.url === "http://localhost/main-fetch")
      assert.strictEqual(h.discoveryTreeCount(), 0)
    }))

  it.effect("does not plant stale errorPageFor on failed initial child load", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness()

      // Child 0.2 fails its initial document load (canceled: false)
      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-fail",
        frameId: "0.2",
        loaderId: "L-fail",
        url: "http://localhost/fail",
        type: "Document"
      }))
      yield* h.fromTarget(loadingFailed("r-fail", "Blocked by Web Inspector", false))

      const treeReq = yield* Queue.take(h.treeRequests)
      yield* treeReq.reply({
        frame: makeFrame("0.1", "http://localhost/main", { loaderId: "L-main" }),
        resources: [],
        childFrames: [{ frame: makeFrame("0.2", "about:blank", { parentId: "0.1" }), resources: [] }]
      })

      const failedNav = yield* h.until("NavigationEnded", (f) => f.outcome._tag === "Failed")
      assert.isDefined(failedNav)

      // Later about:blank commit on 0.2 must be a normal Navigation, NOT an ErrorPage of the earlier failure
      yield* h.fromTarget({
        method: "Page.frameNavigated",
        params: { frame: makeFrame("0.2", "about:blank", { parentId: "0.1", loaderId: "L-blank-next" }) }
      })
      const blankCommit = yield* h.until("DocumentCommitted", (f) => f.url === "about:blank")
      assert.strictEqual(blankCommit.createdBy._tag, "Navigation")
      yield* h.until("NavigationEnded", (f) => f.outcome._tag === "Committed")

      // And navigating 0.2 to a live URL reuses the same frame id with its response
      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-live",
        frameId: "0.2",
        loaderId: "L-live",
        url: "http://localhost/live",
        type: "Document"
      }))
      yield* h.fromTarget(responseReceived({
        requestId: "r-live",
        frameId: "0.2",
        loaderId: "L-live",
        url: "http://localhost/live"
      }))
      yield* h.fromTarget({
        method: "Page.frameNavigated",
        params: { frame: makeFrame("0.2", "http://localhost/live", { parentId: "0.1", loaderId: "L-live" }) }
      })
      const liveEnded = yield* h.until("NavigationEnded", (f) => f.outcome._tag === "Committed")
      assert(liveEnded.outcome._tag === "Committed")
      assert.isTrue(Option.isSome(liveEnded.outcome.response))
    }))

  it.effect("waits for active frame discovery to deliver in evaluate and settled", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness()

      // Announce main frame's execution context so we can call connection.evaluate
      yield* h.fromTarget({
        method: "Runtime.executionContextCreated",
        params: { context: { id: 1, type: "normal", name: "", frameId: "0.1" } }
      })
      const realm = yield* h.until("RealmAdded")

      // Trigger frame discovery and hold its Page.getResourceTree reply
      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-eval",
        frameId: "0.2",
        loaderId: "L-eval",
        url: "http://localhost/during-eval",
        type: "Document"
      }))
      const evalTree = yield* Queue.take(h.treeRequests)

      // Start evaluate while discovery is active: Runtime.callFunctionOn replies immediately,
      // yet evaluate must wait until frame discovery completes and delivers
      const evalFiber = yield* h.connection.evaluate(realm.realm, {
        functionDeclaration: "() => 'ok'",
        arguments: [],
        result: "value",
        awaitPromise: false,
        userActivation: false
      }).pipe(Effect.forkChild)

      // Wait until Runtime.callFunctionOn has been sent and answered
      while (!h.commands.some((c) => c.method === "Runtime.callFunctionOn")) {
        yield* Effect.yieldNow
      }
      for (let i = 0; i < 5; i++) yield* Effect.yieldNow
      assert.isUndefined(evalFiber.pollUnsafe(), "evaluate must wait for active frame discovery")

      yield* evalTree.reply({
        frame: makeFrame("0.1", "http://localhost/main", { loaderId: "L-main" }),
        resources: [],
        childFrames: [{ frame: makeFrame("0.2", "about:blank", { parentId: "0.1" }), resources: [] }]
      })
      const evalResult = yield* Fiber.join(evalFiber)
      assert.strictEqual(evalResult._tag, "Value")
      yield* h.drainFacts
      assert.isDefined(
        h.seen.find((f) => f._tag === "RequestSent" && f.request.url === "http://localhost/during-eval"),
        "evaluate must return only after discovered frame facts were delivered to the sink"
      )

      // Now verify settled() waits for active frame discovery as well
      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-settled",
        frameId: "0.3",
        loaderId: "L-settled",
        url: "http://localhost/during-settled",
        type: "Document"
      }))
      const settledTree = yield* Queue.take(h.treeRequests)

      const settledDone = yield* Deferred.make<void>()
      const settledFiber = yield* h.connection.settled(h.pageId, Option.none()).pipe(
        Effect.andThen(Deferred.succeed(settledDone, undefined)),
        Effect.forkChild
      )

      while (!h.commands.some((c) => c.method === "Console.getLoggingChannels")) {
        yield* Effect.yieldNow
      }
      for (let i = 0; i < 5; i++) yield* Effect.yieldNow
      assert.isFalse(yield* Deferred.isDone(settledDone), "settled must wait for active frame discovery")

      yield* settledTree.reply({
        frame: makeFrame("0.1", "http://localhost/main", { loaderId: "L-main" }),
        resources: [],
        childFrames: [
          { frame: makeFrame("0.2", "about:blank", { parentId: "0.1" }), resources: [] },
          { frame: makeFrame("0.3", "about:blank", { parentId: "0.1" }), resources: [] }
        ]
      })
      yield* Fiber.join(settledFiber)
      yield* h.drainFacts
      assert.isDefined(
        h.seen.find((f) => f._tag === "RequestSent" && f.request.url === "http://localhost/during-settled"),
        "settled must return only after discovered frame facts were delivered to the sink"
      )
    }))

  it.effect("discovers unknown frames for requestServedFromMemoryCache and Page.frameNavigated with missing parentId, and guards against held navigation cycles", () =>
    Effect.gen(function*() {
      const h = yield* makeHarness()

      // 1. requestServedFromMemoryCache naming an unknown child frame
      yield* h.fromTarget({
        method: "Network.requestServedFromMemoryCache",
        params: {
          requestId: "r-cache",
          frameId: "0.2",
          loaderId: "L-cache",
          documentURL: "http://localhost/cached.js",
          timestamp: 1,
          initiator: { type: "other" },
          resource: {
            url: "http://localhost/cached.js",
            type: "Script",
            bodySize: 12,
            response: {
              url: "http://localhost/cached.js",
              status: 200,
              statusText: "OK",
              headers: {},
              mimeType: "application/javascript",
              source: "memory-cache"
            }
          }
        }
      })
      const cacheTree = yield* Queue.take(h.treeRequests)
      yield* cacheTree.reply({
        frame: makeFrame("0.1", "http://localhost/main", { loaderId: "L-main" }),
        resources: [],
        childFrames: [{ frame: makeFrame("0.2", "about:blank", { parentId: "0.1" }), resources: [] }]
      })
      const cacheSent = yield* h.until("RequestSent", (f) => f.request.url === "http://localhost/cached.js")
      assert.strictEqual(cacheSent.request.initiator._tag, "Document")

      // 2. Page.frameNavigated whose parentId is missing triggers discovery for the parent
      yield* h.fromTarget({
        method: "Page.frameNavigated",
        params: { frame: makeFrame("0.4", "http://localhost/grand", { parentId: "0.3", loaderId: "L-grand" }) }
      })
      const parentTree = yield* Queue.take(h.treeRequests)
      yield* parentTree.reply({
        frame: makeFrame("0.1", "http://localhost/main", { loaderId: "L-main" }),
        resources: [],
        childFrames: [
          { frame: makeFrame("0.2", "about:blank", { parentId: "0.1" }), resources: [] },
          { frame: makeFrame("0.3", "about:blank", { parentId: "0.1" }), resources: [] }
        ]
      })
      const grandCommit = yield* h.until("DocumentCommitted", (f) => f.url === "http://localhost/grand")
      assert.strictEqual(grandCommit.url, "http://localhost/grand")

      // 3. Cycle in held Page.frameNavigated parentId links terminates cleanly and falls back to page
      yield* h.fromTarget(requestWillBeSent({
        requestId: "r-cycle",
        frameId: "0.8",
        loaderId: "L-cycle",
        url: "http://localhost/cycle",
        type: "Document"
      }))
      yield* h.fromTarget({
        method: "Page.frameNavigated",
        params: { frame: makeFrame("0.8", "http://localhost/cycle", { parentId: "0.9", loaderId: "L-cycle" }) }
      })
      yield* h.fromTarget({
        method: "Page.frameNavigated",
        params: { frame: makeFrame("0.9", "http://localhost/cycle2", { parentId: "0.8", loaderId: "L-cycle2" }) }
      })
      const cycleTree = yield* Queue.take(h.treeRequests)
      yield* cycleTree.reply({
        frame: makeFrame("0.1", "http://localhost/main", { loaderId: "L-main" }),
        resources: []
      })
      const cycleSent = yield* h.until("RequestSent", (f) => f.request.url === "http://localhost/cycle")
      assert.strictEqual(cycleSent.request.initiator._tag, "Unattributed")
      assert.strictEqual(cycleSent.page, h.pageId)
    }))
})
