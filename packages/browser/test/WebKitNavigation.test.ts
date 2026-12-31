/** Stock WebKit's navigation outcomes, from the inspector's events, without a browser. */
import { assert, describe, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import type * as Scope from "effect/Scope"
import * as Deadline from "../src/Deadline.ts"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Browser from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Model from "../src/internal/model.ts"
import * as ProtocolClient from "../src/internal/protocolClient.ts"
import * as WebKitAdapter from "../src/internal/webkitAdapter.ts"
import * as Navigation from "../src/internal/webkitAdapter/navigation.ts"
import * as Network from "../src/internal/webkitAdapter/network.ts"
import * as State from "../src/internal/webkitAdapter/state.ts"
import * as Targets from "../src/internal/webkitAdapter/targets.ts"
import * as Tree from "../src/internal/webkitAdapter/tree.ts"
import * as WebKitWire from "../src/internal/webkitWire.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import * as L1Target from "../src/Target.ts"
import { makeBrowser, type Sent } from "./utils/FakeBrowser.ts"

describe("WebKit navigation of a page attached while it loads", () => {
  // Synthetic ordering, not captured WebKit traffic: a load whose document request was sent before the adapter
  // enabled the network domain commits after a later navigation has started
  it.effect("does not supersede a later navigation when an earlier one it never saw start commits", () =>
    Effect.gen(function*() {
      const ids = Kit.makeIds()
      const facts: Array<Adapter.Fact> = []
      const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
      const page = { id: ids.navigable(), context: {}, ended: false } as unknown as State.PageEntry
      const session = { key: "inspector:page-1" } as unknown as State.TargetEntry["session"]
      const target = { page, session, ended: false } as State.TargetEntry
      const frame = {
        frameId: "",
        id: page.id,
        page,
        parent: undefined,
        children: new Set(),
        document: undefined,
        expected: Kit.makeExpectations(),
        navigations: new Map(),
        removed: false
      } as unknown as State.FrameEntry
      frame.frameId = State.frameKey(target, "F1")
      const state = {
        ids,
        buffer,
        frames: new Map([[frame.frameId, frame]]),
        navigables: new Map([[frame.id, frame]]),
        documents: new Map(),
        requests: new Map(),
        navigations: new Map(),
        workers: new Map(),
        errorLoaders: new Map(),
        connections: new Map(),
        errorPageFor: new Map()
      } as unknown as State.State
      const later = "http://later.example/"
      const earlier = "http://earlier.example/"
      // A later navigation's document request starts it, as `Network.requestWillBeSent` does
      const started = Tree.startNavigation(
        state,
        frame,
        State.loaderKey(target, "LATER"),
        later,
        "crossDocument",
        false
      )
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      const navigated = (loaderId: string, url: string) =>
        handlers.apply("Page.frameNavigated", {
          frame: { id: "F1", loaderId, url, securityOrigin: new URL(url).origin, mimeType: "text/html" }
        }, { state, target } as unknown as State.Event)
      navigated("EARLIER", earlier)
      navigated("LATER", later)
      yield* buffer.flush
      const ended = facts.filter((fact): fact is Extract<Adapter.Fact, { _tag: "NavigationEnded" }> =>
        fact._tag === "NavigationEnded" && fact.navigation === started.id
      )
      assert.deepStrictEqual(ended.map((fact) => fact.outcome._tag), ["Committed"])
    }))

  it.effect("does not take a pending command for an earlier commit to the same URL", () =>
    Effect.gen(function*() {
      const ids = Kit.makeIds()
      const facts: Array<Adapter.Fact> = []
      const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
      const page = { id: ids.navigable(), context: {}, ended: false } as unknown as State.PageEntry
      const session = { key: "inspector:page-1" } as unknown as State.TargetEntry["session"]
      const target = { page, session, ended: false } as State.TargetEntry
      const frame = {
        frameId: "",
        id: page.id,
        page,
        parent: undefined,
        children: new Set(),
        document: undefined,
        expected: Kit.makeExpectations(),
        navigations: new Map(),
        removed: false
      } as unknown as State.FrameEntry
      frame.frameId = State.frameKey(target, "F1")
      const state = {
        ids,
        buffer,
        frames: new Map([[frame.frameId, frame]]),
        navigables: new Map([[frame.id, frame]]),
        documents: new Map(),
        requests: new Map(),
        navigations: new Map(),
        workers: new Map(),
        errorLoaders: new Map(),
        connections: new Map(),
        errorPageFor: new Map()
      } as unknown as State.State
      const later = "http://later.example/"
      const earlier = later
      const expected = Kit.expect(state.ids, frame.expected, later)
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      const navigated = (loaderId: string, url: string) =>
        handlers.apply("Page.frameNavigated", {
          frame: { id: "F1", loaderId, url, securityOrigin: new URL(url).origin, mimeType: "text/html" }
        }, { state, target } as unknown as State.Event)
      navigated("EARLIER", earlier)
      // A later navigation's document request starts it, as `Network.requestWillBeSent` does
      Tree.startNavigation(
        state,
        frame,
        State.loaderKey(target, "LATER"),
        later,
        "crossDocument",
        false
      )
      navigated("LATER", later)
      yield* buffer.flush
      const ended = facts.filter((fact): fact is Extract<Adapter.Fact, { _tag: "NavigationEnded" }> =>
        fact._tag === "NavigationEnded" && fact.navigation === expected
      )
      assert.deepStrictEqual(ended.map((fact) => fact.outcome._tag), ["Committed"])
      const outcome = ended[0]!.outcome
      assert(outcome._tag === "Committed")
      assert.strictEqual(
        outcome.document,
        frame.document!.id,
        "the command must commit its own document, not the earlier load of the same URL"
      )
    }))

  // Stock WebKitGTK 2.54.1 commits a commanded about:blank with `Page.frameNavigated` and no
  // `Network.requestWillBeSent`: an about: URL loads as an empty document, with no resource load
  it.effect("takes the pending command for an about:blank commit, which has no request", () =>
    Effect.gen(function*() {
      const ids = Kit.makeIds()
      const facts: Array<Adapter.Fact> = []
      const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
      const page = { id: ids.navigable(), context: {}, ended: false } as unknown as State.PageEntry
      const session = { key: "inspector:page-1" } as unknown as State.TargetEntry["session"]
      const target = { page, session, ended: false } as State.TargetEntry
      const frame = {
        frameId: "",
        id: page.id,
        page,
        parent: undefined,
        children: new Set(),
        document: undefined,
        expected: Kit.makeExpectations(),
        navigations: new Map(),
        removed: false
      } as unknown as State.FrameEntry
      frame.frameId = State.frameKey(target, "F1")
      const state = {
        ids,
        buffer,
        frames: new Map([[frame.frameId, frame]]),
        navigables: new Map([[frame.id, frame]]),
        documents: new Map(),
        navigations: new Map(),
        workers: new Map(),
        errorLoaders: new Map(),
        connections: new Map(),
        errorPageFor: new Map()
      } as unknown as State.State
      const expected = Kit.expect(state.ids, frame.expected, "about:blank")
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      handlers.apply("Page.frameNavigated", {
        frame: { id: "F1", loaderId: "BLANK", url: "about:blank", securityOrigin: "", mimeType: "text/html" }
      }, { state, target } as unknown as State.Event)
      yield* buffer.flush
      const ended = facts.filter((fact): fact is Extract<Adapter.Fact, { _tag: "NavigationEnded" }> =>
        fact._tag === "NavigationEnded" && fact.navigation === expected
      )
      assert.deepStrictEqual(ended.map((fact) => fact.outcome._tag), ["Committed"])
    }))
})

describe("WebKit worker sessions after document replacement", () => {
  const workerKey = (workerId: string) =>
    WebKitWire.workerKey(WebKitWire.route(WebKitWire.targetKey("5", "t")), workerId)!

  it.effect("releases worker sessions when navigation reports no worker termination", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, WebKitWire.wire)
      const fromTarget = (message: unknown) =>
        browser.receive({
          pageProxyId: "5",
          method: "Target.dispatchMessageFromTarget",
          params: { targetId: "t", message: JSON.stringify(message) }
        })
      const navigated = (frame: Record<string, unknown>) =>
        fromTarget({
          method: "Page.frameNavigated",
          params: {
            frame: { loaderId: "L", url: "http://localhost/next", securityOrigin: "http://localhost", ...frame }
          }
        })
      yield* browser.receive({ method: "Envelope.pageProxyCreated", params: { pageProxyId: "5" } })
      yield* browser.receive({
        pageProxyId: "5",
        method: "Target.targetCreated",
        params: { targetInfo: { targetId: "t", type: "page" } }
      })
      yield* browser.delivered
      const target = client.session(WebKitWire.targetKey("5", "t"))!
      // WebKitGTK 2.54.1 can report each worker's creation and the main frame's commit, but no worker termination
      const retained: Array<number> = []
      for (let generation = 1; generation <= 3; generation++) {
        const workerId = `worker:${generation}`
        yield* fromTarget({ method: "Worker.workerCreated", params: { workerId, url: "http://localhost/worker.js" } })
        yield* browser.delivered
        assert.isDefined(client.session(workerKey(workerId)))
        // A child frame's document and a same-document navigation leave the worker running
        yield* navigated({ id: "child", parentId: "main" })
        yield* fromTarget({ method: "Page.navigatedWithinDocument", params: { frameId: "main", url: "#a" } })
        yield* browser.delivered
        assert.strictEqual(client.children(target).length, 1)
        yield* navigated({ id: "main" })
        yield* browser.delivered
        retained.push(client.children(target).length)
        assert.isUndefined(client.session(workerKey(workerId)))
        // What the ended worker sends later is dropped
        yield* fromTarget({
          method: "Worker.dispatchMessageFromWorker",
          params: {
            workerId,
            message: JSON.stringify({ method: "Console.messageAdded", params: { message: { text: "late" } } })
          }
        })
        yield* fromTarget({ method: "Worker.workerTerminated", params: { workerId } })
        yield* browser.delivered
        assert.isUndefined(client.session(workerKey(workerId)))
      }
      assert.deepStrictEqual(retained, [0, 0, 0], "ended worker sessions must not accumulate under the page target")
      // A worker the new document starts is attached as usual
      yield* fromTarget({
        method: "Worker.workerCreated",
        params: { workerId: "worker:4", url: "http://localhost/w.js" }
      })
      yield* browser.delivered
      assert.strictEqual(client.children(target).length, 1)
    }))

  const pendingWorkerSetup = Effect.fnUntraced(function*() {
    const browser = yield* makeBrowser
    const fromTarget = (message: object) =>
      browser.receive({
        pageProxyId: "5",
        method: "Target.dispatchMessageFromTarget",
        params: { targetId: "t", message: JSON.stringify(message) }
      })
    const frame = (path: string) => ({
      id: "main",
      loaderId: path,
      url: `http://localhost/${path}`,
      securityOrigin: "http://localhost",
      mimeType: "text/html"
    })
    const workerCreated = (workerId: string) =>
      fromTarget({
        method: "Worker.workerCreated",
        params: { workerId, url: `http://localhost/${workerId}.js`, name: "" }
      })

    // Every command is answered where it was sent, but for each worker's `Worker.initialized`
    const initializing = yield* Queue.unbounded<number>()
    const answer = (sent: Sent, reply: (message: object) => Effect.Effect<void>): Effect.Effect<void> => {
      const inner = () => JSON.parse(sent.params!.message as string) as Sent
      switch (sent.method) {
        case "Target.sendMessageToTarget":
          return answer(inner(), fromTarget)
        case "Worker.sendMessageToWorker":
          return answer(inner(), (message) =>
            fromTarget({
              method: "Worker.dispatchMessageFromWorker",
              params: { workerId: sent.params!.workerId, message: JSON.stringify(message) }
            }))
        case "Worker.initialized":
          return Queue.offer(initializing, sent.id).pipe(Effect.asVoid)
        case "Page.getResourceTree":
          return reply({ id: sent.id, result: { frameTree: { frame: frame("first"), resources: [] } } })
        case "Runtime.evaluate":
          return reply({ id: sent.id, result: { result: { type: "string", value: "complete" } } })
        default:
          return reply({ id: sent.id, result: {} })
      }
    }
    yield* browser.next.pipe(
      Effect.flatMap((sent) =>
        answer(
          sent,
          (message) => browser.receive("pageProxyId" in sent ? { pageProxyId: sent.pageProxyId, ...message } : message)
        )
      ),
      Effect.forever,
      Effect.forkScoped
    )

    const facts = yield* Queue.unbounded<Adapter.Fact>()
    const seen: Array<Adapter.Fact> = []
    /** The next fact of a kind, with every fact before it kept in `seen`. */
    const until = Effect.fnUntraced(function*<Tag extends Adapter.Fact["_tag"]>(tag: Tag) {
      while (true) {
        const fact = yield* Queue.take(facts)
        seen.push(fact)
        if (fact._tag === tag) return fact as Extract<Adapter.Fact, { _tag: Tag }>
      }
    })
    yield* WebKitAdapter.connect(browser.transport, {
      ownership: "attached",
      sink: (fact) => Queue.offer(facts, fact).pipe(Effect.asVoid)
    })
    yield* browser.receive({
      method: "Envelope.pageProxyCreated",
      params: { browserContextId: "default", pageProxyId: "5" }
    })
    yield* browser.receive({
      pageProxyId: "5",
      method: "Target.targetCreated",
      params: { targetInfo: { targetId: "t", type: "page" } }
    })
    yield* until("PageReady")
    return { browser, frame, fromTarget, initializing, seen, until, workerCreated }
  })

  // Captured from WebKitGTK 2.54.1: the old document's worker ends, and the new document commits, while the worker's
  // gate still waits on `Worker.initialized`, which then fails. The worker must be gone by the time a `goto` that
  // returns on the commit does
  it.effect("ends a worker whose gate is pending no later than the commit that replaces its document", () =>
    Effect.gen(function*() {
      const { browser, frame, fromTarget, initializing, seen, until, workerCreated } = yield* pendingWorkerSetup()
      yield* workerCreated("old")
      const old = yield* until("RealmAdded")
      const gate = yield* Queue.take(initializing)
      // Held while the gate is pending, and folded when the worker's end interrupts it
      yield* fromTarget({
        method: "Worker.dispatchMessageFromWorker",
        params: {
          workerId: "old",
          message: JSON.stringify({
            method: "Console.messageAdded",
            params: { message: { source: "console-api", level: "log", type: "log", text: "held", timestamp: 1 } }
          })
        }
      })
      seen.length = 0
      yield* fromTarget({ method: "Worker.workerTerminated", params: { workerId: "old" } })
      yield* fromTarget({ method: "Page.frameNavigated", params: { frame: frame("next") } })
      yield* until("DocumentCommitted")
      assert.deepStrictEqual(
        seen.flatMap((fact) => fact._tag === "RealmRemoved" ? [fact.realm] : []),
        [old.realm],
        `before the commit: ${seen.map((fact) => fact._tag).join(", ")}`
      )

      // The interrupted gate's command fails later, and the connection carries on
      yield* fromTarget({ id: gate, error: { code: -32000, message: "Missing worker for given workerId" } })
      yield* browser.delivered
      yield* workerCreated("new")
      const current = yield* until("RealmAdded")
      yield* fromTarget({ id: yield* Queue.take(initializing), result: {} })
      yield* fromTarget({ method: "Page.loadEventFired", params: { timestamp: 1 } })
      yield* until("DocumentReadiness")
      assert.notStrictEqual(current.realm, old.realm)
      assert.deepStrictEqual(
        seen.map((fact) => fact._tag).filter((tag) => tag === "RealmRemoved" || tag === "ConsoleMessage"),
        ["ConsoleMessage", "RealmRemoved"]
      )
    }))

  it.effect("keeps a terminated worker's own reason when its page closes during worker setup", () =>
    Effect.gen(function*() {
      const { browser, fromTarget, initializing, until, workerCreated } = yield* pendingWorkerSetup()
      yield* workerCreated("old")
      const worker = yield* until("RealmAdded")
      // Worker.initialized is still pending on the page target when WebKit terminates the worker.
      yield* Queue.take(initializing)
      yield* fromTarget({ method: "Worker.workerTerminated", params: { workerId: "old" } })
      yield* browser.receive({ method: "Envelope.pageProxyRemoved", params: { pageProxyId: "5" } })
      yield* browser.receive({ method: "Envelope.pageProxyDestroyed", params: { pageProxyId: "5" } })
      const ended = yield* until("RealmRemoved")
      assert.strictEqual(ended.realm, worker.realm)
      assert.strictEqual(ended.reason._tag, "RealmDestroyed")
    }))
})

describe("WebKit provisional target load transfer", () => {
  const makeCoopFixture = Effect.fnUntraced(function*(options?: {
    readonly rejectTreeFor?: string
    readonly firstProvisional?: boolean
    readonly firstTree?: Deferred.Deferred<Effect.Effect<void>>
    readonly holdTreeFor?: ReadonlySet<string>
    readonly bodies?: Readonly<Record<string, string>>
  }) {
    const browser = yield* makeBrowser
    const fromTarget = (targetId: string, message: object) =>
      browser.receive({
        pageProxyId: "5",
        method: "Target.dispatchMessageFromTarget",
        params: { targetId, message: JSON.stringify(message) }
      })
    const resumed = yield* Queue.unbounded<string>()
    const bodyReads: Array<{ readonly targetId: string; readonly requestId: string }> = []
    const heldTrees = new Map<string, Deferred.Deferred<void>>()
    for (const id of options?.holdTreeFor ?? []) heldTrees.set(id, Deferred.makeUnsafe())
    const treeStarted = new Map<string, Deferred.Deferred<void>>()
    for (const id of options?.holdTreeFor ?? []) treeStarted.set(id, Deferred.makeUnsafe())

    const answer = (
      sent: Sent,
      reply: (message: object) => Effect.Effect<void>,
      targetId?: string
    ): Effect.Effect<void, never, Scope.Scope> => {
      if (sent.method === "Target.sendMessageToTarget") {
        const inner = JSON.parse(sent.params!.message as string) as Sent
        const id = sent.params!.targetId as string
        return answer(inner, (message) => fromTarget(id, message), id)
      }
      if (sent.method === "Target.resume") {
        const id = sent.params!.targetId as string
        return reply({ id: sent.id, result: {} }).pipe(Effect.andThen(Queue.offer(resumed, id)), Effect.asVoid)
      }
      if (sent.method === "Page.getResourceTree") {
        const frame = targetId === "t1"
          ? {
            id: "0.1",
            loaderId: "0.1",
            url: "http://localhost/start",
            securityOrigin: "http://localhost",
            mimeType: "text/html"
          }
          : { id: "0.1", loaderId: "0.2", url: "", securityOrigin: "", mimeType: "text/html" }
        if (targetId === "t1" && options?.firstTree !== undefined) {
          return Deferred.succeed(
            options.firstTree,
            reply({ id: sent.id, result: { frameTree: { frame, resources: [] } } })
          )
            .pipe(Effect.asVoid)
        }
        const held = targetId === undefined ? undefined : heldTrees.get(targetId)
        if (held !== undefined) {
          return Effect.forkScoped(
            Effect.gen(function*() {
              yield* Deferred.succeed(treeStarted.get(targetId!)!, undefined)
              yield* Deferred.await(held)
              if (options?.rejectTreeFor === targetId) {
                yield* reply({ id: sent.id, error: { code: -32000, message: "Internal error" } })
              } else {
                yield* reply({ id: sent.id, result: { frameTree: { frame, resources: [] } } })
              }
            })
          ).pipe(Effect.asVoid)
        }
        return reply({ id: sent.id, result: { frameTree: { frame, resources: [] } } })
      }
      if (sent.method === "Runtime.evaluate") {
        return reply({ id: sent.id, result: { result: { type: "string", value: "complete" } } })
      }
      if (sent.method === "Network.getResponseBody") {
        const requestId = sent.params!.requestId as string
        bodyReads.push({ targetId: targetId ?? "", requestId })
        const body = options?.bodies?.[`${targetId}:${requestId}`] ?? "<title>coop</title>"
        return reply({ id: sent.id, result: { body, base64Encoded: false } })
      }
      return reply({ id: sent.id, result: {} })
    }

    yield* browser.next.pipe(
      Effect.flatMap((sent) =>
        answer(
          sent,
          (message) => browser.receive("pageProxyId" in sent ? { pageProxyId: sent.pageProxyId, ...message } : message)
        )
      ),
      Effect.forever,
      Effect.forkScoped
    )

    const facts = yield* Queue.unbounded<Adapter.Fact>()
    const seen: Array<Adapter.Fact> = []
    const until = Effect.fnUntraced(function*<Tag extends Adapter.Fact["_tag"]>(tag: Tag) {
      while (true) {
        const fact = yield* Queue.take(facts)
        seen.push(fact)
        if (fact._tag === tag) return fact as Extract<Adapter.Fact, { _tag: Tag }>
      }
    })
    const drain = Effect.gen(function*() {
      yield* browser.delivered
      for (let i = 0; i < 8; i++) yield* Effect.yieldNow
      while (true) {
        const next = yield* Queue.poll(facts)
        if (Option.isNone(next)) break
        seen.push(next.value)
      }
    })

    const adapter = yield* WebKitAdapter.connect(browser.transport, {
      ownership: "attached",
      sink: (fact) => Queue.offer(facts, fact).pipe(Effect.asVoid)
    })
    yield* browser.receive({
      method: "Envelope.pageProxyCreated",
      params: { browserContextId: "default", pageProxyId: "5" }
    })
    yield* browser.receive({
      pageProxyId: "5",
      method: "Target.targetCreated",
      params: { targetInfo: { targetId: "t1", type: "page", isProvisional: options?.firstProvisional } }
    })
    const held = options?.firstTree !== undefined || options?.holdTreeFor?.has("t1") === true
    const page = yield* until(held ? "PageAdded" : "PageReady")
    yield* drain
    seen.length = 0

    const createProvisional = Effect.fnUntraced(function*(targetId: string, waitForResume = true) {
      yield* browser.receive({
        pageProxyId: "5",
        method: "Target.targetCreated",
        params: { targetInfo: { targetId, type: "page", isProvisional: true, isPaused: true } }
      })
      if (waitForResume) {
        let id = yield* Queue.take(resumed)
        while (id !== targetId) id = yield* Queue.take(resumed)
        yield* drain
      }
    })

    const commitProvisional = (oldTargetId: string, newTargetId: string) =>
      browser.receive({
        pageProxyId: "5",
        method: "Target.didCommitProvisionalTarget",
        params: { oldTargetId, newTargetId }
      })

    const destroyTarget = (targetId: string) =>
      browser.receive({
        pageProxyId: "5",
        method: "Target.targetDestroyed",
        params: { targetId }
      })

    const requestWillBeSent = (
      targetId: string,
      opts: {
        readonly requestId: string
        readonly frameId?: string
        readonly loaderId: string
        readonly url: string
        readonly type?: string
        readonly method?: string
        readonly headers?: Record<string, string>
        readonly postData?: string
        readonly redirectResponse?: Record<string, unknown>
        readonly timestamp?: number
        readonly walltime?: number
      }
    ) =>
      fromTarget(targetId, {
        method: "Network.requestWillBeSent",
        params: {
          requestId: opts.requestId,
          frameId: opts.frameId ?? "0.1",
          loaderId: opts.loaderId,
          documentURL: opts.url,
          request: {
            url: opts.url,
            method: opts.method ?? "GET",
            headers: opts.headers ?? { Accept: "text/html" },
            ...(opts.postData === undefined ? {} : { postData: opts.postData })
          },
          timestamp: opts.timestamp ?? 1,
          walltime: opts.walltime ?? 1_700_000_000,
          initiator: { type: "other" },
          type: opts.type ?? "Document",
          ...(opts.redirectResponse === undefined ? {} : { redirectResponse: opts.redirectResponse })
        }
      })

    const responseReceived = (
      targetId: string,
      opts: {
        readonly requestId: string
        readonly loaderId: string
        readonly url: string
        readonly status?: number
        readonly headers?: Record<string, string>
      }
    ) =>
      fromTarget(targetId, {
        method: "Network.responseReceived",
        params: {
          requestId: opts.requestId,
          frameId: "0.1",
          loaderId: opts.loaderId,
          timestamp: 1.1,
          type: "Document",
          response: {
            url: opts.url,
            status: opts.status ?? 200,
            statusText: "OK",
            headers: opts.headers ?? { "Content-Type": "text/html" },
            mimeType: "text/html",
            source: "network"
          }
        }
      })

    const loadingFailed = (
      targetId: string,
      opts: { readonly requestId: string; readonly errorText?: string; readonly canceled?: boolean }
    ) =>
      fromTarget(targetId, {
        method: "Network.loadingFailed",
        params: {
          requestId: opts.requestId,
          timestamp: 1.05,
          errorText: opts.errorText ?? "Load request cancelled",
          ...(opts.canceled === undefined ? {} : { canceled: opts.canceled })
        }
      })

    const loadingFinished = (targetId: string, requestId: string, timestamp = 1.2) =>
      fromTarget(targetId, {
        method: "Network.loadingFinished",
        params: { requestId, timestamp }
      })

    const frameNavigated = (targetId: string, loaderId: string, url: string) =>
      fromTarget(targetId, {
        method: "Page.frameNavigated",
        params: {
          frame: {
            id: "0.1",
            loaderId,
            url,
            securityOrigin: URL.parse(url)?.origin ?? "",
            mimeType: "text/html"
          }
        }
      })

    return {
      adapter,
      browser,
      pageId: page.page,
      seen,
      until,
      drain,
      bodyReads,
      heldTrees,
      treeStarted,
      fromTarget,
      createProvisional,
      commitProvisional,
      destroyTarget,
      requestWillBeSent,
      responseReceived,
      loadingFailed,
      loadingFinished,
      frameNavigated
    }
  })

  for (const timing of ["before the tree reply", "with the tree reply"]) {
    it.effect(`readies an attached page that swaps processes ${timing}`, () =>
      Effect.gen(function*() {
        const firstTree = yield* Deferred.make<Effect.Effect<void>>()
        const f = yield* makeCoopFixture({ firstTree })
        const reply = yield* Deferred.await(firstTree)
        yield* f.createProvisional("t2")
        // In one read, the tree reply waits for the preceding event while the swap queues the old target's end.
        yield* f.frameNavigated("t1", "0.1", "http://localhost/start")
        if (timing === "with the tree reply") yield* reply
        yield* f.commitProvisional("t1", "t2")
        yield* f.frameNavigated("t2", "0.3", "http://localhost/coop")
        yield* f.destroyTarget("t1")
        yield* f.drain
        assert.isTrue(f.seen.some((fact) => fact._tag === "DocumentCommitted" && fact.url === "http://localhost/coop"))
        assert.deepStrictEqual(f.seen.filter((fact) => fact._tag === "PageReady").map((fact) => fact.page), [f.pageId])
      }))
  }

  it.effect("readies an attached page whose replacement target's snapshot applies only after the swap", () =>
    Effect.gen(function*() {
      const firstTree = yield* Deferred.make<Effect.Effect<void>>()
      const f = yield* makeCoopFixture({ firstTree, holdTreeFor: new Set(["t2"]) })
      yield* Deferred.await(firstTree).pipe(Effect.asVoid)
      yield* f.createProvisional("t2", false)
      yield* Deferred.await(f.treeStarted.get("t2")!)
      yield* f.commitProvisional("t1", "t2")
      yield* f.destroyTarget("t1")
      yield* f.drain
      const ready = () => f.seen.filter((fact) => fact._tag === "PageReady").map((fact) => fact.page)
      assert.deepStrictEqual(ready(), [])
      yield* Deferred.succeed(f.heldTrees.get("t2")!, undefined)
      yield* f.until("PageReady")
      assert.deepStrictEqual(ready(), [f.pageId])
    }))

  it.effect("fails a waiting navigation when the committed replacement cannot read its resource tree", () =>
    Effect.gen(function*() {
      const firstTree = yield* Deferred.make<Effect.Effect<void>>()
      const f = yield* makeCoopFixture({ firstTree, holdTreeFor: new Set(["t2"]), rejectTreeFor: "t2" })
      yield* Deferred.await(firstTree).pipe(Effect.asVoid)
      const navigation = yield* f.adapter.navigate(f.pageId, "http://localhost/next", {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      }).pipe(Effect.forkChild)
      // An already running replacement can commit while its resource tree is still outstanding.
      yield* f.browser.receive({
        pageProxyId: "5",
        method: "Target.targetCreated",
        params: { targetInfo: { targetId: "t2", type: "page", isProvisional: true } }
      })
      yield* Deferred.await(f.treeStarted.get("t2")!)
      yield* f.commitProvisional("t1", "t2")
      yield* f.destroyTarget("t1")
      yield* f.drain
      assert.isUndefined(navigation.pollUnsafe())
      yield* Deferred.succeed(f.heldTrees.get("t2")!, undefined)
      yield* f.drain
      assert.strictEqual(navigation.pollUnsafe()?._tag, "Failure")
    }))

  for (const firstProvisional of [false, true]) {
    const reported = firstProvisional ? " reported provisional" : ""
    it.effect(`fails an attached page whose first target${reported} cannot read its resource tree`, () =>
      Effect.gen(function*() {
        const f = yield* makeCoopFixture({ firstProvisional, holdTreeFor: new Set(["t1"]), rejectTreeFor: "t1" })
        yield* Deferred.await(f.treeStarted.get("t1")!)
        yield* Deferred.succeed(f.heldTrees.get("t1")!, undefined)
        const failed = yield* f.until("PageInitializationFailed")
        assert.strictEqual(failed.page, f.pageId)
        assert.isFalse(f.seen.some((fact) => fact._tag === "PageReady"))
      }))
  }

  it.effect("does not ready an attached page from a superseded first provisional target", () =>
    Effect.gen(function*() {
      const firstTree = yield* Deferred.make<Effect.Effect<void>>()
      const f = yield* makeCoopFixture({ firstTree, firstProvisional: true })
      const reply = yield* Deferred.await(firstTree)
      yield* f.createProvisional("t2")
      yield* reply
      yield* f.drain
      const ready = () => f.seen.filter((fact) => fact._tag === "PageReady").map((fact) => fact.page)
      assert.deepStrictEqual(ready(), [])
      yield* f.destroyTarget("t1")
      yield* f.commitProvisional("before-attach", "t2")
      yield* f.drain
      assert.deepStrictEqual(ready(), [f.pageId])
    }))

  it.effect("transfers a direct COOP document load to the provisional target and reads its body there", () =>
    Effect.gen(function*() {
      const coopUrl = "http://localhost/coop"
      const f = yield* makeCoopFixture({ bodies: { "t2:0.9": "<title>coop-body</title>" } })
      const navId = yield* f.adapter.navigate(f.pageId, coopUrl, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      yield* f.requestWillBeSent("t1", {
        requestId: "0.12",
        loaderId: "0.3",
        url: coopUrl,
        postData: "posted=1"
      })
      const started = yield* f.until("NavigationStarted")
      const sent = yield* f.until("RequestSent")
      assert.strictEqual(started.navigation, navId)

      yield* f.createProvisional("t2")
      yield* f.loadingFailed("t1", { requestId: "0.12", canceled: true })
      yield* f.drain
      assert.isFalse(f.seen.some((fact) => fact._tag === "RequestFailed" || fact._tag === "NavigationEnded"))

      // Provisional target replays the transferred load under process-local ids
      yield* f.requestWillBeSent("t2", {
        requestId: "0.9",
        loaderId: "0.3",
        url: coopUrl,
        headers: {}
      })
      yield* f.responseReceived("t2", {
        requestId: "0.9",
        loaderId: "0.3",
        url: coopUrl,
        headers: { "Content-Type": "text/html", "Cross-Origin-Opener-Policy": "same-origin" }
      })
      yield* f.commitProvisional("t1", "t2")
      // Old target ends before loadingFinished: must not fail the transferred request's `finished`
      yield* f.destroyTarget("t1")
      yield* f.frameNavigated("t2", "0.3", coopUrl)
      yield* f.loadingFinished("t2", "0.9")
      yield* f.until("RequestFinished")
      yield* f.drain

      const navStarts = f.seen.filter((fact) => fact._tag === "NavigationStarted")
      const reqSents = f.seen.filter((fact) => fact._tag === "RequestSent")
      const reqFails = f.seen.filter((fact) => fact._tag === "RequestFailed")
      const navEnds = f.seen.filter((fact): fact is Extract<Adapter.Fact, { _tag: "NavigationEnded" }> =>
        fact._tag === "NavigationEnded"
      )
      assert.strictEqual(navStarts.length, 1)
      assert.strictEqual(reqSents.length, 1)
      assert.strictEqual(reqFails.length, 0)
      assert.strictEqual(navEnds.length, 1)
      assert.strictEqual(navEnds[0]!.navigation, navId)
      assert(navEnds[0]!.outcome._tag === "Committed")
      assert.deepStrictEqual(navEnds[0]!.outcome.response, Option.some(sent.request.hop))

      const body = yield* f.adapter.responseBody(sent.request.hop)
      assert.strictEqual(new TextDecoder().decode(body), "<title>coop-body</title>")
      assert.deepStrictEqual(f.bodyReads, [{ targetId: "t2", requestId: "0.9" }])

      const sentBody = yield* f.adapter.requestBody(sent.request.hop)
      assert(Option.isSome(sentBody))
      assert.strictEqual(new TextDecoder().decode(sentBody.value), "posted=1")
    }))

  it.effect("transfers a document whose cancellation is held behind child frame discovery", () =>
    Effect.gen(function*() {
      const f = yield* makeCoopFixture()
      const url = "http://localhost/coop"
      yield* f.requestWillBeSent("t1", { requestId: "original", loaderId: "0.3", url })
      const started = yield* f.until("NavigationStarted")
      const sent = yield* f.until("RequestSent")

      const treeStarted = Deferred.makeUnsafe<void>()
      f.treeStarted.set("t1", treeStarted)
      f.heldTrees.set("t1", Deferred.makeUnsafe())
      yield* f.requestWillBeSent("t1", {
        requestId: "child",
        frameId: "0.2",
        loaderId: "0.4",
        url: "http://localhost/child"
      })
      yield* Deferred.await(treeStarted)
      yield* f.createProvisional("t2")
      yield* f.loadingFailed("t1", { requestId: "original", canceled: true })
      yield* f.requestWillBeSent("t2", { requestId: "replayed", loaderId: "0.3", url })
      yield* f.responseReceived("t2", { requestId: "replayed", loaderId: "0.3", url })
      yield* f.commitProvisional("t1", "t2")
      yield* f.frameNavigated("t2", "0.3", url)
      yield* f.loadingFinished("t2", "replayed")
      yield* f.until("RequestFinished")
      yield* f.drain

      assert.deepStrictEqual(
        f.seen.flatMap((fact) => fact._tag === "RequestSent" && fact.request.url === url ? [fact.request.hop] : []),
        [sent.request.hop]
      )
      assert.deepStrictEqual(
        f.seen.flatMap((fact) => fact._tag === "ResponseReceived" ? [fact.response.hop] : []),
        [sent.request.hop]
      )
      assert.isFalse(f.seen.some((fact) => fact._tag === "RequestFailed" && fact.hop === sent.request.hop))
      assert.deepStrictEqual(
        f.seen.flatMap((fact) => fact._tag === "NavigationEnded" ? [[fact.navigation, fact.outcome._tag]] : []),
        [[started.navigation, "Committed"]]
      )
    }))

  it.effect("preserves the redirect chain when a 302 redirects into a COOP process swap", () =>
    Effect.gen(function*() {
      const redirectUrl = "http://localhost/redirect"
      const coopUrl = "http://localhost/coop"
      const f = yield* makeCoopFixture({ bodies: { "t2:0.9": "<title>after-redirect</title>" } })
      const navId = yield* f.adapter.navigate(f.pageId, redirectUrl, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      yield* f.requestWillBeSent("t1", { requestId: "0.12", loaderId: "0.3", url: redirectUrl })
      yield* f.requestWillBeSent("t1", {
        requestId: "0.12",
        loaderId: "0.3",
        url: coopUrl,
        redirectResponse: {
          url: redirectUrl,
          status: 302,
          statusText: "Found",
          headers: { Location: "/coop" },
          mimeType: "text/html",
          source: "network"
        }
      })
      yield* f.createProvisional("t2")
      yield* f.loadingFailed("t1", { requestId: "0.12", canceled: true })
      yield* f.requestWillBeSent("t2", { requestId: "0.9", loaderId: "0.3", url: coopUrl })
      yield* f.responseReceived("t2", {
        requestId: "0.9",
        loaderId: "0.3",
        url: coopUrl,
        headers: { "Content-Type": "text/html", "Cross-Origin-Opener-Policy": "same-origin" }
      })
      yield* f.commitProvisional("t1", "t2")
      yield* f.destroyTarget("t1")
      yield* f.frameNavigated("t2", "0.3", coopUrl)
      yield* f.loadingFinished("t2", "0.9")
      yield* f.until("NavigationEnded")
      yield* f.until("RequestFinished")
      yield* f.drain

      const sentHops = f.seen
        .filter((fact): fact is Extract<Adapter.Fact, { _tag: "RequestSent" }> => fact._tag === "RequestSent")
        .map((fact) => ({ hop: fact.request.hop, url: fact.request.url }))
      const responses = f.seen
        .filter((fact): fact is Extract<Adapter.Fact, { _tag: "ResponseReceived" }> => fact._tag === "ResponseReceived")
        .map((fact) => ({ hop: fact.response.hop, status: fact.response.status, url: fact.response.url }))
      assert.strictEqual(sentHops.length, 2)
      assert.strictEqual(sentHops[0]!.url, redirectUrl)
      assert.strictEqual(sentHops[1]!.url, coopUrl)
      assert.strictEqual(sentHops[0]!.hop.replace(/\.0$/, ""), sentHops[1]!.hop.replace(/\.1$/, ""))
      assert.deepStrictEqual(responses, [
        { hop: sentHops[0]!.hop, status: 302, url: redirectUrl },
        { hop: sentHops[1]!.hop, status: 200, url: coopUrl }
      ])
      assert.isFalse(f.seen.some((fact) => fact._tag === "RequestFailed"))
      const navEnd = f.seen.find((fact): fact is Extract<Adapter.Fact, { _tag: "NavigationEnded" }> =>
        fact._tag === "NavigationEnded"
      )!
      assert.strictEqual(navEnd.navigation, navId)
      assert(navEnd.outcome._tag === "Committed")
      assert.deepStrictEqual(navEnd.outcome.response, Option.some(sentHops[1]!.hop))

      const redirectBodyError = yield* f.adapter.responseBody(sentHops[0]!.hop).pipe(Effect.flip)
      assert.strictEqual(redirectBodyError._tag, "AdapterError")
      assert(redirectBodyError.reason._tag === "Unsupported")
      assert.strictEqual(redirectBodyError.reason.capability, "body.redirect")

      const body = yield* f.adapter.responseBody(sentHops[1]!.hop)
      assert.strictEqual(new TextDecoder().decode(body), "<title>after-redirect</title>")
    }))

  it.effect("fails a parked load when the provisional target is destroyed before adopting it", () =>
    Effect.gen(function*() {
      const coopUrl = "http://localhost/coop"
      const f = yield* makeCoopFixture()
      const navId = yield* f.adapter.navigate(f.pageId, coopUrl, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      yield* f.requestWillBeSent("t1", { requestId: "0.12", loaderId: "0.3", url: coopUrl })
      const sent = yield* f.until("RequestSent")
      yield* f.createProvisional("t2")
      yield* f.loadingFailed("t1", { requestId: "0.12", canceled: true })
      yield* f.destroyTarget("t2")
      yield* f.until("NavigationEnded")
      yield* f.drain

      const failed = f.seen.find((fact): fact is Extract<Adapter.Fact, { _tag: "RequestFailed" }> =>
        fact._tag === "RequestFailed"
      )
      assert.isDefined(failed)
      assert.strictEqual(failed.hop, sent.request.hop)
      assert.strictEqual(failed.canceled, true)

      const navEnd = f.seen.find((fact): fact is Extract<Adapter.Fact, { _tag: "NavigationEnded" }> =>
        fact._tag === "NavigationEnded"
      )
      assert.isDefined(navEnd)
      assert.strictEqual(navEnd.navigation, navId)
      assert.strictEqual(navEnd.outcome._tag, "Failed")

      const bodyError = yield* f.adapter.responseBody(sent.request.hop).pipe(Effect.flip)
      assert(bodyError.reason._tag === "Unsupported")
      assert.strictEqual(bodyError.reason.capability, "body.failed")
    }))

  it.effect("fails the parked request and supersedes its navigation when the provisional target starts another URL", () =>
    Effect.gen(function*() {
      const coopUrl = "http://localhost/coop"
      const otherUrl = "http://localhost/other"
      const f = yield* makeCoopFixture()
      const navId = yield* f.adapter.navigate(f.pageId, coopUrl, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      yield* f.requestWillBeSent("t1", { requestId: "0.12", loaderId: "0.3", url: coopUrl })
      const firstSent = yield* f.until("RequestSent")
      yield* f.createProvisional("t2")
      yield* f.loadingFailed("t1", { requestId: "0.12", canceled: true })
      yield* f.requestWillBeSent("t2", { requestId: "0.9", loaderId: "0.3", url: otherUrl })
      yield* f.until("RequestSent")
      yield* f.drain

      const failed = f.seen.find((fact): fact is Extract<Adapter.Fact, { _tag: "RequestFailed" }> =>
        fact._tag === "RequestFailed"
      )
      assert.isDefined(failed)
      assert.strictEqual(failed.hop, firstSent.request.hop)

      const navStarts = f.seen.filter((fact): fact is Extract<Adapter.Fact, { _tag: "NavigationStarted" }> =>
        fact._tag === "NavigationStarted"
      )
      assert.strictEqual(navStarts.length, 2)
      assert.strictEqual(navStarts[1]!.url, otherUrl)

      const navEnd = f.seen.find((fact): fact is Extract<Adapter.Fact, { _tag: "NavigationEnded" }> =>
        fact._tag === "NavigationEnded" && fact.navigation === navId
      )
      assert.isDefined(navEnd)
      assert(navEnd.outcome._tag === "Superseded")
      assert.strictEqual(navEnd.outcome.by, navStarts[1]!.navigation)

      const sent = f.seen.filter((fact): fact is Extract<Adapter.Fact, { _tag: "RequestSent" }> =>
        fact._tag === "RequestSent"
      )
      assert.strictEqual(sent.length, 2)
      assert.strictEqual(sent[1]!.request.url, otherUrl)
    }))

  it.effect(
    "settles requests, navigations, and paused-request obligations when an uncommitted provisional target ends without loadingFailed",
    () =>
      Effect.gen(function*() {
        const coopUrl = "http://localhost/coop"
        const f = yield* makeCoopFixture()
        const navId = yield* f.adapter.navigate(f.pageId, coopUrl, {
          referrer: Option.none(),
          referrerPolicy: Option.none()
        })
        yield* f.requestWillBeSent("t1", { requestId: "0.12", loaderId: "0.3", url: coopUrl })
        const sent = yield* f.until("RequestSent")
        yield* f.createProvisional("t2")
        yield* f.loadingFailed("t1", { requestId: "0.12", canceled: true })
        // Provisional adopts the load, pauses a request, then is destroyed without Network.loadingFailed
        yield* f.requestWillBeSent("t2", { requestId: "0.9", loaderId: "0.3", url: coopUrl })
        yield* f.fromTarget("t2", {
          method: "Network.requestIntercepted",
          params: {
            requestId: "0.9",
            request: { url: coopUrl, method: "GET", headers: { Accept: "text/html" } }
          }
        })
        const opened = yield* f.until("ObligationOpened")
        yield* f.destroyTarget("t2")
        yield* f.until("ObligationEnded")
        yield* f.drain

        const failed = f.seen.find((fact): fact is Extract<Adapter.Fact, { _tag: "RequestFailed" }> =>
          fact._tag === "RequestFailed" && fact.hop === sent.request.hop
        )
        assert.isDefined(failed)
        const navEnd = f.seen.find((fact): fact is Extract<Adapter.Fact, { _tag: "NavigationEnded" }> =>
          fact._tag === "NavigationEnded" && fact.navigation === navId
        )
        assert.isDefined(navEnd)
        assert.strictEqual(navEnd.outcome._tag, "Failed")
        const obligationEnded = f.seen.find((fact): fact is Extract<Adapter.Fact, { _tag: "ObligationEnded" }> =>
          fact._tag === "ObligationEnded" && fact.obligation === opened.obligation
        )
        assert.isDefined(obligationEnded)
        assert.strictEqual(obligationEnded.reason, "targetGone")
      })
  )

  it.effect(
    "supersedes an adopted provisional navigation when the provisional target ends with a replacement waiting",
    () =>
      Effect.gen(function*() {
        const coopUrl = "http://localhost/coop"
        const nextUrl = "http://localhost/next"
        const f = yield* makeCoopFixture()
        const navId = yield* f.adapter.navigate(f.pageId, coopUrl, {
          referrer: Option.none(),
          referrerPolicy: Option.none()
        })
        yield* f.requestWillBeSent("t1", { requestId: "0.12", loaderId: "0.3", url: coopUrl })
        yield* f.until("RequestSent")
        yield* f.createProvisional("t2")
        yield* f.loadingFailed("t1", { requestId: "0.12", canceled: true })
        yield* f.requestWillBeSent("t2", { requestId: "0.9", loaderId: "0.3", url: coopUrl })
        yield* f.drain
        const nextNav = yield* f.adapter.navigate(f.pageId, nextUrl, {
          referrer: Option.none(),
          referrerPolicy: Option.none()
        })
        yield* f.destroyTarget("t2")
        const ended = yield* f.until("NavigationEnded")
        assert.strictEqual(ended.navigation, navId)
        assert(ended.outcome._tag === "Superseded")
        assert.strictEqual(ended.outcome.by, nextNav)
      })
  )

  it.effect("fails a parked navigation when the replay fails in the provisional target, and takes its error page for no navigation", () =>
    Effect.gen(function*() {
      const coopUrl = "http://localhost/coop"
      const f = yield* makeCoopFixture()
      const navId = yield* f.adapter.navigate(f.pageId, coopUrl, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      yield* f.requestWillBeSent("t1", { requestId: "0.12", loaderId: "0.3", url: coopUrl })
      yield* f.until("RequestSent")
      yield* f.createProvisional("t2")
      yield* f.loadingFailed("t1", { requestId: "0.12", canceled: true })
      yield* f.drain

      yield* f.requestWillBeSent("t2", { requestId: "0.9", loaderId: "0.4", url: coopUrl })
      yield* f.loadingFailed("t2", { requestId: "0.9", errorText: "Connection terminated", canceled: false })
      const ended = yield* f.until("NavigationEnded")
      yield* f.requestWillBeSent("t2", { requestId: "0.10", loaderId: "0.5", url: "about:blank" })
      yield* f.drain

      assert.strictEqual(ended.navigation, navId)
      assert.strictEqual(ended.outcome._tag, "Failed")
      assert.strictEqual(ended.evidence, "webkit:Network.loadingFailed")
      assert.isFalse(f.seen.some((fact) => fact._tag === "NavigationStarted" && fact.navigation !== navId))
    }))

  it.effect("fails a parked navigation when an earlier load's error page arrives in the provisional target", () =>
    Effect.gen(function*() {
      const coopUrl = "http://localhost/coop"
      const f = yield* makeCoopFixture()
      yield* f.requestWillBeSent("t1", { requestId: "0.10", loaderId: "0.3", url: "http://localhost/cut" })
      yield* f.fromTarget("t1", {
        method: "Page.frameNavigated",
        params: {
          frame: {
            id: "0.1",
            loaderId: "0.3",
            url: "http://localhost/cut",
            securityOrigin: "http://localhost",
            mimeType: "text/html"
          }
        }
      })
      yield* f.drain

      const navId = yield* f.adapter.navigate(f.pageId, coopUrl, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      yield* f.requestWillBeSent("t1", { requestId: "0.12", loaderId: "0.4", url: coopUrl })
      yield* f.createProvisional("t2")
      yield* f.loadingFailed("t1", { requestId: "0.12", canceled: true })
      yield* f.loadingFailed("t1", { requestId: "0.10", errorText: "Connection terminated", canceled: false })
      // The committed load's error page: no replay of the parked request, and no navigation of its own
      yield* f.requestWillBeSent("t2", { requestId: "0.9", loaderId: "0.5", url: "about:blank" })
      yield* f.drain

      const failed = f.seen.filter((fact) => fact._tag === "RequestFailed")
      const sent = f.seen.filter((fact) => fact._tag === "RequestSent")
      assert.sameMembers(failed.map((fact) => fact.hop), sent.map((fact) => fact.request.hop))
      assert.lengthOf(failed, 2)
      const ended = f.seen.find((fact): fact is Extract<Adapter.Fact, { _tag: "NavigationEnded" }> =>
        fact._tag === "NavigationEnded" && fact.navigation === navId
      )
      assert.strictEqual(ended?.outcome._tag, "Failed")
      assert.strictEqual(ended?.evidence, "webkit:Network.requestWillBeSent")
    }))

  it.effect("lets a waiting replacement goto take precedence over parking on a provisional target", () =>
    Effect.gen(function*() {
      const firstUrl = "http://localhost/first"
      const secondUrl = "http://localhost/second"
      const f = yield* makeCoopFixture()
      const firstNav = yield* f.adapter.navigate(f.pageId, firstUrl, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      yield* f.requestWillBeSent("t1", { requestId: "0.12", loaderId: "0.3", url: firstUrl })
      const firstSent = yield* f.until("RequestSent")
      yield* f.createProvisional("t2")
      const secondNav = yield* f.adapter.navigate(f.pageId, secondUrl, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      yield* f.loadingFailed("t1", { requestId: "0.12", canceled: true })
      yield* f.drain

      const failed = f.seen.find((fact): fact is Extract<Adapter.Fact, { _tag: "RequestFailed" }> =>
        fact._tag === "RequestFailed" && fact.hop === firstSent.request.hop
      )
      assert.isDefined(failed)
      const navEnd = f.seen.find((fact): fact is Extract<Adapter.Fact, { _tag: "NavigationEnded" }> =>
        fact._tag === "NavigationEnded" && fact.navigation === firstNav
      )
      assert.isDefined(navEnd)
      assert(navEnd.outcome._tag === "Superseded")
      assert.strictEqual(navEnd.outcome.by, secondNav)

      // The replacement navigation still starts normally on the provisional target
      yield* f.requestWillBeSent("t2", { requestId: "0.9", loaderId: "0.4", url: secondUrl })
      yield* f.drain
      assert.isTrue(
        f.seen.some((fact) => fact._tag === "NavigationStarted" && fact.navigation === secondNav)
      )
    }))

  it.effect("does not park subresource, non-canceled, 204, or attachment failures while a provisional target exists", () =>
    Effect.gen(function*() {
      const f = yield* makeCoopFixture()
      yield* f.createProvisional("t2")

      // Subresource canceled failure
      yield* f.requestWillBeSent("t1", {
        requestId: "0.10",
        loaderId: "0.1",
        url: "http://localhost/app.js",
        type: "Script"
      })
      const scriptSent = yield* f.until("RequestSent")
      yield* f.loadingFailed("t1", { requestId: "0.10", canceled: true })
      const scriptFailed = yield* f.until("RequestFailed")
      assert.strictEqual(scriptFailed.hop, scriptSent.request.hop)

      // Non-canceled main-frame document failure
      yield* f.requestWillBeSent("t1", { requestId: "0.11", loaderId: "0.2", url: "http://localhost/neterr" })
      const errNav = yield* f.until("NavigationStarted")
      yield* f.loadingFailed("t1", { requestId: "0.11", errorText: "Connection refused", canceled: false })
      const errEnd = yield* f.until("NavigationEnded")
      assert.strictEqual(errEnd.navigation, errNav.navigation)
      assert.strictEqual(errEnd.outcome._tag, "Failed")

      // 204 No Content response followed by canceled loadingFailed
      yield* f.requestWillBeSent("t1", { requestId: "0.12", loaderId: "0.3", url: "http://localhost/204" })
      const noContentNav = yield* f.until("NavigationStarted")
      yield* f.responseReceived("t1", { requestId: "0.12", loaderId: "0.3", url: "http://localhost/204", status: 204 })
      yield* f.loadingFailed("t1", { requestId: "0.12", canceled: true })
      const noContentEnd = yield* f.until("NavigationEnded")
      assert.strictEqual(noContentEnd.navigation, noContentNav.navigation)
      assert.strictEqual(noContentEnd.outcome._tag, "NoContent")

      // Attachment response followed by canceled loadingFailed
      yield* f.requestWillBeSent("t1", { requestId: "0.13", loaderId: "0.4", url: "http://localhost/dl" })
      const dlNav = yield* f.until("NavigationStarted")
      yield* f.responseReceived("t1", {
        requestId: "0.13",
        loaderId: "0.4",
        url: "http://localhost/dl",
        status: 200,
        headers: { "Content-Disposition": "attachment; filename=x.bin" }
      })
      yield* f.loadingFailed("t1", { requestId: "0.13", canceled: true })
      const dlEnd = yield* f.until("NavigationEnded")
      assert.strictEqual(dlEnd.navigation, dlNav.navigation)
      assert.strictEqual(dlEnd.outcome._tag, "Download")
    }))

  it.effect("keeps a stale provisional target's installTree from overwriting the main frame or committing about:blank", () =>
    Effect.gen(function*() {
      const f = yield* makeCoopFixture({ holdTreeFor: new Set(["p1"]) })
      yield* f.createProvisional("p1", false)
      yield* Deferred.await(f.treeStarted.get("p1")!)
      // A newer provisional target supersedes p1 before p1's getResourceTree completes
      yield* f.createProvisional("p2", true)
      yield* Deferred.succeed(f.heldTrees.get("p1")!, undefined)
      yield* f.drain

      assert.isFalse(
        f.seen.some((fact) => fact._tag === "DocumentCommitted"),
        "stale provisional target must not commit its empty about:blank document"
      )
      // Destroying p1 must not break t1's main frame mapping
      yield* f.destroyTarget("p1")
      yield* f.requestWillBeSent("t1", { requestId: "0.20", loaderId: "0.5", url: "http://localhost/after" })
      yield* f.frameNavigated("t1", "0.5", "http://localhost/after")
      const committed = yield* f.until("DocumentCommitted")
      assert.strictEqual(committed.url, "http://localhost/after")
    }))

  it.effect("re-anchors requestTiming to the provisional target's monotonic clock on transfer", () =>
    Effect.gen(function*() {
      const ids = Kit.makeIds()
      const facts: Array<Adapter.Fact> = []
      const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
      const context = {
        id: ids.userContext(),
        browserContextId: "default",
        isDefault: true,
        removing: false,
        requestTiming: new Map(),
        requestSizes: new Map()
      } as State.ContextEntry
      const oldSession = { key: "[\"5\",\"t1\"]" } as unknown as State.TargetEntry["session"]
      const newSession = { key: "[\"5\",\"t2\"]" } as unknown as State.TargetEntry["session"]
      const page = {
        id: ids.navigable(),
        context,
        retaining: new Set(),
        ready: Deferred.makeUnsafe(),
        ended: false
      } as unknown as State.PageEntry
      const frame = {
        frameId: "",
        id: page.id,
        page,
        parent: undefined,
        children: new Set(),
        document: undefined,
        expected: Kit.makeExpectations(),
        navigations: new Map(),
        removed: false
      } as unknown as State.FrameEntry
      const oldTarget = {
        targetId: "t1",
        session: oldSession,
        page,
        provisional: false,
        mainFrameId: undefined,
        intercepts: new Map(),
        lastConsole: undefined,
        ended: false
      } as unknown as State.TargetEntry
      const provisional = {
        targetId: "t2",
        session: newSession,
        page,
        provisional: true,
        mainFrameId: undefined,
        intercepts: new Map(),
        lastConsole: undefined,
        ended: false
      } as unknown as State.TargetEntry
      oldTarget.mainFrameId = State.frameKey(oldTarget, "0.1")
      provisional.mainFrameId = State.frameKey(provisional, "0.1")
      frame.frameId = oldTarget.mainFrameId
      Object.assign(page, { main: frame, target: oldTarget, provisional })
      const requests = new Map<string, State.RequestEntry>()
      const hops = new Map<string, State.RequestEntry>()
      const state = {
        ids,
        buffer,
        registry: { bodyLimit: () => Option.none() },
        frames: new Map([
          [oldTarget.mainFrameId, frame],
          [provisional.mainFrameId, frame]
        ]),
        navigables: new Map([[frame.id, frame]]),
        documents: new Map(),
        navigations: new Map(),
        requests,
        hops,
        retire: () => {},
        workers: new Map(),
        targets: new Map([
          [oldSession, oldTarget],
          [newSession, provisional]
        ]),
        pausedRequests: new Map(),
        obligations: new Map(),
        realms: new Map(),
        webSocketUrls: new Map(),
        errorLoaders: new Map(),
        connections: new Map(),
        errorPageFor: new Map()
      } as unknown as State.State

      const handlers = Network.register(Kit.handlers<State.Event>())
      const url = "http://localhost/coop"
      // Old web process clock is at timestamp 100.0
      handlers.apply("Network.requestWillBeSent", {
        requestId: "0.12",
        frameId: "0.1",
        loaderId: "0.3",
        documentURL: url,
        request: { url, method: "GET", headers: {} },
        timestamp: 100.0,
        walltime: 1_700_000_000.0,
        initiator: { type: "other" },
        type: "Document"
      }, { state, session: oldSession, target: oldTarget } as unknown as State.Event)
      assert.strictEqual(context.requestTiming!.size, 1)
      assert.strictEqual(context.requestSizes!.size, 1)

      handlers.apply("Network.loadingFailed", {
        requestId: "0.12",
        timestamp: 100.05,
        errorText: "Load request cancelled",
        canceled: true
      }, { state, session: oldSession, target: oldTarget } as unknown as State.Event)
      assert.strictEqual(context.requestTiming!.size, 0)
      assert.strictEqual(context.requestSizes!.size, 0)

      // New web process clock starts near 0 (timestamp 0.5, walltime 1_700_000_000.2)
      handlers.apply("Network.requestWillBeSent", {
        requestId: "0.9",
        frameId: "0.1",
        loaderId: "0.3",
        documentURL: url,
        request: { url, method: "GET", headers: {} },
        timestamp: 0.5,
        walltime: 1_700_000_000.2,
        initiator: { type: "other" },
        type: "Document"
      }, { state, session: newSession, target: provisional } as unknown as State.Event)
      assert.strictEqual(context.requestTiming!.size, 1)
      assert.strictEqual(context.requestSizes!.size, 1)

      handlers.apply("Network.responseReceived", {
        requestId: "0.9",
        frameId: "0.1",
        loaderId: "0.3",
        timestamp: 0.52,
        type: "Document",
        response: {
          url,
          status: 200,
          statusText: "OK",
          headers: { "Content-Type": "text/html" },
          mimeType: "text/html",
          source: "network",
          timing: { fetchStart: 0.45, requestStart: 10, responseStart: 25 }
        }
      }, { state, session: newSession, target: provisional } as unknown as State.Event)
      handlers.apply("Network.loadingFinished", {
        requestId: "0.9",
        timestamp: 0.55
      }, { state, session: newSession, target: provisional } as unknown as State.Event)
      yield* buffer.flush

      const timings = facts.filter((fact): fact is Extract<Adapter.Fact, { _tag: "HopTiming" }> =>
        fact._tag === "HopTiming"
      )
      assert.strictEqual(timings.length, 2)
      const finished = timings[1]!.timing
      assert(Option.isSome(finished.startTime))
      assert.strictEqual(Math.round(finished.startTime.value), Math.round((1_700_000_000.2 + 0.45 - 0.5) * 1000))
      assert(Option.isSome(finished.responseEnd))
      assert.strictEqual(Math.round(finished.responseEnd.value), 100)
    }))

  it.effect("silently cleans up a parked transferred load when the page closes", () =>
    Effect.gen(function*() {
      const ids = Kit.makeIds()
      const facts: Array<Adapter.Fact> = []
      const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
      const context = {
        id: ids.userContext(),
        browserContextId: "default",
        isDefault: true,
        removing: false
      } as State.ContextEntry
      const oldSession = { key: "[\"5\",\"t1\"]" } as unknown as State.TargetEntry["session"]
      const newSession = { key: "[\"5\",\"t2\"]" } as unknown as State.TargetEntry["session"]
      const page = {
        id: ids.navigable(),
        pageProxyId: "5",
        context,
        retaining: new Set(),
        ready: Deferred.makeUnsafe(),
        ended: false
      } as unknown as State.PageEntry
      const frame = {
        frameId: "",
        id: page.id,
        page,
        parent: undefined,
        children: new Set(),
        document: undefined,
        expected: Kit.makeExpectations(),
        navigations: new Map(),
        removed: false
      } as unknown as State.FrameEntry
      const oldTarget = {
        targetId: "t1",
        session: oldSession,
        page,
        provisional: false,
        mainFrameId: State.frameKey({ session: oldSession } as State.TargetEntry, "0.1"),
        intercepts: new Map(),
        lastConsole: undefined,
        ended: false
      } as unknown as State.TargetEntry
      const provisional = {
        targetId: "t2",
        session: newSession,
        page,
        provisional: true,
        mainFrameId: State.frameKey({ session: newSession } as State.TargetEntry, "0.1"),
        intercepts: new Map(),
        lastConsole: undefined,
        ended: false
      } as unknown as State.TargetEntry
      frame.frameId = oldTarget.mainFrameId!
      Object.assign(page, { main: frame, target: oldTarget, provisional })
      const state = {
        ids,
        buffer,
        pages: new Map([[page.id, page]]),
        endedPages: new Map(),
        pagesByProxy: new Map([["5", page]]),
        frames: new Map([
          [oldTarget.mainFrameId!, frame],
          [provisional.mainFrameId!, frame]
        ]),
        navigables: new Map([[frame.id, frame]]),
        documents: new Map(),
        navigations: new Map(),
        requests: new Map(),
        hops: new Map(),
        retire: () => {},
        workers: new Map(),
        targets: new Map([
          [oldSession, oldTarget],
          [newSession, provisional]
        ]),
        pausedRequests: new Map(),
        obligations: new Map(),
        realms: new Map(),
        webSocketUrls: new Map(),
        errorLoaders: new Map(),
        connections: new Map(),
        errorPageFor: new Map()
      } as unknown as State.State

      const handlers = Network.register(Kit.handlers<State.Event>())
      const url = "http://localhost/coop"
      handlers.apply("Network.requestWillBeSent", {
        requestId: "0.12",
        frameId: "0.1",
        loaderId: "0.3",
        documentURL: url,
        request: { url, method: "GET", headers: {} },
        timestamp: 1,
        walltime: 1_700_000_000,
        initiator: { type: "other" },
        type: "Document"
      }, { state, session: oldSession, target: oldTarget } as unknown as State.Event)
      handlers.apply("Network.loadingFailed", {
        requestId: "0.12",
        timestamp: 1.05,
        errorText: "Load request cancelled",
        canceled: true
      }, { state, session: oldSession, target: oldTarget } as unknown as State.Event)
      const parked = provisional.transferred!
      assert.isDefined(parked)
      yield* buffer.flush
      facts.length = 0

      Tree.endPage(state, page, new L1Target.PageClosed({ by: "script" }), "test")
      Targets.endedEvent(
        { state, handlers: Kit.handlers(), session: newSession, page, target: provisional, worker: undefined },
        new Protocol.SessionEnded({ why: "targetDestroyed" })
      )
      yield* buffer.flush

      assert.isUndefined(provisional.transferred)
      assert.isTrue(Deferred.isDoneUnsafe(parked.request.finished))
      assert.isTrue(parked.navigation.ended)
      assert.strictEqual(state.navigations.size, 0)
      assert.isFalse(facts.some((fact) => fact._tag === "RequestFailed" || fact._tag === "NavigationEnded"))
    }))
})

/**
 * A page on a fake stock WebKit, through the public layer. The commands that ask whether an error page follows a
 * failed load are held until the test answers them.
 */
const makeFailingPage = Effect.fnUntraced(function*() {
  const browser = yield* makeBrowser
  const fromTarget = (message: object, targetId = "t1") =>
    browser.receive({
      pageProxyId: "5",
      method: "Target.dispatchMessageFromTarget",
      params: { targetId, message: JSON.stringify(message) }
    })
  const context = (id: number, frameId: string) =>
    fromTarget({
      method: "Runtime.executionContextCreated",
      params: { context: { id, type: "normal", name: "", frameId } }
    })
  const probes: Array<Effect.Effect<void>> = []
  /** The context each evaluation ran in. */
  const evaluated: Array<number> = []
  const frame = (id: string, url: string, loaderId: string) => ({
    id,
    loaderId,
    url,
    securityOrigin: "http://site",
    mimeType: "text/html"
  })
  let current = 1
  const answer = (sent: Sent, reply: (message: object) => Effect.Effect<void>): Effect.Effect<void> => {
    switch (sent.method) {
      case "Page.getResourceTree":
        return reply({
          id: sent.id,
          result: {
            frameTree: {
              frame: frame("0.1", "http://site/", "0.1"),
              childFrames: [{
                frame: { ...frame("0.2", "http://site/child", "0.2"), parentId: "0.1" },
                resources: []
              }],
              resources: []
            }
          }
        })
      case "Runtime.enable":
        return reply({ id: sent.id, result: {} }).pipe(Effect.andThen(context(1, "0.1")))
      case "Runtime.evaluate": {
        const expression = sent.params!.expression as string
        if (expression === "0") {
          probes.push(reply({ id: sent.id, result: { result: { type: "number", value: 0 } } }))
          return Effect.void
        }
        if (expression.includes("document.readyState")) {
          return reply({ id: sent.id, result: { result: { type: "string", value: "complete" } } })
        }
        if (expression.startsWith("location.href")) {
          return reply({ id: sent.id, result: { result: { type: "number", value: 0 } } })
        }
        return reply({
          id: sent.id,
          result: { result: { type: "object", objectId: `helper:${sent.params!.contextId ?? current}` } }
        })
      }
      case "Runtime.callFunctionOn": {
        evaluated.push(Number((sent.params!.objectId as string).split(":")[1]))
        return reply({
          id: sent.id,
          result: {
            result: {
              type: "string",
              value: JSON.stringify({ batch: 0, value: { type: "string", value: "ran" } })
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
    Effect.flatMap((sent) =>
      sent.method === "Target.sendMessageToTarget"
        ? answer(
          JSON.parse(sent.params!.message as string) as Sent,
          (message) => fromTarget(message, sent.params!.targetId as string)
        )
        : browser.receive(
          "pageProxyId" in sent ? { pageProxyId: sent.pageProxyId, id: sent.id, result: {} } : {
            id: sent.id,
            result: {}
          }
        )
    ),
    Effect.forever,
    Effect.forkScoped
  )

  const model = yield* Model.make()
  const facts: Array<Adapter.Fact> = []
  const connection = yield* WebKitAdapter.connect(browser.transport, {
    ownership: "attached",
    sink: (fact) => Effect.sync(() => void facts.push(fact)).pipe(Effect.andThen(model.sink(fact)))
  })
  yield* browser.receive({
    method: "Envelope.pageProxyCreated",
    params: { browserContextId: "default", pageProxyId: "5" }
  })
  yield* browser.receive({
    pageProxyId: "5",
    method: "Target.targetCreated",
    params: { targetInfo: { targetId: "t1", type: "page" } }
  })
  const api = yield* Browser.make(yield* model.attach(connection))
  const userContext = yield* api.defaultContext.control
  const settle = BrowserClock.live.sleep(50)
  yield* settle
  const [page] = yield* userContext.pages

  const request = (requestId: string, loaderId: string, url: string, frameId = "0.1") =>
    fromTarget({
      method: "Network.requestWillBeSent",
      params: {
        requestId,
        frameId,
        loaderId,
        documentURL: url,
        request: { url, method: "GET", headers: {} },
        timestamp: 1,
        walltime: 1,
        initiator: { type: "other" },
        type: "Document"
      }
    })
  const failed = (requestId: string, canceled = false) =>
    fromTarget({
      method: "Network.loadingFailed",
      params: { requestId, timestamp: 2, errorText: "The URL can't be shown", canceled }
    })
  const committed = (loaderId: string, url: string, contextId: number) =>
    fromTarget({ method: "Page.frameNavigated", params: { frame: frame("0.1", url, loaderId) } }).pipe(
      Effect.andThen(Effect.sync(() => void (current = contextId))),
      Effect.andThen(context(contextId, "0.1"))
    )
  const evaluate = page!.evaluateInMainWorld(() => "ran").pipe(
    Deadline.within("5 seconds"),
    Effect.exit,
    Effect.forkScoped
  )
  /** Answers the commands held, and those they lead to. */
  const answerProbes = Effect.gen(function*() {
    yield* settle
    while (probes.length > 0) {
      yield* probes.shift()!
      yield* settle
    }
  })
  return {
    page: page!,
    probes,
    evaluated,
    facts,
    settle,
    answerProbes,
    request,
    failed,
    committed,
    evaluate,
    fromTarget,
    browser
  }
})

const assertRan = Effect.fnUntraced(function*(
  evaluation: Fiber.Fiber<Exit.Exit<unknown, unknown>>,
  evaluated: ReadonlyArray<number>,
  contextId: number
) {
  const exit = yield* Fiber.join(evaluation)
  assert.deepStrictEqual(exit, Exit.succeed("ran"))
  assert.deepStrictEqual(evaluated, [contextId])
})

describe("WebKit's error page after a failed load", () => {
  /** A link's navigation whose load fails, up to the failure. */
  const failing = Effect.gen(function*() {
    const h = yield* makeFailingPage()
    yield* h.request("0.23", "0.4", "nosuchscheme:x")
    yield* h.settle
    const evaluation = yield* h.evaluate
    yield* h.settle
    assert.deepStrictEqual(h.evaluated, [], "the evaluation ran during the navigation")
    yield* h.failed("0.23")
    return { ...h, evaluation }
  })

  it.live("runs an evaluation waiting on the navigation in the error page", () =>
    Effect.gen(function*() {
      const h = yield* failing
      // The order stock WebKit reports: the error page's request, the answers, and then its commit
      yield* h.request("0.25", "0.5", "about:blank")
      yield* h.answerProbes
      assert.deepStrictEqual(h.evaluated, [], "the evaluation was sent before the error page committed")
      yield* h.committed("0.5", "about:blank", 2)
      yield* assertRan(h.evaluation, h.evaluated, 2)
    }).pipe(Effect.scoped))

  it.live("keeps waiting from the failure until the error page's request", () =>
    Effect.gen(function*() {
      const h = yield* failing
      yield* h.settle
      assert.deepStrictEqual(h.evaluated, [], "the evaluation was sent before the error page's request")
      yield* h.request("0.25", "0.5", "about:blank")
      yield* h.committed("0.5", "about:blank", 2)
      yield* assertRan(h.evaluation, h.evaluated, 2)
    }).pipe(Effect.scoped))

  it.live("runs in the document it has once no error page follows", () =>
    Effect.gen(function*() {
      const h = yield* failing
      yield* h.settle
      assert.deepStrictEqual(h.evaluated, [], "the evaluation didn't wait for WebKit's answers")
      yield* h.answerProbes
      yield* assertRan(h.evaluation, h.evaluated, 1)
      // A later about:blank isn't taken for the error page
      yield* h.request("0.26", "0.6", "about:blank")
      yield* h.committed("0.6", "about:blank", 3)
      yield* h.settle
      const commit = h.facts.findLast((fact) => fact._tag === "DocumentCommitted")
      assert(commit?._tag === "DocumentCommitted")
      assert.strictEqual(commit.createdBy._tag, "Navigation")
    }).pipe(Effect.scoped))

  it.live("releases both waits when a committed load and its replacement fail together", () =>
    Effect.gen(function*() {
      const h = yield* makeFailingPage()
      yield* h.request("0.21", "0.4", "http://site/cut")
      yield* h.committed("0.4", "http://site/cut", 2)
      yield* h.request("0.22", "0.5", "http://site/next")
      // The server drops both connections before WebKit answers either question.
      yield* h.failed("0.21")
      yield* h.failed("0.22")
      yield* h.request("0.23", "0.6", "about:blank")
      yield* h.committed("0.6", "about:blank", 3)
      yield* h.answerProbes
      yield* h.request("0.24", "0.7", "http://other/")
      yield* h.committed("0.7", "http://other/", 4)
      yield* h.settle
      const value = yield* h.page.evaluateInMainWorld(() => "ran").pipe(Deadline.within("1 second"))
      assert.strictEqual(value, "ran")
      assert.deepStrictEqual(h.evaluated, [4])
    }).pipe(Effect.scoped))

  it.live("completes a commanded about:blank before the answers to a failure with no error page", () =>
    Effect.gen(function*() {
      const h = yield* makeFailingPage()
      const failed = yield* h.page.goto("https://site/").pipe(Effect.exit, Effect.forkScoped)
      yield* h.settle
      yield* h.request("0.21", "0.4", "https://site/")
      yield* h.failed("0.21")
      assert(Exit.isFailure(yield* Fiber.join(failed)))
      const blank = yield* h.page.goto("about:blank", { waitUntil: "commit" }).pipe(
        Deadline.within("1 second"),
        Effect.forkScoped
      )
      yield* h.settle
      // A commanded about:blank commits without Network.requestWillBeSent.
      yield* h.committed("0.5", "about:blank", 2)
      yield* h.answerProbes
      assert.strictEqual((yield* Fiber.join(blank))._tag, "Committed")
      const commit = h.facts.findLast((fact) => fact._tag === "DocumentCommitted")
      assert(commit?._tag === "DocumentCommitted")
      assert.strictEqual(commit.createdBy._tag, "Navigation")
    }).pipe(Effect.scoped))

  it.live("keeps a goto to another URL when a script's about:blank commits while checking for an error page", () =>
    Effect.gen(function*() {
      const h = yield* makeFailingPage()
      yield* h.request("0.21", "0.4", "https://site/")
      yield* h.failed("0.21")
      yield* h.settle
      // The old document sets location.href to about:blank. A goto is sent before that commit arrives.
      const url = "http://site/next"
      const next = yield* h.page.goto(url, { waitUntil: "commit" }).pipe(
        Deadline.within("1 second"),
        Effect.forkScoped
      )
      yield* h.settle
      yield* h.committed("0.5", "about:blank", 2)
      yield* h.answerProbes
      yield* h.request("0.22", "0.6", url)
      yield* h.committed("0.6", url, 3)
      const outcome = yield* Fiber.join(next)
      assert.strictEqual(outcome._tag, "Committed")
      assert.strictEqual(outcome.url, url)
    }).pipe(Effect.scoped))

  it.live("keeps a goto when a script's about:blank commits before its request, with no load failed", () =>
    Effect.gen(function*() {
      const h = yield* makeFailingPage()
      const url = "http://site/next"
      const next = yield* h.page.goto(url, { waitUntil: "commit" }).pipe(
        Deadline.within("1 second"),
        Effect.forkScoped
      )
      yield* h.settle
      yield* h.committed("0.5", "about:blank", 2)
      yield* h.request("0.22", "0.6", url)
      yield* h.committed("0.6", url, 3)
      const outcome = yield* Fiber.join(next)
      assert.strictEqual(outcome._tag, "Committed")
      assert.strictEqual(outcome.url, url)
    }).pipe(Effect.scoped))

  it.live("stops waiting when the error page's load fails", () =>
    Effect.gen(function*() {
      const h = yield* failing
      yield* h.request("0.25", "0.5", "about:blank")
      yield* h.answerProbes
      assert.deepStrictEqual(h.evaluated, [])
      yield* h.failed("0.25", true)
      yield* assertRan(h.evaluation, h.evaluated, 1)
    }).pipe(Effect.scoped))

  it.live("waits for a navigation started meanwhile instead", () =>
    Effect.gen(function*() {
      const h = yield* failing
      yield* h.request("0.27", "0.7", "http://site/next")
      yield* h.answerProbes
      assert.deepStrictEqual(h.evaluated, [], "the evaluation didn't wait for the new navigation")
      yield* h.committed("0.7", "http://site/next", 3)
      yield* assertRan(h.evaluation, h.evaluated, 3)
    }).pipe(Effect.scoped))

  it.live("fails a waiting evaluation when the page closes while WebKit is asked", () =>
    Effect.gen(function*() {
      const h = yield* failing
      yield* h.settle
      yield* h.browser.receive({ method: "Envelope.pageProxyDestroyed", params: { pageProxyId: "5" } })
      const exit = yield* Fiber.join(h.evaluation)
      assert(Exit.isFailure(exit))
      assert.include(String(exit.cause), "TargetGone")
      yield* h.answerProbes
      assert.deepStrictEqual(h.evaluated, [])
    }).pipe(Effect.scoped))

  it.live("waits for no error page after a canceled load", () =>
    Effect.gen(function*() {
      const h = yield* makeFailingPage()
      yield* h.request("0.23", "0.4", "http://site/slow")
      yield* h.settle
      yield* h.failed("0.23", true)
      yield* h.settle
      const evaluation = yield* h.evaluate
      yield* assertRan(evaluation, h.evaluated, 1)
      assert.strictEqual(h.probes.length, 0)
    }).pipe(Effect.scoped))

  it.live("waits for no error page after a child frame's load fails", () =>
    Effect.gen(function*() {
      const h = yield* makeFailingPage()
      yield* h.request("0.28", "0.8", "nosuchscheme:x", "0.2")
      yield* h.settle
      yield* h.failed("0.28")
      yield* h.settle
      assert.strictEqual(h.probes.length, 0)
      // Its next about:blank is a navigation of its own
      yield* h.request("0.29", "0.9", "about:blank", "0.2")
      yield* h.fromTarget({
        method: "Page.frameNavigated",
        params: {
          frame: {
            id: "0.2",
            parentId: "0.1",
            loaderId: "0.9",
            url: "about:blank",
            securityOrigin: "http://site",
            mimeType: "text/html"
          }
        }
      })
      yield* h.settle
      const commit = h.facts.findLast((fact) => fact._tag === "DocumentCommitted")
      assert(commit?._tag === "DocumentCommitted")
      assert.strictEqual(commit.createdBy._tag, "Navigation")
    }).pipe(Effect.scoped))

  it.live("waits for the error page of a load that failed after it committed", () =>
    Effect.gen(function*() {
      const h = yield* makeFailingPage()
      yield* h.request("0.21", "0.4", "http://site/cut")
      yield* h.committed("0.4", "http://site/cut", 2)
      yield* h.settle
      yield* h.failed("0.21")
      yield* h.settle
      const evaluation = yield* h.evaluate
      yield* h.settle
      assert.deepStrictEqual(h.evaluated, [], "the evaluation was sent before the error page")
      yield* h.request("0.26", "0.5", "about:blank")
      yield* h.answerProbes
      yield* h.committed("0.5", "about:blank", 3)
      yield* assertRan(evaluation, h.evaluated, 3)
    }).pipe(Effect.scoped))

  it.live("keeps waiting for the error page of a load refused before any request", () =>
    Effect.gen(function*() {
      const h = yield* makeFailingPage()
      const goto = yield* h.page.goto("http://site:1/").pipe(Effect.exit, Effect.forkScoped)
      yield* h.settle
      yield* h.request("0.25", "0.5", "about:blank")
      const exit = yield* Fiber.join(goto)
      assert(Exit.isFailure(exit))
      assert.include(String(exit.cause), "showed its error page instead")
      const evaluation = yield* h.evaluate
      yield* h.settle
      assert.deepStrictEqual(h.evaluated, [], "the evaluation was sent before the error page committed")
      yield* h.committed("0.5", "about:blank", 2)
      yield* assertRan(evaluation, h.evaluated, 2)
    }).pipe(Effect.scoped))
})

describe("WebKit setup of a tab opened after attaching", () => {
  it.live("reports why a tab failed to initialize, rather than that it hasn't answered", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      // The connection's own handshake is answered, and nothing sent to the tab is
      yield* Effect.gen(function*() {
        while (true) {
          const command = yield* browser.next
          if (command.method.startsWith("Envelope.")) yield* browser.receive({ id: command.id, result: {} })
        }
      }).pipe(Effect.forkScoped)
      const model = yield* Model.make()
      const connection = yield* WebKitAdapter.connect(browser.transport, { ownership: "attached", sink: model.sink })
      const api = yield* Browser.make(yield* model.attach(connection))
      yield* browser.receive({
        method: "Envelope.pageProxyCreated",
        params: { browserContextId: "default", pageProxyId: "5" }
      })
      yield* browser.receive({
        pageProxyId: "5",
        method: "Target.targetCreated",
        params: { targetInfo: { targetId: "t", type: "page" } }
      })
      yield* Effect.sleep("100 millis")
      const page = yield* (yield* api.defaultContext.pages)[0]!.control
      const call = page.evaluateInMainWorld(() => 1).pipe(Deadline.within("500 millis"), Effect.flip)
      assert.match(String(yield* call), /hasn't answered since Strider attached/)

      for (let index = 0; index <= 10_000; index++) {
        yield* browser.receive({
          pageProxyId: "5",
          method: "Target.dispatchMessageFromTarget",
          params: { targetId: "t", message: JSON.stringify({ method: "Page.frameResized", params: {} }) }
        })
      }
      yield* Effect.sleep("300 millis")
      assert.match(String(yield* call), /The page failed to initialize/)
    }).pipe(Effect.scoped))

  it.live("keeps it past the command timeout, since it is already running", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const facts: Array<Adapter.Fact> = []
      // The connection's own handshake is answered, and nothing sent to the tab is
      yield* Effect.gen(function*() {
        while (true) {
          const command = yield* browser.next
          if (command.method.startsWith("Envelope.")) yield* browser.receive({ id: command.id, result: {} })
        }
      }).pipe(Effect.forkScoped)
      yield* WebKitAdapter.connect(browser.transport, {
        ownership: "attached",
        sink: (fact) => Effect.sync(() => void facts.push(fact))
      })
      yield* browser.receive({
        method: "Envelope.pageProxyCreated",
        params: { browserContextId: "default", pageProxyId: "5" }
      })
      yield* browser.receive({
        pageProxyId: "5",
        method: "Target.targetCreated",
        params: { targetInfo: { targetId: "t", type: "page" } }
      })
      yield* Effect.sleep("500 millis")
      assert.deepStrictEqual(facts.flatMap((fact) => fact._tag === "PageAdded" ? [fact.running] : []), [true])
      assert.deepStrictEqual(
        facts.filter((fact) => fact._tag === "PageInitializationFailed" || fact._tag === "NavigableRemoved"),
        []
      )
    }).pipe(Effect.provideService(Protocol.CommandTimeout, Duration.millis(100)), Effect.scoped))
})
