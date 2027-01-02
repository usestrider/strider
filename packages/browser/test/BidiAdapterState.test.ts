/**
 * The BiDi adapter's state, without a browser: an operation that names a page, document or realm of its own that
 * ended gets `Gone`, never `Foreign`; a handle it doesn't hold fails as `Gone` rather than being sent empty; and
 * base64 the browser sent that doesn't decode fails rather than giving empty bytes.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Browser, type WebSocketRoute } from "@usestrider/browser"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Headers from "effect/http/Headers"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inspect } from "node:util"
import * as vm from "node:vm"
import * as BrowsingContext from "../src/bidi-protocol/BrowsingContext.ts"
import * as Script from "../src/bidi-protocol/Script.ts"
import * as Deadline from "../src/Deadline.ts"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Capture from "../src/internal/bidiAdapter/capture.ts"
import * as CaptureGuard from "../src/internal/bidiAdapter/captureGuard.ts"
import * as Contexts from "../src/internal/bidiAdapter/contexts.ts"
import * as Declare from "../src/internal/bidiAdapter/declare.ts"
import * as Evaluation from "../src/internal/bidiAdapter/evaluation.ts"
import * as Geometry from "../src/internal/bidiAdapter/geometry.ts"
import * as HostBridge from "../src/internal/bidiAdapter/hostBridge.ts"
import * as BidiInput from "../src/internal/bidiAdapter/input.ts"
import * as Navigation from "../src/internal/bidiAdapter/navigation.ts"
import * as Network from "../src/internal/bidiAdapter/network.ts"
import * as Obligations from "../src/internal/bidiAdapter/obligations.ts"
import * as Preloads from "../src/internal/bidiAdapter/preloads.ts"
import * as RestoredEvents from "../src/internal/bidiAdapter/restoredEvents.ts"
import * as State from "../src/internal/bidiAdapter/state.ts"
import * as Tree from "../src/internal/bidiAdapter/tree.ts"
import * as Windows from "../src/internal/bidiAdapter/windows.ts"
import * as BidiWire from "../src/internal/bidiWire.ts"
import * as BoundedAdapter from "../src/internal/boundedAdapter.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Declarations from "../src/internal/declarations.ts"
import * as Fold from "../src/internal/fold.ts"
import * as L1Obligations from "../src/internal/obligations.ts"
import * as Operation from "../src/internal/operation.ts"
import * as ProtocolClient from "../src/internal/protocolClient.ts"
import * as Retired from "../src/internal/retired.ts"
import * as WorldNames from "../src/internal/worldNames.ts"
import type * as MonotonicInstant from "../src/MonotonicInstant.ts"
import * as Request from "../src/NetworkRequest.ts"
import type * as PageNavigation from "../src/PageNavigation.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import * as Target from "../src/Target.ts"
import { makeBrowser } from "./utils/FakeBrowser.ts"
import { harness as webSocketHarness } from "./utils/WebSocketHostHarness.ts"

const control: ProtocolClient.FoldControl = {
  sync: () => {},
  settled: () => Effect.void,
  session: () => undefined,
  received: () => undefined,
  end: () => {},
  failPending: () => {},
  run: (effect) => effect
}

/** A session that answers each command from `replies`, by method, and records what was sent. */
const session = (
  replies: Readonly<Record<string, unknown>>,
  failures: Readonly<Record<string, () => Protocol.ProtocolError>> = {}
) => {
  const sent: Array<string> = []
  const commands: Array<{ readonly method: string; readonly params: unknown }> = []
  const root = {
    key: undefined,
    send: (command: Protocol.Command<string, unknown, unknown>) =>
      Effect.suspend(() => {
        sent.push(command.method)
        commands.push(command)
        const failure = failures[command.method]
        const reply = replies[command.method]
        return failure === undefined
          ? Effect.isEffect(reply) ? reply : Effect.succeed(reply)
          : Effect.fail(failure())
      }),
    drainObserved: Effect.void
  } as unknown as ProtocolClient.Session
  return { root, sent, commands }
}

/** A state with one page in the default context, its document, and the document's main realm. */
const withPage = Effect.fnUntraced(function*(
  replies: Readonly<Record<string, unknown>> = {},
  failures: Readonly<Record<string, () => Protocol.ProtocolError>> = {},
  protocolRoot?: ProtocolClient.Session
) {
  const facts: Array<Adapter.Fact> = []
  const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
  buffer.connect(control)
  const { root, sent, commands } = session(replies, failures)
  // The page's first document asks its readiness as it's added: answered here, still loading, before the case's
  // own session takes the commands
  const asked = yield* Deferred.make<void>()
  const setup = {
    key: undefined,
    send: () =>
      Effect.as(Deferred.succeed(asked, undefined), {
        type: "success",
        realm: "R0",
        result: { type: "string", value: "loading" }
      }),
    drainObserved: Effect.void
  } as unknown as ProtocolClient.Session
  let setupDone = false
  const state = State.make({
    cleanupScope: yield* Effect.scope,
    connect: { sink: () => Effect.void, ownership: "launched" },
    ids: Kit.makeIds(),
    buffer,
    control,
    root: () => setupDone ? protocolRoot ?? root : setup
  })
  const page = Tree.addNavigable(state, {
    context: "C1" as BrowsingContext.BrowsingContext,
    userContext: "default",
    originalOpener: null,
    url: "about:blank"
  }, false)!
  yield* buffer.flush
  yield* Deferred.await(asked)
  setupDone = true
  const document = page.document!
  const realm: State.RealmEntry = {
    id: state.ids.realm(),
    bidi: "R1" as Script.Realm,
    aliases: new Set(),
    aliasIds: new Set(),
    navigable: page,
    world: { _tag: "Main" },
    origin: "null",
    ended: false,
    pending: false,
    delivered: true,
    held: [],
    workers: new Set(),
    heldMessages: new Map()
  }
  state.realms.set(realm.bidi, realm)
  state.realmsById.set(realm.id, realm)
  Tree.addWindowRealm(state, realm, document)
  return { state, page, document, realm, sent, facts, commands }
})

/** Attribution may arrive with the outcome, or separately when the outcome was already published. */
const errorNavigation = (
  facts: ReadonlyArray<Adapter.Fact>,
  document: Extract<Adapter.Fact, { _tag: "DocumentCommitted" }>
) => {
  if (document.createdBy._tag === "ErrorPage") return document.createdBy.navigation
  assert.deepStrictEqual(document.createdBy, { _tag: "UnattributedErrorPage" })
  for (const fact of facts) {
    if (fact._tag === "ErrorDocumentAttributed" && fact.document === document.document) return fact.navigation
    if (
      fact._tag === "NavigationEnded" && fact.outcome._tag === "Failed" &&
      Option.isSome(fact.outcome.errorDocument) && fact.outcome.errorDocument.value === document.document
    ) return fact.navigation
  }
  return undefined
}

/**
 * A page Firefox restores from its back/forward cache, as far as the read of its frames: Firefox 158 announces the
 * restore and the restored realms, but creates no context for the frames, which only `browsingContext.getTree` lists.
 */
type Logged = readonly [type: "console" | "javascript", text: string, timestamp: number]

/** A `log.entryAdded` from `realm` in `context`, thrown or logged from one call site. */
const logEntry = (realm: string, context: string, [type, text, timestamp]: Logged) => ({
  type,
  level: type === "console" ? "info" : "error",
  ...(type === "console" ? { method: "log", args: [{ type: "string", value: text }] } : {}),
  text: type === "console" ? text : `Error: ${text}`,
  timestamp,
  stackTrace: { callFrames: [{ url: "http://past.example/", functionName: "", lineNumber: 1, columnNumber: 2 }] },
  source: { realm, context }
})

/** Whether a page hears a fact: an exception of a context no page holds goes on with none. */
const heard = (fact: Adapter.Fact) =>
  fact._tag !== "UncaughtException" || fact.exception.origin._tag !== "Page" || fact.exception.origin.page !== ""

/** What was reported, in order: a console message's text, or an exception's message. */
const reportedLogs = (facts: ReadonlyArray<Adapter.Fact>) =>
  facts.flatMap((fact) =>
    fact._tag === "ConsoleMessage"
      ? [fact.message.text]
      : fact._tag === "UncaughtException"
      ? [`thrown ${fact.exception.message}`]
      : []
  )

const restoring = Effect.fnUntraced(function*(options?: {
  /** An update of the page's history Firefox reports before its replacement main realm, and before the reply. */
  readonly update?: "historyUpdated" | "fragmentNavigated"
  /** A concurrent traversal on another page, answered after its ordinary commit. */
  readonly otherTraversal?: Effect.Effect<void>
  /** The tree of that other page, when it restores one. */
  readonly otherTree?: Effect.Effect<{ result: unknown; received: number }>
  /** What the page logged before it was left, as `[type, text, timestamp]`. */
  readonly logged?: ReadonlyArray<Logged>
  /** What an iframe, F1, logged before the page was left; the restore announces its realm late. */
  readonly loggedInFrame?: ReadonlyArray<Logged>
  /**
   * What the restored frame, F1, announces before the page's own realm is replaced or after it, in place of the realm
   * alone.
   */
  readonly frameEvents?: {
    readonly first?: ReadonlyArray<readonly [method: string, params: unknown]>
    readonly after?: ReadonlyArray<readonly [method: string, params: unknown]>
  }
  /** Delays a context's script.getRealms reply until the test releases it. */
  readonly beforeRealms?: (context: string) => Effect.Effect<void, Protocol.ProtocolError>
  /** A second traversal of C1, restoring R3 with a worker in F1. */
  readonly nextTraversal?: Effect.Effect<void>
  /** The dedicated workers the page left running, by the realm that started each: the page's or its iframe F1's. */
  readonly workers?: Readonly<Record<string, "R2" | "realm-of-F1">>
}) {
  const observed = yield* Deferred.make<void>()
  const asked = yield* Deferred.make<void>()
  const tree = yield* Deferred.make<{ result: unknown; received: number }, Protocol.ProtocolError>()
  const realmOf = (context: string) => ({
    realm: `realm-of-${context}`,
    context,
    type: "window",
    origin: "http://past.example"
  })
  const workerInfo = (realm: string, owners: ReadonlyArray<string>) => ({
    realm,
    type: "dedicated-worker",
    origin: `http://past.example/${realm}.js`,
    owners
  })
  let traversals = 0
  /** The realms `script.getRealms` lists for a context: its window's, and the workers that window started. */
  const realmsIn = (context: string) => {
    if (traversals === 2) {
      return context === "C1"
        ? [{ ...realmOf(context), realm: "R3" }]
        : [realmOf(context), workerInfo("W2", ["realm-of-F1"])]
    }
    const window = context === "C1" ? { ...realmOf(context), realm: "R2" } : realmOf(context)
    return [
      window,
      ...Object.entries(options?.workers ?? {}).flatMap(([realm, owner]) =>
        owner === window.realm ? [workerInfo(realm, [owner])] : []
      )
    ]
  }
  const realmsAsked: Array<string> = []
  const root = {
    key: undefined,
    send: (command: { method: string; params: { expression?: string; context?: string } }) => {
      if (command.method === "browsingContext.traverseHistory" && command.params.context === "C2") {
        return options?.otherTraversal ?? Effect.void
      }
      if (command.method === "browsingContext.traverseHistory" && options?.nextTraversal !== undefined) {
        traversals++
        if (traversals === 2) return options.nextTraversal
      }
      return Effect.succeed(
        command.method === "script.evaluate"
          ? {
            type: "success",
            realm: traversals === 2 ? "R3" : "R2",
            result: {
              type: "string",
              value: command.params.expression !== "location.href"
                ? "loading"
                : options?.update === undefined
                ? "http://past.example/"
                : "http://past.example/#after"
            }
          }
          : {}
      )
    },
    sendSequenced: (command: { method: string; params: { context?: string } }) =>
      command.method === "browsingContext.getTree"
        ? (command.params as { root?: string }).root === "C2" && options?.otherTree !== undefined
          ? options.otherTree
          : traversals === 2
          ? Effect.succeed({
            result: { contexts: [{ ...info("C1", "", [info("F1", "C1")]), parent: null }] },
            received: 16
          })
          : Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(tree))
        : Effect.map(options?.beforeRealms?.(command.params.context!) ?? Effect.void, () => {
          realmsAsked.push(command.params.context!)
          return {
            result: {
              realms: options?.workers !== undefined
                ? realmsIn(command.params.context!)
                : options?.loggedInFrame === undefined && options?.frameEvents === undefined
                ? [realmOf(command.params.context!)]
                : []
            },
            received: 100
          }
        }),
    drainObserved: Deferred.await(observed)
  } as unknown as ProtocolClient.Session
  const world = yield* withPage({}, {}, root)
  const { facts, page, realm, state } = world
  page.past.set("http://past.example/", { id: page.document!.id, urls: new Set(["http://past.example/"]) })
  const handlers = Kit.handlers<State.Event>()
  Contexts.register(handlers)
  Navigation.register(handlers)
  Evaluation.register(handlers)
  const event = (method: string, params: unknown, received: number) =>
    Effect.suspend(() => {
      handlers.apply(method, params, { state, received })
      return state.buffer.flush
    })
  const info = (context: string, parent: string, children: ReadonlyArray<unknown> = []) => ({
    context,
    parent,
    url: `http://past.example/${context}`,
    userContext: "default",
    originalOpener: null,
    clientWindow: "window",
    children
  })
  for (const each of options?.logged ?? []) {
    yield* event("log.entryAdded", logEntry(realm.bidi, page.bidi, each), 0)
  }
  if (options?.loggedInFrame !== undefined) {
    yield* event("browsingContext.contextCreated", info("F1", page.bidi), 0)
    yield* event("script.realmCreated", { ...realmOf("F1"), realm: "F1-first" }, 0)
    for (const each of options.loggedInFrame) yield* event("log.entryAdded", logEntry("F1-first", "F1", each), 0)
  }
  const fiber = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
  yield* Effect.yieldNow
  yield* event("browsingContext.navigationStarted", {
    context: page.bidi,
    navigation: "restore",
    url: "http://past.example/",
    timestamp: 1
  }, 1)
  for (const [method, params] of options?.frameEvents?.first ?? []) yield* event(method, params, 1)
  yield* event("script.realmDestroyed", { realm: realm.bidi }, 2)
  if (options?.update !== undefined) {
    yield* event(`browsingContext.${options.update}`, {
      context: page.bidi,
      url: "http://past.example/#after",
      timestamp: 2
    }, 2)
  }
  if (options?.frameEvents === undefined && Object.values(options?.workers ?? {}).includes("realm-of-F1")) {
    yield* event("browsingContext.contextCreated", info("F1", page.bidi), 3)
    yield* event("script.realmCreated", realmOf("F1"), 3)
  }
  // Firefox 158 announces a worker still running just before its window, with no owner yet
  for (const worker of Object.keys(options?.workers ?? {})) {
    const announced = Schema.decodeUnknownSync(Script.RealmInfo)(workerInfo(worker, []))
    yield* event("script.realmCreated", announced, 3)
  }
  yield* event("script.realmCreated", { ...realmOf(page.bidi), realm: "R2" }, 3)
  for (const [method, params] of options?.frameEvents?.after ?? []) yield* event(method, params, 4)
  if (options?.loggedInFrame === undefined && options?.frameEvents === undefined) {
    yield* event("script.realmCreated", realmOf("F1"), 4)
  }
  // The traversal drains these events before reading location.href and the tree. Joining it waits for both.
  yield* Deferred.succeed(observed, undefined)
  return {
    ...world,
    event,
    info,
    realmsAsked,
    /** Waits until the restore has asked for the page's tree. */
    asked: Deferred.await(asked),
    /** Answers the tree, read at receive sequence 10, with the frames given. */
    answer: (frames: ReadonlyArray<unknown>, url = "http://past.example/") =>
      Deferred.succeed(tree, {
        result: { contexts: [{ ...info(page.bidi, "", frames), url, parent: null }] },
        received: 10
      }),
    fail: Deferred.fail(
      tree,
      new Protocol.ProtocolError({
        reason: new Protocol.Rejected({
          method: "browsingContext.getTree",
          reason: "Unrecognized",
          code: "unknown error",
          description: "no"
        })
      })
    ),
    /** Joins the traversal, which must have committed the restore. */
    restored: Effect.gen(function*() {
      const navigation = yield* Fiber.join(fiber)
      assert(Option.isSome(navigation))
      yield* state.buffer.flush
      const ended = facts.findIndex((fact) => fact._tag === "NavigationEnded" && fact.navigation === navigation.value)
      assert(ended !== -1, "the restore did not end its navigation")
      const outcome = facts[ended]!
      assert(outcome._tag === "NavigationEnded")
      assert.strictEqual(outcome.outcome._tag, "Restored")
      return ended
    }),
    frames: () => Array.from(state.navigables.values()).filter((each) => each !== page).map((each) => each.bidi),
    realmsArrive: (context: string) =>
      state.buffer.waitFor(() => state.realms.has(`realm-of-${context}` as Script.Realm) ? true : undefined)
  }
})

describe("BidiAdapter state", () => {
  it.effect("ends the restore of a document it never saw as restored, created by its navigation", () =>
    Effect.gen(function*() {
      const restore = yield* restoring()
      yield* restore.asked
      restore.page.past.clear()
      yield* restore.answer([])
      yield* restore.restored
      const committed = restore.facts.find((fact) =>
        fact._tag === "DocumentCommitted" && fact.document === restore.page.document!.id
      )
      assert(committed?._tag === "DocumentCommitted")
      assert.strictEqual(committed.createdBy._tag, "Navigation")
    }))

  it.effect("reports a document.open() after a restore, then the reopened document's readiness", () =>
    Effect.gen(function*() {
      const restore = yield* restoring()
      yield* restore.asked
      yield* restore.answer([])
      yield* restore.restored
      const id = restore.page.document!.id
      const before = restore.facts.length
      const params = { context: restore.page.bidi, navigation: null, url: "http://past.example/", timestamp: 3 }
      yield* restore.event("browsingContext.domContentLoaded", params, 20)
      yield* restore.event("browsingContext.load", params, 21)
      assert.deepStrictEqual(restore.facts.slice(before), [
        { _tag: "DocumentOpened", document: id, generation: 1 },
        { _tag: "DocumentReadiness", document: id, readiness: "interactive" },
        { _tag: "DocumentReadiness", document: id, readiness: "complete" }
      ])
    }))

  it.effect("does not replay a restored frame's earlier URL when another page finishes traversing", () =>
    Effect.gen(function*() {
      const reply = yield* Deferred.make<void>()
      const restore = yield* restoring({ otherTraversal: Deferred.await(reply) })
      yield* restore.asked
      const { event, state } = restore
      const other = Tree.addNavigable(state, {
        context: "C2" as BrowsingContext.BrowsingContext,
        userContext: "default",
        originalOpener: null,
        url: "about:blank"
      }, false)!
      yield* event("script.realmCreated", { type: "window", context: other.bidi, realm: "R3", origin: "null" }, 5)
      const traversal = yield* Effect.forkChild(Navigation.traverse(state, other.id, -1))
      yield* Effect.yieldNow
      const navigation = { context: other.bidi, navigation: "second", url: "http://second.example/", timestamp: 2 }
      yield* event("browsingContext.navigationStarted", navigation, 6)
      yield* event("script.realmDestroyed", { realm: "R3" }, 7)
      // Both pages are traversing and neither has F1 yet.
      const frame = restore.info("F1", "C1")
      yield* event("browsingContext.historyUpdated", { context: frame.context, url: frame.url, timestamp: 3 }, 8)
      yield* restore.answer([frame])
      yield* restore.restored
      const url = "http://past.example/later"
      yield* event("browsingContext.historyUpdated", { context: frame.context, url, timestamp: 4 }, 11)
      assert.strictEqual(state.navigables.get(frame.context)?.document?.url, url)
      // The second page gets an ordinary commit. Its held events must not undo the first page's change.
      yield* event("browsingContext.navigationCommitted", { ...navigation, timestamp: 5 }, 12)
      yield* Deferred.succeed(reply, undefined)
      yield* Fiber.join(traversal)
      yield* event("browsingContext.load", { ...navigation, timestamp: 6 }, 13)
      assert.strictEqual(state.navigables.get(frame.context)?.document?.url, url)
    }))

  it.effect("reports a prompt from a frame created by pageshow before the page's restored realm arrives", () =>
    Effect.gen(function*() {
      const reply = yield* Deferred.make<void>()
      const { facts, page, realm, state } = yield* withPage({
        "browsingContext.traverseHistory": Deferred.await(reply)
      })
      const handlers = Kit.handlers<State.Event>()
      Contexts.register(handlers)
      Navigation.register(handlers)
      Evaluation.register(handlers)
      Obligations.register(handlers)
      const event = (method: string, params: unknown, received: number) =>
        handlers.apply(method, params, { state, received })
      const traversal = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
      yield* Effect.yieldNow
      event("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "restore",
        url: "http://past.example/",
        timestamp: 1
      }, 1)
      event("script.realmDestroyed", { realm: realm.bidi }, 2)
      // A persisted pageshow appends a blank iframe and calls its contentWindow.alert().
      const frame = { context: "F1", url: "about:blank", userContext: "default" }
      event("browsingContext.contextCreated", {
        ...frame,
        parent: page.bidi,
        clientWindow: "window",
        children: null,
        originalOpener: null
      }, 3)
      event("script.realmCreated", {
        context: frame.context,
        type: "window",
        origin: "http://past.example",
        realm: "RF"
      }, 4)
      event("browsingContext.domContentLoaded", { ...frame, navigation: null, timestamp: 2 }, 5)
      event("browsingContext.load", { ...frame, navigation: null, timestamp: 3 }, 6)
      yield* Deferred.succeed(reply, undefined)
      yield* Fiber.join(traversal)
      event("browsingContext.userPromptOpened", {
        context: frame.context,
        type: "alert",
        handler: "ignore",
        message: "back",
        userContext: "default"
      }, 8)
      yield* state.buffer.flush
      // Firefox won't announce the page's realm until someone answers the prompt.
      assert(
        facts.some((fact) =>
          fact._tag === "ObligationOpened" && fact.subject._tag === "Prompt" && fact.subject.page === page.id &&
          fact.subject.message === "back"
        ),
        "the page received no prompt"
      )
    }))

  it.effect("identifies the restored document when pageshow replaces its URL with one visited earlier", () =>
    Effect.gen(function*() {
      const restore = yield* restoring({ update: "historyUpdated" })
      const url = "http://past.example/#after"
      // A different document previously occupied the URL that replaceState has just chosen.
      restore.page.past.set(url, { id: restore.state.ids.document(), urls: new Set([url]) })
      yield* restore.asked
      yield* restore.answer([], url)
      yield* restore.restored
      const committed = restore.facts.find((fact) =>
        fact._tag === "DocumentCommitted" && fact.document === restore.page.document!.id
      )
      assert(committed?._tag === "DocumentCommitted" && committed.createdBy._tag === "Restored")
      assert.strictEqual(committed.createdBy.from, restore.document.id)
    }))

  /** The dedicated workers reported, each with what it was reported with. */
  const reportedWorkers = (facts: ReadonlyArray<Adapter.Fact>) =>
    facts.flatMap((fact) =>
      fact._tag === "RealmAdded" && fact.kind._tag === "Worker" && fact.kind.worker._tag === "Dedicated"
        ? [{ url: String(fact.kind.url), owner: fact.kind.worker.owner, page: fact.kind.page }]
        : []
    )

  it.effect("reports the worker a restored page left running, with its owner and page", () =>
    Effect.gen(function*() {
      const restore = yield* restoring({ workers: { W1: "R2" } })
      yield* restore.asked
      assert.deepStrictEqual(reportedWorkers(restore.facts), [], "reported before its owner was known")
      yield* restore.answer([])
      const ended = yield* restore.restored
      const owner = restore.state.realms.get("R2" as Script.Realm)!
      assert.deepStrictEqual(reportedWorkers(restore.facts), [{
        url: "http://past.example/W1.js",
        owner: Option.some(owner.id),
        page: Option.some(restore.page.id)
      }])
      assert.isBelow(
        restore.facts.findIndex((fact) => fact._tag === "RealmAdded" && fact.kind._tag === "Worker"),
        ended,
        "the traversal ended before the page had its worker"
      )
      assert.deepStrictEqual(restore.realmsAsked.filter((context) => context === "C1"), ["C1"])
    }))

  it.effect("asks for no realms to restore a page that left no worker running", () =>
    Effect.gen(function*() {
      const restore = yield* restoring()
      yield* restore.asked
      yield* restore.answer([])
      yield* restore.restored
      assert.isFalse(restore.realmsAsked.includes("C1"))
    }))

  it.effect("keeps the frame of a console message on another page while a restored worker waits for its owner", () =>
    Effect.gen(function*() {
      const restore = yield* restoring({ workers: { W1: "R2" } })
      yield* restore.asked
      const other = Tree.addNavigable(restore.state, {
        context: "C2" as BrowsingContext.BrowsingContext,
        userContext: "default",
        originalOpener: null,
        url: "about:blank"
      }, false)!
      yield* restore.event(
        "script.realmCreated",
        { type: "window", context: other.bidi, realm: "R3", origin: "null" },
        5
      )
      yield* restore.event("log.entryAdded", logEntry("R3", other.bidi, ["console", "other", 6]), 6)
      yield* restore.answer([])
      yield* restore.restored
      assert.deepStrictEqual(
        restore.facts.flatMap((fact) => fact._tag === "ConsoleMessage" ? [fact.message.frame] : []),
        [Option.some(other.id)]
      )
    }))

  it.effect("puts no frame on a restored page's console messages while its worker runs", () =>
    Effect.gen(function*() {
      const restore = yield* restoring({ workers: { W1: "R2" } })
      yield* restore.asked
      yield* restore.event("log.entryAdded", logEntry("R2", "C1", ["console", "during", 5]), 9)
      yield* restore.answer([])
      yield* restore.restored
      yield* restore.event("log.entryAdded", logEntry("R2", "C1", ["console", "after", 6]), 11)
      assert.deepStrictEqual(
        restore.facts.flatMap((fact) =>
          fact._tag === "ConsoleMessage" ? [{ text: fact.message.text, frame: fact.message.frame }] : []
        ),
        [{ text: "during", frame: Option.none() }, { text: "after", frame: Option.none() }]
      )
    }))

  it.effect("never reports a restored worker that ends before its owner is known", () =>
    Effect.gen(function*() {
      const restore = yield* restoring({ workers: { W1: "R2" } })
      yield* restore.asked
      yield* restore.event("script.realmDestroyed", { realm: "W1" }, 11)
      yield* restore.answer([])
      yield* restore.restored
      assert.deepStrictEqual(reportedWorkers(restore.facts), [])
      assert.isFalse(restore.state.realms.has("W1" as Script.Realm))
    }))

  it.effect("reports the worker a restored iframe left running once the iframe's realm is read", () =>
    Effect.gen(function*() {
      const restore = yield* restoring({ workers: { W1: "realm-of-F1" } })
      yield* restore.asked
      yield* restore.answer([restore.info("F1", "C1")])
      yield* restore.restored
      yield* restore.state.buffer.waitFor(() => restore.state.realms.has("W1" as Script.Realm) ? true : undefined)
      yield* restore.state.buffer.flush
      assert.deepStrictEqual(reportedWorkers(restore.facts), [{
        url: "http://past.example/W1.js",
        owner: Option.some(restore.state.realms.get("realm-of-F1" as Script.Realm)!.id),
        page: Option.some(restore.page.id)
      }])
    }))

  it.effect("keeps an iframe's worker waiting when another page finishes reading its realms first", () =>
    Effect.gen(function*() {
      const reply = yield* Deferred.make<void>()
      const otherRealms = yield* Deferred.make<void>()
      const frameRealms = yield* Deferred.make<void>()
      const restore = yield* restoring({
        workers: { W1: "realm-of-F1" },
        otherTraversal: Deferred.await(reply),
        beforeRealms: (context) =>
          context === "C2"
            ? Deferred.await(otherRealms)
            : context === "F1"
            ? Deferred.await(frameRealms)
            : Effect.void
      })
      yield* restore.asked
      const { event, state } = restore
      const other = Tree.addNavigable(state, {
        context: "C2" as BrowsingContext.BrowsingContext,
        userContext: "default",
        originalOpener: null,
        url: "about:blank"
      }, false)!
      const realm = { type: "window", context: other.bidi, origin: "null" }
      yield* event("script.realmCreated", { ...realm, realm: "R3" }, 5)
      const traversal = yield* Effect.forkChild(Navigation.traverse(state, other.id, -1))
      yield* Effect.yieldNow
      const navigation = { context: other.bidi, navigation: "second", url: "http://second.example/", timestamp: 2 }
      yield* event("browsingContext.navigationStarted", navigation, 6)
      yield* event("script.realmDestroyed", { realm: "R3" }, 7)
      yield* event("script.realmCreated", { ...realm, realm: "realm-of-C2" }, 8)
      yield* event("browsingContext.navigationCommitted", { ...navigation, timestamp: 5 }, 9)
      yield* Deferred.succeed(reply, undefined)
      yield* Fiber.join(traversal)
      // C2 has committed. Its realm read finishes after C1 restores, before F1 answers.
      yield* Effect.yieldNow
      yield* restore.answer([restore.info("F1", "C1")])
      yield* restore.restored
      yield* Deferred.succeed(otherRealms, undefined)
      yield* Effect.yieldNow
      yield* state.buffer.flush
      yield* Deferred.succeed(frameRealms, undefined)
      yield* Preloads.awaitRealms(state, { _tag: "Browser" })
      yield* state.buffer.flush
      assert.deepStrictEqual(reportedWorkers(restore.facts), [{
        url: "http://past.example/W1.js",
        owner: Option.some(state.realms.get("realm-of-F1" as Script.Realm)!.id),
        page: Option.some(restore.page.id)
      }])
    }))

  it.effect("keeps a later restore's iframe worker when an earlier realm read on the same page finishes", () =>
    Effect.gen(function*() {
      const reading = yield* Deferred.make<void>()
      const previous = yield* Deferred.make<void>()
      const frame = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<void>()
      let reads = 0
      const refused = Effect.fail(
        new Protocol.ProtocolError({
          reason: new Protocol.Rejected({
            method: "script.getRealms",
            reason: "Unrecognized",
            code: "unknown error",
            description: "realm unavailable"
          })
        })
      )
      const restore = yield* restoring({
        workers: { W1: "R2" },
        nextTraversal: Deferred.await(reply),
        beforeRealms: (context) => {
          if (context === "F1") return Deferred.await(frame)
          switch (++reads) {
            case 1:
              return refused
            case 2:
              return Effect.andThen(
                Deferred.succeed(reading, undefined),
                Effect.andThen(Deferred.await(previous), refused)
              )
            default:
              return Effect.void
          }
        }
      })
      const { event, state, page } = restore
      yield* restore.asked
      yield* restore.answer([])
      yield* restore.restored
      // The first restore's follow-up read is still pending when its worker ends.
      yield* Deferred.await(reading)
      yield* event("script.realmDestroyed", { realm: "W1" }, 11)
      const traversal = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
      yield* Effect.yieldNow
      yield* event("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "again",
        url: "http://past.example/",
        timestamp: 12
      }, 12)
      yield* event("script.realmDestroyed", { realm: "R2" }, 13)
      yield* event("script.realmCreated", {
        realm: "W2",
        type: "dedicated-worker",
        origin: "http://past.example/W2.js",
        owners: []
      }, 14)
      yield* event("script.realmCreated", {
        realm: "R3",
        type: "window",
        context: page.bidi,
        origin: "http://past.example"
      }, 15)
      yield* Deferred.succeed(reply, undefined)
      yield* Fiber.join(traversal)
      yield* state.buffer.flush
      assert.isDefined(state.navigables.get("F1"))
      // The next restore has committed. Its iframe has yet to answer when the earlier read fails.
      yield* Deferred.succeed(previous, undefined)
      yield* Effect.yieldNow
      yield* state.buffer.flush
      yield* Deferred.succeed(frame, undefined)
      yield* Preloads.awaitRealms(state, { _tag: "Browser" })
      yield* state.buffer.flush
      assert.deepStrictEqual(reportedWorkers(restore.facts), [{
        url: "http://past.example/W2.js",
        owner: Option.some(state.realms.get("realm-of-F1" as Script.Realm)!.id),
        page: Option.some(page.id)
      }])
    }))

  it.effect("lets a held worker go when the only page that could own it closes during the restore", () =>
    Effect.gen(function*() {
      const restore = yield* restoring({ workers: { W1: "R2" }, otherTraversal: Effect.never })
      yield* restore.asked
      const { state } = restore
      const other = Tree.addNavigable(state, {
        context: "C2" as BrowsingContext.BrowsingContext,
        userContext: "default",
        originalOpener: null,
        url: "about:blank"
      }, false)!
      // It goes back after the worker was announced, so the worker isn't its own
      yield* Effect.forkChild(Navigation.traverse(state, other.id, -1))
      yield* Effect.yieldNow
      assert.isDefined(other.restoring)
      Tree.removeNavigable(state, restore.page, new Target.PageClosed({ by: "script" }), "test")
      yield* state.buffer.flush
      yield* state.buffer.waitFor(() => state.ownerlessWorkers.size === 0 ? true : undefined)
      yield* state.buffer.flush
      assert.deepStrictEqual(reportedWorkers(restore.facts), [])
      assert.isFalse(state.realms.has("W1" as Script.Realm))
    }))

  it.effect("reports a restored worker with its owner when an ordinary commit ends the restore", () =>
    Effect.gen(function*() {
      const restore = yield* restoring({ workers: { W1: "R2" } })
      yield* restore.asked
      yield* restore.event("browsingContext.navigationCommitted", {
        context: restore.page.bidi,
        navigation: "restore",
        url: "http://past.example/",
        timestamp: 3
      }, 11)
      yield* restore.state.buffer.waitFor(() => restore.state.realms.has("W1" as Script.Realm) ? true : undefined)
      yield* restore.state.buffer.flush
      assert.deepStrictEqual(reportedWorkers(restore.facts), [{
        url: "http://past.example/W1.js",
        owner: Option.some(restore.state.realms.get("R2" as Script.Realm)!.id),
        page: Option.some(restore.page.id)
      }])
    }))

  it.effect("reports a worker announced with no owner outside a restore at once", () =>
    Effect.gen(function*() {
      const { facts, state } = yield* withPage()
      // Connected
      state.adopting = false
      const handlers = Contexts.register(Evaluation.register(Kit.handlers<State.Event>()))
      handlers.apply("script.realmCreated", {
        realm: "W1",
        type: "dedicated-worker",
        origin: "http://past.example/W1.js",
        owners: []
      }, { state })
      yield* state.buffer.flush
      assert.deepStrictEqual(reportedWorkers(facts), [
        { url: "http://past.example/W1.js", owner: Option.none(), page: Option.none() }
      ])
    }))

  for (const update of ["historyUpdated", "fragmentNavigated"] as const) {
    it.effect(`applies a restored page's ${update} from before the reply to the restored document`, () =>
      Effect.gen(function*() {
        const restore = yield* restoring({ update })
        const from = restore.document.id
        yield* restore.asked
        yield* restore.answer([], "http://past.example/#after")
        yield* restore.restored
        assert.strictEqual(restore.page.document?.url, "http://past.example/#after")
        const committed = restore.facts.find((fact) =>
          fact._tag === "DocumentCommitted" && fact.document === restore.page.document!.id
        )
        assert(committed?._tag === "DocumentCommitted" && committed.createdBy._tag === "Restored")
        assert.strictEqual(committed.createdBy.from, from)
        // None of it was applied to the document being left
        assert.isFalse(restore.facts.some((fact) => fact._tag === "DocumentUrlChanged" && fact.document === from))
      }))
  }

  it.effect("applies what was held for a restore after an ordinary commit that ends it", () =>
    Effect.gen(function*() {
      const restore = yield* restoring()
      yield* restore.asked
      const url = "http://past.example/#after"
      yield* restore.event("browsingContext.historyUpdated", { context: restore.page.bidi, url, timestamp: 2 }, 9)
      assert.notStrictEqual(restore.page.document?.url, url)
      yield* restore.event("browsingContext.navigationCommitted", {
        context: restore.page.bidi,
        navigation: "restore",
        url: "http://past.example/",
        timestamp: 3
      }, 10)
      yield* restore.state.buffer.waitFor(() => restore.page.document?.url === url ? true : undefined)
      assert.notStrictEqual(restore.page.document?.id, restore.document.id)
    }))

  /** A restored frame's new realm, and what it sends under it. */
  const frameRealm = (context: string, realm: string) =>
    ["script.realmCreated", { realm, context, type: "window", origin: "http://past.example" }] as const
  const frameLogs = (context: string, realm: string, type: "console" | "javascript", text: string, at: number) =>
    ["log.entryAdded", logEntry(realm, context, [type, text, at])] as const
  const committed = (context: string) =>
    ["browsingContext.navigationCommitted", {
      context,
      navigation: `reload-${context}`,
      url: `http://past.example/${context}`,
      timestamp: 5
    }] as const
  const restoredFrame = [
    frameRealm("F1", "F1-again"),
    frameLogs("F1", "F1-again", "console", "shown", 5),
    frameLogs("F1", "F1-again", "javascript", "shown", 6)
  ]
  /** The texts reported, and the realms of a frame's document as their ids on the wire. */
  const realmsOfFrame = (state: State.State, context: string) => ({
    held: Array.from(state.navigables.get(context)?.document?.realms ?? [], (each) => each.bidi as string),
    pending: state.navigables.get(context)?.pendingRealms.map((each) => each.bidi as string)
  })

  for (
    const [when, frameEvents] of [
      ["after the page's own realm", { after: restoredFrame }],
      ["before the page's own realm", { first: restoredFrame.slice(0, 2), after: restoredFrame.slice(2) }],
      ["before the departing document's realm ends", { first: restoredFrame }]
    ] as const
  ) {
    it.effect(`reports what a restored iframe sends before it is listed, ${when}`, () =>
      Effect.gen(function*() {
        const restore = yield* restoring({ frameEvents })
        yield* restore.asked
        yield* restore.answer([restore.info("F1", restore.page.bidi)])
        yield* restore.restored
        assert.deepStrictEqual(reportedLogs(restore.facts), ["shown", "thrown shown"])
        assert.deepStrictEqual(realmsOfFrame(restore.state, "F1"), { held: ["F1-again"], pending: [] })
      }))
  }

  it.effect("keeps a subscriber's arguments of a held message", () =>
    Effect.gen(function*() {
      const restore = yield* restoring({ frameEvents: { after: restoredFrame.slice(0, 2) } })
      yield* restore.asked
      Object.assign(restore.state.registry, { consoleArguments: () => true })
      yield* restore.answer([restore.info("F1", restore.page.bidi)])
      yield* restore.restored
      const message = restore.facts.find((fact) => fact._tag === "ConsoleMessage")
      assert(message?._tag === "ConsoleMessage")
      assert.strictEqual(message.args?.values.length, 1)
    }))

  for (const order of ["before", "after"] as const) {
    it.effect(`keeps a reloaded iframe's realm, its commit received ${order} the tree`, () =>
      Effect.gen(function*() {
        const reloading = [
          frameRealm("F1", "F1-again"),
          frameLogs("F1", "F1-again", "console", "shown", 5),
          ["script.realmDestroyed", { realm: "F1-again" }] as const,
          frameRealm("F1", "F1-next"),
          frameLogs("F1", "F1-next", "console", "reloaded", 6)
        ]
        const restore = yield* restoring({
          frameEvents: { after: order === "before" ? [...reloading, committed("F1")] : reloading }
        })
        yield* restore.asked
        yield* restore.answer([restore.info("F1", restore.page.bidi)])
        yield* restore.restored
        const listed = restore.state.navigables.get("F1")!.document!.id
        if (order === "after") yield* restore.event(...committed("F1"), 11)
        yield* restore.state.buffer.flush
        assert.deepStrictEqual(reportedLogs(restore.facts), ["shown", "reloaded"])
        assert.deepStrictEqual(realmsOfFrame(restore.state, "F1"), { held: ["F1-next"], pending: [] })
        assert.strictEqual(restore.state.navigables.get("F1")!.document!.id === listed, order === "before")
      }))
  }

  it.effect("reports a restored iframe's message once, and its running worker once", () =>
    Effect.gen(function*() {
      const restore = yield* restoring({
        workers: { W1: "realm-of-F1" },
        frameEvents: {
          after: [frameRealm("F1", "realm-of-F1"), frameLogs("F1", "realm-of-F1", "console", "shown", 5)]
        }
      })
      yield* restore.asked
      yield* restore.answer([restore.info("F1", restore.page.bidi)])
      yield* restore.restored
      yield* restore.state.buffer.waitFor(() => restore.state.realms.has("W1" as Script.Realm) ? true : undefined)
      yield* restore.state.buffer.flush
      assert.deepStrictEqual(reportedLogs(restore.facts), ["shown"])
      const workers = restore.facts.flatMap((fact) =>
        fact._tag === "RealmAdded" && fact.kind._tag === "Worker" ? [fact.kind.page] : []
      )
      assert.deepStrictEqual(workers, [Option.some(restore.page.id)])
      assert.strictEqual(restore.state.realms.get("W1" as Script.Realm)?.owner?.bidi, "realm-of-F1" as Script.Realm)
      assert.strictEqual(restore.state.ownerlessWorkers.size, 0)
    }))

  it.effect("drops what an iframe gone before the tree sent", () =>
    Effect.gen(function*() {
      const restore = yield* restoring({ frameEvents: { after: restoredFrame } })
      yield* restore.asked
      yield* restore.answer([])
      yield* restore.restored
      yield* restore.state.buffer.flush
      assert.deepStrictEqual(reportedLogs(restore.facts.filter(heard)), [])
      assert.isFalse(restore.state.realms.has("F1-again" as Script.Realm))
      assert.deepStrictEqual(restore.state.unknownEvents, [])
    }))

  it.effect("ends a held realm destroyed after the tree", () =>
    Effect.gen(function*() {
      const restore = yield* restoring({ frameEvents: { after: restoredFrame } })
      yield* restore.asked
      yield* restore.event("script.realmDestroyed", { realm: "F1-again" }, 11)
      yield* restore.answer([restore.info("F1", restore.page.bidi)])
      yield* restore.restored
      assert.deepStrictEqual(reportedLogs(restore.facts), ["shown", "thrown shown"])
      assert.isFalse(restore.state.realms.has("F1-again" as Script.Realm))
    }))

  it.effect("adds a worker a held realm started, with its messages", () =>
    Effect.gen(function*() {
      const restore = yield* restoring({
        frameEvents: {
          after: [
            frameRealm("F1", "F1-again"),
            ["script.realmCreated", {
              realm: "F1-worker",
              type: "dedicated-worker",
              origin: "http://past.example/worker.js",
              owners: ["F1-again"]
            }],
            frameLogs("F1", "F1-worker", "console", "from the worker", 5)
          ]
        }
      })
      yield* restore.asked
      yield* restore.answer([restore.info("F1", restore.page.bidi)])
      yield* restore.restored
      assert.deepStrictEqual(reportedLogs(restore.facts), ["from the worker"])
      const worker = restore.state.realms.get("F1-worker" as Script.Realm)
      assert.strictEqual(worker?.owner?.bidi, "F1-again" as Script.Realm)
    }))

  it.effect("keeps each page's iframe messages apart while two restore at once", () =>
    Effect.gen(function*() {
      const otherTree = yield* Deferred.make<{ result: unknown; received: number }>()
      const restore = yield* restoring({ frameEvents: { after: restoredFrame }, otherTree: Deferred.await(otherTree) })
      const { state } = restore
      Tree.addNavigable(state, {
        context: "C2" as BrowsingContext.BrowsingContext,
        userContext: "default",
        originalOpener: null,
        url: "http://past.example/"
      }, false)
      yield* state.buffer.flush
      const other = state.navigables.get("C2")!
      const otherRealm = (realm: string) => ({ realm, context: "C2", type: "window", origin: "http://past.example" })
      yield* restore.event("script.realmCreated", otherRealm("R3-left"), 0)
      const second = yield* Effect.forkChild(Navigation.traverse(state, other.id, -1))
      yield* Effect.yieldNow
      yield* restore.event("script.realmDestroyed", { realm: "R3-left" }, 4)
      yield* restore.event("script.realmCreated", otherRealm("R3"), 4)
      yield* restore.event(...frameRealm("F2", "F2-again"), 4)
      yield* restore.event(...frameLogs("F2", "F2-again", "console", "other", 7), 4)
      yield* restore.asked
      yield* restore.answer([restore.info("F1", restore.page.bidi)])
      yield* restore.restored
      assert.deepStrictEqual(reportedLogs(restore.facts), ["shown", "thrown shown"])
      yield* Deferred.succeed(otherTree, {
        result: { contexts: [{ ...restore.info("C2", "", [restore.info("F2", "C2")]), parent: null }] },
        received: 10
      })
      yield* Fiber.join(second)
      yield* state.buffer.flush
      assert.deepStrictEqual(reportedLogs(restore.facts), ["shown", "thrown shown", "other"])
    }))

  it.effect("drops what a traversal held for a context that turns out to be no frame, once it commits", () =>
    Effect.gen(function*() {
      const restore = yield* restoring({ frameEvents: { first: restoredFrame } })
      yield* restore.asked
      yield* restore.event("browsingContext.navigationCommitted", {
        context: restore.page.bidi,
        navigation: "restore",
        url: "http://past.example/",
        timestamp: 3
      }, 10)
      yield* restore.state.buffer.waitFor(() => restore.state.unknownEvents.length === 0 ? true : undefined)
      assert.deepStrictEqual(reportedLogs(restore.facts.filter(heard)), [])
    }))

  it.effect("bounds only held messages, dropping the oldest", () =>
    Effect.gen(function*() {
      const restore = yield* restoring({ frameEvents: { after: [frameRealm("F1", "F1-again")] } })
      yield* restore.asked
      const hold = (method: string, params: unknown) => RestoredEvents.hold(restore.state, method, params, 5)
      for (let index = 0; index < 3; index++) {
        hold("browsingContext.historyUpdated", { context: "F1", url: `http://past.example/F1#${index}`, timestamp: 2 })
      }
      for (let index = 0; index < 10_001; index++) {
        hold("log.entryAdded", logEntry("F1-again", "F1", ["console", String(index), index]))
      }
      const methods = restore.state.unknownEvents.map((event) => event.method)
      assert.deepStrictEqual(methods.slice(0, 4), [
        "script.realmCreated",
        "browsingContext.historyUpdated",
        "browsingContext.historyUpdated",
        "browsingContext.historyUpdated"
      ])
      assert.strictEqual(methods.length, 10_004)
      assert.strictEqual((restore.state.unknownEvents[4]!.params as { text: string }).text, "1")
    }))

  it.effect("applies what was held for a restore once it is cancelled", () =>
    Effect.gen(function*() {
      const restore = yield* restoring()
      yield* restore.asked
      const url = "http://past.example/#after"
      yield* restore.event("browsingContext.historyUpdated", { context: restore.page.bidi, url, timestamp: 2 }, 9)
      assert.notStrictEqual(restore.document.url, url)
      yield* restore.event("script.realmDestroyed", { realm: "R2" }, 10)
      yield* restore.state.buffer.waitFor(() => restore.document.url === url ? true : undefined)
    }))

  for (const update of ["historyUpdated", "fragmentNavigated"] as const) {
    it.effect(`applies a same-document traversal's ${update} once the traversal is answered`, () =>
      Effect.gen(function*() {
        const reply = yield* Deferred.make<object>()
        const { page, document, state } = yield* withPage({
          "browsingContext.traverseHistory": Deferred.await(reply)
        })
        const handlers = Kit.handlers<State.Event>()
        Contexts.register(handlers)
        Navigation.register(handlers)
        const fiber = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
        yield* Effect.yieldNow
        const url = "about:blank#earlier"
        handlers.apply(`browsingContext.${update}`, { context: page.bidi, url, timestamp: 1 }, { state, received: 1 })
        // Nothing says yet whether the traversal or the page made it
        assert.notStrictEqual(document.url, url)
        yield* Deferred.succeed(reply, {})
        yield* Fiber.join(fiber)
        assert.strictEqual(document.url, url)
      }))
  }

  it.effect("ends the restore when the restored page updates its history during the frame lookup", () =>
    Effect.gen(function*() {
      const restore = yield* restoring()
      yield* restore.asked
      // A persisted pageshow handler calls history.replaceState after location.href was read.
      const url = "http://past.example/after"
      yield* restore.event("browsingContext.historyUpdated", { context: restore.page.bidi, url, timestamp: 2 }, 9)
      yield* restore.answer([restore.info("F1", "C1")], url)
      yield* restore.restored
      assert.strictEqual(restore.page.document?.url, url)
      assert.deepStrictEqual(restore.frames(), ["F1"])
    }))

  for (const source of ["tree", "contextCreated"] as const) {
    it.effect(`keeps a frame navigation committed after the restore's tree reply (frame from ${source})`, () =>
      Effect.gen(function*() {
        const restore = yield* restoring()
        yield* restore.asked
        const context = source === "tree" ? "F1" : "F2"
        const frames = [restore.info("F1", "C1")]
        if (source === "contextCreated") {
          yield* restore.event("browsingContext.contextCreated", {
            ...restore.info(context, "C1"),
            url: "about:blank"
          }, 11)
        }
        const next = { context, navigation: "next", url: "http://past.example/new", timestamp: 2 }
        yield* restore.event("browsingContext.navigationStarted", next, 12)
        yield* restore.event("browsingContext.navigationCommitted", { ...next, timestamp: 3 }, 13)
        yield* restore.answer(frames)
        yield* restore.restored
        const frame = Array.from(restore.page.children).find((child) => child.bidi === context)
        assert.strictEqual(frame?.document?.url, next.url)
      }))
  }

  it.effect("adds a restored page's frames, nested ones too, and their realms as the restore commits", () =>
    Effect.gen(function*() {
      const restore = yield* restoring()
      yield* restore.asked
      yield* restore.answer([restore.info("F1", "C1", [restore.info("F2", "F1")])])
      const ended = yield* restore.restored
      assert.deepStrictEqual(restore.frames(), ["F1", "F2"])
      const added = restore.facts.flatMap((fact, at) => fact._tag === "FrameAdded" ? [at] : [])
      assert.lengthOf(added, 2)
      assert(added.every((at) => at < ended), "the frames are listed by the time the navigation ends")
      yield* restore.realmsArrive("F1")
      yield* restore.realmsArrive("F2")
    }))

  it.effect("drops a blank tab that closes while a page is restored", () =>
    Effect.gen(function*() {
      const restore = yield* restoring()
      const { blanks } = Windows.of(restore.state)
      blanks.add("T1")
      yield* restore.asked
      yield* restore.event("browsingContext.contextDestroyed", { ...restore.info("T1", ""), parent: null }, 9)
      yield* restore.answer([])
      yield* restore.restored
      assert.isFalse(blanks.has("T1"))
    }))

  it.effect("follows a context parked as a possible blank tab while a page is restored", () =>
    Effect.gen(function*() {
      const restore = yield* restoring()
      const { parked } = Windows.of(restore.state)
      const info = { ...restore.info("T1", ""), parent: null, url: "about:blank", children: [] }
      parked.push({
        info: info as unknown as Windows.Held,
        adopted: false,
        listed: false,
        at: 0
      })
      yield* restore.asked
      yield* restore.event("browsingContext.contextCreated", restore.info("T1F", "T1"), 8)
      assert.deepStrictEqual(parked[0]!.info.children.map((frame) => frame.context), ["T1F"])
      yield* restore.event("browsingContext.contextDestroyed", info, 9)
      yield* restore.answer([])
      yield* restore.restored
      assert.isEmpty(parked)
    }))

  it.effect("keeps a frame the restored page creates, with its id, through the restore", () =>
    Effect.gen(function*() {
      const restore = yield* restoring()
      yield* restore.asked
      yield* restore.event("browsingContext.contextCreated", restore.info("F1", "C1"), 9)
      const id = restore.state.navigables.get("F1" as BrowsingContext.BrowsingContext)?.id
      assert.isDefined(id)
      yield* restore.answer([restore.info("F1", "C1")])
      yield* restore.restored
      assert.strictEqual(restore.state.navigables.get("F1" as BrowsingContext.BrowsingContext)?.id, id)
    }))

  it.effect("keeps a frame created before an ordinary commit that ends a restore", () =>
    Effect.gen(function*() {
      const restore = yield* restoring()
      yield* restore.asked
      yield* restore.event("browsingContext.contextCreated", restore.info("F1", "C1"), 9)
      yield* restore.event("browsingContext.navigationCommitted", {
        context: restore.page.bidi,
        navigation: "restore",
        url: "http://past.example/",
        timestamp: 3
      }, 10)
      yield* restore.state.buffer.flush
      assert.notStrictEqual(restore.page.document?.id, restore.document.id)
      assert.deepStrictEqual(restore.frames(), ["F1"])
    }))

  it.effect("ends a frame created during a cancelled restore at the next commit", () =>
    Effect.gen(function*() {
      const restore = yield* restoring()
      yield* restore.asked
      yield* restore.event("browsingContext.contextCreated", restore.info("F1", "C1"), 9)
      yield* restore.event("script.realmDestroyed", { realm: "R2" }, 10)
      assert.deepStrictEqual(restore.frames(), ["F1"])
      const next = { context: restore.page.bidi, navigation: "next", url: "http://past.example/new", timestamp: 3 }
      yield* restore.event("browsingContext.navigationStarted", next, 11)
      yield* restore.event("browsingContext.navigationCommitted", { ...next, timestamp: 4 }, 12)
      assert.isEmpty(restore.frames())
    }))

  it.effect("does not add back a frame the restored page created and removed", () =>
    Effect.gen(function*() {
      const restore = yield* restoring()
      yield* restore.asked
      yield* restore.event("browsingContext.contextCreated", restore.info("F1", "C1"), 8)
      // Removed after the tree was read, which therefore lists it
      yield* restore.event("browsingContext.contextDestroyed", restore.info("F1", "C1"), 11)
      yield* restore.answer([restore.info("F1", "C1")])
      yield* restore.restored
      assert.isEmpty(restore.frames())
    }))

  it.effect("keeps a cached frame's event through another page's restore, for its own", () =>
    Effect.gen(function*() {
      const reply = yield* Deferred.make<void>()
      const tree = yield* Deferred.make<{ result: unknown; received: number }>()
      const restore = yield* restoring({ otherTraversal: Deferred.await(reply), otherTree: Deferred.await(tree) })
      yield* restore.asked
      const { event, state } = restore
      const other = Tree.addNavigable(state, {
        context: "C2" as BrowsingContext.BrowsingContext,
        userContext: "default",
        originalOpener: null,
        url: "about:blank"
      }, false)!
      const realm = { type: "window", context: other.bidi, origin: "null" }
      yield* event("script.realmCreated", { ...realm, realm: "R3" }, 5)
      const traversal = yield* Effect.forkChild(Navigation.traverse(state, other.id, -1))
      yield* Effect.yieldNow
      yield* event("browsingContext.navigationStarted", {
        context: other.bidi,
        navigation: "second",
        url: "http://second.example/",
        timestamp: 2
      }, 6)
      yield* event("script.realmDestroyed", { realm: "R3" }, 7)
      yield* event("script.realmCreated", { ...realm, realm: "R4" }, 8)
      const url = "http://past.example/later"
      yield* event("browsingContext.historyUpdated", { context: "G1", url, timestamp: 3 }, 11)
      yield* restore.answer([restore.info("F1", "C1")])
      yield* restore.restored
      yield* Deferred.succeed(reply, undefined)
      yield* Deferred.succeed(tree, {
        result: { contexts: [{ ...restore.info(other.bidi, ""), parent: null, children: [restore.info("G1", "C2")] }] },
        received: 10
      })
      yield* Fiber.join(traversal)
      yield* state.buffer.flush
      assert.strictEqual(state.navigables.get("G1" as BrowsingContext.BrowsingContext)?.document?.url, url)
    }))

  it.effect("drops a frame the restored page removed after its tree was read", () =>
    Effect.gen(function*() {
      const restore = yield* restoring()
      yield* restore.asked
      yield* restore.event("browsingContext.contextDestroyed", restore.info("F1", "C1"), 11)
      yield* restore.answer([restore.info("F1", "C1"), restore.info("F2", "C1")])
      yield* restore.restored
      assert.deepStrictEqual(restore.frames(), ["F2"])
    }))

  it.effect("keeps a frame the restored page added after its tree was read", () =>
    Effect.gen(function*() {
      const restore = yield* restoring()
      yield* restore.asked
      // One added before the tree was read is in it, and is listed once
      yield* restore.event("browsingContext.contextCreated", restore.info("F1", "C1"), 9)
      yield* restore.event("browsingContext.contextCreated", restore.info("F2", "C1"), 11)
      yield* restore.event("browsingContext.contextCreated", restore.info("F3", "F2"), 12)
      yield* restore.answer([restore.info("F1", "C1")])
      yield* restore.restored
      assert.deepStrictEqual(restore.frames(), ["F1", "F2", "F3"])
      yield* restore.realmsArrive("F1")
      yield* restore.realmsArrive("F2")
      yield* restore.realmsArrive("F3")
    }))

  it.effect("commits a restore whose frames can't be read", () =>
    Effect.gen(function*() {
      const restore = yield* restoring()
      yield* restore.asked
      yield* restore.fail
      yield* restore.restored
      assert.deepStrictEqual(restore.frames(), [])
    }))

  it.effect("keeps a stopped recording when the connection ends during the file read", () =>
    Effect.gen(function*() {
      const reading = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      const { state: original, page } = yield* withPage({
        "browsingContext.startScreencast": { screencast: "video" },
        "browsingContext.stopScreencast": { path: "/video.webm" }
      })
      const state = {
        ...original,
        fileSystem: FileSystem.makeNoop({
          stream: () =>
            Stream.fromEffect(Effect.gen(function*() {
              yield* Deferred.succeed(reading, undefined)
              yield* Deferred.await(resume)
              return readFileSync(new URL("./fixtures/firefox-video-with-frames.webm", import.meta.url))
            }))
        })
      }
      const file = yield* Capture.video(state, page.id, {
        directory: Option.some("/"),
        size: Option.none(),
        fps: Option.none()
      })
      const stop = yield* Capture.stopScreencasts(state).pipe(Effect.forkChild)
      yield* Deferred.await(reading)
      Capture.screencastsLost(state)
      yield* Deferred.succeed(resume, undefined)
      yield* Fiber.join(stop)
      assert.deepStrictEqual(yield* Effect.exit(file), Exit.succeed("/video.webm"))
    }))

  it.effect("does not mistake a TrackUID for a frame in a header-only recording", () =>
    Effect.gen(function*() {
      // Firefox 158 output from stopping before the first frame. TrackUID is a four-byte integer, not an
      // element ID: choosing this valid UID must not make a file with no Cluster look like it has a frame.
      const header = readFileSync(new URL("./fixtures/firefox-video-no-frame.webm", import.meta.url))
      assert.deepStrictEqual(Array.from(header.subarray(176, 179)), [0x73, 0xc5, 0x84])
      header.set([0x1f, 0x43, 0xb6, 0x75], 179)
      const { state: original, page } = yield* withPage({
        "browsingContext.startScreencast": { screencast: "video" },
        "browsingContext.stopScreencast": { path: "/video.webm" }
      })
      const state = {
        ...original,
        fileSystem: FileSystem.makeNoop({
          stream: () => Stream.succeed(header),
          remove: () => Effect.void
        })
      }
      const file = yield* Capture.video(state, page.id, {
        directory: Option.some("/"),
        size: Option.none(),
        fps: Option.none()
      })
      yield* Capture.stopScreencasts(state)
      assert.isTrue(Exit.isFailure(yield* Effect.exit(file)))
    }))

  it.effect("rejects a screencast stop that reports an encoder error", () =>
    Effect.gen(function*() {
      const { state: original, page } = yield* withPage({
        "browsingContext.startScreencast": { screencast: "video" },
        "browsingContext.stopScreencast": { path: "/video.webm", error: "Encoder failed" }
      })
      const state = {
        ...original,
        fileSystem: FileSystem.makeNoop({
          stream: () =>
            Stream.succeed(readFileSync(new URL("./fixtures/firefox-video-with-frames.webm", import.meta.url)))
        })
      }
      const file = yield* Capture.video(state, page.id, {
        directory: Option.some("/"),
        size: Option.none(),
        fps: Option.none()
      })
      yield* Capture.stopScreencasts(state)
      assert.isTrue(Exit.isFailure(yield* Effect.exit(file)))
    }))

  describe("the duration of a Firefox recording", () => {
    const frames = readFileSync(new URL("./fixtures/firefox-video-with-frames.webm", import.meta.url))
    /** Where the fixture's Duration element starts, and its data: a float of eight zero bytes. */
    const durationElement = 86
    const durationData = 89
    assert.deepStrictEqual(
      Array.from(frames.subarray(durationElement, durationData + 8)),
      [0x44, 0x89, 0x88, 0, 0, 0, 0, 0, 0, 0, 0]
    )

    /** `frames` with its 11-byte Duration element replaced by as many bytes. */
    const withInfo = (replacement: ReadonlyArray<number>) => {
      assert.strictEqual(replacement.length, 11)
      const bytes = Uint8Array.from(frames)
      bytes.set(replacement, durationElement)
      return bytes
    }

    /** What a recording leaves of `bytes`, written as Firefox's file before its stop is answered. */
    const recorded = Effect.fnUntraced(function*(
      bytes: Uint8Array,
      options: {
        readonly fps?: number
        readonly wrap?: (fs: FileSystem.FileSystem) => FileSystem.FileSystem
      } = {}
    ) {
      const directory = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "strider-webm-"))),
        (made) => Effect.sync(() => rmSync(made, { recursive: true, force: true }))
      )
      const path = join(directory, "video.webm")
      writeFileSync(path, bytes)
      const { state: original, page } = yield* withPage({
        "browsingContext.startScreencast": { screencast: "video" },
        "browsingContext.stopScreencast": { path }
      })
      const fileSystem = yield* FileSystem.FileSystem
      const state = { ...original, fileSystem: options.wrap?.(fileSystem) ?? fileSystem }
      const file = yield* Capture.video(state, page.id, {
        directory: Option.some(directory),
        size: Option.none(),
        fps: Option.fromUndefinedOr(options.fps)
      })
      yield* Capture.stopScreencasts(state)
      assert.deepStrictEqual(yield* Effect.exit(file), Exit.succeed(path))
      return Uint8Array.from(readFileSync(path))
    }, Effect.provide(NodeServices.layer))

    /** Asserts that `after` is `before` but for its Duration, and gives that. */
    const duration = (before: Uint8Array, after: Uint8Array, width: 4 | 8 = 8) => {
      const view = new DataView(after.buffer, after.byteOffset + durationData, width)
      const value = width === 4 ? view.getFloat32(0) : view.getFloat64(0)
      const restored = Uint8Array.from(after)
      restored.set(before.subarray(durationData, durationData + width), durationData)
      assert.deepStrictEqual(restored, Uint8Array.from(before))
      return value
    }

    it.effect("is the last frame's time and the interval before it, in place of Firefox's zero", () =>
      Effect.gen(function*() {
        // The last two frames are at 762 and 801 ms
        assert.strictEqual(duration(frames, yield* recorded(frames)), 840)
      }))

    it.effect("keeps a 4-byte Duration's width", () =>
      Effect.gen(function*() {
        const bytes = withInfo([0x44, 0x89, 0x84, 0, 0, 0, 0, 0xec, 0x82, 0, 0])
        assert.strictEqual(duration(bytes, yield* recorded(bytes), 4), 840)
      }))

    it.effect("ends with a last frame's own BlockDuration, at its signed time in its Cluster", () =>
      Effect.gen(function*() {
        // A Cluster of unknown size at 1000 ms
        const cluster = [0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xe7, 0x82, 0x03, 0xe8]
        // A BlockGroup of a Block 50 ms before it, and a BlockDuration of 10 ms
        const group = [0xa0, 0x8a, 0xa1, 0x85, 0x81, 0xff, 0xce, 0x00, 0x00, 0x9b, 0x81, 0x0a]
        const bytes = Uint8Array.from([...frames, ...cluster, ...group])
        assert.strictEqual(duration(bytes, yield* recorded(bytes)), 960)
      }))

    it.effect("preserves an existing positive Duration from the muxer", () =>
      Effect.gen(function*() {
        const bytes = Uint8Array.from(frames)
        new DataView(bytes.buffer).setFloat64(durationData, 900)
        assert.strictEqual(duration(bytes, yield* recorded(bytes)), 900)
      }))

    it.effect("uses a BlockDuration that precedes its Block in the same group", () =>
      Effect.gen(function*() {
        const cluster = [0x1f, 0x43, 0xb6, 0x75, 0xff, 0xe7, 0x82, 0x03, 0xe8]
        const group = [0xa0, 0x8a, 0x9b, 0x81, 0x0a, 0xa1, 0x85, 0x81, 0xff, 0xce, 0x00, 0x00]
        const bytes = Uint8Array.from([...frames, ...cluster, ...group])
        assert.strictEqual(duration(bytes, yield* recorded(bytes)), 960)
      }))

    it.effect("counts up to the last complete frame of a file that ends within one", () =>
      Effect.gen(function*() {
        // The last whole frames are at 740 and 762 ms
        const bytes = frames.subarray(0, frames.length - 1)
        assert.strictEqual(duration(bytes, yield* recorded(bytes)), 784)
      }))

    it.effect("is one frame at the recording's rate, or at 30 a second, for a single frame at 0", () =>
      Effect.gen(function*() {
        const bytes = frames.subarray(0, 1633)
        assert.closeTo(duration(bytes, yield* recorded(bytes)), 1000 / 30, 1e-9)
        assert.strictEqual(duration(bytes, yield* recorded(bytes, { fps: 25 })), 40)
      }))

    it.effect("leaves a file without a Duration it can overwrite as Firefox wrote it", () =>
      Effect.gen(function*() {
        const none = withInfo([0xec, 0x89, 0, 0, 0, 0, 0, 0, 0, 0, 0])
        assert.deepStrictEqual(yield* recorded(none), none)
        const narrow = withInfo([0x44, 0x89, 0x82, 0, 0, 0xec, 0x84, 0, 0, 0, 0])
        assert.deepStrictEqual(yield* recorded(narrow), narrow)
      }))

    it.effect("leaves a file it can't walk to the end as Firefox wrote it", () =>
      Effect.gen(function*() {
        const bytes = Uint8Array.from([...frames, ...new Uint8Array(32)])
        assert.deepStrictEqual(yield* recorded(bytes), bytes)
      }))

    it.effect("puts Firefox's bytes back when the write fails partway", () =>
      Effect.gen(function*() {
        let failed = false
        const after = yield* recorded(frames, {
          wrap: (fs) => ({
            ...fs,
            open: (path, options) =>
              Effect.map(fs.open(path, options), (file) =>
                new Proxy(file, {
                  get: (target, key) => {
                    if (key !== "writeAll" || failed) {
                      const value = Reflect.get(target, key, target)
                      return typeof value === "function" ? value.bind(target) : value
                    }
                    return (buffer: Uint8Array) =>
                      Effect.suspend(() => {
                        failed = true
                        return Effect.andThen(target.writeAll(buffer.subarray(0, 4)), fs.access(`${path}.missing`))
                      })
                  }
                }))
          })
        })
        assert.isTrue(failed)
        assert.deepStrictEqual(after, Uint8Array.from(frames))
      }))
  })

  it.effect("hides a window's blank tab when a tree rebuild precedes its create reply", () =>
    Effect.gen(function*() {
      const closed = yield* Deferred.make<void>()
      let state!: State.State
      const info = (context: string) => ({
        context: context as BrowsingContext.BrowsingContext,
        userContext: "default" as BrowsingContext.Info["userContext"],
        originalOpener: null,
        clientWindow: "window" as BrowsingContext.Info["clientWindow"],
        url: "about:blank",
        children: null,
        parent: null
      })
      const world = yield* withPage({
        "browsingContext.create": Effect.sync(() => {
          // The browser already has the blank tab, but its creation has not answered yet.
          Tree.reconcile(state, { contexts: [info("C1"), info("blank")] })
          return { context: "blank" }
        }),
        "browsingContext.close": Deferred.succeed(closed, undefined)
      })
      state = world.state
      Windows.of(state).pages.set("C1", undefined)
      yield* Contexts.closePage(state, world.page.id, { runBeforeUnload: false })
      yield* Deferred.await(closed)
      assert.isTrue(Windows.hidden(state, "blank"))
      assert.isFalse(state.navigables.has("blank"), "the adapter's blank tab entered the model")
    }))

  it.effect("preserves a genuine page's frames when held by a rebuild during blank creation", () =>
    Effect.gen(function*() {
      const closed = yield* Deferred.make<void>()
      let state!: State.State
      const info = (context: string) => ({
        context: context as BrowsingContext.BrowsingContext,
        userContext: "default" as BrowsingContext.Info["userContext"],
        originalOpener: null,
        clientWindow: "window" as BrowsingContext.Info["clientWindow"],
        url: "about:blank",
        children: null,
        parent: null
      })
      const world = yield* withPage({
        "browsingContext.create": Effect.sync(() => {
          // The browser already has the blank tab, but its creation has not answered yet.
          Tree.reconcile(state, {
            contexts: [
              info("C1"),
              info("blank"),
              { ...info("real"), children: [{ ...info("frame"), parent: "real" as BrowsingContext.BrowsingContext }] }
            ]
          })
          return { context: "blank" }
        }),
        "browsingContext.close": Deferred.succeed(closed, undefined)
      })
      state = world.state
      Windows.of(state).pages.set("C1", undefined)
      yield* Contexts.closePage(state, world.page.id, { runBeforeUnload: false })
      yield* Deferred.await(closed)
      assert.isTrue(state.navigables.has("real"), "the genuine page must be adopted")
      assert.isTrue(state.navigables.has("frame"), "the held page's frame was lost")
      assert.strictEqual(state.navigables.get("frame")!.parent, state.navigables.get("real"))
    }))

  it.effect("refreshes a held page's frames when a rebuild follows its creation event", () =>
    Effect.gen(function*() {
      const closed = yield* Deferred.make<void>()
      let state!: State.State
      const info = (context: string) => ({
        context: context as BrowsingContext.BrowsingContext,
        userContext: "default" as BrowsingContext.Info["userContext"],
        originalOpener: null,
        clientWindow: "window" as BrowsingContext.Info["clientWindow"],
        url: "about:blank",
        children: null,
        parent: null
      })
      const world = yield* withPage({
        "browsingContext.create": Effect.sync(() => {
          // The browser already has the blank tab, but its creation has not answered yet.
          Contexts.register(Kit.handlers<State.Event>()).apply(
            "browsingContext.contextCreated",
            info("real"),
            { state }
          )
          assert.isFalse(state.navigables.has("real"), "the page must be held before the rebuild")
          Tree.reconcile(state, {
            contexts: [
              info("C1"),
              info("blank"),
              { ...info("real"), children: [{ ...info("frame"), parent: "real" as BrowsingContext.BrowsingContext }] }
            ]
          })
          return { context: "blank" }
        }),
        "browsingContext.close": Deferred.succeed(closed, undefined)
      })
      state = world.state
      Windows.of(state).pages.set("C1", undefined)
      yield* Contexts.closePage(state, world.page.id, { runBeforeUnload: false })
      yield* Deferred.await(closed)
      assert.isTrue(state.navigables.has("real"), "the genuine page must be adopted")
      assert.isTrue(state.navigables.has("frame"), "the held page's frame was lost")
      assert.strictEqual(state.navigables.get("frame")!.parent, state.navigables.get("real"))
    }))

  it.effect("drops a held context destroyed before the blank creation replies", () =>
    Effect.gen(function*() {
      const closed = yield* Deferred.make<void>()
      let state!: State.State
      const info = (context: string) => ({
        context: context as BrowsingContext.BrowsingContext,
        userContext: "default" as BrowsingContext.Info["userContext"],
        originalOpener: null,
        clientWindow: "window" as BrowsingContext.Info["clientWindow"],
        url: "about:blank",
        children: null,
        parent: null
      })
      const world = yield* withPage({
        "browsingContext.create": Effect.sync(() => {
          // The browser already has the blank tab, but its creation has not answered yet.
          Tree.reconcile(state, { contexts: [info("C1"), info("blank"), info("gone")] })
          assert.isFalse(state.navigables.has("gone"), "the context must be held before destruction")
          Contexts.register(Kit.handlers<State.Event>()).apply(
            "browsingContext.contextDestroyed",
            info("gone"),
            { state }
          )
          return { context: "blank" }
        }),
        "browsingContext.close": Deferred.succeed(closed, undefined)
      })
      state = world.state
      Windows.of(state).pages.set("C1", undefined)
      yield* Contexts.closePage(state, world.page.id, { runBeforeUnload: false })
      yield* Deferred.await(closed)
      assert.isFalse(state.navigables.has("gone"), "the destroyed held context must not be revived")
      assert.isTrue(Windows.hidden(state, "blank"))
      assert.isFalse(state.navigables.has("blank"), "the adapter's blank tab entered the model")
    }))

  describe("Firefox's hidden new-tab preloads", () => {
    const info = (context: string, url = "about:newtab") => ({
      context: context as BrowsingContext.BrowsingContext,
      userContext: "default" as BrowsingContext.Info["userContext"],
      originalOpener: null,
      clientWindow: "window" as BrowsingContext.Info["clientWindow"],
      url,
      children: null,
      parent: null
    })
    /**
     * A state with one page, C1, whose fold's handlers are applied by `event`, whose `getTree` replies are given by
     * `tree`, and whose `script.getRealms` replies by `realms`, each with the receive sequence number it was received at.
     */
    const preloads = Effect.fnUntraced(function*(create?: Effect.Effect<{ context: string }>) {
      const requests: Array<{
        readonly method: string
        readonly params: { readonly context?: string }
        readonly reply: Deferred.Deferred<{ result: unknown; received: number }, Protocol.ProtocolError>
      }> = []
      const installed: Array<string> = []
      const root = {
        key: undefined,
        subscribe: () => Effect.succeed(Stream.never),
        send: (command: { method: string; params: { target?: { realm?: string } } }) => {
          if (command.method === "script.callFunction" && command.params.target?.realm !== undefined) {
            installed.push(command.params.target.realm)
          }
          return command.method === "browsingContext.create" && create !== undefined
            ? create
            : Effect.succeed({ type: "success", realm: "R0", result: { type: "string", value: "loading" } })
        },
        sendSequenced: (command: { readonly method: string; readonly params: { readonly context?: string } }) =>
          Effect.suspend(() => {
            const reply = Deferred.makeUnsafe<{ result: unknown; received: number }, Protocol.ProtocolError>()
            requests.push({ method: command.method, params: command.params, reply })
            return Deferred.await(reply)
          }),
        drainObserved: Effect.void
      } as unknown as ProtocolClient.Session
      const world = yield* withPage({}, {}, root)
      const handlers = Kit.handlers<State.Event>()
      Contexts.register(handlers)
      Navigation.register(handlers)
      Evaluation.register(handlers)
      Network.register(handlers)
      Obligations.register(handlers)
      const event = (method: string, params: unknown, received: number) =>
        Effect.suspend(() => {
          handlers.apply(method, params, { state: world.state, received })
          return world.state.buffer.flush
        })
      const tree = Effect.fnUntraced(
        function*(contexts: ReadonlyArray<string | BrowsingContext.Info>, received: number) {
          // The settle the announcement started asks for its tree after the flush
          yield* Effect.yieldNow
          const at = requests.findIndex((request) => request.method === "browsingContext.getTree")
          assert(at !== -1, "no tree was asked for")
          const reply = requests.splice(at, 1)[0]!.reply
          yield* Deferred.succeed(reply, {
            result: { contexts: contexts.map((each) => typeof each === "string" ? info(each) : each) },
            received
          })
          yield* Effect.yieldNow
        }
      )
      const realms = Effect.fnUntraced(
        function*(byContext: Record<string, ReadonlyArray<Record<string, unknown>>>, received: number) {
          yield* Effect.yieldNow
          const asked = requests.filter((request) => request.method === "script.getRealms")
          assert(asked.length > 0, "no realms were asked for")
          for (const request of asked) {
            requests.splice(requests.indexOf(request), 1)
            yield* Deferred.succeed(request.reply, {
              result: { realms: byContext[request.params.context!] ?? [] },
              received
            })
          }
          yield* Effect.yieldNow
        }
      )
      const refuse = Effect.fnUntraced(function*(method: string) {
        yield* Effect.yieldNow
        const at = requests.findIndex((request) => request.method === method)
        assert(at >= 0, method)
        yield* Deferred.fail(
          requests.splice(at, 1)[0]!.reply,
          new Protocol.ProtocolError({
            reason: method === "script.getRealms"
              ? new Protocol.Unsupported({
                method,
                description: "does not support browsing contexts in privileged scope"
              })
              : new Protocol.Rejected({
                method,
                reason: "NoSuchFrame",
                code: "no such frame",
                description: "context unavailable"
              })
          })
        )
        yield* Effect.yieldNow
      })
      const pages = () =>
        world.facts.flatMap((fact) => fact._tag === "PageAdded" ? [fact.url] : []).filter((url) =>
          url !== "about:blank"
        )
      return { ...world, event, tree, realms, pages, refuse, installed, requests }
    })

    const windowRealm = (realm: string, context = "P1") => ({ type: "window", context, realm, origin: "null" })

    it.effect("releases a hidden preload's ended frame and realm identities", () =>
      Effect.gen(function*() {
        const { event, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        yield* tree(["C1"], 2)
        const frame = { ...info("F1"), parent: "P1" }
        yield* event("browsingContext.contextCreated", frame, 3)
        yield* event("script.realmCreated", windowRealm("frame-main", "F1"), 4)
        yield* event("script.realmDestroyed", { realm: "frame-main" }, 5)
        yield* event("browsingContext.contextDestroyed", frame, 6)
        assert.deepStrictEqual([
          Preloads.defer(state, "frame-main", () => {}),
          Preloads.claim(state, "browsingContext.load", { context: "F1" }, 7, () => {})
        ], [false, false])
      }))

    it.effect("hides a settling candidate when its settle tree is rejected, keeping only its live realms", () =>
      Effect.gen(function*() {
        const { event, refuse, state, tree } = yield* preloads()
        const ran: Array<string> = []
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        yield* event("script.realmCreated", windowRealm("privileged"), 2)
        assert.isTrue(Preloads.defer(state, "privileged", () => ran.push("before-failure")))
        yield* refuse("browsingContext.getTree")
        // Already hidden after the rejected settle, so further deferred work is dropped instead of recorded.
        assert.isTrue(Preloads.defer(state, "privileged", () => ran.push("after-failure")))
        yield* event("browsingContext.contextCreated", info("P2"), 3)
        yield* tree(["C1", "P1"], 4)
        // Adopted from a snapshot (not replayed from a recording), using the kept live realm on Unsupported.
        assert.isFalse(state.navigables.has("P1"))
        yield* tree(["P1"], 5)
        yield* refuse("script.getRealms")
        assert.isTrue(state.navigables.has("P1"))
        assert.isTrue(state.realms.has("privileged"))
        assert.deepStrictEqual(ran, [])
      }))

    it.effect("publishes the replacement realm on the document committed during a preload snapshot", () =>
      Effect.gen(function*() {
        const { event, facts, realms, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        yield* event("script.realmCreated", windowRealm("old"), 2)
        yield* tree(["C1"], 3)
        yield* event("browsingContext.contextCreated", info("P2"), 4)
        yield* tree(["C1", "P1"], 5)
        yield* tree(["P1"], 6)
        const navigation = { context: "P1", navigation: "N1", timestamp: 0, url: "https://example.com/" }
        yield* event("browsingContext.navigationStarted", navigation, 7)
        yield* event("script.realmDestroyed", { realm: "old" }, 8)
        yield* event("browsingContext.navigationCommitted", navigation, 9)
        const main = { ...windowRealm("new"), origin: "https://example.com" }
        yield* event("script.realmCreated", main, 10)
        yield* realms({ P1: [main] }, 11)
        const realm = state.realms.get("new")!
        assert.deepStrictEqual(
          facts.flatMap((fact) =>
            fact._tag === "RealmAdded" && fact.realm === realm.id && fact.kind._tag === "Window"
              ? [fact.kind.document]
              : []
          ),
          [state.navigables.get("P1")!.document!.id]
        )
      }))

    it.effect("keeps privileged realm replacements across a failed preload snapshot", () =>
      Effect.gen(function*() {
        const { event, refuse, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        yield* event("script.realmCreated", windowRealm("old"), 2)
        yield* tree(["C1"], 3)
        yield* event("browsingContext.contextCreated", info("P2"), 4)
        yield* tree(["C1", "P1"], 5)
        yield* event("script.realmDestroyed", { realm: "old" }, 6)
        yield* event("script.realmCreated", windowRealm("current"), 7)
        yield* refuse("browsingContext.getTree")
        yield* event("browsingContext.contextCreated", info("P3"), 8)
        yield* tree(["C1", "P1"], 9)
        yield* tree(["P1"], 10)
        yield* refuse("script.getRealms")
        assert.deepStrictEqual([state.realms.has("old"), state.realms.has("current")], [false, true])
      }))

    it.effect("keeps a privileged preload's live realm when a resync adopts its tab", () =>
      Effect.gen(function*() {
        const { event, refuse, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        yield* event("script.realmCreated", windowRealm("privileged"), 2)
        yield* tree(["C1"], 3)
        Tree.reconcile(state, { contexts: [info("C1"), info("P1")] })
        yield* state.buffer.flush
        yield* refuse("script.getRealms")
        assert.isTrue(state.realms.has("privileged"))
      }))

    it.effect("returns a created page whose preload adoption still awaits its snapshot", () =>
      Effect.gen(function*() {
        const reply = yield* Deferred.make<{ context: string }>()
        const { event, state, page, tree, realms } = yield* preloads(Deferred.await(reply))
        const creating = yield* Contexts.createPage(state, page.context.id).pipe(Effect.forkChild)
        yield* event("browsingContext.contextCreated", info("P1", "about:blank"), 1)
        yield* tree(["C1"], 2)
        yield* Deferred.succeed(reply, { context: "P1" })
        yield* tree(["P1"], 3)
        yield* realms({}, 4)
        assert.strictEqual(yield* Fiber.join(creating), state.navigables.get("P1")!.id)
      }))

    it.effect("preserves the realm of a genuine tab parked during spare creation", () =>
      Effect.gen(function*() {
        const reply = yield* Deferred.make<{ context: string }>()
        const { event, page, state, tree } = yield* preloads(Deferred.await(reply))
        Windows.of(state).pages.set("C1", undefined)
        const closing = yield* Contexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        yield* event("browsingContext.contextCreated", info("T1", "about:blank"), 1)
        yield* event("script.realmCreated", windowRealm("parked-main", "T1"), 2)
        yield* Deferred.succeed(reply, { context: "spare" })
        yield* Fiber.join(closing)
        yield* state.buffer.flush
        yield* tree(["T1", "spare"], 3)
        assert.isTrue(state.navigables.has("T1"))
        assert.isTrue(state.realms.has("parked-main"))
      }))

    it.effect("leaves a parked tab for the first tree received after its announcement", () =>
      Effect.gen(function*() {
        const reply = yield* Deferred.make<{ context: string }>()
        const { event, page, state, tree } = yield* preloads(Deferred.await(reply))
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        Windows.of(state).pages.set("C1", undefined)
        const closing = yield* Contexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        yield* event("browsingContext.contextCreated", info("T1", "about:blank"), 3)
        yield* Deferred.succeed(reply, { context: "spare" })
        yield* Fiber.join(closing)
        yield* state.buffer.flush
        // An earlier query's response reaches the worker after the spare's reply releases T1.
        yield* tree(["C1"], 2)
        yield* tree(["spare", "T1"], 4)
        assert.isTrue(state.navigables.has("T1"))
      }))

    it.effect("does not revive a realm destroyed after a rebuild's realm reply", () =>
      Effect.gen(function*() {
        const { event, realms, state } = yield* preloads()
        Tree.reconcile(state, { contexts: [info("C1"), info("T1")] })
        yield* state.buffer.flush
        const main = windowRealm("rebuilt-main", "T1")
        yield* event("script.realmCreated", main, 2)
        yield* event("script.realmDestroyed", { realm: main.realm }, 4)
        // The worker has folded the destruction by the time buffer.run installs the reply.
        yield* realms({ T1: [main] }, 3)
        assert.isFalse(state.realms.has(main.realm))
      }))

    it.effect("does not revive a realm destroyed before a stale rebuild realm reply", () =>
      Effect.gen(function*() {
        const { event, realms, state } = yield* preloads()
        Tree.reconcile(state, { contexts: [info("C1"), info("T1")] })
        yield* state.buffer.flush
        const main = windowRealm("rebuilt-main", "T1")
        yield* event("script.realmCreated", main, 2)
        yield* event("script.realmDestroyed", { realm: main.realm }, 3)
        // A stale script.getRealms reply received after the destruction still lists the realm.
        yield* realms({ T1: [main] }, 5)
        assert.isFalse(state.realms.has(main.realm))
      }))

    it.effect("does not adopt a parked context early when a superseded preload snapshot succeeds", () =>
      Effect.gen(function*() {
        const reply = yield* Deferred.make<{ context: string }>()
        const { event, page, realms, state, tree } = yield* preloads(Deferred.await(reply))
        yield* event("browsingContext.contextCreated", info("P1", "about:blank"), 1)
        yield* tree(["C1"], 2)
        yield* event("browsingContext.contextCreated", info("P2"), 3)
        yield* tree(["C1", "P1"], 4)
        const listing = yield* Preloads.listed(state, "P1").pipe(Effect.forkChild)
        yield* Effect.yieldNow
        Windows.of(state).pages.set("C1", undefined)
        const closing = yield* Contexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        Tree.reconcile(state, { contexts: [info("C1", "about:blank"), info("P1", "about:blank")] })
        yield* state.buffer.flush
        yield* Effect.yieldNow
        const resolvedOnPark = listing.pollUnsafe() !== undefined
        // The stale snapshot reply must not adopt P1 while it is still parked.
        yield* tree([info("P1", "about:blank")], 5)
        yield* realms({}, 6)
        assert.isTrue(resolvedOnPark, "parking a superseded snapshot must resolve its adopted waiter")
        assert.isFalse(state.navigables.has("P1"))
        yield* Fiber.join(listing)
        yield* Deferred.succeed(reply, { context: "spare" })
        yield* Fiber.join(closing)
        yield* state.buffer.flush
        yield* realms({}, 7)
        assert.isTrue(state.navigables.has("P1"))
      }))

    it.effect("does not clobber a parked context or its events when a superseded preload snapshot fails", () =>
      Effect.gen(function*() {
        const reply = yield* Deferred.make<{ context: string }>()
        const { event, facts, page, realms, refuse, state, tree } = yield* preloads(Deferred.await(reply))
        yield* event("browsingContext.contextCreated", info("P1", "about:blank"), 1)
        yield* tree(["C1"], 2)
        yield* event("browsingContext.contextCreated", info("P2"), 3)
        yield* tree(["C1", "P1"], 4)
        Windows.of(state).pages.set("C1", undefined)
        const closing = yield* Contexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        Tree.reconcile(state, { contexts: [info("C1", "about:blank"), info("P1", "about:blank")] })
        yield* state.buffer.flush
        yield* event("script.realmCreated", windowRealm("parked-main", "P1"), 5)
        yield* event("log.entryAdded", {
          type: "console",
          method: "log",
          level: "info",
          text: "before-fail",
          args: [],
          timestamp: 0,
          source: { context: "P1", realm: "parked-main" }
        }, 6)
        // The stale snapshot rejects while P1 is parked.
        yield* refuse("browsingContext.getTree")
        yield* event("log.entryAdded", {
          type: "console",
          method: "log",
          level: "info",
          text: "after-fail",
          args: [],
          timestamp: 1,
          source: { context: "P1", realm: "parked-main" }
        }, 7)
        yield* Deferred.succeed(reply, { context: "spare" })
        yield* Fiber.join(closing)
        yield* state.buffer.flush
        yield* realms({}, 8)
        assert.isTrue(state.navigables.has("P1"))
        assert.isTrue(state.realms.has("parked-main"))
        assert.deepStrictEqual(
          facts.flatMap((fact) => fact._tag === "ConsoleMessage" ? [fact.message.text] : []),
          ["before-fail", "after-fail"]
        )
      }))

    it.effect("delivers post-tree events for a preload realm destroyed before getRealms replies", () =>
      Effect.gen(function*() {
        const { event, facts, realms, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        const initial = windowRealm("initial", "P1")
        yield* event("script.realmCreated", initial, 2)
        yield* tree(["C1"], 3)
        yield* event("browsingContext.contextCreated", info("P2"), 4)
        yield* tree(["C1", "P1"], 5)
        yield* tree(["P1"], 6)
        yield* event("log.entryAdded", {
          type: "console",
          method: "log",
          level: "info",
          text: "post-tree-before-destroy",
          args: [],
          timestamp: 0,
          source: { context: "P1", realm: "initial" }
        }, 7)
        yield* event("script.realmDestroyed", { realm: "initial" }, 8)
        yield* realms({ P1: [initial] }, 9)
        assert.deepStrictEqual(
          facts.flatMap((fact) => fact._tag === "ConsoleMessage" ? [fact.message.text] : []),
          ["post-tree-before-destroy"]
        )
        assert.isFalse(state.realms.has("initial"))
      }))

    it.effect("replays a console message from a realm already absent from the adoption lookup", () =>
      Effect.gen(function*() {
        const { event, facts, realms, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        yield* event("script.realmCreated", windowRealm("initial"), 2)
        yield* tree(["C1"], 3)
        yield* event("browsingContext.contextCreated", info("P2"), 4)
        yield* tree(["C1", "P1"], 5)
        yield* tree(["P1"], 6)
        yield* event("log.entryAdded", {
          type: "console",
          method: "log",
          level: "info",
          text: "before navigation",
          args: [],
          timestamp: 0,
          source: { context: "P1", realm: "initial" }
        }, 7)
        const navigation = { context: "P1", navigation: "N1", timestamp: 0, url: "https://example.com/" }
        yield* event("browsingContext.navigationStarted", navigation, 8)
        yield* event("script.realmDestroyed", { realm: "initial" }, 9)
        yield* event("browsingContext.navigationCommitted", navigation, 10)
        const current = { ...windowRealm("current"), origin: "https://example.com" }
        yield* event("script.realmCreated", current, 11)
        yield* realms({ P1: [current] }, 12)
        assert.isTrue(state.realms.has("current"))
        assert.isFalse(state.realms.has("initial"))
        assert.deepStrictEqual(
          facts.flatMap((fact) => fact._tag === "ConsoleMessage" ? [fact.message.text] : []),
          ["before navigation"]
        )
      }))

    it.effect("replays a console message and keeps a pre-commit replacement realm on the committed document", () =>
      Effect.gen(function*() {
        const { event, facts, realms, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        yield* event("script.realmCreated", windowRealm("initial"), 2)
        yield* tree(["C1"], 3)
        yield* event("browsingContext.contextCreated", info("P2"), 4)
        yield* tree(["C1", "P1"], 5)
        yield* tree(["P1"], 6)
        yield* event("log.entryAdded", {
          type: "console",
          method: "log",
          level: "info",
          text: "before navigation",
          args: [],
          timestamp: 0,
          source: { context: "P1", realm: "initial" }
        }, 7)
        const navigation = { context: "P1", navigation: "N1", timestamp: 0, url: "https://example.com/" }
        yield* event("browsingContext.navigationStarted", navigation, 8)
        yield* event("script.realmDestroyed", { realm: "initial" }, 9)
        const current = { ...windowRealm("current"), origin: "https://example.com" }
        yield* event("script.realmCreated", current, 10)
        yield* event("browsingContext.navigationCommitted", navigation, 11)
        yield* realms({ P1: [current] }, 12)
        assert.isFalse(state.realms.has("initial"))
        const realm = state.realms.get("current")!
        assert.isDefined(realm)
        assert.deepStrictEqual(
          facts.flatMap((fact) => fact._tag === "ConsoleMessage" ? [fact.message.text] : []),
          ["before navigation"]
        )
        assert.deepStrictEqual(
          facts.flatMap((fact) =>
            fact._tag === "RealmAdded" && fact.realm === realm.id && fact.kind._tag === "Window"
              ? [fact.kind.document]
              : []
          ),
          [state.navigables.get("P1")!.document!.id]
        )
      }))

    it.effect("replays a console message from a child frame destroyed before its snapshot realm lookup fails", () =>
      Effect.gen(function*() {
        const { event, facts, realms, requests, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        const frame = { ...info("F1", "https://example.com/frame"), parent: "P1" as BrowsingContext.BrowsingContext }
        const { parent: _parent, ...nestedFrame } = frame
        yield* event("browsingContext.contextCreated", frame, 2)
        const frameRealm = { ...windowRealm("frame-main", "F1"), origin: "https://example.com" }
        yield* event("script.realmCreated", frameRealm, 3)
        yield* tree(["C1"], 4)
        yield* event("browsingContext.contextCreated", info("P2"), 5)
        yield* tree(["C1", "P1"], 6)
        yield* tree([{ ...info("P1"), children: [nestedFrame] }], 7)
        yield* event("log.entryAdded", {
          type: "console",
          method: "log",
          level: "info",
          text: "from-child",
          args: [],
          timestamp: 0,
          source: { context: "F1", realm: "frame-main" }
        }, 8)
        yield* event("browsingContext.contextDestroyed", frame, 9)
        yield* Effect.yieldNow
        const failed = requests.findIndex((request) =>
          request.method === "script.getRealms" && request.params.context === "F1"
        )
        assert(failed >= 0, "no script.getRealms request for F1")
        yield* Deferred.fail(
          requests.splice(failed, 1)[0]!.reply,
          new Protocol.ProtocolError({
            reason: new Protocol.Rejected({
              method: "script.getRealms",
              reason: "NoSuchFrame",
              code: "no such frame",
              description: "context unavailable"
            })
          })
        )
        yield* realms({ P1: [] }, 10)
        assert.deepStrictEqual(
          facts.flatMap((fact) => fact._tag === "ConsoleMessage" ? [fact.message.text] : []),
          ["from-child"]
        )
        assert.isFalse(state.navigables.has("F1"))
        assert.isFalse(state.realms.has("frame-main"))
      }))

    it.effect("does not hold or settle a late contextCreated for an adapter blank tab", () =>
      Effect.gen(function*() {
        const { event, requests, state } = yield* preloads()
        Windows.of(state).blanks.add("B1")
        let settles = 0
        assert.isFalse(
          Preloads.claim(state, "browsingContext.contextCreated", info("B1", "about:blank"), 1, () => {
            settles++
          })
        )
        assert.strictEqual(settles, 0)
        assert.isFalse(Preloads.holding(state))
        yield* event("browsingContext.contextCreated", info("B1", "about:blank"), 2)
        yield* Effect.yieldNow
        assert.isFalse(Preloads.holding(state))
        assert.isFalse(state.navigables.has("B1"))
        assert.strictEqual(requests.filter((request) => request.method === "browsingContext.getTree").length, 0)
      }))

    it.effect("reports a reconcile-refreshed parked tab at a non-blank URL as adopted on release", () =>
      Effect.gen(function*() {
        const reply = yield* Deferred.make<{ context: string }>()
        const { event, facts, page, realms, state } = yield* preloads(Deferred.await(reply))
        state.adopting = false
        Windows.of(state).pages.set("C1", undefined)
        const closing = yield* Contexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        yield* event("browsingContext.contextCreated", info("T1", "about:blank"), 1)
        Tree.reconcile(state, { contexts: [info("C1", "about:blank"), info("T1", "https://example.com/loaded")] })
        yield* state.buffer.flush
        yield* Deferred.succeed(reply, { context: "spare" })
        yield* Fiber.join(closing)
        yield* state.buffer.flush
        yield* realms({}, 2)
        const id = state.navigables.get("T1")!.id
        assert.deepStrictEqual(
          facts.flatMap((fact) =>
            fact._tag === "DocumentCommitted" && fact.navigable === id ? [fact.createdBy._tag] : []
          ),
          ["Adopted"]
        )
      }))

    it.effect("keeps a privileged replacement announced before the rooted tree reply", () =>
      Effect.gen(function*() {
        const { event, refuse, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        yield* event("script.realmCreated", windowRealm("previous"), 2)
        yield* tree(["C1"], 3)
        yield* event("browsingContext.contextCreated", info("P2"), 4)
        yield* tree(["C1", "P1"], 5)
        yield* event("script.realmDestroyed", { realm: "previous" }, 6)
        yield* event("script.realmCreated", windowRealm("current"), 7)
        yield* tree(["P1"], 8)
        yield* refuse("script.getRealms")
        assert.deepStrictEqual([state.realms.has("previous"), state.realms.has("current")], [false, true])
      }))

    it.effect("settles a parked tab on spare release without a later browser event", () =>
      Effect.gen(function*() {
        const reply = yield* Deferred.make<{ context: string }>()
        const { event, page, state, tree } = yield* preloads(Deferred.await(reply))
        Windows.of(state).pages.set("C1", undefined)
        const closing = yield* Contexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        yield* event("browsingContext.contextCreated", info("T1", "about:blank"), 1)
        yield* Deferred.succeed(reply, { context: "spare" })
        yield* Fiber.join(closing)
        yield* tree(["spare", "T1"], 2)
        assert.isTrue(state.navigables.has("T1"))
      }))

    it.effect("installs a new host bridge on an existing tab whose rebuild realm query is pending", () =>
      Effect.gen(function*() {
        const { installed, realms, state } = yield* preloads()
        Tree.reconcile(state, { contexts: [info("C1"), info("T1")] })
        yield* state.buffer.flush
        const preparing = yield* HostBridge.prepare(state, { _tag: "Browser" }, {
          name: "new-channel",
          token: "token",
          scope: yield* Effect.scope,
          captured: () => Effect.void,
          receive: () => false,
          ended: () => {},
          failed: () => {}
        }).pipe(Effect.forkChild)
        yield* Effect.yieldNow
        yield* realms({ T1: [windowRealm("existing-main", "T1")] }, 2)
        yield* Fiber.join(preparing)
        assert.include(installed, "existing-main")
      }))

    // Firefox's getBrowsingContextInfo serializes nested children with includeParentId: false.
    const nestedTree = () => {
      const { parent: _parent, ...frame } = info("F1", "https://example.com/frame")
      return { ...info("P1"), children: [frame] }
    }

    it.effect("adopts the nested entries of a rooted preload tree as frames", () =>
      Effect.gen(function*() {
        const { event, realms, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        yield* tree(["C1"], 2)
        yield* event("browsingContext.contextCreated", info("P2"), 3)
        yield* tree(["C1", "P1"], 4)
        yield* tree([nestedTree()], 5)
        yield* realms({}, 6)
        assert.strictEqual(state.navigables.get("F1")?.parent?.bidi, "P1")
      }))

    it.effect("restores a nested frame's parent from its position in the resync tree", () =>
      Effect.gen(function*() {
        const { state } = yield* preloads()
        Tree.reconcile(state, { contexts: [info("C1"), nestedTree()] })
        assert.strictEqual(state.navigables.get("F1")?.parent?.bidi, "P1")
      }))

    it.effect("reports the existing nonblank document of an adopted preload as adopted", () =>
      Effect.gen(function*() {
        const { event, facts, realms, state, tree } = yield* preloads()
        // The connection's initial rebuild is over before Firefox makes this tab.
        state.adopting = false
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        yield* tree(["C1"], 2)
        yield* event("browsingContext.contextCreated", info("P2"), 3)
        yield* tree(["C1", "P1"], 4)
        yield* tree(["P1"], 5)
        yield* realms({}, 6)
        const id = state.navigables.get("P1")!.id
        assert.deepStrictEqual(
          facts.flatMap((fact) =>
            fact._tag === "DocumentCommitted" && fact.navigable === id ? [fact.createdBy._tag] : []
          ),
          ["Adopted"]
        )
      }))

    it.effect("lists the worker a hidden preload's snapshot names", () =>
      Effect.gen(function*() {
        const { event, facts, realms, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        yield* tree(["C1"], 2)
        yield* event("browsingContext.contextCreated", info("P2"), 3)
        yield* tree(["C1", "P1"], 4)
        yield* tree([info("P1")], 5)
        const worker = { type: "dedicated-worker", realm: "W1", origin: "null", owners: ["R1"] }
        yield* realms({ P1: [windowRealm("R1"), worker] }, 6)
        assert.deepStrictEqual(
          facts.flatMap((fact) =>
            fact._tag === "RealmAdded" && fact.kind._tag === "Worker" ? [Option.isSome(fact.kind.page)] : []
          ),
          [true]
        )
      }))

    it.effect("hides a preload the tree doesn't list, and adds it once a later tree lists it as a tab", () =>
      Effect.gen(function*() {
        const { event, pages, realms, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        assert.isFalse(state.navigables.has("P1"), "a possible preload entered the model before its tree")
        yield* tree(["C1"], 2)
        yield* event("browsingContext.load", { context: "P1", navigation: null, timestamp: 0, url: "about:newtab" }, 3)
        assert.isFalse(state.navigables.has("P1"), "the hidden preload entered the model")
        // Firefox's new-tab command makes P1 a tab without an event, and preloads the window's next browser
        yield* event("browsingContext.contextCreated", info("P2"), 4)
        yield* tree(["C1", "P1"], 5)
        // Adopted from a snapshot of its own
        yield* tree([info("P1")], 6)
        yield* realms({}, 7)
        assert.isTrue(state.navigables.has("P1"), "the preload a tab took wasn't added")
        assert.isFalse(state.navigables.has("P2"))
        assert.deepStrictEqual(pages(), ["about:newtab"])
      }))

    it.effect("asks for a tree when a hidden preload navigates away from its own page, and adds it at its snapshot's document", () =>
      Effect.gen(function*() {
        const { event, realms, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        yield* tree(["C1"], 2)
        const navigation = { context: "P1", navigation: "N1", timestamp: 0, url: "https://example.com/" }
        yield* event("browsingContext.navigationStarted", navigation, 3)
        assert.isFalse(state.navigables.has("P1"), "a navigation alone added the hidden preload")
        yield* event("browsingContext.navigationCommitted", navigation, 4)
        yield* tree(["C1", "P1"], 5)
        yield* tree([info("P1", navigation.url)], 6)
        yield* realms({}, 7)
        assert.strictEqual(state.navigables.get("P1")?.document?.url, navigation.url)
      }))

    it.effect("adds a real default-context blank tab with its navigation and main realm once its tree lists it", () =>
      Effect.gen(function*() {
        const { event, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("T1", "about:blank"), 1)
        assert.isFalse(state.navigables.has("T1"), "a possible preload entered the model before its tree")
        yield* event("script.realmCreated", { realm: "T1-blank", type: "window", context: "T1", origin: "null" }, 2)
        const navigation = { context: "T1", navigation: "N1", timestamp: 0, url: "https://example.com/" }
        yield* event("browsingContext.navigationStarted", navigation, 4)
        yield* event("script.realmDestroyed", { realm: "T1-blank" }, 5)
        yield* event("script.realmCreated", {
          realm: "T1-main",
          type: "window",
          context: "T1",
          origin: "https://example.com"
        }, 6)
        yield* event("browsingContext.navigationCommitted", navigation, 7)
        // Received before the navigation, applied after it
        yield* tree(["C1", info("T1", "about:blank")], 3)
        const tab = state.navigables.get("T1")
        assert.strictEqual(tab?.document?.url, navigation.url)
        assert.isTrue(state.realms.has("T1-main"), "the tab lost its main realm")
        assert.isFalse(state.realms.get("T1-blank")?.ended === false, "the tab kept its replaced realm")
      }))

    it.effect("adds a context announced at about:newtab that the tree lists", () =>
      Effect.gen(function*() {
        const { event, pages, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("T1"), 1)
        yield* tree(["C1", "T1"], 2)
        assert.isTrue(state.navigables.has("T1"))
        assert.deepStrictEqual(pages(), ["about:newtab"])
      }))

    it.effect("leaves a candidate announced after the tree was received for its own tree", () =>
      Effect.gen(function*() {
        const { event, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        yield* event("browsingContext.contextCreated", info("T2"), 3)
        // P1's tree, received before T2's announcement, can't settle T2
        yield* tree(["C1"], 2)
        yield* tree(["C1", "T2"], 4)
        assert.isFalse(state.navigables.has("P1"))
        assert.isTrue(state.navigables.has("T2"), "a tab announced after a tree was hidden by it")
      }))

    it.effect("ignores a preload destroyed while held, and a hidden one's end", () =>
      Effect.gen(function*() {
        const { event, facts, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        yield* event("browsingContext.contextDestroyed", info("P1"), 2)
        yield* tree(["C1"], 3)
        yield* event("browsingContext.contextCreated", info("P2"), 4)
        yield* tree(["C1"], 5)
        yield* event("browsingContext.contextDestroyed", info("P2"), 6)
        // A rebuild that no longer lists P2 doesn't revive or end it
        Tree.reconcile(state, { contexts: [info("C1", "about:blank")] })
        assert.isFalse(state.navigables.has("P1"))
        assert.isFalse(state.navigables.has("P2"))
        assert.deepStrictEqual(
          facts.filter((fact) => fact._tag === "PageAdded" || fact._tag === "NavigableRemoved").map((fact) =>
            fact._tag
          ),
          ["PageAdded"]
        )
      }))

    it.effect("holds a preload announced at about:blank after its new-tab navigation starts", () =>
      Effect.gen(function*() {
        const { event, state } = yield* preloads()
        // Firefox can start the preload's navigation before announcing its still-blank context.
        yield* event("browsingContext.navigationStarted", {
          context: "P1",
          navigation: "N1",
          timestamp: 0,
          url: "about:newtab",
          userContext: null
        }, 1)
        yield* event("browsingContext.contextCreated", info("P1", "about:blank"), 2)
        assert.isFalse(state.navigables.has("P1"), "a still-blank hidden preload entered the model")
      }))

    it.effect("ignores the unannounced startup preload's navigation and realm events", () =>
      Effect.gen(function*() {
        const { event, state } = yield* preloads()
        const navigation = {
          context: "startup-preload",
          navigation: "N1",
          timestamp: 0,
          url: "about:newtab",
          userContext: null
        }
        yield* event("browsingContext.navigationStarted", navigation, 1)
        yield* event("script.realmCreated", {
          realm: "startup-realm",
          type: "window",
          context: "startup-preload",
          origin: "null"
        }, 2)
        yield* event("browsingContext.navigationCommitted", navigation, 3)
        yield* event("browsingContext.domContentLoaded", navigation, 4)
        yield* event("browsingContext.load", navigation, 5)
        assert.isFalse(state.navigables.has("startup-preload"))
        assert.isFalse(state.realms.has("startup-realm"))
      }))

    it.effect("adopts the main realm a hidden preload's snapshot reports when a tab takes it", () =>
      Effect.gen(function*() {
        const { event, realms, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        yield* tree(["C1"], 2)
        yield* event("script.realmCreated", {
          realm: "preload-realm",
          type: "window",
          context: "P1",
          origin: "null"
        }, 3)
        yield* event("browsingContext.contextCreated", info("P2"), 4)
        yield* tree(["C1", "P1"], 5)
        yield* tree([info("P1")], 6)
        // Announced while hidden, so dropped, and reported by the snapshot
        yield* realms({ P1: [{ realm: "preload-realm", type: "window", context: "P1", origin: "null" }] }, 7)
        assert.isTrue(state.realms.has("preload-realm"), "the adopted tab lost its existing main realm")
      }))

    it.effect("drops a hidden preload's recording, and adopts it from a snapshot with its realms and later events", () =>
      Effect.gen(function*() {
        const { event, realms, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        // Recorded while it settles, dropped once the tree hides it
        yield* event("script.realmCreated", { realm: "recorded", type: "window", context: "P1", origin: "null" }, 2)
        yield* tree(["C1"], 3)
        yield* event("browsingContext.contextCreated", info("P2"), 4)
        yield* tree(["C1", "P1"], 5)
        assert.isFalse(state.navigables.has("P1"), "a hidden preload was adopted before its snapshot")
        yield* tree([info("P1")], 6)
        // Received after the snapshot's tree, while its realms are asked for
        const navigation = { context: "P1", navigation: "N1", timestamp: 0, url: "https://example.com/" }
        yield* event("browsingContext.navigationStarted", navigation, 7)
        yield* event("browsingContext.navigationCommitted", navigation, 8)
        assert.isFalse(state.navigables.has("P1"), "a context was adopted before its snapshot's realms")
        yield* realms({ P1: [{ realm: "snapshot", type: "window", context: "P1", origin: "null" }] }, 9)
        assert.isTrue(state.realms.has("snapshot"), "the snapshot's realm wasn't added")
        assert.isFalse(state.realms.has("recorded"), "a hidden preload's recording was replayed")
        assert.strictEqual(state.navigables.get("P1")?.document?.url, navigation.url)
      }))

    it.effect("adds a context first seen in a rebuild's tree with its realms", () =>
      Effect.gen(function*() {
        const { realms, state } = yield* preloads()
        Tree.reconcile(state, { contexts: [info("C1", "about:blank"), info("T1", "https://example.com/")] })
        yield* state.buffer.flush
        yield* realms({
          T1: [{ realm: "rebuilt", type: "window", context: "T1", origin: "https://example.com" }]
        }, 1)
        assert.strictEqual(state.realms.get("rebuilt")?.navigable, state.navigables.get("T1"))
      }))

    it.effect("does not revive a held frame destroyed after the settle tree was received", () =>
      Effect.gen(function*() {
        const { event, state, tree } = yield* preloads()
        const frame = { ...info("F1", "about:blank"), parent: "T1" as BrowsingContext.BrowsingContext }
        yield* event("browsingContext.contextCreated", info("T1"), 1)
        yield* event("browsingContext.contextCreated", frame, 2)
        // buffer.run applies after events received since the tree reply as well.
        yield* event("browsingContext.contextDestroyed", frame, 4)
        yield* tree(["C1", { ...info("T1"), children: [frame] }], 3)
        assert.isTrue(state.navigables.has("T1"))
        assert.isFalse(state.navigables.has("F1"), "the stale tree revived the destroyed frame")
      }))

    it.effect("keeps a real tab's navigation folded after the settle tree was received", () =>
      Effect.gen(function*() {
        const { event, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("T1"), 1)
        const navigation = { context: "T1", navigation: "N1", timestamp: 0, url: "https://example.com/" }
        yield* event("browsingContext.navigationStarted", navigation, 3)
        yield* event("browsingContext.navigationCommitted", navigation, 4)
        yield* tree(["C1", "T1"], 2)
        assert.strictEqual(state.navigables.get("T1")!.document!.url, navigation.url)
      }))

    it.effect("does not revive a held tab destroyed after the settle tree was received", () =>
      Effect.gen(function*() {
        const { event, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("T1"), 1)
        yield* event("browsingContext.contextDestroyed", info("T1"), 3)
        yield* tree(["C1", "T1"], 2)
        assert.isFalse(state.navigables.has("T1"))
      }))

    it.effect("replays held network, console and prompt events exactly once", () =>
      Effect.gen(function*() {
        const { event, state, tree, facts } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        yield* event("script.realmCreated", {
          realm: "held-main",
          type: "window",
          context: "P1",
          origin: "null"
        }, 2)
        yield* event("network.beforeRequestSent", {
          context: "P1",
          navigation: null,
          timestamp: 0,
          redirectCount: 0,
          isBlocked: false,
          request: { request: "held-request", url: "https://example.com/", method: "GET", headers: [], bodySize: 0 }
        }, 3)
        yield* event("log.entryAdded", {
          type: "console",
          method: "log",
          level: "info",
          text: "held-log",
          args: [],
          timestamp: 0,
          source: { context: "P1", realm: "held-main" }
        }, 4)
        yield* event("browsingContext.userPromptOpened", {
          context: "P1",
          type: "alert",
          message: "held-prompt",
          defaultValue: ""
        }, 5)
        const selected = () =>
          facts.filter((fact) => ["RequestSent", "ConsoleMessage", "ObligationOpened"].includes(fact._tag))
        assert.isEmpty(selected())
        yield* tree(["C1", "P1"], 6)
        assert.deepStrictEqual(selected().map((fact) => fact._tag), [
          "RequestSent",
          "ConsoleMessage",
          "ObligationOpened"
        ])
        Tree.reconcile(state, { contexts: [info("C1", "about:blank"), info("P1")] })
        assert.strictEqual(selected().length, 3)
      }))

    it.effect("holds a dedicated worker until its recorded owner is adopted", () =>
      Effect.gen(function*() {
        const { event, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        yield* event("script.realmCreated", {
          realm: "held-main",
          type: "window",
          context: "P1",
          origin: "https://example.com"
        }, 2)
        yield* event("script.realmCreated", {
          realm: "held-worker",
          type: "dedicated-worker",
          owners: ["held-main"],
          origin: "https://example.com/worker.js"
        }, 3)
        assert.isFalse(state.realms.has("held-worker"), "the worker escaped before its page was adopted")
        yield* tree(["C1", "P1"], 4)
        const worker = state.realms.get("held-worker")!
        assert.strictEqual(worker.owner, state.realms.get("held-main"))
        assert.strictEqual(state.workerPages.get(worker), state.navigables.get("P1"))
      }))

    it.effect("records a held page's blank frame while an internal blank tab is being created", () =>
      Effect.gen(function*() {
        const { event, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        Windows.of(state).pending = 1
        yield* event("browsingContext.contextCreated", {
          ...info("F1", "about:blank"),
          parent: "P1"
        }, 2)
        Windows.of(state).pending = 0
        yield* tree(["C1", "P1"], 3)
        assert.isTrue(state.navigables.has("F1"), "the pending internal tab bypassed recording of the frame")
      }))

    it.effect("uses the resync tree's current document when adopting a recorded context", () =>
      Effect.gen(function*() {
        const { event, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        yield* tree(["C1"], 2)
        // A lost resync discards events through its snapshot; the snapshot has the later navigation.
        Tree.reconcile(state, { contexts: [info("C1", "about:blank"), info("P1", "https://example.com/current")] })
        assert.strictEqual(state.navigables.get("P1")!.document!.url, "https://example.com/current")
      }))

    it.effect("adds a hidden preload a rebuild from the tree lists", () =>
      Effect.gen(function*() {
        const { event, state, tree } = yield* preloads()
        yield* event("browsingContext.contextCreated", info("P1"), 1)
        yield* tree(["C1"], 2)
        Tree.reconcile(state, { contexts: [info("C1", "about:blank"), info("P1")] })
        assert.isTrue(state.navigables.has("P1"))
        // Its end now closes it as a page
        yield* event("browsingContext.contextDestroyed", info("P1"), 3)
        assert.isFalse(state.navigables.has("P1"))
      }))
  })

  it.effect("does not add two spares when a popup closes during its owned window's spare creation", () =>
    Effect.gen(function*() {
      const requested = yield* Deferred.make<void>()
      const answer = yield* Deferred.make<void>()
      const secondStarted = yield* Deferred.make<void>()
      const info = (context: string) => ({
        context: context as BrowsingContext.BrowsingContext,
        userContext: "default" as BrowsingContext.Info["userContext"],
        originalOpener: null,
        clientWindow: "window" as BrowsingContext.Info["clientWindow"],
        url: "about:blank",
        children: null,
        parent: null
      })
      const popup = { ...info("C2"), originalOpener: "C1" as BrowsingContext.BrowsingContext }
      const tabs = [info("C1"), popup]
      let creates = 0
      const world = yield* withPage({
        "browsingContext.getTree": Effect.sync(() => ({ contexts: [...tabs] })),
        "browsingContext.create": Effect.gen(function*() {
          const context = `blank-${++creates}`
          if (creates === 1) {
            yield* Deferred.succeed(requested, undefined)
            yield* Deferred.await(answer)
          }
          tabs.push(info(context))
          return { context }
        }),
        "browsingContext.close": {}
      })
      const { state } = world
      // An attached Firefox can open popups as tabs in their opener's window.
      const opened = Tree.addNavigable(state, popup, false)!
      Windows.of(state).pages.set("C1", undefined)
      const first = yield* Contexts.closePage(state, world.page.id, { runBeforeUnload: false }).pipe(Effect.forkChild)
      yield* Deferred.await(requested)
      const second = yield* Effect.gen(function*() {
        yield* Deferred.succeed(secondStarted, undefined)
        yield* Contexts.closePage(state, opened.id, { runBeforeUnload: false })
      }).pipe(Effect.forkChild)
      yield* Deferred.await(secondStarted)
      yield* Effect.yieldNow
      yield* Deferred.succeed(answer, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(second)
      assert.strictEqual(creates, 1, "one physical window must not acquire two reusable spare tabs")
    }))

  it.effect("does not add two spares when an owned window's page closes during its popup's tab count", () =>
    Effect.gen(function*() {
      const counting = yield* Deferred.make<void>()
      const answer = yield* Deferred.make<void>()
      const info = (context: string) => ({
        context: context as BrowsingContext.BrowsingContext,
        userContext: "default" as BrowsingContext.Info["userContext"],
        originalOpener: null,
        clientWindow: "window" as BrowsingContext.Info["clientWindow"],
        url: "about:blank",
        children: null,
        parent: null
      })
      const popup = { ...info("C2"), originalOpener: "C1" as BrowsingContext.BrowsingContext }
      const tabs = [info("C1"), popup]
      let creates = 0
      const world = yield* withPage({
        "browsingContext.getTree": Effect.gen(function*() {
          const contexts = [...tabs]
          yield* Deferred.succeed(counting, undefined)
          yield* Deferred.await(answer)
          return { contexts }
        }),
        "browsingContext.create": Effect.sync(() => {
          const context = `blank-${++creates}`
          tabs.push(info(context))
          return { context }
        }),
        "browsingContext.close": {}
      })
      const { state } = world
      const opened = Tree.addNavigable(state, popup, false)!
      Windows.of(state).pages.set("C1", undefined)
      const first = yield* Contexts.closePage(state, opened.id, { runBeforeUnload: false }).pipe(Effect.forkChild)
      yield* Deferred.await(counting)
      const second = yield* Contexts.closePage(state, world.page.id, { runBeforeUnload: false }).pipe(Effect.forkChild)
      // The page's close waits for no other's count: it has its tab, which the tree read before doesn't list
      yield* Fiber.join(second)
      yield* Deferred.succeed(answer, undefined)
      yield* Fiber.join(first)
      assert.strictEqual(creates, 1, "one physical window must not acquire two reusable spare tabs")
      assert.strictEqual(Windows.of(state).pages.get("C1"), "blank-1", "the owned page keeps its window")
    }))

  it.effect("closes a window's blank tab whose creation is in flight as Strider disconnects", () =>
    Effect.gen(function*() {
      const requested = yield* Deferred.make<void>()
      const answer = yield* Deferred.make<void>()
      const world = yield* withPage({
        "browsingContext.create": Deferred.succeed(requested, undefined).pipe(
          Effect.andThen(Deferred.await(answer)),
          Effect.as({ context: "blank" })
        )
      })
      const { commands, state } = world
      Windows.of(state).pages.set("C1", undefined)
      // The close waits for the blank tab's creation, and then for its own reply
      const page = yield* Effect.forkChild(
        Contexts.closePage(state, world.page.id, { runBeforeUnload: false }),
        { startImmediately: true }
      )
      yield* Deferred.await(requested)
      const closing = yield* Effect.forkChild(Windows.closeAll(state))
      yield* Effect.yieldNow
      const closed = () =>
        commands.flatMap((command) =>
          command.method === "browsingContext.close" ? [(command.params as { context: string }).context] : []
        )
      assert.isUndefined(closing.pollUnsafe(), "the disconnect must wait for the blank tab's creation")
      assert.notInclude(closed(), "blank")
      yield* Deferred.succeed(answer, undefined)
      yield* Fiber.join(closing)
      yield* Fiber.join(page)
      assert.include(closed(), "blank", "the blank tab created during the disconnect must close")
    }))

  it.effect("returns from a close without the beforeunload prompt once the browser answers it", () =>
    Effect.gen(function*() {
      const requested = yield* Deferred.make<void>()
      const answer = yield* Deferred.make<void>()
      const world = yield* withPage({
        // The browser has another tab, so the page's close isn't of its last one
        "browsingContext.getTree": { contexts: [{ context: "C1" }, { context: "other" }] },
        "browsingContext.close": Deferred.succeed(requested, undefined).pipe(Effect.andThen(Deferred.await(answer)))
      })
      const closing = yield* Effect.forkChild(
        Contexts.closePage(world.state, world.page.id, { runBeforeUnload: false }),
        { startImmediately: true }
      )
      yield* Deferred.await(requested)
      yield* Effect.yieldNow
      assert.isUndefined(closing.pollUnsafe(), "the close returned before the browser answered it")
      yield* Deferred.succeed(answer, undefined)
      yield* Fiber.join(closing)
    }))

  it.effect("keeps the active document usable after prospective realms are destroyed without commit", () =>
    Effect.gen(function*() {
      const { document, page, realm, state } = yield* withPage({
        "script.evaluate": { type: "success", realm: "active-tools", result: { type: "number", value: 0 } }
      })
      const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
      const created = (id: string, sandbox?: string) =>
        handlers.apply("script.realmCreated", {
          realm: id,
          context: page.bidi,
          type: "window",
          origin: "null",
          sandbox
        }, { state })
      const navigation = { context: page.bidi, navigation: "aborted", url: "http://next.example/", timestamp: 1 }
      handlers.apply("browsingContext.navigationStarted", navigation, { state })
      // A lifecycle boundary probe, not a replay of the recorded navigation.
      created("prospective-main")
      created("prospective-tools", "tools")
      handlers.apply("script.realmDestroyed", { realm: "prospective-main" }, { state })
      handlers.apply("script.realmDestroyed", { realm: "prospective-tools" }, { state })
      handlers.apply("browsingContext.navigationAborted", navigation, { state })
      created("active-tools", "tools")
      yield* state.buffer.flush
      assert.strictEqual(page.document, document)
      assert.isEmpty(page.pendingRealms)
      assert.strictEqual(yield* Evaluation.realm(state, document.id, { _tag: "Main" }), realm.id)
      assert.strictEqual(
        yield* Evaluation.realm(state, document.id, { _tag: "Isolated", name: "tools" }),
        state.realms.get("active-tools")!.id
      )
    }))

  it.effect("takes a main realm for the same window when nothing could commit another document", () =>
    Effect.gen(function*() {
      const { document, page, realm, state } = yield* withPage({
        "script.evaluate": { type: "success", realm: "tools-again", result: { type: "number", value: 0 } }
      })
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const created = (id: string, sandbox?: string) =>
        handlers.apply("script.realmCreated", {
          realm: id,
          context: page.bidi,
          type: "window",
          origin: "null",
          sandbox
        }, { state })
      created("tools", "tools")
      // A link navigation that became a download, then Firefox's new realm for the same window
      const navigation = { context: page.bidi, navigation: "N1", url: "http://127.0.0.1/download", timestamp: 1 }
      handlers.apply("browsingContext.navigationStarted", navigation, { state })
      handlers.apply("browsingContext.downloadWillBegin", {
        ...navigation,
        download: "D1",
        suggestedFilename: "file.txt"
      }, { state })
      created("same-window")
      created("tools-again", "tools")
      yield* state.buffer.flush
      assert.strictEqual(page.document, document)
      assert.isEmpty(page.pendingRealms)
      assert.isTrue(realm.ended)
      assert.isTrue(state.realms.get("tools") === undefined)
      assert.strictEqual(
        yield* Evaluation.realm(state, document.id, { _tag: "Main" }),
        state.realms.get("same-window")!.id
      )
      assert.strictEqual(
        yield* Evaluation.realm(state, document.id, { _tag: "Isolated", name: "tools" }),
        state.realms.get("tools-again")!.id
      )
    }))

  /** Announces a dedicated worker as Firefox does, naming the realm that started it. */
  const startWorker = (handlers: Kit.Handlers<State.Event>, state: State.State, realm: string, owner: string) =>
    handlers.apply("script.realmCreated", {
      realm,
      type: "dedicated-worker",
      origin: `http://127.0.0.1/${realm}.js`,
      owners: [owner]
    }, { state })

  for (
    const [ending, reason] of [
      ["realm is destroyed", new Target.RealmDestroyed({})],
      ["page's context is destroyed", new Target.PageClosed({ by: "script" })]
    ] as const
  ) {
    it.effect(`ends a realm's dedicated workers, and theirs, once when its ${ending}`, () =>
      Effect.gen(function*() {
        const { facts, page, realm, state } = yield* withPage()
        const handlers = Contexts.register(Evaluation.register(Kit.handlers<State.Event>()))
        startWorker(handlers, state, "outer", realm.bidi)
        startWorker(handlers, state, "nested", "outer")
        // Its owner is a realm the adapter never heard of
        startWorker(handlers, state, "stranger", "unknown")
        const outer = state.realms.get("outer")!
        const nested = state.realms.get("nested")!
        const stranger = state.realms.get("stranger")!
        if (ending === "realm is destroyed") {
          handlers.apply("script.realmDestroyed", { realm: realm.bidi }, { state })
        } else {
          handlers.apply("browsingContext.contextDestroyed", {
            context: page.bidi,
            url: "about:blank",
            userContext: "default",
            originalOpener: null,
            children: null
          }, { state })
        }
        // Firefox can still report one's end after its owner's
        handlers.apply("script.realmDestroyed", { realm: "nested" }, { state })
        handlers.apply("script.realmDestroyed", { realm: "outer" }, { state })
        yield* state.buffer.flush
        assert.deepStrictEqual(
          facts.flatMap((fact) => fact._tag === "RealmRemoved" ? [[fact.realm, fact.reason]] : []),
          [[nested.id, reason], [outer.id, reason], [realm.id, reason]]
        )
        assert.isFalse(stranger.ended)
        assert.deepStrictEqual([...state.realms.keys()], ["stranger"])
        assert.strictEqual(state.workerPages.size, 0)
      }))
  }

  // Firefox reports the next document's commit before the replaced window's `script.realmDestroyed`
  const nextPage = "http://next.example/"

  /** Commits `nextPage` with a realm of its own, pending until the commit, and no word yet of the old window's end. */
  const commitNextPage = (handlers: Kit.Handlers<State.Event>, state: State.State, context: string) => {
    const navigation = { context, navigation: "next", url: nextPage, timestamp: 2 }
    handlers.apply("browsingContext.navigationStarted", navigation, { state })
    handlers.apply("script.realmCreated", {
      realm: "next-window",
      context,
      type: "window",
      origin: "http://next.example"
    }, { state })
    handlers.apply("browsingContext.navigationCommitted", navigation, { state })
  }

  /** A download, after which Firefox reports the same window under the realm id `same-window`. */
  const downloadInWindow = (handlers: Kit.Handlers<State.Event>, state: State.State, context: string) => {
    const download = { context, navigation: "download", url: "http://127.0.0.1/download", timestamp: 1 }
    handlers.apply("browsingContext.navigationStarted", download, { state })
    handlers.apply("browsingContext.downloadWillBegin", {
      ...download,
      download: "D1",
      suggestedFilename: "file.txt"
    }, { state })
    handlers.apply("script.realmCreated", { realm: "same-window", context, type: "window", origin: "null" }, { state })
  }

  /** The workers the facts leave on a page. */
  const listedWorkers = (facts: ReadonlyArray<Adapter.Fact>, page: Target.NavigableId) => {
    const listed = new Set<Target.RealmId>()
    for (const fact of facts) {
      if (fact._tag === "RealmAdded" && fact.kind._tag === "Worker") {
        if (Option.getOrUndefined(fact.kind.page) === page) listed.add(fact.realm)
      } else if (fact._tag === "RealmRemoved") listed.delete(fact.realm)
    }
    return [...listed]
  }

  const nextPageHandlers = () =>
    Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))

  for (const window of ["as first announced", "under a new realm id after a download"] as const) {
    it.effect(`ends a replaced window's dedicated workers before the commit, the window ${window}`, () =>
      Effect.gen(function*() {
        const { facts, page, realm, state } = yield* withPage()
        const handlers = nextPageHandlers()
        startWorker(handlers, state, "outer", realm.bidi)
        startWorker(handlers, state, "nested", "outer")
        if (window === "under a new realm id after a download") {
          downloadInWindow(handlers, state, page.bidi)
          // Firefox still names the window's first realm id as the owner
          startWorker(handlers, state, "second", realm.bidi)
        }
        const workers = [...state.workerPages.keys()]
        commitNextPage(handlers, state, page.bidi)
        yield* state.buffer.flush
        const committed = facts.findIndex((fact) => fact._tag === "DocumentCommitted" && fact.url === nextPage)
        assert.isAtLeast(committed, 0)
        const removed = facts.slice(0, committed).flatMap((fact) => fact._tag === "RealmRemoved" ? [fact.realm] : [])
        assert.deepStrictEqual(
          workers.map((worker) => [worker.bidi, removed.includes(worker.id)]),
          workers.map((worker) => [worker.bidi, true])
        )
        assert.isEmpty(listedWorkers(facts, page.id))
      }))
  }

  for (const owner of ["own realm id", "earlier realm id"] as const) {
    it.effect(`lists no worker announced after the commit that names a replaced window by its ${owner}`, () =>
      Effect.gen(function*() {
        const { facts, page, realm, state } = yield* withPage()
        const handlers = nextPageHandlers()
        if (owner === "earlier realm id") downloadInWindow(handlers, state, page.bidi)
        commitNextPage(handlers, state, page.bidi)
        startWorker(handlers, state, "late", realm.bidi)
        yield* state.buffer.flush
        assert.isEmpty(listedWorkers(facts, page.id))
      }))
  }

  it.effect("keeps the worker of an initial about:blank whose realms the commit reuses", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage()
      const handlers = nextPageHandlers()
      startWorker(handlers, state, "worker", realm.bidi)
      const worker = state.realms.get("worker")!
      const navigation = { context: page.bidi, navigation: "next", url: nextPage, timestamp: 2 }
      handlers.apply("browsingContext.navigationStarted", navigation, { state })
      handlers.apply("browsingContext.navigationCommitted", navigation, { state })
      yield* state.buffer.flush
      assert.isTrue(page.document!.realms.has(realm))
      assert.deepStrictEqual(listedWorkers(facts, page.id), [worker.id])
    }))

  it.effect("keeps a worker of the next document's pending realm through its commit", () =>
    Effect.gen(function*() {
      const { facts, page, state } = yield* withPage()
      const handlers = nextPageHandlers()
      const navigation = { context: page.bidi, navigation: "next", url: nextPage, timestamp: 2 }
      handlers.apply("browsingContext.navigationStarted", navigation, { state })
      handlers.apply("script.realmCreated", {
        realm: "next-window",
        context: page.bidi,
        type: "window",
        origin: "http://next.example"
      }, { state })
      startWorker(handlers, state, "worker", "next-window")
      const worker = state.realms.get("worker")!
      handlers.apply("browsingContext.navigationCommitted", navigation, { state })
      yield* state.buffer.flush
      assert.isFalse(worker.ended)
      assert.deepStrictEqual(listedWorkers(facts, page.id), [worker.id])
    }))

  for (const withWorker of [true, false]) {
    const having = withWorker ? "had a dedicated worker" : "had no worker"
    it.effect(`reports a replaced window's late console message when it ${having}`, () =>
      Effect.gen(function*() {
        const { facts, page, realm, state } = yield* withPage()
        const handlers = nextPageHandlers()
        if (withWorker) startWorker(handlers, state, "worker", realm.bidi)
        commitNextPage(handlers, state, page.bidi)
        handlers.apply("log.entryAdded", {
          type: "console",
          level: "info",
          method: "log",
          args: [{ type: "string", value: "late" }],
          text: "late",
          timestamp: 3,
          source: { realm: realm.bidi, context: page.bidi }
        }, { state })
        yield* state.buffer.flush
        assert.deepStrictEqual(
          facts.flatMap((fact) =>
            fact._tag === "ConsoleMessage" ? [{ text: fact.message.text, frame: fact.message.frame }] : []
          ),
          // A worker's messages come under its owner's realm, so that window's can't name a frame
          [{ text: "late", frame: withWorker ? Option.none() : Option.some(page.id) }]
        )
      }))
  }

  it.effect("names no frame for a replaced window's console message when its worker was announced late", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage()
      const handlers = nextPageHandlers()
      commitNextPage(handlers, state, page.bidi)
      startWorker(handlers, state, "late", realm.bidi)
      handlers.apply("log.entryAdded", {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "late" }],
        text: "late",
        timestamp: 3,
        source: { realm: realm.bidi, context: page.bidi }
      }, { state })
      yield* state.buffer.flush
      assert.deepStrictEqual(
        facts.flatMap((fact) =>
          fact._tag === "ConsoleMessage" ? [{ text: fact.message.text, frame: fact.message.frame }] : []
        ),
        [{ text: "late", frame: Option.none() }]
      )
    }))

  /** An iframe under `parent`, with a window realm and a dedicated worker of its own, `<context>-worker`. */
  const addFrame = (handlers: Kit.Handlers<State.Event>, state: State.State, context: string, parent: string) => {
    handlers.apply("browsingContext.contextCreated", {
      context,
      parent,
      userContext: "default",
      originalOpener: null,
      clientWindow: "window",
      url: "about:blank",
      children: null
    }, { state })
    handlers.apply("script.realmCreated", { realm: `${context}-window`, context, type: "window", origin: "null" }, {
      state
    })
    startWorker(handlers, state, `${context}-worker`, `${context}-window`)
    return { navigable: state.navigables.get(context)!, worker: state.realms.get(`${context}-worker`)! }
  }

  const destroyFrame = (handlers: Kit.Handlers<State.Event>, state: State.State, context: string, parent: string) =>
    handlers.apply("browsingContext.contextDestroyed", {
      context,
      parent,
      userContext: "default",
      originalOpener: null,
      clientWindow: "window",
      url: "about:blank",
      children: null
    }, { state })

  /** The navigables and workers removed before the fact at `end`. */
  const removedBefore = (facts: ReadonlyArray<Adapter.Fact>, end: number) => ({
    navigables: facts.slice(0, end).flatMap((fact) => fact._tag === "NavigableRemoved" ? [fact.navigable] : []),
    realms: facts.slice(0, end).flatMap((fact) => fact._tag === "RealmRemoved" ? [fact.realm] : [])
  })

  const committedNextPage = (facts: ReadonlyArray<Adapter.Fact>) => {
    const committed = facts.findIndex((fact) => fact._tag === "DocumentCommitted" && fact.url === nextPage)
    assert.isAtLeast(committed, 0)
    return committed
  }

  it.effect("ends a replaced page's iframes, nested ones, and their workers before the commit", () =>
    Effect.gen(function*() {
      const { facts, page, state } = yield* withPage()
      const handlers = nextPageHandlers()
      const child = addFrame(handlers, state, "F1", page.bidi)
      const nested = addFrame(handlers, state, "F2", "F1")
      // No `contextDestroyed` yet for either
      commitNextPage(handlers, state, page.bidi)
      yield* state.buffer.flush
      const removed = removedBefore(facts, committedNextPage(facts))
      assert.sameMembers(removed.navigables, [child.navigable.id, nested.navigable.id])
      assert.includeMembers(removed.realms, [child.worker.id, nested.worker.id])
      assert.isEmpty(listedWorkers(facts, page.id))
    }))

  it.effect("ends the iframes of a replaced iframe document, and both documents' workers, before its commit", () =>
    Effect.gen(function*() {
      const { facts, page, state } = yield* withPage()
      const handlers = nextPageHandlers()
      const child = addFrame(handlers, state, "F1", page.bidi)
      const nested = addFrame(handlers, state, "F2", "F1")
      commitNextPage(handlers, state, "F1")
      yield* state.buffer.flush
      const removed = removedBefore(facts, committedNextPage(facts))
      assert.sameMembers(removed.navigables, [nested.navigable.id])
      assert.includeMembers(removed.realms, [child.worker.id, nested.worker.id])
      assert.isEmpty(listedWorkers(facts, page.id))
    }))

  it.effect("removes a replaced page's iframes once when their contextDestroyed comes after the commit", () =>
    Effect.gen(function*() {
      const { facts, page, state } = yield* withPage()
      const handlers = nextPageHandlers()
      const child = addFrame(handlers, state, "F1", page.bidi)
      const nested = addFrame(handlers, state, "F2", "F1")
      commitNextPage(handlers, state, page.bidi)
      destroyFrame(handlers, state, "F2", "F1")
      destroyFrame(handlers, state, "F1", page.bidi)
      yield* state.buffer.flush
      const removed = removedBefore(facts, facts.length)
      assert.sameMembers(removed.navigables, [child.navigable.id, nested.navigable.id])
      assert.sameMembers(
        removed.realms.filter((realm) => realm === child.worker.id || realm === nested.worker.id),
        [child.worker.id, nested.worker.id]
      )
    }))

  it.effect("keeps the iframe of an initial about:blank whose realms the commit reuses", () =>
    Effect.gen(function*() {
      const { facts, page, state } = yield* withPage()
      const handlers = nextPageHandlers()
      const child = addFrame(handlers, state, "F1", page.bidi)
      const navigation = { context: page.bidi, navigation: "next", url: nextPage, timestamp: 2 }
      handlers.apply("browsingContext.navigationStarted", navigation, { state })
      handlers.apply("browsingContext.navigationCommitted", navigation, { state })
      yield* state.buffer.flush
      committedNextPage(facts)
      assert.isEmpty(removedBefore(facts, facts.length).navigables)
      assert.strictEqual(state.navigables.get("F1"), child.navigable)
      assert.deepStrictEqual(listedWorkers(facts, page.id), [child.worker.id])
    }))

  it.effect("ends a dedicated worker whose owner ends before its document commits", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage()
      const handlers = Evaluation.register(Kit.handlers<State.Event>())
      handlers.apply("script.realmCreated", {
        realm: "next",
        context: page.bidi,
        type: "window",
        origin: "http://next.example"
      }, { state })
      startWorker(handlers, state, "worker", "next")
      const worker = state.realms.get("worker")!
      handlers.apply("script.realmDestroyed", { realm: "next" }, { state })
      yield* state.buffer.flush
      assert.deepStrictEqual(
        facts.flatMap((fact) => fact._tag === "RealmRemoved" ? [fact.realm] : []),
        [worker.id]
      )
      assert.isFalse(realm.ended)
    }))

  it.effect("keeps a window's dedicated workers when a download leaves it under a new realm", () =>
    Effect.gen(function*() {
      const { page, realm, state } = yield* withPage()
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      startWorker(handlers, state, "worker", realm.bidi)
      const worker = state.realms.get("worker")!
      const navigation = { context: page.bidi, navigation: "N1", url: "http://127.0.0.1/download", timestamp: 1 }
      handlers.apply("browsingContext.navigationStarted", navigation, { state })
      handlers.apply("browsingContext.downloadWillBegin", {
        ...navigation,
        download: "D1",
        suggestedFilename: "file.txt"
      }, { state })
      handlers.apply("script.realmCreated", {
        realm: "same-window",
        context: page.bidi,
        type: "window",
        origin: "null"
      }, { state })
      assert.isTrue(realm.ended)
      assert.isFalse(worker.ended)
      handlers.apply("script.realmDestroyed", { realm: "same-window" }, { state })
      assert.isTrue(worker.ended)
    }))

  it.effect("keeps a worker when a download gives its window a new realm before navigate replies", () =>
    Effect.gen(function*() {
      const sent = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<void>()
      const url = "http://127.0.0.1/download"
      const { page, realm, state } = yield* withPage({
        "browsingContext.navigate": Deferred.succeed(sent, undefined).pipe(
          Effect.andThen(Deferred.await(reply)),
          Effect.as({ navigation: "N1", url })
        )
      }, {
        "script.callFunction": () =>
          new Protocol.ProtocolError({
            reason: new Protocol.Rejected({
              method: "script.callFunction",
              reason: "NoSuchFrame",
              code: "no such frame",
              description: "Realm with id R1 not found"
            })
          })
      })
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      startWorker(handlers, state, "worker", realm.bidi)
      const worker = state.realms.get("worker")!
      const navigate = yield* Navigation.navigate(state, page.id, url, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      }).pipe(Effect.forkChild)
      yield* Deferred.await(sent)
      const navigation = { context: page.bidi, navigation: "N1", url, timestamp: 1 }
      handlers.apply("browsingContext.navigationStarted", navigation, { state })
      handlers.apply("browsingContext.downloadWillBegin", {
        ...navigation,
        download: "D1",
        suggestedFilename: "file.txt"
      }, { state })
      handlers.apply("script.realmCreated", {
        realm: "same-window",
        context: page.bidi,
        type: "window",
        origin: "null"
      }, { state })
      yield* Deferred.succeed(reply, undefined)
      yield* Fiber.join(navigate)
      // Firefox rejects a call addressed to the old window id while the worker continues running.
      yield* Evaluation.evaluate(state, realm.id, {
        functionDeclaration: "() => document.URL",
        arguments: [],
        awaitPromise: true,
        result: "value",
        userActivation: false
      }).pipe(Effect.flip)
      assert.isFalse(worker.ended, "the download left the worker running")
      handlers.apply("script.realmDestroyed", { realm: "same-window" }, { state })
      assert.isTrue(worker.ended, "the worker ends with the surviving window")
    }))

  for (const outcome of ["a download", "no content"] as const) {
    it.effect(`takes a window's new realm that came during a navigation that ended as ${outcome}`, () =>
      Effect.gen(function*() {
        const { document, page, realm, state } = yield* withPage()
        const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
        startWorker(handlers, state, "worker", realm.bidi)
        const worker = state.realms.get("worker")!
        const start = (navigation: string, url: string, timestamp: number) => {
          const params = { context: page.bidi, navigation, url, timestamp }
          handlers.apply("browsingContext.navigationStarted", params, { state })
          return params
        }
        const download = (params: ReturnType<typeof start>) =>
          handlers.apply("browsingContext.downloadWillBegin", {
            ...params,
            download: params.navigation,
            suggestedFilename: "file.txt"
          }, { state })
        download(start("N1", "http://127.0.0.1/download", 1))
        const second = start("N2", "http://127.0.0.1/second", 2)
        handlers.apply("script.realmCreated", {
          realm: "same-window",
          context: page.bidi,
          type: "window",
          origin: "null"
        }, { state })
        const next = state.realms.get("same-window")!
        assert.isTrue(next.pending, "the second navigation could commit the realm's document")
        if (outcome === "a download") download(second)
        else {
          Tree.endNavigation(
            state,
            state.navigations.get("N2")!,
            { _tag: "NoContent", status: 204, response: Option.none() },
            "test"
          )
        }
        assert.isEmpty(page.pendingRealms)
        assert.deepStrictEqual([...document.realms], [next])
        assert.isTrue(realm.ended)
        assert.isFalse(worker.ended)
        assert.strictEqual(worker.owner, next)
        handlers.apply("script.realmDestroyed", { realm: "same-window" }, { state })
        assert.isTrue(worker.ended)
      }))
  }

  for (const outcome of ["a fragment navigation", "a 204 response"] as const) {
    it.effect(`keeps the window and its worker when a download listener starts a goto ending in ${outcome}`, () =>
      Effect.gen(function*() {
        const sent = yield* Deferred.make<void>()
        const { document, page, realm, state } = yield* withPage({
          "browsingContext.navigate": Deferred.succeed(sent, undefined).pipe(Effect.andThen(Effect.never))
        }, {
          "script.callFunction": () =>
            new Protocol.ProtocolError({
              reason: new Protocol.Rejected({
                method: "script.callFunction",
                reason: "NoSuchFrame",
                code: "no such frame",
                description: "Realm with id R1 not found"
              })
            })
        })
        const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
        const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
        startWorker(handlers, state, "worker", realm.bidi)
        const worker = state.realms.get("worker")!
        const first = { context: page.bidi, navigation: "N1", url: "http://127.0.0.1/download", timestamp: 1 }
        event("browsingContext.navigationStarted", first)
        event("browsingContext.downloadWillBegin", { ...first, download: "D1", suggestedFilename: "file.txt" })

        // A Download.next listener starts a second goto before the adapter folds the window's new realm.
        const url = outcome === "a fragment navigation" ? "about:blank#second" : "http://127.0.0.1/204"
        const second = yield* Navigation.navigate(state, page.id, url, {
          referrer: Option.none(),
          referrerPolicy: Option.none()
        }).pipe(Effect.forkChild)
        yield* Deferred.await(sent)
        event("script.realmCreated", { realm: "same-window", context: page.bidi, type: "window", origin: "null" })
        const navigation = { context: page.bidi, navigation: "N2", url, timestamp: 2 }
        if (outcome === "a fragment navigation") {
          event("browsingContext.fragmentNavigated", navigation)
        } else {
          event("browsingContext.navigationStarted", navigation)
          yield* Evaluation.evaluate(state, realm.id, {
            functionDeclaration: "() => document.URL",
            arguments: [],
            awaitPromise: true,
            result: "value",
            userActivation: false
          }).pipe(Effect.flip)
          Tree.endNavigation(state, state.navigations.get("N2")!, {
            _tag: "NoContent",
            status: 204,
            response: Option.none()
          }, "bidi:network.fetchError")
        }
        yield* Fiber.join(second)
        assert.isFalse(worker.ended, "the window kept its dedicated worker")
        assert.strictEqual(
          yield* Evaluation.realm(state, document.id, { _tag: "Main" }),
          state.realms.get("same-window")!.id
        )
        event("script.realmDestroyed", { realm: "same-window" })
        assert.isTrue(worker.ended)
      }))
  }

  it.effect("never substitutes undefined for a nested handle released while making another argument", () =>
    Effect.gen(function*() {
      const started = yield* Deferred.make<void>()
      const answer = yield* Deferred.make<void>()
      let calls = 0
      const { commands, realm, state } = yield* withPage({
        "script.callFunction": Effect.suspend(() => {
          const handle = `made-${++calls}`
          return Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(answer)),
            Effect.as({ type: "success", realm: "R1", result: { type: "object", handle } })
          )
        }),
        "script.disown": {}
      })
      const handle = state.ids.handle()
      state.handles.set(handle, { handle: "held" as Script.Handle, realm: realm.bidi })
      const evaluation = yield* Evaluation.evaluate(state, realm.id, {
        functionDeclaration: "(_, second) => second.constructor",
        arguments: [
          { _tag: "Value", value: { type: "object", value: [["constructor", { type: "null" }]] } },
          { _tag: "Value", value: { type: "object", value: [["constructor", { type: "object", handle }]] } }
        ],
        awaitPromise: false,
        result: "value",
        userActivation: false
      }).pipe(Effect.result, Effect.forkChild)
      yield* Deferred.await(started)
      yield* Evaluation.releaseHandles(state, [handle])
      yield* Deferred.succeed(answer, undefined)
      const result = yield* Fiber.join(evaluation)
      const second = commands.filter((command) => command.method === "script.callFunction")[1]
      if (second === undefined) {
        assert(result._tag === "Failure")
        assert.strictEqual(result.failure.reason._tag, "Gone")
      } else {
        const params = second.params as { readonly arguments: ReadonlyArray<unknown> }
        assert.deepStrictEqual(params.arguments, [{ handle: "held" }])
      }
    }))

  it.effect("sends an argument with no key Firefox refuses as it is, in one call", () =>
    Effect.gen(function*() {
      const { commands, realm, state } = yield* withPage({
        "script.callFunction": { type: "success", realm: "R1", result: { type: "number", value: 1 } }
      })
      yield* Evaluation.evaluate(state, realm.id, {
        functionDeclaration: "(value) => value.a",
        arguments: [{
          _tag: "Value",
          value: {
            type: "object",
            value: [
              ["a", { type: "number", value: 1 }],
              ["b", { type: "map", value: [["constructor", { type: "number", value: "-0" }]] }]
            ]
          }
        }],
        awaitPromise: false,
        result: "value",
        userActivation: false
      })
      const calls = commands.filter((command) => command.method === "script.callFunction").map((command) => {
        const params = command.params as { readonly functionDeclaration: string; readonly arguments: unknown }
        return { functionDeclaration: params.functionDeclaration, arguments: params.arguments }
      })
      assert.deepStrictEqual(calls, [{
        functionDeclaration: "(value) => value.a",
        arguments: [{
          type: "object",
          value: [
            ["a", { type: "number", value: 1 }],
            ["b", { type: "map", value: [["constructor", { type: "number", value: "-0" }]] }]
          ]
        }]
      }])
    }))

  /** Firefox's refusal of `script.callFunction` with an `unknown error` that says `description`. */
  const unknownError = (description: string) =>
    new Protocol.ProtocolError({
      reason: new Protocol.Rejected({
        method: "script.callFunction",
        reason: "Unrecognized",
        code: "unknown error",
        description
      })
    })
  const missingStack = () =>
    unknownError("Error: Missing stack, unable to build exceptionDetails for exception: TypeError: boom")
  const call: Adapter.EvaluationCall = {
    functionDeclaration: "async () => { throw new TypeError('boom') }",
    arguments: [],
    awaitPromise: true,
    result: "value",
    userActivation: false
  }
  const thrownBoom = { _tag: "Exception", text: "TypeError: boom", stack: Option.none<string>() } as const

  it.effect("answers with the exception Firefox couldn't build a stack for", () =>
    Effect.gen(function*() {
      const { realm, state } = yield* withPage({}, { "script.callFunction": missingStack })
      for (const result of ["value", "handle"] as const) {
        const answer = yield* Evaluation.evaluate(state, realm.id, { ...call, result })
        assert(answer._tag === "Exception")
        const { exception, ...rest } = answer
        assert.deepStrictEqual(rest, thrownBoom)
        assert.strictEqual(exception.type, "error")
      }
    }))

  it.effect("answers with that exception when the page's close ends the realm first", () =>
    Effect.gen(function*() {
      const sent = yield* Deferred.make<void>()
      const answer = yield* Deferred.make<never, Protocol.ProtocolError>()
      const { realm, state } = yield* withPage({
        "script.callFunction": Deferred.succeed(sent, undefined).pipe(Effect.andThen(Deferred.await(answer)))
      })
      const evaluation = yield* Evaluation.evaluate(state, realm.id, call).pipe(Effect.forkChild)
      yield* Deferred.await(sent)
      yield* state.buffer.run(() => Tree.removeRealm(state, realm, new Target.PageClosed({ by: "command" })))
      yield* Deferred.fail(answer, missingStack())
      const result = yield* Fiber.join(evaluation)
      assert(result._tag === "Exception")
      assert.strictEqual(result.text, "TypeError: boom")
    }))

  it.effect("fails as before on an unknown error worded another way", () =>
    Effect.gen(function*() {
      const { realm, state } = yield* withPage({}, {
        "script.callFunction": () => unknownError("Error: Missing stack")
      })
      const error = yield* Evaluation.evaluate(state, realm.id, call).pipe(Effect.flip)
      assert.strictEqual(error.reason._tag, "Protocol")
    }))

  const noSuchFrameCall = {
    "script.callFunction": () =>
      new Protocol.ProtocolError({
        reason: new Protocol.Rejected({
          method: "script.callFunction",
          reason: "NoSuchFrame",
          code: "no such frame",
          description: "Realm with id R1 not found"
        })
      })
  }

  const rejectCall = (state: State.State, realm: Target.RealmId) =>
    Evaluation.evaluate(state, realm, {
      functionDeclaration: "() => document.URL",
      arguments: [],
      awaitPromise: true,
      result: "value",
      userActivation: false
    }).pipe(Effect.flip)

  for (const timing of ["while the window is displaced", "after the window recovers"] as const) {
    it.effect(`attributes a new worker to its page when Firefox names the old window ${timing}`, () =>
      Effect.gen(function*() {
        const { page, realm, state } = yield* withPage({}, noSuchFrameCall)
        const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
        const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
        const download = { context: page.bidi, navigation: "download", url: "http://example.test/file", timestamp: 1 }
        event("browsingContext.navigationStarted", download)
        event("browsingContext.downloadWillBegin", { ...download, download: "D1", suggestedFilename: "file.txt" })
        if (timing === "while the window is displaced") {
          event("browsingContext.navigationStarted", {
            context: page.bidi,
            navigation: "second",
            url: "http://example.test/204",
            timestamp: 2
          })
        }
        event("script.realmCreated", { realm: "same-window", context: page.bidi, type: "window", origin: "null" })
        if (timing === "while the window is displaced") yield* rejectCall(state, realm.id)

        // Firefox still uses the first realm ID in owners, even for a worker created by evaluating in the new realm.
        startWorker(handlers, state, "late", realm.bidi)
        startWorker(handlers, state, "nested", "late")
        const late = state.realms.get("late")!
        const nested = state.realms.get("nested")!
        assert.strictEqual(state.workerPages.get(late)?.id, page.id)
        assert.strictEqual(state.workerPages.get(nested)?.id, page.id)
        if (timing === "while the window is displaced") {
          Tree.endNavigation(state, state.navigations.get("second")!, {
            _tag: "NoContent",
            status: 204,
            response: Option.none()
          }, "bidi:network.fetchError")
        }
        assert.isFalse(late.ended)
        event("script.realmDestroyed", { realm: "same-window" })
        assert.isTrue(late.ended)
        assert.isTrue(nested.ended)
      }))
  }

  for (const ends of [false, true]) {
    const ended = ends ? " and ended before recovery" : ""
    it.effect(`names no frame on a replaced window's late log when its first worker started during displacement${ended}`, () =>
      Effect.gen(function*() {
        const { facts, page, realm, state } = yield* withPage({}, noSuchFrameCall)
        const handlers = nextPageHandlers()
        const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
        const download = { context: page.bidi, navigation: "download", url: "http://example.test/file", timestamp: 1 }
        event("browsingContext.navigationStarted", download)
        event("browsingContext.downloadWillBegin", { ...download, download: "D1", suggestedFilename: "file.txt" })
        event("browsingContext.navigationStarted", {
          context: page.bidi,
          navigation: "second",
          url: "http://example.test/204",
          timestamp: 2
        })
        event("script.realmCreated", { realm: "same-window", context: page.bidi, type: "window", origin: "null" })
        yield* rejectCall(state, realm.id)
        startWorker(handlers, state, "worker", realm.bidi)
        const worker = state.realms.get("worker")!
        if (ends) event("script.realmDestroyed", { realm: "worker" })
        Tree.endNavigation(state, state.navigations.get("second")!, {
          _tag: "NoContent",
          status: 204,
          response: Option.none()
        }, "bidi:network.fetchError")
        if (!ends) assert.strictEqual(worker.owner?.bidi, "same-window")
        commitNextPage(handlers, state, page.bidi)
        event("log.entryAdded", {
          type: "console",
          level: "info",
          method: "log",
          args: [{ type: "string", value: "late" }],
          text: "late",
          timestamp: 3,
          source: { realm: "same-window", context: page.bidi }
        })
        yield* state.buffer.flush
        assert.isTrue(worker.ended)
        assert.deepStrictEqual(
          facts.filter((fact) => fact._tag === "ConsoleMessage").map((fact) => fact.message.frame),
          [Option.none()]
        )
      }))
  }

  it.effect("preserves older worker owner aliases across chained download displacements and recoveries", () =>
    Effect.gen(function*() {
      const { document, page, realm, state } = yield* withPage({}, noSuchFrameCall)
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const firstDownload = { context: page.bidi, navigation: "d1", url: "http://example.test/file1", timestamp: 1 }
      event("browsingContext.navigationStarted", firstDownload)
      event("browsingContext.downloadWillBegin", { ...firstDownload, download: "D1", suggestedFilename: "file1.txt" })
      event("script.realmCreated", { realm: "same-window-1", context: page.bidi, type: "window", origin: "null" })
      const firstRecovered = state.realms.get("same-window-1")!
      assert.isTrue(firstRecovered.aliases.has(realm.bidi))
      assert.strictEqual(state.realmAliases.get(realm.bidi), firstRecovered)

      // A second download overlaps a 204 navigation and displaces the first recovered realm.
      const secondDownload = { context: page.bidi, navigation: "d2", url: "http://example.test/file2", timestamp: 2 }
      event("browsingContext.navigationStarted", secondDownload)
      event("browsingContext.downloadWillBegin", { ...secondDownload, download: "D2", suggestedFilename: "file2.txt" })
      event("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "n204",
        url: "http://example.test/204",
        timestamp: 3
      })
      event("script.realmCreated", { realm: "same-window-2", context: page.bidi, type: "window", origin: "null" })
      yield* rejectCall(state, firstRecovered.id)

      // A delayed destruction for the first alias must not end the currently displaced realm.
      event("script.realmDestroyed", { realm: realm.bidi })
      assert.isTrue(state.displacedRealms.has(firstRecovered.bidi))
      assert.isTrue(state.displacedRealms.has(realm.bidi))

      startWorker(handlers, state, "while-displaced", realm.bidi)
      const whileDisplaced = state.realms.get("while-displaced")!
      assert.strictEqual(state.workerPages.get(whileDisplaced)?.id, page.id)

      Tree.endNavigation(state, state.navigations.get("n204")!, {
        _tag: "NoContent",
        status: 204,
        response: Option.none()
      }, "bidi:network.fetchError")
      const secondRecovered = state.realms.get("same-window-2")!
      assert.strictEqual(yield* Evaluation.realm(state, document.id, { _tag: "Main" }), secondRecovered.id)
      assert.isTrue(secondRecovered.aliases.has(realm.bidi))
      assert.isTrue(secondRecovered.aliases.has(firstRecovered.bidi))
      assert.strictEqual(state.realmAliases.get(realm.bidi), secondRecovered)
      assert.strictEqual(state.realmAliases.get(firstRecovered.bidi), secondRecovered)
      assert.isEmpty([...state.displacedRealms.keys()])

      startWorker(handlers, state, "after-first-alias", realm.bidi)
      startWorker(handlers, state, "after-second-alias", firstRecovered.bidi)
      const afterFirst = state.realms.get("after-first-alias")!
      const afterSecond = state.realms.get("after-second-alias")!
      assert.strictEqual(state.workerPages.get(afterFirst)?.id, page.id)
      assert.strictEqual(state.workerPages.get(afterSecond)?.id, page.id)
      assert.strictEqual(afterFirst.owner, secondRecovered)
      assert.strictEqual(afterSecond.owner, secondRecovered)

      event("script.realmDestroyed", { realm: "same-window-2" })
      assert.isTrue(whileDisplaced.ended)
      assert.isTrue(afterFirst.ended)
      assert.isTrue(afterSecond.ended)
      assert.isEmpty([...state.realmAliases.keys()])
    }))

  it.effect("ignores delayed realmDestroyed and duplicate log entries for an aliased old id after recovery", () =>
    Effect.gen(function*() {
      const { document, facts, page, realm, state } = yield* withPage()
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const download = { context: page.bidi, navigation: "download", url: "http://example.test/file", timestamp: 1 }
      event("browsingContext.navigationStarted", download)
      event("browsingContext.downloadWillBegin", { ...download, download: "D1", suggestedFilename: "file.txt" })
      event("script.realmCreated", { realm: "same-window", context: page.bidi, type: "window", origin: "null" })
      const recovered = state.realms.get("same-window")!
      startWorker(handlers, state, "late", realm.bidi)
      const late = state.realms.get("late")!

      // A delayed destruction for the aliased old id must leave the recovered window and its workers alive.
      event("script.realmDestroyed", { realm: realm.bidi })
      assert.isFalse(recovered.ended)
      assert.isFalse(late.ended)
      assert.isTrue(document.realms.has(recovered))

      // Firefox emits both the retired alias and the recovered live realm for console and javascript log entries.
      const baseLog = {
        level: "info",
        text: "from-worker",
        timestamp: 10,
        type: "console",
        method: "log",
        args: [{ type: "string", value: "from-worker" }]
      }
      event("log.entryAdded", { ...baseLog, source: { realm: realm.bidi, context: page.bidi } })
      event("log.entryAdded", { ...baseLog, source: { realm: recovered.bidi, context: page.bidi } })
      const baseError = { level: "error", text: "Error: boom", timestamp: 11, type: "javascript" }
      event("log.entryAdded", { ...baseError, source: { realm: realm.bidi, context: page.bidi } })
      event("log.entryAdded", { ...baseError, source: { realm: recovered.bidi, context: page.bidi } })
      yield* state.buffer.flush

      const consoles = facts.filter((fact) => fact._tag === "ConsoleMessage")
      assert.strictEqual(consoles.length, 1)
      assert.strictEqual(Option.getOrUndefined(consoles[0]!.realm), recovered.id)
      assert.isTrue(Option.isNone(consoles[0]!.message.frame), "frame stays suppressed while worker is live")
      const exceptions = facts.filter((fact) => fact._tag === "UncaughtException")
      assert.strictEqual(exceptions.length, 1)
      assert.strictEqual(Option.getOrUndefined(exceptions[0]!.realm), recovered.id)
    }))

  it.effect("reports a displaced window's exception once and leaves its worker's console frame unknown", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage({}, noSuchFrameCall)
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      startWorker(handlers, state, "first", realm.bidi)
      const download = { context: page.bidi, navigation: "download", url: "http://example.test/file", timestamp: 1 }
      event("browsingContext.navigationStarted", download)
      event("browsingContext.downloadWillBegin", { ...download, download: "D1", suggestedFilename: "file.txt" })
      event("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "no-content",
        url: "http://example.test/204",
        timestamp: 2
      })
      event("script.realmCreated", { realm: "same-window", context: page.bidi, type: "window", origin: "null" })
      yield* rejectCall(state, realm.id)
      startWorker(handlers, state, "second", realm.bidi)

      // Firefox 158 reports each entry under both window IDs while the 204 response is held.
      const log = {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "from worker" }],
        text: "from worker",
        timestamp: 3
      }
      const old = { realm: realm.bidi, context: page.bidi }
      const next = { realm: "same-window", context: page.bidi }
      event("log.entryAdded", { ...log, source: old })
      event("log.entryAdded", { ...log, source: next })
      const error = { type: "javascript", level: "error", text: "Error: from page", timestamp: 4 }
      event("log.entryAdded", { ...error, source: next })
      event("log.entryAdded", { ...error, source: old })
      Tree.endNavigation(state, state.navigations.get("no-content")!, {
        _tag: "NoContent",
        status: 204,
        response: Option.none()
      }, "bidi:network.fetchError")
      yield* state.buffer.flush
      const recovered = state.realms.get("same-window")!
      assert.deepStrictEqual({
        frames: facts.filter((fact) => fact._tag === "ConsoleMessage").map((fact) => fact.message.frame),
        exceptions: facts.filter((fact) => fact._tag === "UncaughtException").map((fact) => fact.realm)
      }, { frames: [Option.none()], exceptions: [Option.some(recovered.id)] })
    }))

  it.effect("deduplicates paired logs and exceptions while the old window is still live and the replacement is pending", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage()
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      startWorker(handlers, state, "first", realm.bidi)
      const download = { context: page.bidi, navigation: "download", url: "http://example.test/file", timestamp: 1 }
      event("browsingContext.navigationStarted", download)
      event("browsingContext.downloadWillBegin", { ...download, download: "D1", suggestedFilename: "file.txt" })
      event("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "no-content",
        url: "http://example.test/204",
        timestamp: 2
      })
      event("script.realmCreated", { realm: "same-window", context: page.bidi, type: "window", origin: "null" })

      const log = {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "live overlap" }],
        text: "live overlap",
        timestamp: 3
      }
      const error = { type: "javascript", level: "error", text: "Error: live overlap", timestamp: 4 }
      event("log.entryAdded", { ...log, source: { realm: realm.bidi, context: page.bidi } })
      event("log.entryAdded", { ...log, source: { realm: "same-window", context: page.bidi } })
      event("log.entryAdded", { ...error, source: { realm: "same-window", context: page.bidi } })
      event("log.entryAdded", { ...error, source: { realm: realm.bidi, context: page.bidi } })

      Tree.endNavigation(state, state.navigations.get("no-content")!, {
        _tag: "NoContent",
        status: 204,
        response: Option.none()
      }, "bidi:network.fetchError")
      yield* state.buffer.flush
      const recovered = state.realms.get("same-window")!
      assert.strictEqual(recovered.heldMessages.size, 0)
      assert.deepStrictEqual({
        consoles: facts.filter((fact) => fact._tag === "ConsoleMessage").map((fact) => ({
          text: fact.message.text,
          realm: fact.realm,
          frame: fact.message.frame
        })),
        exceptions: facts.filter((fact) => fact._tag === "UncaughtException").map((fact) => ({
          message: fact.exception.message,
          realm: fact.realm
        }))
      }, {
        consoles: [{ text: "live overlap", realm: Option.some(realm.id), frame: Option.none() }],
        exceptions: [{ message: "live overlap", realm: Option.some(realm.id) }]
      })
    }))

  it.effect("keeps an exception when the old realm is displaced between Firefox's paired entries", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage({}, noSuchFrameCall)
      const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const download = { context: page.bidi, navigation: "download", url: "http://example.test/file", timestamp: 1 }
      event("browsingContext.navigationStarted", download)
      event("browsingContext.downloadWillBegin", { ...download, download: "D1", suggestedFilename: "file.txt" })
      event("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "no-content",
        url: "http://example.test/204",
        timestamp: 2
      })
      event("script.realmCreated", { realm: "replacement", context: page.bidi, type: "window", origin: "null" })

      // Firefox 158 can send the replacement's exception first. The evaluation targets the old realm.
      const error = { type: "javascript", level: "error", text: "Error: from page", timestamp: 3 }
      event("log.entryAdded", { ...error, source: { realm: "replacement", context: page.bidi } })
      yield* rejectCall(state, realm.id)
      event("log.entryAdded", { ...error, source: { realm: realm.bidi, context: page.bidi } })
      Tree.endNavigation(state, state.navigations.get("no-content")!, {
        _tag: "NoContent",
        status: 204,
        response: Option.none()
      }, "bidi:network.fetchError")
      yield* state.buffer.flush
      assert.deepStrictEqual(
        facts.filter((fact) => fact._tag === "UncaughtException").map((fact) => fact.exception.message),
        ["from page"]
      )
    }))

  it.effect("keeps console logs when R2 arrives before displacement and suppresses frame only while a worker is alive", () =>
    Effect.gen(function*() {
      for (const withWorker of [true, false]) {
        const { facts, page, realm, state } = yield* withPage({}, noSuchFrameCall)
        const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
        const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
        if (withWorker) startWorker(handlers, state, "w1", realm.bidi)
        const download = { context: page.bidi, navigation: "download", url: "http://example.test/file", timestamp: 1 }
        event("browsingContext.navigationStarted", download)
        event("browsingContext.downloadWillBegin", { ...download, download: "D1", suggestedFilename: "file.txt" })
        event("browsingContext.navigationStarted", {
          context: page.bidi,
          navigation: "no-content",
          url: "http://example.test/204",
          timestamp: 2
        })
        event("script.realmCreated", { realm: "replacement", context: page.bidi, type: "window", origin: "null" })

        const pageLog = {
          type: "console",
          level: "info",
          method: "log",
          args: [{ type: "string", value: "from-page" }],
          text: "from-page",
          timestamp: 3
        }
        const workerLog = {
          type: "console",
          level: "info",
          method: "log",
          args: [{ type: "string", value: "from-worker" }],
          text: "from-worker",
          timestamp: 4,
          stackTrace: {
            callFrames: [{ url: "blob:null/worker", functionName: "onmessage", lineNumber: 1, columnNumber: 1 }]
          }
        }
        // R2 arrives first, then R1 is displaced, then R1's copies arrive and are dropped
        event("log.entryAdded", { ...pageLog, source: { realm: "replacement", context: page.bidi } })
        if (withWorker) {
          event("log.entryAdded", { ...workerLog, source: { realm: "replacement", context: page.bidi } })
        }
        yield* rejectCall(state, realm.id)
        event("log.entryAdded", { ...pageLog, source: { realm: realm.bidi, context: page.bidi } })
        if (withWorker) event("log.entryAdded", { ...workerLog, source: { realm: realm.bidi, context: page.bidi } })

        Tree.endNavigation(state, state.navigations.get("no-content")!, {
          _tag: "NoContent",
          status: 204,
          response: Option.none()
        }, "bidi:network.fetchError")
        yield* state.buffer.flush
        const expectedFrame = withWorker ? Option.none() : Option.some(page.id)
        const expected = withWorker
          ? [
            { text: "from-page", frame: expectedFrame },
            { text: "from-worker", frame: expectedFrame }
          ]
          : [{ text: "from-page", frame: expectedFrame }]
        assert.deepStrictEqual(
          facts.filter((fact) => fact._tag === "ConsoleMessage").map((fact) => ({
            text: fact.message.text,
            frame: fact.message.frame
          })),
          expected
        )
      }
    }))

  it.effect("deduplicates console and exception pairs when R1 emits before displacement and R2 arrives after", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage({}, noSuchFrameCall)
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const download = { context: page.bidi, navigation: "download", url: "http://example.test/file", timestamp: 1 }
      event("browsingContext.navigationStarted", download)
      event("browsingContext.downloadWillBegin", { ...download, download: "D1", suggestedFilename: "file.txt" })
      event("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "no-content",
        url: "http://example.test/204",
        timestamp: 2
      })
      event("script.realmCreated", { realm: "replacement", context: page.bidi, type: "window", origin: "null" })

      const log = {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "before-displace" }],
        text: "before-displace",
        timestamp: 3
      }
      const error = { type: "javascript", level: "error", text: "Error: before-displace", timestamp: 4 }
      event("log.entryAdded", { ...log, source: { realm: realm.bidi, context: page.bidi } })
      event("log.entryAdded", { ...error, source: { realm: realm.bidi, context: page.bidi } })
      yield* rejectCall(state, realm.id)
      event("log.entryAdded", { ...log, source: { realm: "replacement", context: page.bidi } })
      event("log.entryAdded", { ...error, source: { realm: "replacement", context: page.bidi } })

      Tree.endNavigation(state, state.navigations.get("no-content")!, {
        _tag: "NoContent",
        status: 204,
        response: Option.none()
      }, "bidi:network.fetchError")
      yield* state.buffer.flush
      assert.deepStrictEqual({
        consoles: facts.filter((fact) => fact._tag === "ConsoleMessage").map((fact) => ({
          text: fact.message.text,
          realm: fact.realm
        })),
        exceptions: facts.filter((fact) => fact._tag === "UncaughtException").map((fact) => ({
          message: fact.exception.message,
          realm: fact.realm
        }))
      }, {
        consoles: [{ text: "before-displace", realm: Option.some(realm.id) }],
        exceptions: [{ message: "before-displace", realm: Option.some(realm.id) }]
      })
    }))

  it.effect("reports a fresh console call after a restore even when its timestamp gives the same hash", () =>
    Effect.gen(function*() {
      // The document we leave logged at the same site. Its messages aren't replayed on the restored document.
      const restore = yield* restoring({ logged: [["console", "away", 1798799052568]] })
      const { event, facts, page } = restore
      yield* restore.asked
      yield* restore.answer([])
      yield* restore.restored
      yield* event("log.entryAdded", logEntry("R2", page.bidi, ["console", "later", 1798805712288]), 101)

      assert.deepStrictEqual(reportedLogs(facts), ["away", "later"])
    }))

  it.effect("leaves a pending realm of another origin for its own commit without checking it for replays", () =>
    Effect.gen(function*() {
      const restore = yield* restoring({ logged: [["console", "before", 1]] })
      const { event, facts, page } = restore
      yield* restore.asked
      yield* event("script.realmCreated", {
        realm: "next",
        context: page.bidi,
        type: "window",
        origin: "http://next.example"
      }, 6)
      yield* restore.answer([])
      yield* restore.restored

      const pending = page.pendingRealms.find((realm) => realm.bidi === "next")
      assert.isDefined(pending)
      const next = { context: page.bidi, navigation: "next", url: "http://next.example/", timestamp: 1 }
      yield* event("browsingContext.navigationStarted", next, 101)
      yield* event("log.entryAdded", logEntry("next", page.bidi, ["console", "new document", 1]), 102)
      yield* event("browsingContext.navigationCommitted", next, 103)

      assert.isTrue(page.document!.realms.has(pending!))
      assert.deepStrictEqual(reportedLogs(facts), ["before", "new document"])
    }))

  it.effect("reports what a restore sends again once, and what it sends for the first time", () =>
    Effect.gen(function*() {
      const logged = [["console", "load", 1], ["console", "hide", 2], ["javascript", "load", 3]] as const
      const restore = yield* restoring({ logged })
      const { event, facts, page } = restore
      for (const each of [...logged, ["console", "show", 4], ["javascript", "show", 5]] as const) {
        yield* event("log.entryAdded", logEntry("R2", page.bidi, each), 5)
      }
      yield* restore.asked
      yield* restore.answer([])
      yield* restore.restored

      assert.deepStrictEqual(reportedLogs(facts), ["load", "hide", "thrown load", "show", "thrown show"])
    }))

  it.effect("reports once what a restored iframe's realm, announced after the frame is listed, is sent again", () =>
    Effect.gen(function*() {
      const loggedInFrame = [["console", "in load", 1], ["javascript", "in load", 2]] as const
      const restore = yield* restoring({ loggedInFrame })
      const { event, facts, page } = restore
      yield* restore.asked
      yield* restore.answer([restore.info("F1", page.bidi)])
      yield* restore.restored
      yield* event("script.realmCreated", {
        realm: "F1-restored",
        context: "F1",
        type: "window",
        origin: "http://past.example"
      }, 101)
      for (const each of [...loggedInFrame, ["console", "in show", 3]] as const) {
        yield* event("log.entryAdded", logEntry("F1-restored", "F1", each), 102)
      }

      assert.deepStrictEqual(reportedLogs(facts), ["in load", "thrown in load", "in show"])
    }))

  it.effect("reports what a restored iframe's next document, and a frame added since, log", () =>
    Effect.gen(function*() {
      const loggedInFrame = [["console", "in load", 1], ["javascript", "in load", 2]] as const
      const restore = yield* restoring({ loggedInFrame })
      const { event, facts, info, page, state } = restore
      const realmIn = (context: string, realm: string) => ({
        realm,
        context,
        type: "window",
        origin: "http://past.example"
      })
      yield* restore.asked
      // The restored page adds another while the tree is read, which lists it
      yield* event("browsingContext.contextCreated", info("F2", page.bidi), 5)
      yield* restore.answer([info("F1", page.bidi), info("F2", page.bidi)])
      yield* restore.restored
      yield* event("script.realmCreated", realmIn("F1", "F1-restored"), 101)
      yield* event("script.realmCreated", realmIn("F2", "F2-first"), 101)
      assert.strictEqual(state.realms.get("F2-first")!.takenOver, undefined)

      const next = { context: "F1", navigation: "next", url: "http://past.example/next", timestamp: 3 }
      yield* event("browsingContext.navigationStarted", next, 102)
      yield* event("script.realmCreated", realmIn("F1", "F1-next"), 103)
      for (const each of loggedInFrame) yield* event("log.entryAdded", logEntry("F1-next", "F1", each), 104)
      yield* event("browsingContext.navigationCommitted", next, 105)

      assert.deepStrictEqual(reportedLogs(facts), ["in load", "thrown in load", "in load", "thrown in load"])
    }))

  it.effect("remembers a message reported again as recent", () =>
    Effect.gen(function*() {
      const { page } = yield* withPage()
      const report = (key: string) => State.reportMessage(page, "console", key, undefined)
      const sentAgain = (key: string) => !State.reportMessage(page, "console", key, "again" as Script.Realm)

      report("first")
      report("second")
      report("first")
      for (let i = 0; i < State.rememberedMessages - 1; i++) report(`later-${i}`)

      assert.deepStrictEqual({ first: sentAgain("first"), second: sentAgain("second") }, { first: true, second: false })
    }))

  it.effect("drops what a restore goes on sending again after it commits", () =>
    Effect.gen(function*() {
      const logged = [["console", "load", 1], ["console", "timer", 2], ["javascript", "load", 3]] as const
      const restore = yield* restoring({ logged })
      const { event, facts, page } = restore
      yield* event("log.entryAdded", logEntry("R2", page.bidi, logged[0]), 5)
      yield* restore.asked
      for (const each of [logged[1], logged[2], ["console", "after", 4]] as const) {
        yield* event("log.entryAdded", logEntry("R2", page.bidi, each), 11)
      }
      yield* restore.answer([])
      yield* restore.restored

      assert.deepStrictEqual(reportedLogs(facts), ["load", "timer", "thrown load", "after"])
    }))

  it.effect("counts messages from one call site in one millisecond, whatever their text is by the restore", () =>
    Effect.gen(function*() {
      const restore = yield* restoring({ logged: [["console", "Object(1)", 1], ["console", "Object(1)", 1]] })
      const { event, facts, page } = restore
      for (const text of ["Object(2)", "Object(2)", "third"]) {
        yield* event("log.entryAdded", logEntry("R2", page.bidi, ["console", text, 1]), 5)
      }
      yield* restore.asked
      yield* restore.answer([])
      yield* restore.restored

      assert.deepStrictEqual(reportedLogs(facts), ["Object(1)", "Object(1)", "third"])
    }))

  it.effect("drops an exception sent again for a realm it doesn't hold", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage()
      const handlers = Evaluation.register(Kit.handlers<State.Event>())
      const emit = (source: string, each: Logged) =>
        handlers.apply("log.entryAdded", logEntry(source, page.bidi, each), { state })
      emit(realm.bidi, ["javascript", "load", 1])
      emit("unannounced", ["javascript", "load", 1])
      emit("unannounced", ["javascript", "new", 2])
      yield* state.buffer.flush

      assert.deepStrictEqual(reportedLogs(facts), ["thrown load", "thrown new"])
    }))

  it.effect("reports what a page's next document logs the same as the last, and not again once replayed", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage()
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const logged = [["console", "load", 1], ["javascript", "load", 2]] as const
      for (const each of logged) event("log.entryAdded", logEntry(realm.bidi, page.bidi, each))

      const next = { context: page.bidi, navigation: "next", url: "http://example.test/next", timestamp: 3 }
      event("browsingContext.navigationStarted", next)
      event("script.realmCreated", { realm: "next", context: page.bidi, type: "window", origin: "null" })
      // Held until the commit
      for (const each of logged) event("log.entryAdded", logEntry("next", page.bidi, each))
      event("browsingContext.navigationCommitted", next)

      // A download gives the window a new realm, which is sent them again
      const download = { context: page.bidi, navigation: "download", url: "http://example.test/file", timestamp: 4 }
      event("browsingContext.navigationStarted", download)
      event("browsingContext.downloadWillBegin", { ...download, download: "D1", suggestedFilename: "file.txt" })
      event("script.realmCreated", { realm: "again", context: page.bidi, type: "window", origin: "null" })
      for (const each of logged) event("log.entryAdded", logEntry("again", page.bidi, each))
      yield* state.buffer.flush

      assert.deepStrictEqual(reportedLogs(facts), ["load", "thrown load", "load", "thrown load"])
    }))

  it.effect("keeps R2 entries when regainWindow runs before R1's late copies arrive on the alias", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage()
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const download = { context: page.bidi, navigation: "download", url: "http://example.test/file", timestamp: 1 }
      event("browsingContext.navigationStarted", download)
      event("browsingContext.downloadWillBegin", { ...download, download: "D1", suggestedFilename: "file.txt" })
      event("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "no-content",
        url: "http://example.test/204",
        timestamp: 2
      })
      event("script.realmCreated", { realm: "replacement", context: page.bidi, type: "window", origin: "null" })

      const log = {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "r2-first" }],
        text: "r2-first",
        timestamp: 3
      }
      const error = { type: "javascript", level: "error", text: "Error: r2-first", timestamp: 4 }
      event("log.entryAdded", { ...log, source: { realm: "replacement", context: page.bidi } })
      event("log.entryAdded", { ...error, source: { realm: "replacement", context: page.bidi } })

      Tree.endNavigation(state, state.navigations.get("no-content")!, {
        _tag: "NoContent",
        status: 204,
        response: Option.none()
      }, "bidi:network.fetchError")

      // R1's paired copies arrive late after regainWindow aliased R1 onto replacement
      event("log.entryAdded", { ...log, source: { realm: realm.bidi, context: page.bidi } })
      event("log.entryAdded", { ...error, source: { realm: realm.bidi, context: page.bidi } })
      yield* state.buffer.flush

      const recovered = state.realms.get("replacement")!
      assert.deepStrictEqual({
        consoles: facts.filter((fact) => fact._tag === "ConsoleMessage").map((fact) => ({
          text: fact.message.text,
          realm: fact.realm
        })),
        exceptions: facts.filter((fact) => fact._tag === "UncaughtException").map((fact) => ({
          message: fact.exception.message,
          realm: fact.realm
        }))
      }, {
        consoles: [{ text: "r2-first", realm: Option.some(recovered.id) }],
        exceptions: [{ message: "r2-first", realm: Option.some(recovered.id) }]
      })
    }))

  it.effect("drops late post-recovery R2 copies without interfering with identical same-ms logs on a chained download", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage()
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const download1 = { context: page.bidi, navigation: "download-1", url: "http://example.test/file1", timestamp: 1 }
      event("browsingContext.navigationStarted", download1)
      event("browsingContext.downloadWillBegin", { ...download1, download: "D1", suggestedFilename: "file1.txt" })
      event("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "no-content-1",
        url: "http://example.test/204-1",
        timestamp: 2
      })
      event("script.realmCreated", { realm: "same-window-1", context: page.bidi, type: "window", origin: "null" })

      const log = {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "ping" }],
        text: "ping",
        timestamp: 10
      }
      const error = { type: "javascript", level: "error", text: "Error: ping", timestamp: 11 }
      // R1 emits before regainWindow; R2's copies arrive only after regainWindow makes R2 live
      event("log.entryAdded", { ...log, source: { realm: realm.bidi, context: page.bidi } })
      event("log.entryAdded", { ...error, source: { realm: realm.bidi, context: page.bidi } })
      Tree.endNavigation(state, state.navigations.get("no-content-1")!, {
        _tag: "NoContent",
        status: 204,
        response: Option.none()
      }, "bidi:network.fetchError")
      const second = state.realms.get("same-window-1")!

      // Late R2 copies are dropped without emitting
      event("log.entryAdded", { ...log, source: { realm: second.bidi, context: page.bidi } })
      event("log.entryAdded", { ...error, source: { realm: second.bidi, context: page.bidi } })

      // Chained download R2 -> R3 with two identical same-ms logs emitted on R2 and paired on pending R3
      const download2 = {
        context: page.bidi,
        navigation: "download-2",
        url: "http://example.test/file2",
        timestamp: 12
      }
      event("browsingContext.navigationStarted", download2)
      event("browsingContext.downloadWillBegin", { ...download2, download: "D2", suggestedFilename: "file2.txt" })
      event("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "no-content-2",
        url: "http://example.test/204-2",
        timestamp: 13
      })
      event("script.realmCreated", { realm: "same-window-2", context: page.bidi, type: "window", origin: "null" })
      const repeatLog = {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "ping" }],
        text: "ping",
        timestamp: 10
      }
      event("log.entryAdded", { ...repeatLog, source: { realm: second.bidi, context: page.bidi } })
      event("log.entryAdded", { ...repeatLog, source: { realm: second.bidi, context: page.bidi } })
      event("log.entryAdded", { ...repeatLog, source: { realm: "same-window-2", context: page.bidi } })
      event("log.entryAdded", { ...repeatLog, source: { realm: "same-window-2", context: page.bidi } })
      Tree.endNavigation(state, state.navigations.get("no-content-2")!, {
        _tag: "NoContent",
        status: 204,
        response: Option.none()
      }, "bidi:network.fetchError")
      yield* state.buffer.flush

      assert.deepStrictEqual({
        consoles: facts.filter((fact) => fact._tag === "ConsoleMessage").map((fact) => ({
          text: fact.message.text,
          realm: fact.realm
        })),
        exceptions: facts.filter((fact) => fact._tag === "UncaughtException").map((fact) => ({
          message: fact.exception.message,
          realm: fact.realm
        }))
      }, {
        consoles: [
          { text: "ping", realm: Option.some(realm.id) },
          { text: "ping", realm: Option.some(second.id) },
          { text: "ping", realm: Option.some(second.id) }
        ],
        exceptions: [{ message: "ping", realm: Option.some(realm.id) }]
      })
    }))

  it.effect("reconciles two identical same-ms logs split across displacement so both are emitted once", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage({}, noSuchFrameCall)
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const download = { context: page.bidi, navigation: "download", url: "http://example.test/file", timestamp: 1 }
      event("browsingContext.navigationStarted", download)
      event("browsingContext.downloadWillBegin", { ...download, download: "D1", suggestedFilename: "file.txt" })
      event("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "no-content",
        url: "http://example.test/204",
        timestamp: 2
      })
      event("script.realmCreated", { realm: "replacement", context: page.bidi, type: "window", origin: "null" })

      const log = {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "dup" }],
        text: "dup",
        timestamp: 5
      }
      // R1 emits 1st copy, is displaced, and drops 2nd copy; R2 holds both copies
      event("log.entryAdded", { ...log, source: { realm: realm.bidi, context: page.bidi } })
      yield* rejectCall(state, realm.id)
      event("log.entryAdded", { ...log, source: { realm: realm.bidi, context: page.bidi } })
      event("log.entryAdded", { ...log, source: { realm: "replacement", context: page.bidi } })
      event("log.entryAdded", { ...log, source: { realm: "replacement", context: page.bidi } })

      Tree.endNavigation(state, state.navigations.get("no-content")!, {
        _tag: "NoContent",
        status: 204,
        response: Option.none()
      }, "bidi:network.fetchError")
      yield* state.buffer.flush
      const recovered = state.realms.get("replacement")!
      assert.deepStrictEqual(
        facts.filter((fact) => fact._tag === "ConsoleMessage").map((fact) => ({
          text: fact.message.text,
          realm: fact.realm
        })),
        [
          { text: "dup", realm: Option.some(realm.id) },
          { text: "dup", realm: Option.some(recovered.id) }
        ]
      )
    }))

  it.effect("deduplicates pre-download console messages and exceptions replayed after immediate regainWindow", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage()
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      startWorker(handlers, state, "worker-1", realm.bidi)

      const pageLog = {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "before-download" }],
        text: "before-download",
        timestamp: 10
      }
      const pageError = {
        type: "javascript",
        level: "error",
        text: "Error: before-download",
        timestamp: 11,
        stackTrace: {
          callFrames: [{ url: "about:blank", functionName: "", lineNumber: 1, columnNumber: 1 }]
        }
      }
      const workerLog = {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "worker-before-download" }],
        text: "worker-before-download",
        timestamp: 12,
        stackTrace: {
          callFrames: [{ url: "blob:null/worker", functionName: "onmessage", lineNumber: 1, columnNumber: 1 }]
        }
      }
      // Emitted before any download or pending replacement realm exists
      event("log.entryAdded", { ...pageLog, source: { realm: realm.bidi, context: page.bidi } })
      event("log.entryAdded", { ...pageError, source: { realm: realm.bidi, context: page.bidi } })
      event("log.entryAdded", { ...workerLog, source: { realm: realm.bidi, context: page.bidi } })

      const download = { context: page.bidi, navigation: "download", url: "http://example.test/file", timestamp: 20 }
      event("browsingContext.navigationStarted", download)
      event("browsingContext.downloadWillBegin", { ...download, download: "D1", suggestedFilename: "file.txt" })
      event("script.realmCreated", { realm: "same-window", context: page.bidi, type: "window", origin: "null" })
      const recovered = state.realms.get("same-window")!
      assert.strictEqual(recovered.pending, false)

      // Firefox 158 replays the pre-download cached entries under R2 immediately after realm creation
      event("log.entryAdded", { ...pageLog, source: { realm: recovered.bidi, context: page.bidi } })
      event("log.entryAdded", { ...workerLog, source: { realm: recovered.bidi, context: page.bidi } })
      event("log.entryAdded", { ...pageError, source: { realm: recovered.bidi, context: page.bidi } })

      yield* state.buffer.flush
      assert.deepStrictEqual({
        consoles: facts.filter((fact) => fact._tag === "ConsoleMessage").map((fact) => ({
          text: fact.message.text,
          realm: fact.realm
        })),
        exceptions: facts.filter((fact) => fact._tag === "UncaughtException").map((fact) => ({
          message: fact.exception.message,
          realm: fact.realm
        }))
      }, {
        consoles: [
          { text: "before-download", realm: Option.some(realm.id) },
          { text: "worker-before-download", realm: Option.some(realm.id) }
        ],
        exceptions: [{ message: "before-download", realm: Option.some(realm.id) }]
      })
    }))

  it.effect("deduplicates pre-download logs held on a pending replacement realm during an overlapping 204", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage()
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })

      const log = {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "pre-204" }],
        text: "pre-204",
        timestamp: 5
      }
      const error = { type: "javascript", level: "error", text: "Error: pre-204", timestamp: 6 }
      event("log.entryAdded", { ...log, source: { realm: realm.bidi, context: page.bidi } })
      event("log.entryAdded", { ...error, source: { realm: realm.bidi, context: page.bidi } })

      const download = { context: page.bidi, navigation: "download", url: "http://example.test/file", timestamp: 10 }
      event("browsingContext.navigationStarted", download)
      event("browsingContext.downloadWillBegin", { ...download, download: "D1", suggestedFilename: "file.txt" })
      event("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "no-content",
        url: "http://example.test/204",
        timestamp: 11
      })
      event("script.realmCreated", { realm: "same-window", context: page.bidi, type: "window", origin: "null" })
      const pending = state.realms.get("same-window")!
      assert.strictEqual(pending.pending, true)

      // Pre-download entries replayed while R2 is held pending
      event("log.entryAdded", { ...log, source: { realm: pending.bidi, context: page.bidi } })
      event("log.entryAdded", { ...error, source: { realm: pending.bidi, context: page.bidi } })

      Tree.endNavigation(state, state.navigations.get("no-content")!, {
        _tag: "NoContent",
        status: 204,
        response: Option.none()
      }, "bidi:network.fetchError")
      yield* state.buffer.flush
      assert.deepStrictEqual({
        consoles: facts.filter((fact) => fact._tag === "ConsoleMessage").map((fact) => ({
          text: fact.message.text,
          realm: fact.realm
        })),
        exceptions: facts.filter((fact) => fact._tag === "UncaughtException").map((fact) => ({
          message: fact.exception.message,
          realm: fact.realm
        }))
      }, {
        consoles: [{ text: "pre-204", realm: Option.some(realm.id) }],
        exceptions: [{ message: "pre-204", realm: Option.some(realm.id) }]
      })
    }))

  it.effect("deduplicates pre-download and unmatched displaced logs across chained downloads R1 -> R2 -> R3", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage({}, noSuchFrameCall)
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })

      const preLog = {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "from-r1" }],
        text: "from-r1",
        timestamp: 1
      }
      const preError = { type: "javascript", level: "error", text: "Error: from-r1", timestamp: 2 }
      event("log.entryAdded", { ...preLog, source: { realm: realm.bidi, context: page.bidi } })
      event("log.entryAdded", { ...preError, source: { realm: realm.bidi, context: page.bidi } })

      // First download with overlapping 204: R2 arrives, receives an unmatched log before R1 is displaced
      const d1 = { context: page.bidi, navigation: "d1", url: "http://example.test/file1", timestamp: 5 }
      event("browsingContext.navigationStarted", d1)
      event("browsingContext.downloadWillBegin", { ...d1, download: "D1", suggestedFilename: "file1.txt" })
      event("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "nc1",
        url: "http://example.test/204-1",
        timestamp: 6
      })
      event("script.realmCreated", { realm: "r2", context: page.bidi, type: "window", origin: "null" })
      const displacedLog = {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "from-r2-before-displace" }],
        text: "from-r2-before-displace",
        timestamp: 7
      }
      const displacedError = {
        type: "javascript",
        level: "error",
        text: "Error: from-r2-before-displace",
        timestamp: 8
      }
      event("log.entryAdded", { ...displacedLog, source: { realm: "r2", context: page.bidi } })
      event("log.entryAdded", { ...displacedError, source: { realm: "r2", context: page.bidi } })
      yield* rejectCall(state, realm.id)
      // R1's late displaced copies are dropped
      event("log.entryAdded", { ...displacedLog, source: { realm: realm.bidi, context: page.bidi } })
      event("log.entryAdded", { ...displacedError, source: { realm: realm.bidi, context: page.bidi } })
      Tree.endNavigation(state, state.navigations.get("nc1")!, {
        _tag: "NoContent",
        status: 204,
        response: Option.none()
      }, "bidi:network.fetchError")
      const r2 = state.realms.get("r2")!
      // R2 replays pre-download entries after recovery
      event("log.entryAdded", { ...preLog, source: { realm: r2.bidi, context: page.bidi } })
      event("log.entryAdded", { ...preError, source: { realm: r2.bidi, context: page.bidi } })

      // Second chained download R2 -> R3 replays both pre-download entries and R2's kept displaced entries
      const d2 = { context: page.bidi, navigation: "d2", url: "http://example.test/file2", timestamp: 20 }
      event("browsingContext.navigationStarted", d2)
      event("browsingContext.downloadWillBegin", { ...d2, download: "D2", suggestedFilename: "file2.txt" })
      event("script.realmCreated", { realm: "r3", context: page.bidi, type: "window", origin: "null" })
      const r3 = state.realms.get("r3")!
      event("log.entryAdded", { ...preLog, source: { realm: r3.bidi, context: page.bidi } })
      event("log.entryAdded", { ...preError, source: { realm: r3.bidi, context: page.bidi } })
      event("log.entryAdded", { ...displacedLog, source: { realm: r3.bidi, context: page.bidi } })
      event("log.entryAdded", { ...displacedError, source: { realm: r3.bidi, context: page.bidi } })

      yield* state.buffer.flush
      assert.deepStrictEqual({
        consoles: facts.filter((fact) => fact._tag === "ConsoleMessage").map((fact) => ({
          text: fact.message.text,
          realm: fact.realm
        })),
        exceptions: facts.filter((fact) => fact._tag === "UncaughtException").map((fact) => ({
          message: fact.exception.message,
          realm: fact.realm
        }))
      }, {
        consoles: [
          { text: "from-r1", realm: Option.some(realm.id) },
          { text: "from-r2-before-displace", realm: Option.some(r2.id) }
        ],
        exceptions: [
          { message: "from-r1", realm: Option.some(realm.id) },
          { message: "from-r2-before-displace", realm: Option.some(r2.id) }
        ]
      })
    }))

  it.effect("keeps what a page reported across transient pending realm destruction", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage()
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })

      const log = {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "before-cancelled-nav" }],
        text: "before-cancelled-nav",
        timestamp: 5
      }
      const error = {
        type: "javascript",
        level: "error",
        text: "Error: before-cancelled-nav",
        timestamp: 5
      }
      event("log.entryAdded", { ...log, source: { realm: realm.bidi, context: page.bidi } })
      event("log.entryAdded", { ...error, source: { realm: realm.bidi, context: page.bidi } })

      // A cancelled navigation creates and destroys a transient pending realm before the download
      event("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "nav-cancelled",
        url: "http://example.test/204",
        timestamp: 6
      })
      event("script.realmCreated", { realm: "transient", context: page.bidi, type: "window", origin: "null" })
      event("script.realmDestroyed", { realm: "transient" })

      // A later replacement realm replaying both pre-download entries is still deduplicated
      event("script.realmCreated", { realm: "later", context: page.bidi, type: "window", origin: "null" })
      event("log.entryAdded", { ...log, source: { realm: "later", context: page.bidi } })
      event("log.entryAdded", { ...error, source: { realm: "later", context: page.bidi } })
      Tree.endNavigation(state, state.navigations.get("nav-cancelled")!, {
        _tag: "NoContent",
        status: 204,
        response: Option.none()
      }, "bidi:network.fetchError")
      yield* state.buffer.flush
      assert.deepStrictEqual({
        consoles: facts.filter((fact) => fact._tag === "ConsoleMessage").map((fact) => ({
          text: fact.message.text,
          realm: fact.realm
        })),
        exceptions: facts.filter((fact) => fact._tag === "UncaughtException").map((fact) => ({
          message: fact.exception.message,
          realm: fact.realm
        }))
      }, {
        consoles: [{ text: "before-cancelled-nav", realm: Option.some(realm.id) }],
        exceptions: [{ message: "before-cancelled-nav", realm: Option.some(realm.id) }]
      })
    }))

  it.effect("remembers a bounded count of each kind of message, the oldest going first", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage()
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const emit = (source: string, each: Logged) => event("log.entryAdded", logEntry(source, page.bidi, each))

      emit(realm.bidi, ["javascript", "before-burst", 1])
      const total = State.rememberedMessages + 1
      for (let i = 0; i < total; i++) emit(realm.bidi, ["console", `msg-${i}`, i + 10])
      const download = { context: page.bidi, navigation: "download", url: "http://example.test/file", timestamp: 2 }
      event("browsingContext.navigationStarted", download)
      event("browsingContext.downloadWillBegin", { ...download, download: "D1", suggestedFilename: "file.txt" })
      event("script.realmCreated", { realm: "same-window", context: page.bidi, type: "window", origin: "null" })
      yield* state.buffer.flush
      facts.length = 0

      emit("same-window", ["javascript", "before-burst", 1])
      emit("same-window", ["console", `msg-${total - 1}`, total + 9])
      emit("same-window", ["console", "msg-0", 10])
      yield* state.buffer.flush

      assert.deepStrictEqual(reportedLogs(facts), ["msg-0"])
    }))

  it.effect("keeps matching same-ms logs on both R1 and R2 across a real navigation commit", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage()
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      startWorker(handlers, state, "old-worker", realm.bidi)

      event("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "nav-next",
        url: "about:blank",
        timestamp: 1
      })
      event("script.realmCreated", { realm: "next-doc", context: page.bidi, type: "window", origin: "null" })
      const pending = state.realms.get("next-doc")!
      const log = {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "boot" }],
        text: "boot",
        timestamp: 2
      }
      const error = { type: "javascript", level: "error", text: "Error: boot", timestamp: 2 }
      event("log.entryAdded", { ...log, source: { realm: realm.bidi, context: page.bidi } })
      event("log.entryAdded", { ...log, source: { realm: pending.bidi, context: page.bidi } })
      event("log.entryAdded", { ...error, source: { realm: realm.bidi, context: page.bidi } })
      event("log.entryAdded", { ...error, source: { realm: pending.bidi, context: page.bidi } })

      event("browsingContext.navigationCommitted", {
        context: page.bidi,
        navigation: "nav-next",
        url: "about:blank",
        timestamp: 3
      })
      yield* state.buffer.flush
      assert.strictEqual(pending.heldMessages.size, 0)
      assert.deepStrictEqual({
        consoles: facts.filter((fact) => fact._tag === "ConsoleMessage").map((fact) => ({
          text: fact.message.text,
          realm: fact.realm,
          frame: fact.message.frame
        })),
        exceptions: facts.filter((fact) => fact._tag === "UncaughtException").map((fact) => ({
          message: fact.exception.message,
          realm: fact.realm
        }))
      }, {
        consoles: [
          { text: "boot", realm: Option.some(realm.id), frame: Option.none() },
          { text: "boot", realm: Option.some(pending.id), frame: Option.some(page.id) }
        ],
        exceptions: [
          { message: "boot", realm: Option.some(realm.id) },
          { message: "boot", realm: Option.some(pending.id) }
        ]
      })
    }))

  it.effect("deduplicates across live overlap followed by displacement before window recovery", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage({}, noSuchFrameCall)
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      startWorker(handlers, state, "first", realm.bidi)
      const download = { context: page.bidi, navigation: "download", url: "http://example.test/file", timestamp: 1 }
      event("browsingContext.navigationStarted", download)
      event("browsingContext.downloadWillBegin", { ...download, download: "D1", suggestedFilename: "file.txt" })
      event("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "no-content",
        url: "http://example.test/204",
        timestamp: 2
      })
      event("script.realmCreated", { realm: "same-window", context: page.bidi, type: "window", origin: "null" })
      const old = { realm: realm.bidi, context: page.bidi }
      const next = { realm: "same-window", context: page.bidi }

      // Entry #1 while R1 is still live in document.realms
      const log1 = {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "while-live" }],
        text: "while-live",
        timestamp: 3
      }
      const err1 = { type: "javascript", level: "error", text: "Error: while-live", timestamp: 4 }
      event("log.entryAdded", { ...log1, source: old })
      event("log.entryAdded", { ...log1, source: next })
      event("log.entryAdded", { ...err1, source: next })
      event("log.entryAdded", { ...err1, source: old })

      // Displace R1 via NoSuchFrame, then entry #2 arrives under both IDs
      yield* rejectCall(state, realm.id)
      const log2 = {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "while-displaced" }],
        text: "while-displaced",
        timestamp: 5
      }
      const err2 = { type: "javascript", level: "error", text: "Error: while-displaced", timestamp: 6 }
      event("log.entryAdded", { ...log2, source: old })
      event("log.entryAdded", { ...log2, source: next })
      event("log.entryAdded", { ...err2, source: next })
      event("log.entryAdded", { ...err2, source: old })

      Tree.endNavigation(state, state.navigations.get("no-content")!, {
        _tag: "NoContent",
        status: 204,
        response: Option.none()
      }, "bidi:network.fetchError")
      yield* state.buffer.flush
      const recovered = state.realms.get("same-window")!
      assert.deepStrictEqual({
        consoles: facts.filter((fact) => fact._tag === "ConsoleMessage").map((fact) => ({
          text: fact.message.text,
          realm: fact.realm,
          frame: fact.message.frame
        })),
        exceptions: facts.filter((fact) => fact._tag === "UncaughtException").map((fact) => ({
          message: fact.exception.message,
          realm: fact.realm
        }))
      }, {
        consoles: [
          { text: "while-live", realm: Option.some(realm.id), frame: Option.none() },
          { text: "while-displaced", realm: Option.some(recovered.id), frame: Option.none() }
        ],
        exceptions: [
          { message: "while-live", realm: Option.some(realm.id) },
          { message: "while-displaced", realm: Option.some(recovered.id) }
        ]
      })
    }))

  it.effect("keeps console frame on a displaced window without workers and suppresses it only while a worker is alive", () =>
    Effect.gen(function*() {
      // (a) Displaced window with no workers at all keeps Option.some(page.id)
      const noWorkers = yield* withPage({}, noSuchFrameCall)
      const handlersA = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const eventA = (method: string, params: unknown) => handlersA.apply(method, params, { state: noWorkers.state })
      const downloadA = {
        context: noWorkers.page.bidi,
        navigation: "download",
        url: "http://example.test/file",
        timestamp: 1
      }
      eventA("browsingContext.navigationStarted", downloadA)
      eventA("browsingContext.downloadWillBegin", { ...downloadA, download: "D1", suggestedFilename: "file.txt" })
      eventA("browsingContext.navigationStarted", {
        context: noWorkers.page.bidi,
        navigation: "no-content",
        url: "http://example.test/204",
        timestamp: 2
      })
      eventA("script.realmCreated", {
        realm: "same-window",
        context: noWorkers.page.bidi,
        type: "window",
        origin: "null"
      })
      yield* rejectCall(noWorkers.state, noWorkers.realm.id)
      const pageOnlyLog = {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "page-only" }],
        text: "page-only",
        timestamp: 3
      }
      eventA("log.entryAdded", {
        ...pageOnlyLog,
        source: { realm: noWorkers.realm.bidi, context: noWorkers.page.bidi }
      })
      eventA("log.entryAdded", { ...pageOnlyLog, source: { realm: "same-window", context: noWorkers.page.bidi } })
      Tree.endNavigation(noWorkers.state, noWorkers.state.navigations.get("no-content")!, {
        _tag: "NoContent",
        status: 204,
        response: Option.none()
      }, "bidi:network.fetchError")
      yield* noWorkers.state.buffer.flush
      assert.deepStrictEqual(
        noWorkers.facts.filter((fact) => fact._tag === "ConsoleMessage").map((fact) => fact.message.frame),
        [Option.some(noWorkers.page.id)]
      )

      // (b) Log before worker starts keeps Option.some(page.id); log while worker is alive gets Option.none()
      // even if that worker ends before regainWindow
      const mixed = yield* withPage({}, noSuchFrameCall)
      const handlersB = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const eventB = (method: string, params: unknown) => handlersB.apply(method, params, { state: mixed.state })
      const downloadB = {
        context: mixed.page.bidi,
        navigation: "download",
        url: "http://example.test/file",
        timestamp: 1
      }
      eventB("browsingContext.navigationStarted", downloadB)
      eventB("browsingContext.downloadWillBegin", { ...downloadB, download: "D2", suggestedFilename: "file.txt" })
      eventB("browsingContext.navigationStarted", {
        context: mixed.page.bidi,
        navigation: "no-content",
        url: "http://example.test/204",
        timestamp: 2
      })
      eventB("script.realmCreated", {
        realm: "same-window",
        context: mixed.page.bidi,
        type: "window",
        origin: "null"
      })
      yield* rejectCall(mixed.state, mixed.realm.id)
      const beforeWorker = {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "before-worker" }],
        text: "before-worker",
        timestamp: 3
      }
      eventB("log.entryAdded", { ...beforeWorker, source: { realm: mixed.realm.bidi, context: mixed.page.bidi } })
      eventB("log.entryAdded", { ...beforeWorker, source: { realm: "same-window", context: mixed.page.bidi } })

      startWorker(handlersB, mixed.state, "transient", mixed.realm.bidi)
      const duringWorker = {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "during-worker" }],
        text: "during-worker",
        timestamp: 4
      }
      eventB("log.entryAdded", { ...duringWorker, source: { realm: mixed.realm.bidi, context: mixed.page.bidi } })
      eventB("log.entryAdded", { ...duringWorker, source: { realm: "same-window", context: mixed.page.bidi } })

      // Worker ends before regainWindow runs
      eventB("script.realmDestroyed", { realm: "transient" })
      Tree.endNavigation(mixed.state, mixed.state.navigations.get("no-content")!, {
        _tag: "NoContent",
        status: 204,
        response: Option.none()
      }, "bidi:network.fetchError")
      yield* mixed.state.buffer.flush
      assert.deepStrictEqual(
        mixed.facts.filter((fact) => fact._tag === "ConsoleMessage").map((fact) => ({
          text: fact.message.text,
          frame: fact.message.frame
        })),
        [
          { text: "before-worker", frame: Option.some(mixed.page.id) },
          { text: "during-worker", frame: Option.none() }
        ]
      )
    }))

  it.effect("deduplicates logs across chained download displacements and clears console frame on the final realm", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage({}, noSuchFrameCall)
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      startWorker(handlers, state, "w1", realm.bidi)

      // First download recovery: R1 -> R2
      const download1 = { context: page.bidi, navigation: "download-1", url: "http://example.test/file1", timestamp: 1 }
      event("browsingContext.navigationStarted", download1)
      event("browsingContext.downloadWillBegin", { ...download1, download: "D1", suggestedFilename: "file1.txt" })
      event("script.realmCreated", { realm: "same-window-1", context: page.bidi, type: "window", origin: "null" })
      const second = state.realms.get("same-window-1")!

      // Second download + held 204 + displacement of R2 while R3 is pending
      const download2 = { context: page.bidi, navigation: "download-2", url: "http://example.test/file2", timestamp: 2 }
      event("browsingContext.navigationStarted", download2)
      event("browsingContext.downloadWillBegin", { ...download2, download: "D2", suggestedFilename: "file2.txt" })
      event("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "no-content",
        url: "http://example.test/204",
        timestamp: 3
      })
      event("script.realmCreated", { realm: "same-window-2", context: page.bidi, type: "window", origin: "null" })
      yield* rejectCall(state, second.id)

      const log = {
        type: "console",
        level: "info",
        method: "log",
        args: [{ type: "string", value: "chained" }],
        text: "chained",
        timestamp: 4
      }
      const err = { type: "javascript", level: "error", text: "Error: chained", timestamp: 5 }
      for (const bidi of [realm.bidi, second.bidi, "same-window-2"]) {
        event("log.entryAdded", { ...log, source: { realm: bidi, context: page.bidi } })
        event("log.entryAdded", { ...err, source: { realm: bidi, context: page.bidi } })
      }

      Tree.endNavigation(state, state.navigations.get("no-content")!, {
        _tag: "NoContent",
        status: 204,
        response: Option.none()
      }, "bidi:network.fetchError")
      yield* state.buffer.flush
      const third = state.realms.get("same-window-2")!
      assert.deepStrictEqual({
        consoles: facts.filter((fact) => fact._tag === "ConsoleMessage").map((fact) => ({
          realm: fact.realm,
          frame: fact.message.frame
        })),
        exceptions: facts.filter((fact) => fact._tag === "UncaughtException").map((fact) => fact.realm)
      }, {
        consoles: [{ realm: Option.some(third.id), frame: Option.none() }],
        exceptions: [Option.some(third.id)]
      })
    }))

  it.effect(
    "keeps in-flight evaluations on R1 and sandbox S1 alive across chained regainWindow until NoSuchFrame marks them unsent",
    () =>
      Effect.gen(function*() {
        const sentMain = yield* Deferred.make<void>()
        const sentSandbox = yield* Deferred.make<void>()
        const replyMain = yield* Deferred.make<unknown, Protocol.ProtocolError>()
        const replySandbox = yield* Deferred.make<unknown, Protocol.ProtocolError>()
        const root = {
          key: undefined,
          send: (command: Protocol.Command<string, unknown, unknown>) => {
            if (command.method !== "script.callFunction") return Effect.succeed({})
            const target = (command.params as { target: { realm: string } }).target.realm
            if (target === "R1") {
              return Deferred.succeed(sentMain, undefined).pipe(Effect.andThen(Deferred.await(replyMain)))
            }
            if (target === "S1") {
              return Deferred.succeed(sentSandbox, undefined).pipe(Effect.andThen(Deferred.await(replySandbox)))
            }
            return Effect.succeed({ type: "success", realm: target, result: { type: "undefined" } })
          },
          drainObserved: Effect.void
        } as unknown as ProtocolClient.Session
        const { page, realm, state } = yield* withPage({}, {}, root)
        const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
        const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
        event("script.realmCreated", {
          realm: "S1",
          context: page.bidi,
          type: "window",
          origin: "null",
          sandbox: WorldNames.wire(state.worlds, "__strider_isolated__")
        })
        const sandbox = state.realms.get("S1")!
        const call: Adapter.EvaluationCall = {
          functionDeclaration: "() => 1",
          arguments: [],
          awaitPromise: true,
          result: "value",
          userActivation: false
        }
        const mainFiber = yield* Effect.forkChild(Evaluation.evaluate(state, realm.id, call), {
          startImmediately: true
        })
        const sandboxFiber = yield* Effect.forkChild(Evaluation.evaluate(state, sandbox.id, call), {
          startImmediately: true
        })
        yield* Deferred.await(sentMain)
        yield* Deferred.await(sentSandbox)

        // First recovery: R1/S1 -> R2
        const dl1 = { context: page.bidi, navigation: "dl-1", url: "http://example.test/f1", timestamp: 1 }
        event("browsingContext.navigationStarted", dl1)
        event("browsingContext.downloadWillBegin", { ...dl1, download: "D1", suggestedFilename: "f1.txt" })
        event("script.realmCreated", { realm: "R2", context: page.bidi, type: "window", origin: "null" })
        yield* state.buffer.flush
        yield* Effect.yieldNow
        assert.isUndefined(mainFiber.pollUnsafe(), "R1 call must wait for wire reply across R1 -> R2")
        assert.isUndefined(sandboxFiber.pollUnsafe(), "S1 call must wait for wire reply across S1 -> R2")

        // Chained second recovery: R2 -> R3
        const dl2 = { context: page.bidi, navigation: "dl-2", url: "http://example.test/f2", timestamp: 2 }
        event("browsingContext.navigationStarted", dl2)
        event("browsingContext.downloadWillBegin", { ...dl2, download: "D2", suggestedFilename: "f2.txt" })
        event("script.realmCreated", { realm: "R3", context: page.bidi, type: "window", origin: "null" })
        yield* state.buffer.flush
        yield* Effect.yieldNow
        assert.isUndefined(mainFiber.pollUnsafe(), "R1 call must stay alive across chained R2 -> R3")
        assert.isUndefined(sandboxFiber.pollUnsafe(), "S1 call must stay alive across chained R2 -> R3")

        const missing = (id: string) =>
          new Protocol.ProtocolError({
            reason: new Protocol.Rejected({
              method: "script.callFunction",
              reason: "NoSuchFrame",
              code: "no such frame",
              description: `Realm with id ${id} not found`
            })
          })
        yield* Deferred.fail(replyMain, missing("R1"))
        yield* Deferred.fail(replySandbox, missing("S1"))
        const mainError = yield* Fiber.join(mainFiber).pipe(Effect.flip)
        const sandboxError = yield* Fiber.join(sandboxFiber).pipe(Effect.flip)
        for (const [error, id] of [[mainError, realm.id], [sandboxError, sandbox.id]] as const) {
          assert.strictEqual(error.reason._tag, "Gone")
          if (error.reason._tag === "Gone") {
            assert.deepStrictEqual(error.reason.target, { _tag: "Realm", id })
            assert.strictEqual(error.reason.reason._tag, "RealmDestroyed")
          }
          assert.strictEqual(error.unsent, true)
        }
      })
  )

  it.effect("marks post-regainWindow evaluate lookups on retired realm ids as unsent without sending a command", () =>
    Effect.gen(function*() {
      const { commands, page, realm, state } = yield* withPage()
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      event("script.realmCreated", {
        realm: "S1",
        context: page.bidi,
        type: "window",
        origin: "null",
        sandbox: WorldNames.wire(state.worlds, "__strider_isolated__")
      })
      const sandbox = state.realms.get("S1")!
      const dl = { context: page.bidi, navigation: "dl-1", url: "http://example.test/f1", timestamp: 1 }
      event("browsingContext.navigationStarted", dl)
      event("browsingContext.downloadWillBegin", { ...dl, download: "D1", suggestedFilename: "f1.txt" })
      event("script.realmCreated", { realm: "R2", context: page.bidi, type: "window", origin: "null" })
      yield* state.buffer.flush
      const before = commands.length
      const call: Adapter.EvaluationCall = {
        functionDeclaration: "() => 1",
        arguments: [],
        awaitPromise: true,
        result: "value",
        userActivation: false
      }
      for (const id of [realm.id, sandbox.id]) {
        const error = yield* Evaluation.evaluate(state, id, call).pipe(Effect.flip)
        assert.strictEqual(error.reason._tag, "Gone")
        if (error.reason._tag === "Gone") {
          assert.deepStrictEqual(error.reason.target, { _tag: "Realm", id })
          assert.strictEqual(error.reason.reason._tag, "RealmDestroyed")
        }
        assert.strictEqual(error.unsent, true)
      }
      assert.strictEqual(commands.length, before, "realmOf miss must not send script.callFunction")
    }))

  it.effect("lets already-running evaluations on R1 and S1 resolve with a primitive after regainWindow", () =>
    Effect.gen(function*() {
      const sentMain = yield* Deferred.make<void>()
      const sentSandbox = yield* Deferred.make<void>()
      const replyMain = yield* Deferred.make<Script.EvaluateResult>()
      const replySandbox = yield* Deferred.make<Script.EvaluateResult>()
      const root = {
        key: undefined,
        send: (command: Protocol.Command<string, unknown, unknown>) => {
          if (command.method !== "script.callFunction") return Effect.succeed({})
          const target = (command.params as { target: { realm: string } }).target.realm
          if (target === "R1") {
            return Deferred.succeed(sentMain, undefined).pipe(Effect.andThen(Deferred.await(replyMain)))
          }
          if (target === "S1") {
            return Deferred.succeed(sentSandbox, undefined).pipe(Effect.andThen(Deferred.await(replySandbox)))
          }
          return Effect.succeed({ type: "success", realm: target, result: { type: "undefined" } })
        },
        drainObserved: Effect.void
      } as unknown as ProtocolClient.Session
      const { page, realm, state } = yield* withPage({}, {}, root)
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      event("script.realmCreated", {
        realm: "S1",
        context: page.bidi,
        type: "window",
        origin: "null",
        sandbox: WorldNames.wire(state.worlds, "__strider_isolated__")
      })
      const sandbox = state.realms.get("S1")!
      const call: Adapter.EvaluationCall = {
        functionDeclaration: "() => new Promise(() => {})",
        arguments: [],
        awaitPromise: true,
        result: "value",
        userActivation: false
      }
      const mainFiber = yield* Effect.forkChild(Evaluation.evaluate(state, realm.id, call), {
        startImmediately: true
      })
      const sandboxFiber = yield* Effect.forkChild(Evaluation.evaluate(state, sandbox.id, call), {
        startImmediately: true
      })
      yield* Deferred.await(sentMain)
      yield* Deferred.await(sentSandbox)

      const dl = { context: page.bidi, navigation: "dl-1", url: "http://example.test/f1", timestamp: 1 }
      event("browsingContext.navigationStarted", dl)
      event("browsingContext.downloadWillBegin", { ...dl, download: "D1", suggestedFilename: "f1.txt" })
      event("script.realmCreated", { realm: "R2", context: page.bidi, type: "window", origin: "null" })
      yield* state.buffer.flush
      yield* Effect.yieldNow

      yield* Deferred.succeed(replyMain, {
        type: "success",
        realm: "R1" as Script.Realm,
        result: { type: "number", value: 42 }
      })
      yield* Deferred.succeed(replySandbox, {
        type: "success",
        realm: "S1" as Script.Realm,
        result: { type: "string", value: "alive" }
      })
      assert.deepStrictEqual(yield* Fiber.join(mainFiber), {
        _tag: "Value",
        value: { type: "number", value: 42 }
      })
      assert.deepStrictEqual(yield* Fiber.join(sandboxFiber), {
        _tag: "Value",
        value: { type: "string", value: "alive" }
      })
    }))

  it.effect("wakes a pending R1 evaluation immediately with BrowserClosed (not unsent) when recovered R2 ends", () =>
    Effect.gen(function*() {
      const sent = yield* Deferred.make<void>()
      const root = {
        key: undefined,
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          command.method === "script.callFunction"
            ? Deferred.succeed(sent, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.succeed({}),
        drainObserved: Effect.void
      } as unknown as ProtocolClient.Session
      const { page, realm, state } = yield* withPage({}, {}, root)
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const fiber = yield* Effect.forkChild(
        Evaluation.evaluate(state, realm.id, {
          functionDeclaration: "() => new Promise(() => {})",
          arguments: [],
          awaitPromise: true,
          result: "value",
          userActivation: false
        }),
        { startImmediately: true }
      )
      yield* Deferred.await(sent)

      const dl = { context: page.bidi, navigation: "dl-1", url: "http://example.test/f1", timestamp: 1 }
      event("browsingContext.navigationStarted", dl)
      event("browsingContext.downloadWillBegin", { ...dl, download: "D1", suggestedFilename: "f1.txt" })
      event("script.realmCreated", { realm: "R2", context: page.bidi, type: "window", origin: "null" })
      yield* state.buffer.flush
      yield* Effect.yieldNow
      assert.isUndefined(fiber.pollUnsafe())

      Tree.removeNavigable(state, page, new Target.BrowserClosed({}), "test")
      yield* state.buffer.flush
      const error = yield* Fiber.join(fiber).pipe(Effect.flip)
      assert.strictEqual(error.reason._tag, "Gone")
      if (error.reason._tag === "Gone") {
        assert.deepStrictEqual(error.reason.target, { _tag: "Realm", id: realm.id })
        assert.strictEqual(error.reason.reason._tag, "BrowserClosed")
      }
      assert.isUndefined(error.unsent)
    }))

  for (const outcome of ["result", "refusal", "timeout"] as const) {
    it.effect(
      `waits for Firefox's late reply (${outcome}) on a by-value R1 call when recovered R2's page closes`,
      () =>
        Effect.gen(function*() {
          const browser = yield* makeBrowser
          const replyClock = yield* Effect.service(Clock.Clock)
          const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire, { replyClock })
          const { page, realm, state } = yield* withPage({}, {}, client.root)
          const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
          const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
          const evaluate = Evaluation.evaluate(state, realm.id, {
            functionDeclaration: "() => { window.close(); return 'ran' }",
            arguments: [],
            awaitPromise: true,
            result: "value",
            userActivation: false
          })
          const running = yield* (outcome === "timeout"
            ? evaluate.pipe(Protocol.withCommandTimeout("100 millis"))
            : evaluate).pipe(Effect.result, Effect.forkChild)
          const sent = yield* browser.next

          const dl = { context: page.bidi, navigation: "dl-1", url: "http://example.test/f1", timestamp: 1 }
          event("browsingContext.navigationStarted", dl)
          event("browsingContext.downloadWillBegin", { ...dl, download: "D1", suggestedFilename: "f1.txt" })
          event("script.realmCreated", { realm: "R2", context: page.bidi, type: "window", origin: "null" })
          yield* state.buffer.flush
          yield* Effect.yieldNow
          assert.isUndefined(running.pollUnsafe(), "call must stay alive across regainWindow")

          Tree.removeNavigable(state, page, new Target.PageClosed({ by: "script" }), "test")
          yield* state.buffer.flush
          yield* Effect.yieldNow
          assert.isUndefined(running.pollUnsafe(), "by-value call must wait for Firefox's late reply after PageClosed")

          if (outcome === "result") {
            yield* browser.receive({
              type: "success",
              id: sent.id,
              result: { type: "success", realm: realm.bidi, result: { type: "string", value: "ran" } }
            })
            const settled = yield* Fiber.join(running).pipe(BrowserClock.timeoutOn(BrowserClock.live, 1000))
            assert(Option.isSome(settled), "the browser's late result must resolve the call")
            assert(settled.value._tag === "Success")
            assert.deepStrictEqual(settled.value.success, { _tag: "Value", value: { type: "string", value: "ran" } })
          } else if (outcome === "refusal") {
            yield* browser.receive({
              type: "error",
              id: sent.id,
              error: "no such frame",
              message: "BrowsingContext does no longer exist"
            })
            const settled = yield* Fiber.join(running).pipe(BrowserClock.timeoutOn(BrowserClock.live, 1000))
            assert(Option.isSome(settled), "the browser's late refusal must fail the call")
            assert(settled.value._tag === "Failure")
            assert.strictEqual(settled.value.failure.reason._tag, "Gone")
            if (settled.value.failure.reason._tag === "Gone") {
              assert.deepStrictEqual(settled.value.failure.reason.target, { _tag: "Realm", id: realm.id })
              assert.deepStrictEqual(settled.value.failure.reason.reason, new Target.PageClosed({ by: "script" }))
            }
            assert.isUndefined(settled.value.failure.unsent)
          } else {
            yield* TestClock.adjust("100 millis")
            const settled = yield* Fiber.join(running)
            yield* browser.receive({
              type: "error",
              id: sent.id,
              error: "no such frame",
              message: "BrowsingContext does no longer exist"
            })
            assert(settled._tag === "Failure")
            assert.strictEqual(settled.failure.reason._tag, "Protocol")
            if (settled.failure.reason._tag === "Protocol") {
              assert.strictEqual(settled.failure.reason.error.reason._tag, "NoReply")
            }
            assert.isUndefined(settled.failure.unsent)
          }
        })
    )
  }

  it.effect(
    "fails an initial handle R1 call immediately with RealmDestroyed (not unsent) when regainWindow retires R1 -> R2",
    () =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire)
        const { page, realm, state } = yield* withPage({}, {}, client.root)
        const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
        const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
        const running = yield* Evaluation.evaluate(state, realm.id, {
          functionDeclaration: "() => new Promise(() => {})",
          arguments: [],
          awaitPromise: true,
          result: "handle",
          userActivation: false
        }).pipe(Effect.result, Effect.forkChild)
        const sent = yield* browser.next

        const dl = { context: page.bidi, navigation: "dl-1", url: "http://example.test/f1", timestamp: 1 }
        event("browsingContext.navigationStarted", dl)
        event("browsingContext.downloadWillBegin", { ...dl, download: "D1", suggestedFilename: "f1.txt" })
        event("script.realmCreated", { realm: "R2", context: page.bidi, type: "window", origin: "null" })
        yield* state.buffer.flush

        const settled = yield* Fiber.join(running).pipe(BrowserClock.timeoutOn(BrowserClock.live, 1000))
        assert(Option.isSome(settled), "handle call must fail immediately when regainWindow retires R1")
        assert(settled.value._tag === "Failure")
        assert.strictEqual(settled.value.failure.reason._tag, "Gone")
        if (settled.value.failure.reason._tag === "Gone") {
          assert.deepStrictEqual(settled.value.failure.reason.target, { _tag: "Realm", id: realm.id })
          assert.strictEqual(settled.value.failure.reason.reason._tag, "RealmDestroyed")
        }
        assert.isUndefined(settled.value.failure.unsent)

        yield* browser.receive({
          type: "success",
          id: sent.id,
          result: { type: "success", realm: realm.bidi, result: { type: "number", value: 42 } }
        })
      })
  )

  for (
    const scenario of [
      { name: "sync primitive", awaitPromise: false, kind: "primitive" },
      { name: "sync object", awaitPromise: false, kind: "object" },
      { name: "awaited primitive", awaitPromise: true, kind: "primitive" },
      { name: "awaited object before settle", awaitPromise: true, kind: "object" },
      { name: "awaited object after settle", awaitPromise: true, kind: "settled" }
    ] as const
  ) {
    it.effect(
      `rejects a handle R1 success reply (${scenario.name}) after realm.ended without unsent and disowns root handles`,
      () =>
        Effect.gen(function*() {
          const disowned: Array<{ readonly handles: ReadonlyArray<string>; readonly realm: string }> = []
          const disownDone = yield* Deferred.make<void>()
          let calls = 0
          let triggerRegain: (() => void) | undefined
          const root = {
            key: undefined,
            send: (command: Protocol.Command<string, unknown, unknown>) => {
              if (command.method === "script.disown") {
                const params = command.params as { handles: ReadonlyArray<string>; target: { realm: string } }
                disowned.push({ handles: params.handles, realm: params.target.realm })
                return Deferred.succeed(disownDone, undefined).pipe(Effect.as({}))
              }
              if (command.method !== "script.callFunction") return Effect.succeed({})
              calls++
              if (scenario.kind === "settled" && calls === 1) {
                return Effect.succeed({
                  type: "success",
                  realm: "R1",
                  result: { type: "object", handle: "H1" }
                })
              }
              return Effect.sync(() => {
                triggerRegain?.()
                if (scenario.kind === "primitive") {
                  return { type: "success", realm: "R1", result: { type: "number", value: 42 } }
                }
                return {
                  type: "success",
                  realm: "R1",
                  result: { type: "object", handle: scenario.kind === "settled" ? "H2" : "H1" }
                }
              })
            },
            drainObserved: Effect.void
          } as unknown as ProtocolClient.Session
          const { page, realm, state } = yield* withPage({}, {}, root)
          const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
          const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
          triggerRegain = () => {
            const dl = { context: page.bidi, navigation: "dl-1", url: "http://example.test/f1", timestamp: 1 }
            event("browsingContext.navigationStarted", dl)
            event("browsingContext.downloadWillBegin", { ...dl, download: "D1", suggestedFilename: "f1.txt" })
            event("script.realmCreated", { realm: "R2", context: page.bidi, type: "window", origin: "null" })
          }

          const error = yield* Evaluation.evaluate(state, realm.id, {
            functionDeclaration: "() => 42",
            arguments: [],
            awaitPromise: scenario.awaitPromise,
            result: "handle",
            userActivation: false
          }).pipe(Effect.flip)

          assert.strictEqual(error.reason._tag, "Gone")
          if (error.reason._tag === "Gone") {
            assert.deepStrictEqual(error.reason.target, { _tag: "Realm", id: realm.id })
            assert.strictEqual(error.reason.reason._tag, "RealmDestroyed")
          }
          assert.isUndefined(error.unsent)
          assert.strictEqual(state.handles.size, 0, "no handle may be retained for a retired realm")

          if (scenario.kind === "primitive") {
            yield* Effect.yieldNow
            assert.deepStrictEqual(disowned, [])
            assert.strictEqual(calls, 1)
          } else if (scenario.kind === "object") {
            yield* Deferred.await(disownDone)
            assert.deepStrictEqual(disowned, [{ handles: ["H1"], realm: "R1" }])
            assert.strictEqual(calls, 1)
          } else {
            yield* Deferred.await(disownDone)
            assert.deepStrictEqual(disowned, [{ handles: ["H1", "H2"], realm: "R1" }])
            assert.strictEqual(calls, 2)
          }
        })
    )
  }

  it.effect(
    "marks an initial handle R1 NoSuchFrame rejection as unsent when drainObserved folds regainWindow",
    () =>
      Effect.gen(function*() {
        let triggerRegain: Effect.Effect<void> | undefined
        const root = {
          key: undefined,
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            command.method === "script.callFunction"
              ? Effect.fail(
                new Protocol.ProtocolError({
                  reason: new Protocol.Rejected({
                    method: "script.callFunction",
                    reason: "NoSuchFrame",
                    code: "no such frame",
                    description: "Realm with id R1 not found"
                  })
                })
              )
              : Effect.succeed({}),
          drainObserved: Effect.suspend(() => triggerRegain ?? Effect.void)
        } as unknown as ProtocolClient.Session
        const { page, realm, state } = yield* withPage({}, {}, root)
        const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
        const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
        triggerRegain = Effect.gen(function*() {
          const dl = { context: page.bidi, navigation: "dl-1", url: "http://example.test/f1", timestamp: 1 }
          event("browsingContext.navigationStarted", dl)
          event("browsingContext.downloadWillBegin", { ...dl, download: "D1", suggestedFilename: "f1.txt" })
          event("script.realmCreated", { realm: "R2", context: page.bidi, type: "window", origin: "null" })
          yield* state.buffer.flush
        })

        const error = yield* Evaluation.evaluate(state, realm.id, {
          functionDeclaration: "() => ({ a: 1 })",
          arguments: [],
          awaitPromise: true,
          result: "handle",
          userActivation: false
        }).pipe(Effect.flip)

        assert.strictEqual(error.reason._tag, "Gone")
        if (error.reason._tag === "Gone") {
          assert.deepStrictEqual(error.reason.target, { _tag: "Realm", id: realm.id })
          assert.strictEqual(error.reason.reason._tag, "RealmDestroyed")
        }
        assert.strictEqual(error.unsent, true)
      })
  )

  it.effect("never marks DiscardedBrowsingContextError or settle-phase NoSuchFrame rejections as unsent", () =>
    Effect.gen(function*() {
      // (a) Initial callFunction rejected with DiscardedBrowsingContextError after regainWindow
      const sentDiscarded = yield* Deferred.make<void>()
      const replyDiscarded = yield* Deferred.make<unknown, Protocol.ProtocolError>()
      const rootA = {
        key: undefined,
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          command.method === "script.callFunction"
            ? Deferred.succeed(sentDiscarded, undefined).pipe(Effect.andThen(Deferred.await(replyDiscarded)))
            : Effect.succeed({}),
        drainObserved: Effect.void
      } as unknown as ProtocolClient.Session
      const worldA = yield* withPage({}, {}, rootA)
      const handlersA = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const eventA = (method: string, params: unknown) => handlersA.apply(method, params, { state: worldA.state })
      const fiberA = yield* Effect.forkChild(
        Evaluation.evaluate(worldA.state, worldA.realm.id, {
          functionDeclaration: "() => window.close()",
          arguments: [],
          awaitPromise: true,
          result: "value",
          userActivation: false
        }),
        { startImmediately: true }
      )
      yield* Deferred.await(sentDiscarded)
      const dlA = { context: worldA.page.bidi, navigation: "dl-a", url: "http://example.test/f1", timestamp: 1 }
      eventA("browsingContext.navigationStarted", dlA)
      eventA("browsingContext.downloadWillBegin", { ...dlA, download: "D1", suggestedFilename: "f1.txt" })
      eventA("script.realmCreated", { realm: "R2", context: worldA.page.bidi, type: "window", origin: "null" })
      yield* worldA.state.buffer.flush
      yield* Deferred.fail(
        replyDiscarded,
        new Protocol.ProtocolError({
          reason: new Protocol.Rejected({
            method: "script.callFunction",
            reason: "NoSuchFrame",
            code: "no such frame",
            description: "DiscardedBrowsingContextError: BrowsingContext does no longer exist"
          })
        })
      )
      const errorA = yield* Fiber.join(fiberA).pipe(Effect.flip)
      assert.strictEqual(errorA.reason._tag, "Gone")
      assert.isUndefined(errorA.unsent)

      // (b) settle-phase NoSuchFrame after the initial call already returned an object handle on R1
      let calls = 0
      let triggerRegain: (() => void) | undefined
      const rootB = {
        key: undefined,
        send: (command: Protocol.Command<string, unknown, unknown>) => {
          if (command.method !== "script.callFunction") return Effect.succeed({})
          calls++
          if (calls === 1) {
            return Effect.succeed({
              type: "success",
              realm: "R1",
              result: { type: "object", handle: "H1" }
            })
          }
          // Second call is `settle`: simulate regainWindow folding during drainObserved on NoSuchFrame
          return Effect.fail(
            new Protocol.ProtocolError({
              reason: new Protocol.Rejected({
                method: "script.callFunction",
                reason: "NoSuchFrame",
                code: "no such frame",
                description: "Realm with id R1 not found"
              })
            })
          )
        },
        drainObserved: Effect.sync(() => {
          triggerRegain?.()
        })
      } as unknown as ProtocolClient.Session
      const worldB = yield* withPage({}, {}, rootB)
      const handlersB = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const eventB = (method: string, params: unknown) => handlersB.apply(method, params, { state: worldB.state })
      triggerRegain = () => {
        const dlB = { context: worldB.page.bidi, navigation: "dl-b", url: "http://example.test/f2", timestamp: 1 }
        eventB("browsingContext.navigationStarted", dlB)
        eventB("browsingContext.downloadWillBegin", { ...dlB, download: "D2", suggestedFilename: "f2.txt" })
        eventB("script.realmCreated", { realm: "R2", context: worldB.page.bidi, type: "window", origin: "null" })
      }
      const errorB = yield* Evaluation.evaluate(worldB.state, worldB.realm.id, {
        functionDeclaration: "() => ({ a: 1 })",
        arguments: [],
        awaitPromise: true,
        result: "value",
        userActivation: false
      }).pipe(Effect.flip)
      assert.strictEqual(calls, 2)
      assert.strictEqual(errorB.reason._tag, "Gone")
      assert.isUndefined(errorB.unsent, "settle failure must never be marked unsent")
    }))

  it.effect("cleans up state.regainedIds on removeRealm, displaceRealm, commit, and removeNavigable", () =>
    Effect.gen(function*() {
      const setupRecovered = Effect.fnUntraced(function*() {
        const world = yield* withPage({}, noSuchFrameCall)
        const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
        const event = (method: string, params: unknown) => handlers.apply(method, params, { state: world.state })
        event("script.realmCreated", {
          realm: "S1",
          context: world.page.bidi,
          type: "window",
          origin: "null",
          sandbox: WorldNames.wire(world.state.worlds, "__strider_isolated__")
        })
        const s1 = world.state.realms.get("S1")!
        const dl = { context: world.page.bidi, navigation: "dl-1", url: "http://example.test/f1", timestamp: 1 }
        event("browsingContext.navigationStarted", dl)
        event("browsingContext.downloadWillBegin", { ...dl, download: "D1", suggestedFilename: "f1.txt" })
        event("script.realmCreated", { realm: "R2", context: world.page.bidi, type: "window", origin: "null" })
        yield* world.state.buffer.flush
        const r2 = world.state.realms.get("R2")!
        assert.strictEqual(world.state.regainedIds.get(world.realm.id), r2)
        assert.strictEqual(world.state.regainedIds.get(s1.id), r2)
        return { ...world, event, s1, r2 }
      })

      // 1. removeRealm clears state.regainedIds and aliasIds
      const a = yield* setupRecovered()
      Tree.removeRealm(a.state, a.r2, new Target.RealmDestroyed({}))
      assert.strictEqual(a.state.regainedIds.size, 0)
      assert.strictEqual(a.r2.aliasIds.size, 0)
      assert.isUndefined((yield* State.realmOf(a.state, a.realm.id).pipe(Effect.flip)).unsent)

      // 2. displaceRealm clears state.regainedIds while displaced and carries ids onto R3 if recovered
      const b = yield* setupRecovered()
      b.event("browsingContext.navigationStarted", {
        context: b.page.bidi,
        navigation: "nav-204",
        url: "http://example.test/204",
        timestamp: 2
      })
      b.event("script.realmCreated", { realm: "R3", context: b.page.bidi, type: "window", origin: "null" })
      assert.isTrue(Tree.displaceRealm(b.state, b.r2))
      assert.strictEqual(b.state.regainedIds.size, 0)
      assert.strictEqual(b.r2.aliasIds.size, 0)
      assert.isUndefined((yield* State.realmOf(b.state, b.realm.id).pipe(Effect.flip)).unsent)
      Tree.endNavigation(b.state, b.state.navigations.get("nav-204")!, {
        _tag: "NoContent",
        status: 204,
        response: Option.none()
      }, "bidi:network.fetchError")
      yield* b.state.buffer.flush
      const r3 = b.state.realms.get("R3")!
      assert.strictEqual(b.state.regainedIds.get(b.realm.id), r3)
      assert.strictEqual(b.state.regainedIds.get(b.s1.id), r3)
      assert.strictEqual(b.state.regainedIds.get(b.r2.id), r3)

      // 3. commit clears state.regainedIds even when R2 is still awaiting delayed realmDestroyed or reused
      for (const withPendingReplacement of [true, false]) {
        const c = yield* setupRecovered()
        c.event("browsingContext.navigationStarted", {
          context: c.page.bidi,
          navigation: "nav-next",
          url: "about:blank",
          timestamp: 2
        })
        if (withPendingReplacement) {
          c.event("script.realmCreated", { realm: "R3", context: c.page.bidi, type: "window", origin: "null" })
        }
        c.event("browsingContext.navigationCommitted", {
          context: c.page.bidi,
          navigation: "nav-next",
          url: "about:blank",
          timestamp: 3
        })
        yield* c.state.buffer.flush
        assert.strictEqual(c.state.regainedIds.size, 0)
        assert.strictEqual(c.r2.aliasIds.size, 0)
        assert.isUndefined((yield* State.realmOf(c.state, c.realm.id).pipe(Effect.flip)).unsent)
      }

      // 4. removeNavigable clears state.regainedIds
      const d = yield* setupRecovered()
      Tree.removeNavigable(d.state, d.page, new Target.PageClosed({ by: "command" }), "test")
      assert.strictEqual(d.state.regainedIds.size, 0)
      assert.strictEqual(d.r2.aliasIds.size, 0)
    }))

  it.effect("keeps Protocol(NoReply) on an already-running R1 evaluation after regainWindow while R2 is live", () =>
    Effect.gen(function*() {
      const sent = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
      const root = {
        key: undefined,
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          command.method === "script.callFunction"
            ? Deferred.succeed(sent, undefined).pipe(Effect.andThen(Deferred.await(reply)))
            : Effect.succeed({}),
        drainObserved: Effect.void
      } as unknown as ProtocolClient.Session
      const { page, realm, state } = yield* withPage({}, {}, root)
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const fiber = yield* Effect.forkChild(
        Evaluation.evaluate(state, realm.id, {
          functionDeclaration: "() => new Promise(() => {})",
          arguments: [],
          awaitPromise: true,
          result: "value",
          userActivation: false
        }),
        { startImmediately: true }
      )
      yield* Deferred.await(sent)

      const dl = { context: page.bidi, navigation: "dl-1", url: "http://example.test/f1", timestamp: 1 }
      event("browsingContext.navigationStarted", dl)
      event("browsingContext.downloadWillBegin", { ...dl, download: "D1", suggestedFilename: "f1.txt" })
      event("script.realmCreated", { realm: "R2", context: page.bidi, type: "window", origin: "null" })
      yield* state.buffer.flush
      yield* Effect.yieldNow
      assert.isTrue(realm.ended)
      assert.isFalse(state.realms.get("R2")!.ended)
      assert.isUndefined(fiber.pollUnsafe())

      yield* Deferred.fail(
        reply,
        new Protocol.ProtocolError({
          reason: new Protocol.NoReply({ method: "script.callFunction", timeout: Duration.seconds(1) })
        })
      )
      const error = yield* Fiber.join(fiber).pipe(Effect.flip)
      assert.strictEqual(error.reason._tag, "Protocol")
      if (error.reason._tag === "Protocol") {
        assert.strictEqual(error.reason.error.reason._tag, "NoReply")
      }
      assert.isUndefined(error.unsent)
    }))

  it.effect("never marks an in-flight R1 NoSuchFrame as unsent after commit while R2 is still live", () =>
    Effect.gen(function*() {
      for (const withPendingReplacement of [true, false]) {
        const sent = yield* Deferred.make<void>()
        const reply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
        const root = {
          key: undefined,
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            command.method === "script.callFunction"
              ? Deferred.succeed(sent, undefined).pipe(Effect.andThen(Deferred.await(reply)))
              : Effect.succeed({}),
          drainObserved: Effect.void
        } as unknown as ProtocolClient.Session
        const { page, realm, state } = yield* withPage({}, {}, root)
        const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
        const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
        const fiber = yield* Effect.forkChild(
          Evaluation.evaluate(state, realm.id, {
            functionDeclaration: "() => 1",
            arguments: [],
            awaitPromise: true,
            result: "value",
            userActivation: false
          }),
          { startImmediately: true }
        )
        yield* Deferred.await(sent)

        const dl = { context: page.bidi, navigation: "dl-1", url: "http://example.test/f1", timestamp: 1 }
        event("browsingContext.navigationStarted", dl)
        event("browsingContext.downloadWillBegin", { ...dl, download: "D1", suggestedFilename: "f1.txt" })
        event("script.realmCreated", { realm: "R2", context: page.bidi, type: "window", origin: "null" })
        yield* state.buffer.flush
        const r2 = state.realms.get("R2")!

        event("browsingContext.navigationStarted", {
          context: page.bidi,
          navigation: "nav-next",
          url: "about:blank",
          timestamp: 2
        })
        if (withPendingReplacement) {
          event("script.realmCreated", { realm: "R3", context: page.bidi, type: "window", origin: "null" })
        }
        event("browsingContext.navigationCommitted", {
          context: page.bidi,
          navigation: "nav-next",
          url: "about:blank",
          timestamp: 3
        })
        yield* state.buffer.flush
        assert.isFalse(r2.ended)
        assert.strictEqual(state.regainedIds.size, 0)

        yield* Deferred.fail(
          reply,
          new Protocol.ProtocolError({
            reason: new Protocol.Rejected({
              method: "script.callFunction",
              reason: "NoSuchFrame",
              code: "no such frame",
              description: "Realm with id R1 not found"
            })
          })
        )
        const error = yield* Fiber.join(fiber).pipe(Effect.flip)
        assert.strictEqual(error.reason._tag, "Gone")
        if (error.reason._tag === "Gone") {
          assert.deepStrictEqual(error.reason.target, { _tag: "Realm", id: realm.id })
          assert.strictEqual(error.reason.reason._tag, "RealmDestroyed")
        }
        assert.isUndefined(error.unsent)
      }
    }))

  it.effect(
    "reports PageClosed without unsent for realmOf and in-flight R1 NoSuchFrame while R2's page is closing",
    () =>
      Effect.gen(function*() {
        const sent = yield* Deferred.make<void>()
        const reply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
        const root = {
          key: undefined,
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            command.method === "script.callFunction"
              ? Deferred.succeed(sent, undefined).pipe(Effect.andThen(Deferred.await(reply)))
              : Effect.succeed({}),
          drainObserved: Effect.void
        } as unknown as ProtocolClient.Session
        const { page, realm, state } = yield* withPage({}, {}, root)
        const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
        const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
        const fiber = yield* Effect.forkChild(
          Evaluation.evaluate(state, realm.id, {
            functionDeclaration: "() => 1",
            arguments: [],
            awaitPromise: true,
            result: "value",
            userActivation: false
          }),
          { startImmediately: true }
        )
        yield* Deferred.await(sent)

        const dl = { context: page.bidi, navigation: "dl-1", url: "http://example.test/f1", timestamp: 1 }
        event("browsingContext.navigationStarted", dl)
        event("browsingContext.downloadWillBegin", { ...dl, download: "D1", suggestedFilename: "f1.txt" })
        event("script.realmCreated", { realm: "R2", context: page.bidi, type: "window", origin: "null" })
        yield* state.buffer.flush
        const r2 = state.realms.get("R2")!
        assert.isFalse(r2.ended)

        page.closing = new Target.PageClosed({ by: "command" })

        const lookupError = yield* State.realmOf(state, realm.id).pipe(Effect.flip)
        assert.strictEqual(lookupError.reason._tag, "Gone")
        if (lookupError.reason._tag === "Gone") {
          assert.deepStrictEqual(lookupError.reason.target, { _tag: "Realm", id: realm.id })
          assert.strictEqual(lookupError.reason.reason._tag, "PageClosed")
        }
        assert.isUndefined(lookupError.unsent)

        yield* Deferred.fail(
          reply,
          new Protocol.ProtocolError({
            reason: new Protocol.Rejected({
              method: "script.callFunction",
              reason: "NoSuchFrame",
              code: "no such frame",
              description: "Realm with id R1 not found"
            })
          })
        )
        const callError = yield* Fiber.join(fiber).pipe(Effect.flip)
        assert.strictEqual(callError.reason._tag, "Gone")
        if (callError.reason._tag === "Gone") {
          assert.deepStrictEqual(callError.reason.target, { _tag: "Realm", id: realm.id })
          assert.strictEqual(callError.reason.reason._tag, "PageClosed")
        }
        assert.isUndefined(callError.unsent)
      })
  )

  it.effect("keeps all held logs and preserves frame on a real navigation commit even when the old document had workers", () =>
    Effect.gen(function*() {
      for (const displaceOld of [false, true]) {
        const { facts, page, realm, state } = yield* withPage({}, noSuchFrameCall)
        const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
        const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
        startWorker(handlers, state, "old-worker", realm.bidi)

        event("browsingContext.navigationStarted", {
          context: page.bidi,
          navigation: "nav-next",
          url: "about:blank",
          timestamp: 1
        })
        event("script.realmCreated", { realm: "next-doc-realm", context: page.bidi, type: "window", origin: "null" })
        if (displaceOld) yield* rejectCall(state, realm.id)

        const pending = state.realms.get("next-doc-realm")!
        const log = {
          type: "console",
          level: "info",
          method: "log",
          args: [{ type: "string", value: "from-new-doc" }],
          text: "from-new-doc",
          timestamp: 2
        }
        const err = { type: "javascript", level: "error", text: "Error: from-new-doc", timestamp: 3 }
        event("log.entryAdded", { ...log, source: { realm: pending.bidi, context: page.bidi } })
        event("log.entryAdded", { ...err, source: { realm: pending.bidi, context: page.bidi } })
        assert.isTrue(pending.heldMessages.size > 0, "what is held is staged while pending")

        event("browsingContext.navigationCommitted", {
          context: page.bidi,
          navigation: "nav-next",
          url: "about:blank",
          timestamp: 4
        })
        yield* state.buffer.flush
        assert.strictEqual(pending.heldMessages.size, 0, "commit clears what is held")
        assert.deepStrictEqual({
          consoles: facts.filter((fact) => fact._tag === "ConsoleMessage").map((fact) => ({
            text: fact.message.text,
            realm: fact.realm,
            frame: fact.message.frame
          })),
          exceptions: facts.filter((fact) => fact._tag === "UncaughtException").map((fact) => ({
            message: fact.exception.message,
            realm: fact.realm
          }))
        }, {
          consoles: [{ text: "from-new-doc", realm: Option.some(pending.id), frame: Option.some(page.id) }],
          exceptions: [{ message: "from-new-doc", realm: Option.some(pending.id) }]
        })
      }
    }))

  it.effect("clears owner aliases when the recovered window ends so a late worker stays unassociated", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage()
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const download = { context: page.bidi, navigation: "download", url: "http://example.test/file", timestamp: 1 }
      event("browsingContext.navigationStarted", download)
      event("browsingContext.downloadWillBegin", { ...download, download: "D1", suggestedFilename: "file.txt" })
      event("script.realmCreated", { realm: "same-window", context: page.bidi, type: "window", origin: "null" })
      assert.isTrue(state.realmAliases.has(realm.bidi))

      event("script.realmDestroyed", { realm: "same-window" })
      assert.isEmpty([...state.realmAliases.keys()])

      startWorker(handlers, state, "orphan", realm.bidi)
      yield* state.buffer.flush
      const orphan = state.realms.get("orphan")!
      assert.isUndefined(orphan.owner)
      assert.isUndefined(orphan.displacedOwner)
      assert.isUndefined(state.workerPages.get(orphan))
      const added = facts.findLast((fact) => fact._tag === "RealmAdded" && fact.realm === orphan.id)
      assert(added?._tag === "RealmAdded" && added.kind._tag === "Worker" && added.kind.worker._tag === "Dedicated")
      assert.isTrue(Option.isNone(added.kind.worker.owner))
      assert.isTrue(Option.isNone(added.kind.page))
      assert.isTrue(Option.isNone(added.kind.context))
    }))

  it.effect("ends a displaced realm's workers and withholds old sandboxes when an opaque-origin navigation commits", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage({}, noSuchFrameCall)
      const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      event("script.realmCreated", {
        realm: "old-tools",
        context: page.bidi,
        type: "window",
        origin: "null",
        sandbox: "tools"
      })
      const oldTools = state.realms.get("old-tools")!
      startWorker(handlers, state, "worker", realm.bidi)
      startWorker(handlers, state, "nested", "worker")
      const worker = state.realms.get("worker")!
      const nested = state.realms.get("nested")!
      const nav = { context: page.bidi, navigation: "N1", url: "data:text/html,next", timestamp: 1 }
      event("browsingContext.navigationStarted", nav)
      event("script.realmCreated", { realm: "destination", context: page.bidi, type: "window", origin: "null" })
      yield* rejectCall(state, realm.id)
      assert.isTrue(realm.ended)
      assert.isFalse(worker.ended, "worker stays open while the navigation is unresolved")
      assert.isTrue(state.displacedRealms.has(realm.bidi))

      event("browsingContext.navigationCommitted", nav)
      // Late destruction events for the displaced realm or its workers must be no-ops.
      event("script.realmDestroyed", { realm: realm.bidi })
      event("script.realmDestroyed", { realm: "worker" })
      yield* state.buffer.flush
      assert.isTrue(worker.ended)
      assert.isTrue(nested.ended)
      assert.isEmpty([...state.displacedRealms.keys()])
      assert.isFalse(page.document!.realms.has(oldTools), "old sandbox must not be reused")
      assert.strictEqual(
        yield* Evaluation.realm(state, page.document!.id, { _tag: "Main" }),
        state.realms.get("destination")!.id
      )
      assert.deepStrictEqual(
        facts.flatMap((fact) =>
          fact._tag === "RealmRemoved" && (fact.realm === worker.id || fact.realm === nested.id)
            ? [[fact.realm, fact.reason]]
            : []
        ),
        [[nested.id, new Target.RealmDestroyed({})], [worker.id, new Target.RealmDestroyed({})]]
      )
    }))

  it.effect("ends a displaced realm's worker on explicit realmDestroyed and blocks window recovery", () =>
    Effect.gen(function*() {
      const { document, page, realm, state } = yield* withPage({}, noSuchFrameCall)
      const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      startWorker(handlers, state, "worker", realm.bidi)
      const worker = state.realms.get("worker")!
      event("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "N1",
        url: "http://127.0.0.1/204",
        timestamp: 1
      })
      event("script.realmCreated", { realm: "next", context: page.bidi, type: "window", origin: "null" })
      yield* rejectCall(state, realm.id)
      assert.isFalse(worker.ended)
      assert.isTrue(state.displacedRealms.has(realm.bidi))

      event("script.realmDestroyed", { realm: realm.bidi })
      assert.isTrue(worker.ended)
      assert.isEmpty([...state.displacedRealms.keys()])

      // Once Firefox explicitly destroyed the old realm, a 204 must not adopt the pending realm as the same window.
      Tree.endNavigation(state, state.navigations.get("N1")!, {
        _tag: "NoContent",
        status: 204,
        response: Option.none()
      }, "bidi:network.fetchError")
      assert.strictEqual(page.pendingRealms[0], state.realms.get("next"))
      assert.isEmpty([...document.realms])
    }))

  it.effect("ends a displaced realm's worker with the navigable's reason on removeNavigable", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage({}, noSuchFrameCall)
      const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      startWorker(handlers, state, "worker", realm.bidi)
      const worker = state.realms.get("worker")!
      event("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "N1",
        url: "http://127.0.0.1/next",
        timestamp: 1
      })
      event("script.realmCreated", { realm: "next", context: page.bidi, type: "window", origin: "null" })
      yield* rejectCall(state, realm.id)
      assert.isFalse(worker.ended)

      event("browsingContext.contextDestroyed", {
        context: page.bidi,
        url: "about:blank",
        userContext: "default",
        originalOpener: null,
        children: null
      })
      yield* state.buffer.flush
      assert.isTrue(worker.ended)
      assert.isEmpty([...state.displacedRealms.keys()])
      assert.strictEqual(state.workerPages.size, 0)
      assert.deepStrictEqual(
        facts.flatMap((fact) => fact._tag === "RealmRemoved" && fact.realm === worker.id ? [fact.reason] : []),
        [new Target.PageClosed({ by: "script" })]
      )
    }))

  it.effect("ends a displaced realm's worker when every pending same-origin main realm is destroyed before commit", () =>
    Effect.gen(function*() {
      const { page, realm, state } = yield* withPage({}, noSuchFrameCall)
      const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      event("script.realmCreated", {
        realm: "old-tools",
        context: page.bidi,
        type: "window",
        origin: "null",
        sandbox: "tools"
      })
      const oldTools = state.realms.get("old-tools")!
      startWorker(handlers, state, "worker", realm.bidi)
      const worker = state.realms.get("worker")!
      event("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "N1",
        url: "http://127.0.0.1/next",
        timestamp: 1
      })
      event("script.realmCreated", { realm: "next", context: page.bidi, type: "window", origin: "null" })
      yield* rejectCall(state, realm.id)
      assert.isFalse(worker.ended)

      event("script.realmDestroyed", { realm: "next" })
      assert.isTrue(worker.ended, "displaced worker must not be stranded once no pending same-origin main remains")
      assert.isEmpty([...state.displacedRealms.keys()])

      // A later commit with no pending realms still treats the displaced main realm as replacement evidence.
      const committed = Tree.commit(
        state,
        page,
        "http://127.0.0.1/next",
        "http://127.0.0.1",
        { _tag: "Navigation", navigation: state.navigations.get("N1")!.id },
        "N1",
        "test"
      )
      assert.isFalse(committed.realms.has(oldTools))
    }))

  for (const mode of ["no workers", "displaced worker ended first"] as const) {
    it.effect(`recovers a displaced window after a 204 when ${mode}`, () =>
      Effect.gen(function*() {
        const { document, page, realm, state } = yield* withPage({}, noSuchFrameCall)
        const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
        const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
        let worker: State.RealmEntry | undefined
        if (mode === "displaced worker ended first") {
          startWorker(handlers, state, "worker", realm.bidi)
          worker = state.realms.get("worker")!
        }
        event("browsingContext.navigationStarted", {
          context: page.bidi,
          navigation: "N1",
          url: "http://127.0.0.1/204",
          timestamp: 1
        })
        event("script.realmCreated", { realm: "same-window", context: page.bidi, type: "window", origin: "null" })
        yield* rejectCall(state, realm.id)
        if (worker !== undefined) {
          event("script.realmDestroyed", { realm: worker.bidi })
          assert.isTrue(worker.ended)
        }
        Tree.endNavigation(state, state.navigations.get("N1")!, {
          _tag: "NoContent",
          status: 204,
          response: Option.none()
        }, "bidi:network.fetchError")
        const regained = state.realms.get("same-window")!
        assert.strictEqual(yield* Evaluation.realm(state, document.id, { _tag: "Main" }), regained.id)
        assert.strictEqual(regained.workers.size, 0)
        assert.isEmpty([...state.displacedRealms.keys()])
      }))
  }

  for (const traversalOutcome of ["no such history entry", "same-document fragment"] as const) {
    it.effect(`reconsiders regainWindow when a traversal ends in ${traversalOutcome}`, () =>
      Effect.gen(function*() {
        const sent = yield* Deferred.make<void>()
        const reply = yield* Deferred.make<void>()
        const { document, page, realm, state } = yield* withPage({
          "browsingContext.traverseHistory": Deferred.succeed(sent, undefined).pipe(
            Effect.andThen(Deferred.await(reply)),
            Effect.andThen(
              traversalOutcome === "same-document fragment"
                ? Effect.succeed({})
                : Effect.fail(
                  new Protocol.ProtocolError({
                    reason: new Protocol.Rejected({
                      method: "browsingContext.traverseHistory",
                      reason: "Unrecognized",
                      code: "no such history entry",
                      description: "No history entry"
                    })
                  })
                )
            )
          )
        })
        const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
        const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
        startWorker(handlers, state, "worker", realm.bidi)
        const worker = state.realms.get("worker")!
        const traversal = yield* Navigation.traverse(state, page.id, -1).pipe(Effect.forkChild)
        yield* Deferred.await(sent)
        event("script.realmCreated", { realm: "same-window", context: page.bidi, type: "window", origin: "null" })
        assert.isTrue(state.realms.get("same-window")!.pending, "held while traversal is in flight")
        if (traversalOutcome === "same-document fragment") {
          event("browsingContext.fragmentNavigated", {
            context: page.bidi,
            navigation: "N-frag",
            url: "about:blank#prev",
            timestamp: 1
          })
          // Still held until traverseHistory replies and clears traversalCommands.
          assert.isTrue(state.realms.get("same-window")!.pending)
        }
        yield* Deferred.succeed(reply, undefined)
        yield* Fiber.join(traversal)
        assert.isFalse(worker.ended)
        assert.strictEqual(
          yield* Evaluation.realm(state, document.id, { _tag: "Main" }),
          state.realms.get("same-window")!.id
        )
        event("script.realmDestroyed", { realm: "same-window" })
        assert.isTrue(worker.ended)
      }))
  }

  it.effect("folds a window's new realm before a call to the old one, rejected after it, ends that", () =>
    Effect.gen(function*() {
      let fold = () => {}
      const root = {
        key: undefined,
        send: () =>
          Effect.fail(
            new Protocol.ProtocolError({
              reason: new Protocol.Rejected({
                method: "script.callFunction",
                reason: "NoSuchFrame",
                code: "no such frame",
                description: "Realm with id R1 not found"
              })
            })
          ),
        drainObserved: Effect.sync(() => fold())
      } as unknown as ProtocolClient.Session
      const { document, page, realm, state } = yield* withPage({}, {}, root)
      const handlers = Evaluation.register(Kit.handlers<State.Event>())
      startWorker(handlers, state, "worker", realm.bidi)
      fold = () =>
        handlers.apply("script.realmCreated", {
          realm: "same-window",
          context: page.bidi,
          type: "window",
          origin: "null"
        }, { state })
      yield* Evaluation.evaluate(state, realm.id, {
        functionDeclaration: "() => document.URL",
        arguments: [],
        awaitPromise: true,
        result: "value",
        userActivation: false
      }).pipe(Effect.flip)
      assert.isTrue(realm.ended)
      assert.deepStrictEqual([...document.realms], [state.realms.get("same-window")!])
      assert.isFalse(state.realms.get("worker")!.ended)
    }))

  it.effect("holds a main realm for the next document while a navigation is in flight", () =>
    Effect.gen(function*() {
      const { page, realm, state } = yield* withPage()
      const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
      handlers.apply("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "N1",
        url: "about:blank#next",
        timestamp: 1
      }, { state })
      handlers.apply("script.realmCreated", { realm: "next", context: page.bidi, type: "window", origin: "null" }, {
        state
      })
      yield* state.buffer.flush
      assert.isFalse(realm.ended)
      assert.strictEqual(page.pendingRealms[0], state.realms.get("next"))
    }))

  it.effect("ends the old window's worker when a reply-bound navigation commits before its start was seen", () =>
    Effect.gen(function*() {
      const url = "data:text/html,next"
      const { page, realm, state } = yield* withPage({ "browsingContext.navigate": { navigation: "N1", url } })
      const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
      startWorker(handlers, state, "worker", realm.bidi)
      const worker = state.realms.get("worker")!
      yield* Navigation.navigate(state, page.id, url, { referrer: Option.none(), referrerPolicy: Option.none() })
      // The command has replied with the navigation's id. Neither document's opaque origin identifies its window.
      handlers.apply("script.realmCreated", {
        realm: "destination",
        context: page.bidi,
        type: "window",
        origin: "null"
      }, { state })
      handlers.apply("browsingContext.navigationCommitted", {
        context: page.bidi,
        navigation: "N1",
        url,
        timestamp: 1
      }, { state })
      handlers.apply("script.realmDestroyed", { realm: realm.bidi }, { state })
      assert.isTrue(worker.ended, "the old document's worker cannot belong to the destination")
    }))

  it.effect("keeps a destination realm pending when the caller interrupts an unanswered navigate", () =>
    Effect.gen(function*() {
      const sent = yield* Deferred.make<void>()
      const { page, realm, state } = yield* withPage({
        "browsingContext.navigate": Deferred.succeed(sent, undefined).pipe(Effect.andThen(Effect.never))
      })
      const handlers = Network.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const origin = "http://example.test"
      const first = { context: page.bidi, navigation: "first", url: origin + "/first", timestamp: 1 }
      event("browsingContext.navigationStarted", first)
      event("script.realmDestroyed", { realm: realm.bidi })
      event("browsingContext.navigationCommitted", first)
      event("script.realmCreated", { context: page.bidi, realm: "old", type: "window", origin })
      startWorker(handlers, state, "worker", "old")
      const worker = state.realms.get("worker")!

      const url = origin + "/second"
      const command = yield* Navigation.navigate(state, page.id, url, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      }).pipe(Effect.forkChild)
      yield* Deferred.await(sent)
      const navigation = { context: page.bidi, navigation: "second", url, timestamp: 2 }
      // Firefox can report a document request before the navigation start. Unsubscribing from the reply
      // cancels the caller's wait; the browser can still commit that document.
      event("network.beforeRequestSent", {
        ...navigation,
        redirectCount: 0,
        isBlocked: false,
        request: { request: "request", url, method: "GET", headers: [], destination: "document", bodySize: 0 }
      })
      event("script.realmCreated", { context: page.bidi, realm: "destination", type: "window", origin })
      yield* Fiber.interrupt(command)
      event("browsingContext.navigationCommitted", navigation)
      event("script.realmDestroyed", { realm: "old" })
      assert.isTrue(worker.ended, "the destination cannot inherit the old document's worker")
    }))

  for (const requestState of ["unfinished", "finished"] as const) {
    it.effect(
      `handles an ${requestState} early document request when realmCreated arrives after navigate interruption`,
      () =>
        Effect.gen(function*() {
          const sent = yield* Deferred.make<void>()
          const { page, realm, state } = yield* withPage({
            "browsingContext.navigate": Deferred.succeed(sent, undefined).pipe(Effect.andThen(Effect.never))
          })
          const handlers = Network.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
          const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
          const origin = "http://example.test"
          const first = { context: page.bidi, navigation: "first", url: origin + "/first", timestamp: 1 }
          event("browsingContext.navigationStarted", first)
          event("script.realmDestroyed", { realm: realm.bidi })
          event("browsingContext.navigationCommitted", first)
          event("script.realmCreated", { context: page.bidi, realm: "old", type: "window", origin })
          startWorker(handlers, state, "worker", "old")
          const worker = state.realms.get("worker")!

          const url = origin + "/second"
          const command = yield* Navigation.navigate(state, page.id, url, {
            referrer: Option.none(),
            referrerPolicy: Option.none()
          }).pipe(Effect.forkChild)
          yield* Deferred.await(sent)
          const navigation = { context: page.bidi, navigation: "second", url, timestamp: 2 }
          event("network.beforeRequestSent", {
            ...navigation,
            redirectCount: 0,
            isBlocked: false,
            request: { request: "request", url, method: "GET", headers: [], destination: "document", bodySize: 0 }
          })
          if (requestState === "finished") {
            event("network.fetchError", {
              ...navigation,
              redirectCount: 0,
              isBlocked: false,
              request: { request: "request", url, method: "GET", headers: [], destination: "document", bodySize: 0 },
              errorText: "NS_BINDING_ABORTED"
            })
            assert.isTrue(page.earlyDocumentRequests.has("second"), "finished entry stays until LRU retirement")
          }
          yield* Fiber.interrupt(command)
          event("script.realmCreated", { context: page.bidi, realm: "next", type: "window", origin })
          const next = state.realms.get("next")!
          if (requestState === "unfinished") {
            assert.isTrue(next.pending, "unfinished early document request must block regainWindow")
            event("browsingContext.navigationCommitted", navigation)
            event("script.realmDestroyed", { realm: "old" })
            assert.isTrue(worker.ended, "the destination cannot inherit the old document's worker")
          } else {
            assert.isFalse(next.pending, "finished early document request must not stall regainWindow")
            assert.isFalse(worker.ended)
            assert.strictEqual(worker.owner, next)
            event("script.realmDestroyed", { realm: "next" })
            assert.isTrue(worker.ended)
          }
        })
    )
  }

  it.effect("reconsiders regainWindow when reload replies with no navigation, never when traverse is interrupted", () =>
    Effect.gen(function*() {
      const reloadSent = yield* Deferred.make<void>()
      const reloadReply = yield* Deferred.make<void>()
      const traverseSent = yield* Deferred.make<void>()
      const { document, page, realm, state } = yield* withPage({
        "browsingContext.reload": Deferred.succeed(reloadSent, undefined).pipe(
          Effect.andThen(Deferred.await(reloadReply)),
          Effect.andThen(Effect.succeed({ navigation: null, url: "about:blank" }))
        ),
        "browsingContext.traverseHistory": Deferred.succeed(traverseSent, undefined).pipe(Effect.andThen(Effect.never))
      })
      const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      startWorker(handlers, state, "worker", realm.bidi)
      const worker = state.realms.get("worker")!

      // A reload replying with navigation: null proves no navigation started and reconsiders regainWindow.
      const reload = yield* Navigation.reload(state, page.id, { ignoreCache: false }).pipe(Effect.forkChild)
      yield* Deferred.await(reloadSent)
      event("script.realmCreated", { realm: "same-window", context: page.bidi, type: "window", origin: "null" })
      assert.isTrue(state.realms.get("same-window")!.pending)
      yield* Deferred.succeed(reloadReply, undefined)
      yield* Fiber.join(reload)
      const regained = state.realms.get("same-window")!
      assert.strictEqual(yield* Evaluation.realm(state, document.id, { _tag: "Main" }), regained.id)
      assert.isFalse(worker.ended)

      // Interrupting a traversal whose restoration already finished must not reconsider regainWindow.
      const traversal = yield* Navigation.traverse(state, page.id, -1).pipe(Effect.forkChild)
      yield* Deferred.await(traverseSent)
      event("browsingContext.fragmentNavigated", {
        context: page.bidi,
        navigation: "frag",
        url: "about:blank#same",
        timestamp: 1
      })
      event("script.realmCreated", { realm: "destination", context: page.bidi, type: "window", origin: "null" })
      yield* Fiber.interrupt(traversal)
      assert.isTrue(state.realms.get("destination")!.pending, "interrupted traversal must not adopt pending realm")
    }))

  it.effect("holds another origin's main realm for the next document", () =>
    Effect.gen(function*() {
      const { page, realm, state } = yield* withPage()
      const handlers = Evaluation.register(Kit.handlers<State.Event>())
      handlers.apply("script.realmCreated", {
        realm: "next",
        context: page.bidi,
        type: "window",
        origin: "http://next.example"
      }, { state })
      yield* state.buffer.flush
      assert.isFalse(realm.ended)
      assert.strictEqual(page.pendingRealms[0], state.realms.get("next"))
    }))

  it.effect("closing a replaced page preserves another page's current and pending realms", () =>
    Effect.gen(function*() {
      const { page, state } = yield* withPage()
      const sibling = Tree.addNavigable(state, {
        context: "sibling" as BrowsingContext.BrowsingContext,
        userContext: "default",
        originalOpener: page.bidi,
        url: "about:blank"
      }, false)!
      const handlers = Evaluation.register(Kit.handlers<State.Event>())
      for (
        const [context, realm, origin] of [
          [page.bidi, "replacement", "null"],
          [sibling.bidi, "sibling-main", "null"],
          // Another origin's main realm is the next document's
          [sibling.bidi, "sibling-pending", "http://next.example"]
        ]
      ) {
        handlers.apply("script.realmCreated", { context, realm, type: "window", origin }, { state })
      }
      Tree.commit(state, page, "http://next.example/", "http://next.example", { _tag: "InitialBlank" }, "next", "test")
      Tree.removeNavigable(state, page, new Target.PageClosed({ by: "command" }), "test")
      yield* state.buffer.flush
      assert.deepStrictEqual([...state.realms.keys()], ["sibling-main", "sibling-pending"])
      assert.isFalse(state.realms.get("sibling-pending")!.ended)
      assert.strictEqual(
        yield* Evaluation.realm(state, sibling.document!.id, { _tag: "Main" }),
        state.realms.get("sibling-main")!.id
      )
      assert.strictEqual(sibling.pendingRealms[0], state.realms.get("sibling-pending"))
    }))

  it.effect("selects the destination main realm when the initial realm survives past commit", () =>
    Effect.gen(function*() {
      const url = "http://127.0.0.1:50796/cookie"
      const { page, realm: initial, state } = yield* withPage({
        "browsingContext.navigate": { navigation: "N1", url }
      })
      const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
      yield* Navigation.navigate(state, page.id, url, { referrer: Option.none(), referrerPolicy: Option.none() })
      const navigation = { context: page.bidi, navigation: "N1", url, timestamp: 0 }
      handlers.apply("browsingContext.navigationStarted", navigation, { state })
      // Captured Firefox 158 macOS ordering: a transient null-origin realm is replaced before
      // commit, while the original about:blank realm is not destroyed until after evaluation.
      handlers.apply("script.realmCreated", {
        realm: "transient",
        context: page.bidi,
        type: "window",
        origin: "null"
      }, { state })
      handlers.apply("script.realmDestroyed", { realm: "transient" }, { state })
      handlers.apply("script.realmCreated", {
        realm: "destination",
        context: page.bidi,
        type: "window",
        origin: "http://127.0.0.1:50796"
      }, { state })
      handlers.apply("browsingContext.navigationCommitted", navigation, { state })
      yield* state.buffer.flush
      assert.isFalse(initial.ended)
      const selected = yield* Evaluation.realm(state, page.document!.id, { _tag: "Main" })
      assert.strictEqual(selected, state.realms.get("destination")!.id)
    }))

  it.effect("publishes only replacement realms at commit, including pending isolated worlds", () =>
    Effect.gen(function*() {
      const { facts, page, realm: initial, state } = yield* withPage()
      const handlers = Evaluation.register(Kit.handlers<State.Event>())
      const created = (realm: string, sandbox?: string) =>
        handlers.apply("script.realmCreated", {
          realm,
          context: page.bidi,
          type: "window",
          origin: "http://next.example",
          sandbox
        }, { state })
      created("old-isolated", "tools")
      const oldIsolated = state.realms.get("old-isolated")!
      // A duplicate sandbox can precede the replacement main realm; a new sandbox can follow it.
      created("next-isolated", "tools")
      created("next-main")
      created("next-extra", "extra")
      yield* state.buffer.flush
      assert.isFalse(facts.some((fact) =>
        fact._tag === "RealmAdded" &&
        fact.realm === state.realms.get("next-isolated")!.id
      ))
      const document = Tree.commit(
        state,
        page,
        "http://next.example/",
        "http://next.example",
        { _tag: "InitialBlank" },
        "next",
        "test"
      )
      yield* state.buffer.flush
      assert.deepStrictEqual([...document.realms].map((realm) => realm.bidi), [
        "next-isolated",
        "next-main",
        "next-extra"
      ])
      assert.isFalse(facts.some((fact) => fact._tag === "RealmDocumentAdded" && fact.document === document.id))
      assert.strictEqual(
        yield* Evaluation.realm(state, document.id, { _tag: "Isolated", name: "tools" }),
        state.realms.get("next-isolated")!.id
      )
      handlers.apply("script.realmDestroyed", { realm: initial.bidi }, { state })
      handlers.apply("script.realmDestroyed", { realm: oldIsolated.bidi }, { state })
      assert.strictEqual(document.realms.size, 3)
    }))

  it.effect("uses sandbox replacement evidence when the main realm arrives after commit", () =>
    Effect.gen(function*() {
      const { facts, page, realm: initial, state } = yield* withPage()
      const handlers = Evaluation.register(Kit.handlers<State.Event>())
      const created = (realm: string, sandbox?: string) =>
        handlers.apply("script.realmCreated", {
          realm,
          context: page.bidi,
          type: "window",
          origin: "http://next.example",
          sandbox
        }, { state })
      created("old-tools", "tools")
      created("new-tools", "tools")
      const document = Tree.commit(
        state,
        page,
        "http://next.example/",
        "http://next.example",
        { _tag: "InitialBlank" },
        "next",
        "test"
      )
      created("late-main")
      yield* state.buffer.flush
      assert.isFalse(initial.ended)
      assert.deepStrictEqual([...document.realms].map((realm) => realm.bidi), ["new-tools", "late-main"])
      assert.strictEqual(
        yield* Evaluation.realm(state, document.id, { _tag: "Main" }),
        state.realms.get("late-main")!.id
      )
      assert.isEmpty(page.pendingRealms)
      assert.isFalse(facts.some((fact) => fact._tag === "RealmDocumentAdded" && fact.document === document.id))
    }))

  it.effect("releases delayed old-document realms when their page closes", () =>
    Effect.gen(function*() {
      const { page, realm, state } = yield* withPage()
      const handlers = Evaluation.register(Kit.handlers<State.Event>())
      handlers.apply("script.realmCreated", {
        realm: "next",
        context: page.bidi,
        type: "window",
        origin: "http://next.example"
      }, { state })
      Tree.commit(state, page, "http://next.example/", "http://next.example", { _tag: "InitialBlank" }, "next", "test")
      Tree.removeNavigable(state, page, new Target.PageClosed({ by: "command" }), "test")
      assert.isTrue(realm.ended)
      assert.isEmpty([...state.realms.values()])
    }))

  it.effect("transfers genuinely reused realms and reports their new document", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage()
      const document = Tree.commit(state, page, "about:blank", "null", { _tag: "InitialBlank" }, "next", "test")
      yield* state.buffer.flush
      assert.deepStrictEqual([...document.realms], [realm])
      assert.deepStrictEqual(facts.filter((fact) => fact._tag === "RealmDocumentAdded"), [
        { _tag: "RealmDocumentAdded", realm: realm.id, document: document.id }
      ])
      assert.strictEqual(yield* Evaluation.realm(state, document.id, { _tag: "Main" }), realm.id)
    }))

  it.effect("publishes a late main realm directly when no realm survived commit", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage()
      const handlers = Evaluation.register(Kit.handlers<State.Event>())
      handlers.apply("script.realmDestroyed", { realm: realm.bidi }, { state })
      const document = Tree.commit(
        state,
        page,
        "http://next.example/",
        "http://next.example",
        { _tag: "InitialBlank" },
        "next",
        "test"
      )
      handlers.apply("script.realmCreated", {
        realm: "late",
        context: page.bidi,
        type: "window",
        origin: "http://next.example"
      }, { state })
      yield* state.buffer.flush
      assert.strictEqual(yield* Evaluation.realm(state, document.id, { _tag: "Main" }), state.realms.get("late")!.id)
      assert.isEmpty(page.pendingRealms)
      assert.isTrue(facts.some((fact) =>
        fact._tag === "RealmAdded" && fact.realm === state.realms.get("late")!.id &&
        fact.kind._tag === "Window" && fact.kind.document === document.id
      ))
    }))

  for (
    const boundary of [
      "event-before-reply",
      "reply-before-event",
      "interrupted",
      "overlap",
      "newer",
      "url",
      "identity"
    ] as const
  ) {
    it.effect(`correlates same-document traversal with ${boundary} ownership`, () =>
      Effect.gen(function*() {
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const url = "about:blank#destination"
        const { facts, page, state } = yield* withPage({
          "browsingContext.traverseHistory": Effect.andThen(
            Deferred.succeed(entered, undefined),
            Deferred.await(release)
          ),
          "browsingContext.navigate": { navigation: "exact", url }
        })
        const handlers = Navigation.register(Kit.handlers<State.Event>())
        const fiber = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
        yield* Deferred.await(entered)
        const traversal = page.expected.list[0]!.id
        let other: PageNavigation.Id | undefined
        let overlapping: Fiber.Fiber<Option.Option<PageNavigation.Id>, Adapter.AdapterError> | undefined
        if (boundary === "interrupted") yield* Fiber.interrupt(fiber)
        if (boundary === "overlap") {
          overlapping = yield* Effect.forkChild(Navigation.traverse(state, page.id, 1))
          yield* Effect.yieldNow
        }
        if (boundary === "newer" || boundary === "identity") {
          other = yield* Navigation.navigate(state, page.id, url, {
            referrer: Option.none(),
            referrerPolicy: Option.none()
          })
        }
        if (boundary === "url") other = Kit.expect(state.ids, page.expected, url)
        if (boundary === "reply-before-event") {
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(fiber)
        }
        handlers.apply(
          boundary === "identity" ? "browsingContext.fragmentNavigated" : "browsingContext.historyUpdated",
          {
            context: page.bidi,
            navigation: "exact",
            url,
            timestamp: 1
          },
          { state }
        )
        yield* Deferred.succeed(release, undefined)
        if (boundary !== "interrupted") yield* Fiber.join(fiber)
        if (overlapping !== undefined) yield* Fiber.join(overlapping)
        yield* state.buffer.flush
        const starts = facts.filter((fact) => fact._tag === "NavigationStarted")
        assert.lengthOf(starts, 1)
        assert.isTrue(starts[0]!.sameDocument)
        const ends = facts.filter((fact) => fact._tag === "NavigationEnded")
        assert.lengthOf(ends, 1)
        const end = ends[0]!
        assert(end._tag === "NavigationEnded")
        if (boundary === "event-before-reply") {
          assert.strictEqual(end.navigation, traversal)
        } else {
          assert.notStrictEqual(end.navigation, traversal)
          if (boundary === "url" || boundary === "identity") assert.strictEqual(end.navigation, other)
        }
        assert.deepStrictEqual(end.outcome, {
          _tag: "SameDocument",
          document: page.document!.id,
          via: boundary === "identity" ? "fragment" : "historyApi"
        })
        assert.strictEqual(page.document!.url, url)
        assert.isEmpty(page.expected.list)
        assert.isUndefined(page.restoring)
        assert.isEmpty(page.traversalCommands)
      }))
  }

  for (const event of ["historyUpdated", "fragmentNavigated"] as const) {
    it.effect(`leaves a later page-initiated ${event} to the page once a traversal has replied`, () =>
      Effect.gen(function*() {
        const { facts, page, state } = yield* withPage({ "browsingContext.traverseHistory": {} })
        const handlers = Navigation.register(Kit.handlers<State.Event>())
        // Synthetic ownership boundary, not captured Firefox traffic: the traversal replies without
        // a same-document event or a new realm. An unrelated later event cannot identify that traversal.
        const traversal = yield* Navigation.traverse(state, page.id, -1)
        assert(Option.isSome(traversal))
        handlers.apply(
          `browsingContext.${event}`,
          { context: page.bidi, navigation: "later", url: "about:blank#later", timestamp: 1 },
          { state }
        )
        yield* state.buffer.flush
        const ends = facts.filter((fact) => fact._tag === "NavigationEnded")
        assert.lengthOf(ends, 1)
        assert.notStrictEqual(ends[0]!.navigation, traversal.value)
        const starts = facts.filter((fact) => fact._tag === "NavigationStarted")
        assert.lengthOf(starts, 1)
        assert(starts[0]!._tag === "NavigationStarted")
        assert.notStrictEqual(starts[0]!.initiatedAs, "traversal")
        assert.isEmpty(page.expected.list)
        assert.isUndefined(page.restoring)
      }))
  }

  for (const event of ["historyUpdated", "fragmentNavigated"] as const) {
    it.effect(`correlates two consecutive same-document traversals through ${event}`, () =>
      Effect.gen(function*() {
        const urls = ["about:blank#first", "about:blank#second"]
        let step = 0
        const { facts, page, state } = yield* withPage({
          // Each traversal's own event arrives before its reply, as Firefox sends them.
          "browsingContext.traverseHistory": Effect.sync(() => {
            handlers.apply(
              `browsingContext.${event}`,
              { context: page.bidi, url: urls[step++]!, timestamp: step },
              { state }
            )
            return {}
          })
        })
        const handlers = Navigation.register(Kit.handlers<State.Event>())
        const first = yield* Navigation.traverse(state, page.id, -1)
        const second = yield* Navigation.traverse(state, page.id, -1)
        yield* state.buffer.flush
        assert(Option.isSome(first) && Option.isSome(second))
        for (const [index, traversal] of [first.value, second.value].entries()) {
          const ends = facts.filter((fact) => fact._tag === "NavigationEnded" && fact.navigation === traversal)
          assert.lengthOf(ends, 1, `traversal ${index + 1} ended under its own id`)
          assert.deepStrictEqual(ends[0]!._tag === "NavigationEnded" && ends[0]!.outcome, {
            _tag: "SameDocument",
            document: page.document!.id,
            via: event === "fragmentNavigated" ? "fragment" : "historyApi"
          })
        }
        assert.strictEqual(page.document!.url, urls[1])
        assert.isEmpty(page.expected.list)
      }))
  }

  it.effect("claims a same-document event received before the traversal's reply but folded after it", () =>
    Effect.gen(function*() {
      // The protocol client resolves a reply in its reader, but folds the events received before it in a
      // separate worker: the reply can wake the command first. drainObserved completes once those are folded.
      let queued: (() => void) | undefined
      const fold = () => {
        const event = queued
        queued = undefined
        event?.()
      }
      const root = {
        send: () =>
          Effect.flatMap(ProtocolClient.ReplyReceived, (received) =>
            Effect.sync(() => {
              received?.(10)
              return {}
            })),
        drainObserved: Effect.sync(fold)
      } as unknown as ProtocolClient.Session
      const { facts, page, state } = yield* withPage({}, {}, root)
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      queued = () =>
        handlers.apply(
          "browsingContext.historyUpdated",
          { context: page.bidi, url: "about:blank#earlier", timestamp: 1 },
          { state, received: 9 }
        )
      const traversal = yield* Navigation.traverse(state, page.id, -1)
      // The worker reaches the event at last, if the command did not wait for it.
      fold()
      yield* state.buffer.flush
      assert(Option.isSome(traversal))
      const ends = facts.filter((fact) => fact._tag === "NavigationEnded")
      assert.lengthOf(ends, 1)
      assert.strictEqual(ends[0]!.navigation, traversal.value)
      assert.isEmpty(page.expected.list)
    }))

  for (const event of ["historyUpdated", "fragmentNavigated"] as const) {
    it.effect(`rejects a queued ${event} received after the traversal reply while draining`, () =>
      Effect.gen(function*() {
        const root = {
          send: () =>
            Effect.flatMap(ProtocolClient.ReplyReceived, (received) =>
              Effect.sync(() => {
                received?.(10)
                return {}
              })),
          drainObserved: Effect.sync(() => {
            handlers.apply(`browsingContext.${event}`, {
              context: page.bidi,
              navigation: "later",
              url: "about:blank#later",
              timestamp: 1
            }, { state, received: 11 })
          })
        } as unknown as ProtocolClient.Session
        const { facts, page, state } = yield* withPage({}, {}, root)
        const handlers = Navigation.register(Kit.handlers<State.Event>())
        const traversal = yield* Navigation.traverse(state, page.id, -1)
        assert(Option.isSome(traversal))
        yield* state.buffer.flush
        const ends = facts.filter((fact) => fact._tag === "NavigationEnded")
        assert.lengthOf(ends, 1)
        assert.notStrictEqual(ends[0]!.navigation, traversal.value)
        assert.isEmpty(page.expected.list)
        assert.isEmpty(page.traversalCommands)
      }))
  }

  it.effect("drains a real client observation queued before the traversal reply", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      let state: State.State
      const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire, {
        fold: () => ({
          events: handlers.events,
          apply: Effect.fnUntraced(function*(_session, method, params, received) {
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
            handlers.apply(method, params, { state, received })
          }),
          lost: () => Effect.void,
          ended: () => Effect.void
        })
      })
      const fixture = yield* withPage({}, {}, client.root)
      state = fixture.state
      const fiber = yield* Effect.forkChild(Navigation.traverse(state, fixture.page.id, -1))
      const sent = yield* browser.next
      const reserved = fixture.page.expected.list[0]!.id
      yield* browser.receive({
        type: "event",
        method: "browsingContext.historyUpdated",
        params: {
          context: fixture.page.bidi,
          url: "about:blank#earlier",
          timestamp: 1
        }
      })
      yield* Deferred.await(entered)
      yield* browser.receive({ type: "success", id: sent.id, result: {} })
      yield* browser.delivered
      assert.isUndefined(fiber.pollUnsafe(), "the command must wait for the queued observation")
      yield* Deferred.succeed(release, undefined)
      const traversal = yield* Fiber.join(fiber)
      assert.deepStrictEqual(traversal, Option.some(reserved))
      yield* state.buffer.flush
      const ends = fixture.facts.filter((fact) => fact._tag === "NavigationEnded")
      assert.lengthOf(ends, 1)
      assert.strictEqual(ends[0]!.navigation, reserved)
      assert.isEmpty(fixture.page.traversalCommands)
    }))

  for (const completion of ["interrupted drain", "rejection", "connection failure"] as const) {
    it.effect(`releases traversal ownership on ${completion}`, () =>
      Effect.gen(function*() {
        const draining = yield* Deferred.make<void>()
        let drains = 0
        const root = {
          send: () =>
            completion === "interrupted drain" ? Effect.succeed({}) : Effect.fail(
              new Protocol.ProtocolError({
                reason: completion === "rejection"
                  ? new Protocol.Rejected({
                    method: "browsingContext.traverseHistory",
                    code: "no such history entry",
                    reason: "Unrecognized",
                    description: "end"
                  })
                  : new Protocol.SessionEnded({ why: "connectionLost" })
              })
            ),
          drainObserved: Effect.gen(function*() {
            drains++
            yield* Deferred.succeed(draining, undefined)
            return yield* Effect.never
          })
        } as unknown as ProtocolClient.Session
        const { page, state } = yield* withPage({}, {}, root)
        if (completion === "interrupted drain") {
          const fiber = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
          yield* Deferred.await(draining)
          yield* Fiber.interrupt(fiber)
          assert.strictEqual(drains, 1)
        } else {
          if (completion === "rejection") assert(Option.isNone(yield* Navigation.traverse(state, page.id, -1)))
          else assert(Exit.isFailure(yield* Effect.exit(Navigation.traverse(state, page.id, -1))))
          assert.strictEqual(drains, 0)
        }
        assert.isEmpty(page.expected.list)
        assert.isEmpty(page.traversalCommands)
        assert.isUndefined(page.restoring)
      }))
  }

  for (const arrival of ["before", "after"] as const) {
    it.effect(`ends an unannounced traversal when its realm arrives ${arrival} the reply`, () =>
      Effect.gen(function*() {
        const url = "http://restored.example/"
        const { facts, page, realm, state } = yield* withPage({
          "browsingContext.traverseHistory": {},
          "script.evaluate": { type: "success", realm: "R2", result: { type: "string", value: url } }
        })
        const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
        // Synthetic ordering, not captured Firefox traffic: no navigationStarted or commit is sent.
        // The adapter already supports this unannounced restoration when the realm precedes the reply.
        // Keep the old realm live: restoration must not publish it in the restored document.
        const arrived = () =>
          handlers.apply("script.realmCreated", {
            realm: "R2",
            context: page.bidi,
            type: "window",
            origin: "http://restored.example"
          }, { state })
        if (arrival === "before") arrived()
        const navigation = yield* Navigation.traverse(state, page.id, -1)
        assert(Option.isSome(navigation))
        if (arrival === "after") arrived()
        yield* state.buffer.flush
        yield* state.buffer.waitFor(() =>
          facts.some((fact) => fact._tag === "NavigationEnded" && fact.navigation === navigation.value) ?
            true :
            undefined
        )
        arrived()
        yield* state.buffer.flush
        const started = facts.filter((fact) =>
          fact._tag === "NavigationStarted" && fact.navigation === navigation.value
        )
        const ended = facts.filter((fact) => fact._tag === "NavigationEnded" && fact.navigation === navigation.value)
        assert.lengthOf(started, 1, "the returned traversal must start")
        assert(started[0]!._tag === "NavigationStarted")
        assert.isFalse(started[0]!.sameDocument)
        assert.lengthOf(ended, 1, "the returned traversal must end")
        assert(ended[0]!._tag === "NavigationEnded")
        assert.deepStrictEqual(ended[0]!.outcome, { _tag: "Restored", document: page.document!.id })
        assert.strictEqual(page.document!.url, url)
        assert.isFalse(realm.ended)
        assert.deepStrictEqual([...page.document!.realms].map((entry) => entry.bidi), ["R2"])
        assert.isFalse(facts.some((fact) => fact._tag === "RealmDocumentAdded" && fact.document === page.document!.id))
        assert.lengthOf(page.pendingRealms, 0)
      }))
  }

  for (const arrival of ["before", "after"] as const) {
    it.effect(`ends an announced restoration exactly once with a realm ${arrival} the reply`, () =>
      Effect.gen(function*() {
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const url = "http://past.example/"
        const { facts, page, realm, state, sent } = yield* withPage({
          "browsingContext.traverseHistory": Effect.andThen(
            Deferred.succeed(entered, undefined),
            Deferred.await(release)
          ),
          "script.evaluate": { type: "success", realm: "R2", result: { type: "string", value: url } }
        })
        const from = page.document!.id
        page.past.set(url, { id: from, urls: new Set([url]) })
        const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
        const fiber = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
        yield* Deferred.await(entered)
        handlers.apply("browsingContext.navigationStarted", {
          context: page.bidi,
          navigation: "announced",
          // Firefox 158 announces a restore at the history entry's original URL, before its redirect
          url: "http://requested.example/",
          timestamp: 1
        }, { state })
        handlers.apply("script.realmDestroyed", { realm: realm.bidi }, { state })
        const arrived = () =>
          handlers.apply("script.realmCreated", {
            realm: "R2",
            context: page.bidi,
            type: "window",
            origin: "http://past.example"
          }, { state })
        if (arrival === "before") arrived()
        yield* Deferred.succeed(release, undefined)
        const navigation = yield* Fiber.join(fiber)
        assert(Option.isSome(navigation))
        if (arrival === "after") arrived()
        yield* state.buffer.flush
        yield* state.buffer.waitFor(() =>
          facts.some((fact) => fact._tag === "NavigationEnded" && fact.navigation === navigation.value) ?
            true :
            undefined
        )
        arrived()
        yield* state.buffer.flush
        const ended = facts.filter((fact) => fact._tag === "NavigationEnded" && fact.navigation === navigation.value)
        assert.lengthOf(ended, 1)
        assert(ended[0]!._tag === "NavigationEnded")
        assert.deepStrictEqual(ended[0]!.outcome, { _tag: "Restored", document: page.document!.id })
        const committed = facts.filter((fact) =>
          fact._tag === "DocumentCommitted" && fact.document === page.document!.id
        )
        assert.lengthOf(committed, 1)
        assert(committed[0]!._tag === "DocumentCommitted")
        assert.deepStrictEqual(committed[0]!.createdBy, { _tag: "Restored", navigation: navigation.value, from })
        assert.lengthOf(
          facts.filter((fact) => fact._tag === "NavigationStarted" && fact.navigation === navigation.value),
          1
        )
        const started = facts.find((fact) => fact._tag === "NavigationStarted" && fact.navigation === navigation.value)
        assert(started?._tag === "NavigationStarted")
        assert.isFalse(started.sameDocument)
        assert.strictEqual(page.document!.url, url)
        assert.isTrue(sent.includes("script.evaluate"))
      }))
  }

  for (const failure of ["failure", "interruption"] as const) {
    it.effect(`releases a traversal reservation on command ${failure}`, () =>
      Effect.gen(function*() {
        const entered = yield* Deferred.make<void>()
        const { page, state } = yield* withPage({
          "browsingContext.traverseHistory": Effect.andThen(
            Deferred.succeed(entered, undefined),
            failure === "failure" ?
              Effect.fail(
                new Protocol.ProtocolError({
                  reason: new Protocol.Rejected({
                    method: "browsingContext.traverseHistory",
                    reason: "Unrecognized",
                    code: "no such history entry",
                    description: "no history"
                  })
                })
              ) :
              Effect.never
          )
        })
        if (failure === "failure") assert(Option.isNone(yield* Navigation.traverse(state, page.id, -1)))
        else {
          const fiber = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
          yield* Deferred.await(entered)
          yield* Fiber.interrupt(fiber)
        }
        assert.lengthOf(page.expected.list, 0)
        assert.strictEqual(page.restoring, undefined)
      }))
  }

  for (const order of ["in order", "out of order"] as const) {
    it.effect(`does not attribute an unrelated navigation to overlapping traversals replying ${order}`, () =>
      Effect.gen(function*() {
        // Synthetic ordering, not captured Firefox traffic: two traversals overlap, neither is announced.
        const url = "http://restored.example/"
        const gates = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const
        const entered = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const
        let calls = 0
        const { facts, page, realm, state } = yield* withPage({
          "browsingContext.traverseHistory": Effect.suspend(() => {
            const call = calls++
            return Effect.andThen(Deferred.succeed(entered[call]!, undefined), Deferred.await(gates[call]!))
          }).pipe(Effect.as({})),
          "script.evaluate": { type: "success", realm: "R2", result: { type: "string", value: url } }
        })
        const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
        handlers.apply("script.realmDestroyed", { realm: realm.bidi }, { state })
        const first = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
        yield* Deferred.await(entered[0])
        const second = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
        yield* Deferred.await(entered[1])
        const replies = order === "in order" ? [0, 1] : [1, 0]
        yield* Deferred.succeed(gates[replies[0]!]!, undefined)
        const one = yield* Fiber.join(replies[0] === 0 ? first : second)
        yield* Deferred.succeed(gates[replies[1]!]!, undefined)
        const two = yield* Fiber.join(replies[1] === 0 ? first : second)
        assert(Option.isSome(one) && Option.isSome(two))
        handlers.apply("script.realmCreated", {
          realm: "R2",
          context: page.bidi,
          type: "window",
          origin: "http://restored.example"
        }, { state })
        yield* state.buffer.flush
        // A successful reply and a realm cannot identify either overlapping traversal.
        // The next navigation must get its own facts, never a returned traversal id.
        handlers.apply("browsingContext.navigationStarted", {
          context: page.bidi,
          navigation: "unrelated",
          url: "http://unrelated.example/",
          timestamp: 1
        }, { state })
        handlers.apply("browsingContext.navigationCommitted", {
          context: page.bidi,
          navigation: "unrelated",
          url: "http://unrelated.example/",
          timestamp: 2
        }, { state })
        yield* state.buffer.flush
        const unrelated = facts.filter((fact) => fact._tag === "NavigationStarted")
        assert.lengthOf(unrelated, 1, "ambiguous replies must not invent a navigation")
        assert(unrelated[0]!._tag === "NavigationStarted")
        assert.notStrictEqual(unrelated[0]!.navigation, one.value)
        assert.notStrictEqual(unrelated[0]!.navigation, two.value)
        assert.strictEqual(unrelated[0]!.initiatedAs, "crossDocument")
        const ended = facts.filter((fact) => fact._tag === "NavigationEnded")
        assert.lengthOf(ended, 1)
        assert(ended[0]!._tag === "NavigationEnded")
        assert.strictEqual(ended[0]!.navigation, unrelated[0]!.navigation)
        assert.deepStrictEqual(ended[0]!.outcome, {
          _tag: "Committed",
          document: page.document!.id,
          response: Option.none()
        })
        assert.strictEqual(page.restoring, undefined)
        assert.deepStrictEqual(
          page.expected.list.map((expected) => expected.id),
          [],
          "no traversal reservation may leak"
        )
      }))
  }

  for (const order of ["in order", "out of order"] as const) {
    it.effect(`preserves an announced traversal commit while overlapping replies arrive ${order}`, () =>
      Effect.gen(function*() {
        const gates = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const
        const entered = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const
        let calls = 0
        const { facts, page, state, sent } = yield* withPage({
          "browsingContext.traverseHistory": Effect.suspend(() => {
            const call = calls++
            return Effect.andThen(Deferred.succeed(entered[call]!, undefined), Deferred.await(gates[call]!))
          })
        })
        const handlers = Navigation.register(Kit.handlers<State.Event>())
        const first = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
        yield* Deferred.await(entered[0])
        handlers.apply("browsingContext.navigationStarted", {
          context: page.bidi,
          navigation: "announced",
          url: "http://announced.example/",
          timestamp: 1
        }, { state })
        const second = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
        yield* Deferred.await(entered[1])
        const commit = () =>
          handlers.apply("browsingContext.navigationCommitted", {
            context: page.bidi,
            navigation: "announced",
            url: "http://announced.example/",
            timestamp: 2
          }, { state })
        commit()
        const replies = order === "in order" ? [0, 1] : [1, 0]
        yield* Deferred.succeed(gates[replies[0]!]!, undefined)
        const one = yield* Fiber.join(replies[0] === 0 ? first : second)
        yield* Deferred.succeed(gates[replies[1]!]!, undefined)
        const two = yield* Fiber.join(replies[1] === 0 ? first : second)
        assert(Option.isSome(one) && Option.isSome(two))
        const firstId = order === "in order" ? one.value : two.value
        const secondId = order === "in order" ? two.value : one.value
        commit()
        yield* state.buffer.flush
        const starts = facts.filter((fact) => fact._tag === "NavigationStarted")
        assert.lengthOf(starts, 1)
        assert(starts[0]!._tag === "NavigationStarted")
        assert.strictEqual(starts[0]!.navigation, firstId)
        assert.strictEqual(starts[0]!.initiatedAs, "traversal")
        const ended = facts.filter((fact) => fact._tag === "NavigationEnded")
        assert.lengthOf(ended, 1, "an ambiguous second command has no outcome")
        assert(ended[0]!._tag === "NavigationEnded")
        assert.strictEqual(ended[0]!.navigation, firstId)
        assert.notStrictEqual(ended[0]!.navigation, secondId)
        assert.deepStrictEqual(ended[0]!.outcome, {
          _tag: "Committed",
          document: page.document!.id,
          response: Option.none()
        })
        assert.isFalse(sent.includes("script.evaluate"))
        assert.strictEqual(page.restoring, undefined)
        assert.lengthOf(page.expected.list, 0)
      }))
  }

  it.effect("keeps an invalidated unannounced restoration ambiguous until a document is observed", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state, sent } = yield* withPage({
        "browsingContext.traverseHistory": {},
        "script.evaluate": {
          type: "success",
          realm: "R2",
          result: { type: "string", value: "http://ambiguous.example/" }
        }
      })
      const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
      handlers.apply("script.realmDestroyed", { realm: realm.bidi }, { state })
      const first = yield* Navigation.traverse(state, page.id, -1)
      const second = yield* Navigation.traverse(state, page.id, -1)
      // Both replies are done. Issuing a third command does not identify a late realm from the earlier pair.
      const third = yield* Navigation.traverse(state, page.id, -1)
      assert(Option.isSome(first) && Option.isSome(second) && Option.isSome(third))
      handlers.apply("script.realmCreated", {
        realm: "R2",
        context: page.bidi,
        type: "window",
        origin: "http://ambiguous.example"
      }, { state })
      yield* state.buffer.flush
      handlers.apply("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "observed",
        url: "http://observed.example/",
        timestamp: 1
      }, { state })
      handlers.apply("browsingContext.navigationCommitted", {
        context: page.bidi,
        navigation: "observed",
        url: "http://observed.example/",
        timestamp: 2
      }, { state })
      yield* state.buffer.flush
      const starts = facts.filter((fact) => fact._tag === "NavigationStarted")
      assert.lengthOf(starts, 1)
      assert(starts[0]!._tag === "NavigationStarted")
      assert.strictEqual(starts[0]!.initiatedAs, "crossDocument")
      for (const navigation of [first.value, second.value, third.value]) {
        assert.notStrictEqual(starts[0]!.navigation, navigation)
        assert.lengthOf(facts.filter((fact) => fact._tag === "NavigationEnded" && fact.navigation === navigation), 0)
      }
      assert.isFalse(sent.includes("script.evaluate"))
      assert.lengthOf(page.expected.list, 0)
      // The observed commit restores an unambiguous document boundary for the next traversal.
      const next = yield* Navigation.traverse(state, page.id, -1)
      handlers.apply("script.realmDestroyed", { realm: "R2" }, { state })
      handlers.apply("script.realmCreated", {
        realm: "R3",
        context: page.bidi,
        type: "window",
        origin: "http://ambiguous.example"
      }, { state })
      yield* state.buffer.flush
      assert(Option.isSome(next))
      yield* state.buffer.waitFor(() =>
        facts.some((fact) => fact._tag === "NavigationEnded" && fact.navigation === next.value) ? true : undefined
      )
      assert.strictEqual(page.document!.url, "http://ambiguous.example/")
    }))

  for (const newer of ["command", "event", "page removal"] as const) {
    it.effect(`does not reinstall a traversal after a newer ${newer} and a late reply`, () =>
      Effect.gen(function*() {
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const { facts, page, realm, state } = yield* withPage({
          "browsingContext.traverseHistory": Effect.andThen(
            Deferred.succeed(entered, undefined),
            Deferred.await(release)
          ),
          "browsingContext.navigate": { navigation: "newer", url: "http://newer.example/" },
          "script.evaluate": {
            type: "success",
            realm: "R2",
            result: { type: "string", value: "http://stale.example/" }
          }
        })
        const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
        handlers.apply("script.realmDestroyed", { realm: realm.bidi }, { state })
        const fiber = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
        yield* Deferred.await(entered)
        let owned: PageNavigation.Id | undefined
        if (newer === "command") {
          owned = yield* Navigation.navigate(state, page.id, "http://newer.example/", {
            referrer: Option.none(),
            referrerPolicy: Option.none()
          })
        } else if (newer === "event") {
          // The traversal was positively announced before the subsequent navigation replaced it.
          handlers.apply("browsingContext.navigationStarted", {
            context: page.bidi,
            navigation: "traversal",
            url: "http://old.example/",
            timestamp: 1
          }, { state })
          handlers.apply("browsingContext.navigationStarted", {
            context: page.bidi,
            navigation: "newer",
            url: "http://newer.example/",
            timestamp: 2
          }, { state })
        } else Tree.removeNavigable(state, page, new Target.Vanished({}), "test")
        yield* Deferred.succeed(release, undefined)
        const navigation = yield* Fiber.join(fiber)
        assert(Option.isSome(navigation))
        // The newer navigation the page started is watched on its own
        assert.isFalse(
          page.restoring !== undefined && page.restoring.byPage !== true,
          "a stale reply must not reinstall restoration"
        )
        handlers.apply("script.realmCreated", {
          realm: "R2",
          context: page.bidi,
          type: "window",
          origin: "http://stale.example"
        }, { state })
        if (newer !== "page removal") {
          handlers.apply("browsingContext.navigationStarted", {
            context: page.bidi,
            navigation: "newer",
            url: "http://newer.example/",
            timestamp: 3
          }, { state })
          handlers.apply("browsingContext.navigationCommitted", {
            context: page.bidi,
            navigation: "newer",
            url: "http://newer.example/",
            timestamp: 4
          }, { state })
        }
        yield* state.buffer.flush
        assert.notStrictEqual(page.document?.url, "http://stale.example/")
        const traversalEnds = facts.filter((fact) =>
          fact._tag === "NavigationEnded" && fact.navigation === navigation.value
        )
        if (newer === "event") {
          assert.lengthOf(traversalEnds, 1)
          assert(traversalEnds[0]!._tag === "NavigationEnded")
          assert.strictEqual(traversalEnds[0]!.outcome._tag, "Superseded")
        } else assert.lengthOf(traversalEnds, 0, "command issuance and removal cannot invent an outcome")
        if (owned !== undefined) {
          const starts = facts.filter((fact) => fact._tag === "NavigationStarted" && fact.navigation === owned)
          assert.lengthOf(starts, 1, "the newer command retains its own reply correlation")
          const ends = facts.filter((fact) => fact._tag === "NavigationEnded" && fact.navigation === owned)
          assert.lengthOf(ends, 1)
          assert(ends[0]!._tag === "NavigationEnded")
          assert.deepStrictEqual(ends[0]!.outcome, {
            _tag: "Committed",
            document: page.document!.id,
            response: Option.none()
          })
        }
        assert.lengthOf(page.expected.list, 0)
      }))
  }

  for (
    const failure of ["rejected with no history", "interrupted", "NoReply", "another rejection", "defect"] as const
  ) {
    it.effect(`${failure === "rejected with no history" ? "restores a single traversal" : "keeps ownership ambiguous"} after an earlier traversal was ${failure}, with no commit between`, () =>
      Effect.gen(function*() {
        // Synthetic ordering, not captured Firefox traffic: the second traversal is the only one outstanding
        // when its realm arrives.
        const url = "http://restored.example/"
        const entered = yield* Deferred.make<void>()
        const secondEntered = yield* Deferred.make<void>()
        const secondReply = yield* Deferred.make<void>()
        let calls = 0
        const { facts, page, realm, state } = yield* withPage({
          "browsingContext.traverseHistory": Effect.suspend(() => {
            if (calls++ > 0) {
              return Effect.andThen(Deferred.succeed(secondEntered, undefined), Deferred.await(secondReply))
            }
            if (failure === "interrupted") {
              return Effect.andThen(Deferred.succeed(entered, undefined), Effect.never)
            }
            if (failure === "defect") return Effect.die("uncertain transport defect")
            return Effect.fail(
              new Protocol.ProtocolError({
                reason: failure === "NoReply"
                  ? new Protocol.NoReply({ method: "browsingContext.traverseHistory", timeout: Duration.seconds(30) })
                  : new Protocol.Rejected({
                    method: "browsingContext.traverseHistory",
                    reason: "Unrecognized",
                    code: failure === "rejected with no history" ? "no such history entry" : "unknown error",
                    description: "no history"
                  })
              })
            )
          }),
          "script.evaluate": { type: "success", realm: "R2", result: { type: "string", value: url } }
        })
        const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
        if (failure === "interrupted") {
          const fiber = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
          yield* Deferred.await(entered)
          yield* Fiber.interrupt(fiber)
        } else if (failure === "rejected with no history") {
          assert(Option.isNone(yield* Navigation.traverse(state, page.id, 1)))
        } else assert(Exit.isFailure(yield* Effect.exit(Navigation.traverse(state, page.id, 1))))
        handlers.apply("script.realmDestroyed", { realm: realm.bidi }, { state })
        const second = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
        yield* Deferred.await(secondEntered)
        // Uncertain controls put the realm before the reply. Joining the command then waits for any
        // inline lookup and its fact publication, so a removed guard cannot hide behind asynchronous work.
        if (failure === "rejected with no history") {
          yield* Deferred.succeed(secondReply, undefined)
          yield* Fiber.join(second)
        }
        handlers.apply("script.realmCreated", {
          realm: "R2",
          context: page.bidi,
          type: "window",
          origin: "http://restored.example"
        }, { state })
        if (failure !== "rejected with no history") yield* Deferred.succeed(secondReply, undefined)
        const navigation = yield* Fiber.join(second)
        assert(Option.isSome(navigation))
        yield* state.buffer.flush
        if (failure === "rejected with no history") {
          yield* state.buffer.waitFor(() =>
            facts.some((fact) => fact._tag === "NavigationEnded" && fact.navigation === navigation.value) ?
              true :
              undefined
          )
        }
        const started = facts.filter((fact) =>
          fact._tag === "NavigationStarted" && fact.navigation === navigation.value
        )
        const ended = facts.filter((fact) => fact._tag === "NavigationEnded" && fact.navigation === navigation.value)
        if (failure !== "rejected with no history") {
          // An interrupted command may still have reached the browser, so the realm could be its; nothing proves
          // which traversal owns it, and neither is given facts.
          assert.lengthOf(started, 0)
          assert.lengthOf(ended, 0)
          assert.lengthOf(page.expected.list, 0)
          return
        }
        // A rejection is the browser's word that nothing navigated, so it leaves no ambiguity behind.
        assert.lengthOf(started, 1, "the valid traversal must start")
        assert.lengthOf(ended, 1, "the valid traversal must end")
        assert.strictEqual(page.document!.url, url)
      }))
  }

  it.effect("preserves pre-existing overlap ambiguity after a no-history rejection", () =>
    Effect.gen(function*() {
      let calls = 0
      const { facts, page, realm, state } = yield* withPage({
        "browsingContext.traverseHistory": Effect.suspend(() =>
          ++calls === 2
            ? Effect.fail(
              new Protocol.ProtocolError({
                reason: new Protocol.Rejected({
                  method: "browsingContext.traverseHistory",
                  reason: "Unrecognized",
                  code: "no such history entry",
                  description: "no history"
                })
              })
            ) :
            Effect.succeed({})
        ),
        "script.evaluate": {
          type: "success",
          realm: "R2",
          result: { type: "string", value: "http://ambiguous.example/" }
        }
      })
      const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
      assert(Option.isSome(yield* Navigation.traverse(state, page.id, -1)))
      assert(Option.isNone(yield* Navigation.traverse(state, page.id, 1)))
      handlers.apply("script.realmDestroyed", { realm: realm.bidi }, { state })
      handlers.apply("script.realmCreated", {
        realm: "R2",
        context: page.bidi,
        type: "window",
        origin: "http://ambiguous.example"
      }, { state })
      assert(Option.isSome(yield* Navigation.traverse(state, page.id, -1)))
      yield* state.buffer.flush
      assert.lengthOf(facts.filter((fact) => fact._tag === "NavigationStarted" || fact._tag === "NavigationEnded"), 0)
      assert.lengthOf(page.expected.list, 0)
      assert.strictEqual(page.restoring, undefined)
    }))

  it.effect("leaves a newer restoration and another command's reservation intact after a stale no-history rejection", () =>
    Effect.gen(function*() {
      const entered = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const
      const replies = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const
      let calls = 0
      const { facts, page, state } = yield* withPage({
        "browsingContext.navigate": { navigation: null, url: "http://owned.example/" },
        "browsingContext.traverseHistory": Effect.suspend(() => {
          const call = calls++
          return Effect.andThen(Deferred.succeed(entered[call]!, undefined), Deferred.await(replies[call]!)).pipe(
            Effect.andThen(
              call === 0 ?
                Effect.fail(
                  new Protocol.ProtocolError({
                    reason: new Protocol.Rejected({
                      method: "browsingContext.traverseHistory",
                      reason: "Unrecognized",
                      code: "no such history entry",
                      description: "no history"
                    })
                  })
                ) :
                Effect.succeed({})
            )
          )
        })
      })
      const owned = yield* Navigation.navigate(state, page.id, "http://owned.example/", {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      const first = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
      yield* Deferred.await(entered[0])
      const second = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
      yield* Deferred.await(entered[1])
      const newer = page.restoring
      assert(newer !== undefined)
      yield* Deferred.succeed(replies[0], undefined)
      assert(Option.isNone(yield* Fiber.join(first)))
      assert.strictEqual(page.restoring, newer)
      assert.deepStrictEqual(page.expected.list.map((entry) => entry.id), [owned])
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      handlers.apply("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "owned",
        url: "http://owned.example/",
        timestamp: 1
      }, { state })
      yield* Deferred.succeed(replies[1], undefined)
      const unresolved = yield* Fiber.join(second)
      assert(Option.isSome(unresolved))
      handlers.apply("browsingContext.navigationCommitted", {
        context: page.bidi,
        navigation: "owned",
        url: "http://owned.example/",
        timestamp: 2
      }, { state })
      yield* state.buffer.flush
      const started = facts.filter((fact) => fact._tag === "NavigationStarted")
      const ended = facts.filter((fact) => fact._tag === "NavigationEnded")
      assert.lengthOf(started, 1)
      assert(started[0]!._tag === "NavigationStarted")
      assert.strictEqual(started[0]!.navigation, owned)
      assert.strictEqual(started[0]!.initiatedAs, "crossDocument")
      assert.lengthOf(ended, 1)
      assert(ended[0]!._tag === "NavigationEnded")
      assert.strictEqual(ended[0]!.navigation, owned)
      assert.deepStrictEqual(ended[0]!.outcome, {
        _tag: "Committed",
        document: page.document!.id,
        response: Option.none()
      })
      assert.lengthOf(page.expected.list, 0)
      assert.strictEqual(page.restoring, undefined)
    }))

  it.effect("keeps ownership ambiguous after a no-history rejection of a traversal the browser announced", () =>
    Effect.gen(function*() {
      // Synthetic ordering, not captured Firefox traffic: the browser announces the first traversal, then
      // rejects its command. The announced navigation may still own the next realm, so the second can't claim it.
      const url = "http://restored.example/"
      const entered = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      let calls = 0
      const { facts, page, realm, state } = yield* withPage({
        "browsingContext.traverseHistory": Effect.suspend(() =>
          calls++ > 0 ? Effect.succeed({}) : Effect.andThen(
            Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(gate)),
            Effect.fail(
              new Protocol.ProtocolError({
                reason: new Protocol.Rejected({
                  method: "browsingContext.traverseHistory",
                  reason: "Unrecognized",
                  code: "no such history entry",
                  description: "no history"
                })
              })
            )
          )
        ),
        "script.evaluate": { type: "success", realm: "R2", result: { type: "string", value: url } }
      })
      const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
      const first = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
      yield* Deferred.await(entered)
      handlers.apply("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "announced",
        url,
        timestamp: 1
      }, { state })
      yield* Deferred.succeed(gate, undefined)
      assert(Option.isNone(yield* Fiber.join(first)))
      handlers.apply("script.realmDestroyed", { realm: realm.bidi }, { state })
      const navigation = yield* Navigation.traverse(state, page.id, -1)
      assert(Option.isSome(navigation))
      handlers.apply("script.realmCreated", {
        realm: "R2",
        context: page.bidi,
        type: "window",
        origin: "http://restored.example"
      }, { state })
      yield* state.buffer.flush
      assert.lengthOf(
        facts.filter((fact) => fact._tag === "NavigationStarted" && fact.navigation === navigation.value),
        0,
        "the second traversal must not claim a realm the announced one may own"
      )
    }))

  it.effect("does not give a failed traversal's pending error realm to the next traversal", () =>
    Effect.gen(function*() {
      // Synthetic ordering: failure can precede an error document's realm and commit. A second command
      // does not establish that a pending realm belongs to it rather than that failed navigation.
      const url = "http://failed.example/"
      const errorUrl = "about:neterror?e=dnsNotFound&u=http%3A//failed.example/"
      let calls = 0
      const { facts, page, state } = yield* withPage({
        "browsingContext.traverseHistory": Effect.sync(() => {
          if (calls++ === 0) {
            handlers.apply("browsingContext.navigationStarted", {
              context: page.bidi,
              navigation: "failed",
              url,
              timestamp: 1
            }, { state })
            handlers.apply("browsingContext.navigationFailed", {
              context: page.bidi,
              navigation: "failed",
              url,
              timestamp: 2
            }, { state })
          } else {
            handlers.apply("script.realmCreated", {
              realm: "error-realm",
              context: page.bidi,
              type: "window",
              origin: "null"
            }, { state })
          }
          return {}
        }),
        "script.evaluate": { type: "success", realm: "error-realm", result: { type: "string", value: errorUrl } }
      })
      const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
      const first = yield* Navigation.traverse(state, page.id, -1)
      const second = yield* Navigation.traverse(state, page.id, -1)
      assert(Option.isSome(first) && Option.isSome(second))
      yield* state.buffer.flush
      const failed = facts.filter((fact) => fact._tag === "NavigationEnded" && fact.navigation === first.value)
      assert.lengthOf(failed, 1)
      assert(failed[0]!._tag === "NavigationEnded" && failed[0]!.outcome._tag === "Failed")
      assert.lengthOf(
        facts.filter((fact) => fact._tag === "NavigationEnded" && fact.navigation === second.value),
        0,
        "a failed navigation's error realm cannot prove the next traversal committed"
      )
    }))

  it.effect("releases a traversal interrupted during its location lookup", () =>
    Effect.gen(function*() {
      const entered = yield* Deferred.make<void>()
      const { page, realm, state } = yield* withPage({
        "browsingContext.traverseHistory": {},
        "script.evaluate": Effect.andThen(Deferred.succeed(entered, undefined), Effect.never)
      })
      const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
      handlers.apply("script.realmDestroyed", { realm: realm.bidi }, { state })
      handlers.apply("script.realmCreated", {
        realm: "R2",
        context: page.bidi,
        type: "window",
        origin: "http://restored.example"
      }, { state })
      const fiber = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
      yield* Deferred.await(entered)
      yield* Fiber.interrupt(fiber)
      assert.lengthOf(page.expected.list, 0)
      assert.strictEqual(page.restoring, undefined)
    }))

  for (
    const boundary of [
      "realm removed",
      "page removed",
      "new navigation",
      "unsuccessful lookup",
      "exception lookup",
      "failed lookup"
    ] as const
  ) {
    it.effect(`discards an unannounced traversal lookup after ${boundary}`, () =>
      Effect.gen(function*() {
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const finished = yield* Deferred.make<void>()
        const { facts, page, realm, state } = yield* withPage({
          "browsingContext.traverseHistory": {},
          "script.evaluate": Effect.gen(function*() {
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
            if (boundary === "failed lookup") {
              return yield* Effect.fail(
                new Protocol.ProtocolError({
                  reason: new Protocol.Rejected({
                    method: "script.evaluate",
                    reason: "Unrecognized",
                    code: "no such realm",
                    description: "gone"
                  })
                })
              )
            }
            if (boundary === "exception lookup") return { type: "exception", realm: "R2" }
            return boundary === "unsuccessful lookup"
              ? { type: "success", realm: "R2", result: { type: "undefined" } }
              : { type: "success", realm: "R2", result: { type: "string", value: "http://stale.example/" } }
          })
        })
        const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
        handlers.apply("script.realmDestroyed", { realm: realm.bidi }, { state })
        const navigation = yield* Navigation.traverse(state, page.id, -1)
        assert(Option.isSome(navigation))
        handlers.apply("script.realmCreated", {
          realm: "R2",
          context: page.bidi,
          type: "window",
          origin: "http://stale.example"
        }, { state })
        // Queue a marker behind the lookup's state update, without waiting on wall-clock time.
        const run = state.buffer.run
        ;(state.buffer as { run: typeof run }).run = (facts) =>
          run(() => {
            facts()
            state.buffer.later(Deferred.succeed(finished, undefined))
          })
        yield* state.buffer.flush
        yield* Deferred.await(entered)
        if (boundary === "realm removed") handlers.apply("script.realmDestroyed", { realm: "R2" }, { state })
        if (boundary === "page removed") Tree.removeNavigable(state, page, new Target.Vanished({}), "test")
        if (boundary === "new navigation") {
          Tree.startNavigation(state, page, "new", "http://new.example/", "crossDocument", false, null)
        }
        yield* Deferred.succeed(release, undefined)
        yield* Deferred.await(finished)
        yield* state.buffer.flush
        assert.lengthOf(
          facts.filter((fact) =>
            (fact._tag === "NavigationStarted" || fact._tag === "NavigationEnded") &&
            fact.navigation === navigation.value
          ),
          0
        )
        assert.notStrictEqual(page.document?.url, "http://stale.example/")
        assert.strictEqual(page.restoring, undefined)
      }))
  }

  for (const ownsError of [true, false]) {
    it.effect(`preserves an immediately current error document and immutable provenance when the reply ${ownsError ? "owns" : "does not own"} it`, () =>
      Effect.gen(function*() {
        const first = "http://first.example/"
        const second = "http://second.example/"
        const errorUrl = "about:neterror?e=dnsNotFound&u=" + encodeURIComponent(first)
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        let calls = 0
        const { facts, page, state } = yield* withPage({
          "browsingContext.navigate": Effect.suspend(() =>
            ++calls === 1
              ? Effect.gen(function*() {
                yield* Deferred.succeed(entered, undefined)
                yield* Deferred.await(release)
                return { navigation: ownsError ? "error" : "other", url: first }
              })
              : Effect.succeed({ navigation: "newer", url: second })
          )
        })
        const handlers = Navigation.register(Kit.handlers<State.Event>())
        const event = (method: string, navigation: string, url: string) =>
          handlers.apply(method, { context: "C1", navigation, url, timestamp: 1 }, { state })
        // Identical wire prefix in both cases: the reply has not yet established ownership.
        const running = yield* Effect.forkChild(
          Navigation.navigate(state, page.id, first, { referrer: Option.none(), referrerPolicy: Option.none() })
        )
        yield* Deferred.await(entered)
        const reserved = page.expected.list[0]!.id
        event("browsingContext.navigationCommitted", "error", errorUrl)
        // Unknown identity alone must not hide the actual current error document.
        assert.strictEqual(page.document!.url, errorUrl)
        const newer = yield* Navigation.navigate(state, page.id, second, {
          referrer: Option.none(),
          referrerPolicy: Option.none()
        })
        event("browsingContext.navigationStarted", "newer", second)
        event("browsingContext.navigationCommitted", "newer", second)
        yield* state.buffer.flush
        assert.strictEqual(page.document!.url, second)
        const publishedCount = facts.length
        const published = JSON.stringify(facts)
        const newerBeforeReply = facts.filter((fact) => fact._tag === "DocumentCommitted" && fact.url === second)
        assert.lengthOf(newerBeforeReply, 1)
        yield* Deferred.succeed(release, undefined)
        assert.strictEqual(yield* Fiber.join(running), reserved)
        yield* state.buffer.flush
        // Already delivered facts cannot be changed retrospectively to supply provenance.
        assert.strictEqual(JSON.stringify(facts.slice(0, publishedCount)), published)
        const documents = facts.filter((fact) => fact._tag === "DocumentCommitted")
        const errorDocument = documents.find((fact) => fact.url === errorUrl)!
        assert.isDefined(errorDocument)
        assert.deepStrictEqual(errorDocument.createdBy, { _tag: "UnattributedErrorPage" })
        if (ownsError) assert.strictEqual(errorNavigation(facts, errorDocument), reserved)
        else assert.isUndefined(errorNavigation(facts, errorDocument))
        assert.lengthOf(documents.filter((fact) => fact.url === second), 1)
        assert.strictEqual(documents.at(-1)!.url, second)
        assert.deepStrictEqual(documents.at(-1)!.createdBy, { _tag: "Navigation", navigation: newer })
        assert.strictEqual(page.document!.url, second)
        const ended = facts.filter((fact) => fact._tag === "NavigationEnded")
        assert.deepStrictEqual(ended.filter((fact) => fact.navigation === newer).map((fact) => fact.outcome._tag), [
          "Committed"
        ])
        if (ownsError) {
          assert.deepStrictEqual(
            ended.filter((fact) => fact.navigation === reserved).map((fact) => fact.outcome._tag),
            ["Failed"]
          )
        } else assert.isEmpty(ended.filter((fact) => fact.navigation === reserved))
        Tree.removeNavigable(state, page, new Target.PageClosed({ by: "command" }), "test")
        assert.isEmpty(page.expected.list)
        assert.isEmpty(page.commandNavigations)
        assert.isEmpty(page.navigationCommands)
        assert.isEmpty(page.navigations)
        assert.isEmpty(state.navigations)
      }))
  }

  it.effect("associates an observed error document with an already published failure without another outcome", () =>
    Effect.gen(function*() {
      const url = "http://example.com/"
      const errorUrl = "about:neterror?e=dnsNotFound&u=" + encodeURIComponent(url)
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let calls = 0
      const { facts, page, state } = yield* withPage({
        "browsingContext.navigate": Effect.suspend(() =>
          ++calls === 1
            ? Effect.fail(
              new Protocol.ProtocolError({
                reason: new Protocol.Rejected({
                  method: "browsingContext.navigate",
                  reason: "Unrecognized",
                  code: "unknown error",
                  description: "refused"
                })
              })
            )
            : Effect.gen(function*() {
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
              return { navigation: "retry", url }
            })
        )
      })
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      const prior = yield* Navigation.navigate(state, page.id, url, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      yield* state.buffer.flush
      const published = JSON.stringify(facts)
      const count = facts.length
      const running = yield* Effect.forkChild(
        Navigation.navigate(state, page.id, url, { referrer: Option.none(), referrerPolicy: Option.none() })
      )
      yield* Deferred.await(entered)
      handlers.apply("browsingContext.navigationCommitted", {
        context: "C1",
        navigation: "old",
        url: errorUrl,
        timestamp: 1
      }, { state })
      assert.strictEqual(page.document!.url, errorUrl)
      const document = page.document!.id
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(running)
      yield* state.buffer.flush
      assert.strictEqual(JSON.stringify(facts.slice(0, count)), published)
      assert.lengthOf(facts.filter((fact) => fact._tag === "NavigationEnded" && fact.navigation === prior), 1)
      assert.include(facts.map((fact) => fact._tag as string), "ErrorDocumentAttributed")
      assert.deepInclude(facts, { _tag: "ErrorDocumentAttributed", document, navigation: prior })
      assert.isEmpty(page.pendingTerminals)
    }))

  // Reduced from Firefox 158's recorded 204, download, HAR and November nightly traffic.
  // The load predates A's start although Firefox assigns it A; B has no document request.
  for (const outcome of ["NoContent", "Download", "Committed", "nightly", "Failed"] as const) {
    it.effect(`correlates Firefox's stale load and replacement identity for ${outcome}`, () =>
      Effect.gen(function*() {
        const url = "http://example.test/fixture"
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const { facts, page, state } = yield* withPage({
          "browsingContext.navigate": Effect.gen(function*() {
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
            if (outcome === "NoContent" || outcome === "Download") {
              return yield* Effect.fail(
                new Protocol.ProtocolError({
                  reason: new Protocol.Rejected({
                    method: "browsingContext.navigate",
                    reason: "Unrecognized",
                    code: "unknown error",
                    description: "NS_BINDING_ABORTED"
                  })
                })
              )
            }
            return { navigation: "A", url }
          })
        })
        const handlers = Contexts.register(Network.register(Navigation.register(Kit.handlers<State.Event>())))
        const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
        const info = (navigation: string, timestamp: number) => ({ context: "C1", navigation, url, timestamp })
        // The complete nightly trace has an earlier successful command, then a second command.
        // Its initial "failure" names the already committed first navigation, not the second one.
        if (outcome === "nightly") {
          event("browsingContext.navigationStarted", info("prior", 1))
          event("browsingContext.navigationCommitted", info("prior", 2))
        }
        const running = yield* Effect.forkChild(
          Navigation.navigate(state, page.id, url, { referrer: Option.none(), referrerPolicy: Option.none() })
        )
        yield* Deferred.await(entered)
        const reserved = page.expected.list[0]!.id
        if (outcome === "nightly") event("browsingContext.navigationFailed", info("prior", 9))
        event("browsingContext.navigationStarted", info("A", 10))
        const params = {
          ...info("A", 11),
          redirectCount: 0,
          isBlocked: false,
          request: { request: "request", url, method: "GET", headers: [], destination: "document", bodySize: 0 }
        }
        event("network.beforeRequestSent", params)
        event("browsingContext.load", { ...info("A", 9), url: outcome === "nightly" ? url : "about:blank" })
        event("browsingContext.navigationStarted", info("B", 12))
        event("network.responseStarted", {
          ...params,
          response: {
            url,
            status: outcome === "NoContent" ? 204 : 200,
            statusText: "",
            protocol: "HTTP/1.1",
            headers: [],
            fromCache: false
          }
        })
        if (outcome === "NoContent") event("network.fetchError", { ...params, errorText: "NS_BINDING_ABORTED" })
        else if (outcome === "Download") {
          event("browsingContext.downloadWillBegin", {
            ...info("A", 13),
            download: "download",
            suggestedFilename: "file.txt"
          })
        } else if (outcome === "Failed") event("network.fetchError", { ...params, errorText: "connection refused" })
        else event("browsingContext.navigationCommitted", info("B", 13))
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(running)
        event("browsingContext.navigationFailed", info("B", 14))
        if (outcome === "Committed" || outcome === "nightly") {
          event("browsingContext.load", info("A", 9))
          event("browsingContext.load", info("A", 16))
        }
        if (outcome === "Failed") {
          event("browsingContext.navigationCommitted", {
            ...info("B", 15),
            url: "about:neterror?e=connectionFailure&u=" + encodeURIComponent(url)
          })
        }
        yield* state.buffer.flush
        if (outcome === "Failed") {
          const document = facts.findLast((fact) => fact._tag === "DocumentCommitted")!
          assert.deepStrictEqual(document.createdBy, { _tag: "ErrorPage", navigation: reserved })
        }
        const ends = facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) =>
          fact.navigation === reserved
        )
        assert.lengthOf(ends, 1)
        assert.strictEqual(ends[0]!.outcome._tag, outcome === "nightly" ? "Committed" : outcome)
        assert.strictEqual(state.requests.get("request")!.navigation!.id, reserved)
        if (ends[0]!.outcome._tag === "Committed") {
          assert.deepStrictEqual(ends[0]!.outcome.response, Option.some(state.requests.get("request")!.hop))
          const readiness = facts.filter((fact) => fact._tag === "DocumentReadiness")
          assert.lengthOf(readiness, 1)
          assert.strictEqual(readiness[0]!.document, ends[0]!.outcome.document)
        }
        assert.isEmpty(page.navigations)
        assert.isEmpty(state.navigations)
        assert.isEmpty(page.expected.list)
        assert.isEmpty(page.commandNavigations)
        assert.isEmpty(page.pendingTerminals)
      }))
  }

  // Reduced from Firefox 158's recorded traffic: a navigate sent as the previous document's load fires, to a host
  // that doesn't resolve, never gets its reply. Firefox restarts the navigation under a second identity, or tags the
  // old load with an identity it never starts, and commits the error page; the command stays unanswered.
  for (const sequence of ["restarted", "single start", "replied"] as const) {
    it.effect(`ends a navigation to an unresolvable host from its error page when Firefox ${sequence === "replied" ? "replies" : `never replies, ${sequence}`}`, () =>
      Effect.gen(function*() {
        const prior = "http://proxy.test/apex"
        const url = "http://sub.proxy.test/subdomain"
        const errorUrl = "about:neterror?e=dnsNotFound&u=" + encodeURIComponent(url)
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const { facts, page, state } = yield* withPage({
          "browsingContext.navigate": Effect.gen(function*() {
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
            if (sequence !== "replied") return yield* Effect.never
            return yield* Effect.fail(
              new Protocol.ProtocolError({
                reason: new Protocol.Rejected({
                  method: "browsingContext.navigate",
                  reason: "Unrecognized",
                  code: "unknown error",
                  description: "NS_ERROR_UNKNOWN_HOST"
                })
              })
            )
          })
        })
        const handlers = Contexts.register(Network.register(Navigation.register(Kit.handlers<State.Event>())))
        const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
        const info = (navigation: string, timestamp: number, at = url) => ({
          context: "C1",
          navigation,
          url: at,
          timestamp
        })
        // The previous goto resolved at its commit, before its document's load
        event("browsingContext.navigationStarted", info("prior", 1, prior))
        event("browsingContext.navigationCommitted", info("prior", 2, prior))
        event("browsingContext.domContentLoaded", info("prior", 3, prior))
        const running = yield* Effect.forkChild(
          Navigation.navigate(state, page.id, url, { referrer: Option.none(), referrerPolicy: Option.none() })
        )
        yield* Deferred.await(entered)
        const reserved = page.expected.list[0]!.id
        event("browsingContext.navigationFailed", info("prior", 9, prior))
        const request = {
          ...info("A", 11),
          redirectCount: 0,
          isBlocked: false,
          request: { request: "request", url, method: "GET", headers: [], destination: "document", bodySize: 0 }
        }
        if (sequence === "restarted") {
          event("browsingContext.navigationStarted", info("A", 10))
          event("network.beforeRequestSent", request)
          event("browsingContext.load", info("A", 8, prior))
          event("browsingContext.navigationStarted", info("B", 12))
          event("network.fetchError", { ...request, timestamp: 13, errorText: "NS_ERROR_UNKNOWN_HOST" })
          event("browsingContext.navigationCommitted", info("B", 14, errorUrl))
          event("browsingContext.domContentLoaded", info("B", 15, errorUrl))
        } else {
          event("browsingContext.load", info("unseen", 8, prior))
          event("browsingContext.navigationStarted", info("A", 10))
          event("network.beforeRequestSent", request)
          event("network.fetchError", { ...request, timestamp: 13, errorText: "NS_ERROR_UNKNOWN_HOST" })
          event("browsingContext.navigationCommitted", info("A", 14, errorUrl))
          event("browsingContext.domContentLoaded", info("A", 15, errorUrl))
        }
        if (sequence === "replied") yield* Deferred.succeed(release, undefined)
        yield* state.buffer.flush
        // The command settles without its reply, or with it, and waits on nothing else: no clock advances here
        const settled = yield* Fiber.await(running).pipe(Effect.timeoutOption("1 second"), Effect.forkChild)
        yield* TestClock.adjust("1 second")
        const exit = yield* Fiber.join(settled)
        assert.isTrue(Option.isSome(exit) && Exit.isSuccess(exit.value))
        assert.strictEqual(Option.isSome(exit) && Exit.isSuccess(exit.value) && exit.value.value, reserved)
        const ends = facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) =>
          fact.navigation === reserved
        )
        assert.lengthOf(ends, 1)
        assert.strictEqual(ends[0]!.outcome._tag, "Failed")
        assert.strictEqual(page.document!.url, errorUrl)
        const errorDocument = facts.findLast((fact) => fact._tag === "DocumentCommitted")!
        assert.strictEqual(errorNavigation(facts, errorDocument), reserved)
        assert.isEmpty(page.expected.list)
        assert.isEmpty(page.navigationCommands)
        assert.isEmpty(page.pendingTerminals)
      }))
  }

  // Reduced from Firefox 158's recorded 204 sent before the previous page's load: the stale load,
  // tagged A, arrives before A's start, and B then starts the same navigation again.
  it.effect("correlates Firefox's stale load that arrives before the start it names", () =>
    Effect.gen(function*() {
      const prior = "http://example.test/start"
      const url = "http://example.test/204"
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const { facts, page, state } = yield* withPage({
        "browsingContext.navigate": Effect.gen(function*() {
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
          return yield* Effect.fail(
            new Protocol.ProtocolError({
              reason: new Protocol.Rejected({
                method: "browsingContext.navigate",
                reason: "Unrecognized",
                code: "unknown error",
                description: "NS_BINDING_ABORTED"
              })
            })
          )
        })
      })
      const handlers = Contexts.register(Network.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const info = (navigation: string, timestamp: number) => ({ context: "C1", navigation, url, timestamp })
      event("browsingContext.navigationStarted", { ...info("prior", 1), url: prior })
      event("browsingContext.navigationCommitted", { ...info("prior", 2), url: prior })
      const running = yield* Effect.forkChild(
        Navigation.navigate(state, page.id, url, { referrer: Option.none(), referrerPolicy: Option.none() })
      )
      yield* Deferred.await(entered)
      const reserved = page.expected.list[0]!.id
      event("browsingContext.navigationFailed", { ...info("prior", 8), url: prior })
      event("browsingContext.load", { ...info("A", 9), url: prior })
      event("browsingContext.navigationStarted", info("A", 10))
      const params = {
        ...info("A", 11),
        redirectCount: 0,
        isBlocked: false,
        request: { request: "request", url, method: "GET", headers: [], destination: "document", bodySize: 0 }
      }
      event("network.beforeRequestSent", params)
      event("browsingContext.navigationStarted", info("B", 12))
      event("network.responseStarted", {
        ...params,
        response: { url, status: 204, statusText: "", protocol: "HTTP/1.1", headers: [], fromCache: false }
      })
      event("network.fetchError", { ...params, errorText: "NS_BINDING_ABORTED" })
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(running)
      event("browsingContext.navigationFailed", info("B", 14))
      yield* state.buffer.flush
      const ends = facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) =>
        fact.navigation === reserved
      )
      assert.deepStrictEqual(ends.map((fact) => fact.outcome._tag), ["NoContent"])
      assert.strictEqual(state.requests.get("request")!.navigation!.id, reserved)
      assert.isEmpty(page.navigations)
      assert.isEmpty(state.navigations)
      assert.isEmpty(page.expected.list)
      assert.isEmpty(page.commandNavigations)
      assert.isEmpty(page.pendingTerminals)
    }))

  for (const pendingReply of [true, false]) {
    it.effect(`keeps same-millisecond committed document readiness with the command reply ${pendingReply ? "pending" : "received"}`, () =>
      Effect.gen(function*() {
        const url = "data:text/html,Ready"
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const { facts, page, state } = yield* withPage({
          "browsingContext.navigate": Effect.gen(function*() {
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
            return { navigation: "fast", url }
          })
        })
        const handlers = Navigation.register(Kit.handlers<State.Event>())
        const event = (method: string) =>
          handlers.apply(method, { context: "C1", navigation: "fast", url, timestamp: 10 }, { state })
        const running = yield* Effect.forkChild(
          Navigation.navigate(state, page.id, url, { referrer: Option.none(), referrerPolicy: Option.none() })
        )
        yield* Deferred.await(entered)
        event("browsingContext.navigationStarted")
        event("browsingContext.navigationCommitted")
        if (!pendingReply) {
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(running)
        }
        event("browsingContext.domContentLoaded")
        event("browsingContext.load")
        yield* state.buffer.flush
        assert.deepStrictEqual(
          facts.filter((fact) => fact._tag === "DocumentReadiness"),
          [
            { _tag: "DocumentReadiness", document: page.document!.id, readiness: "interactive" },
            { _tag: "DocumentReadiness", document: page.document!.id, readiness: "complete" }
          ]
        )
        assert.isTrue(page.document!.complete)
        if (pendingReply) {
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(running)
        }
      }))
  }

  // Reduced from Firefox 158's recorded 204: its timestamps are whole milliseconds, so the stale load tagged A can carry
  // A's start time exactly, whether it arrives after that start or before it. B then starts the same navigation again.
  for (const order of ["after", "before"] as const) {
    it.effect(`correlates Firefox's stale load stamped in the same millisecond as the start it names, ${order} it`, () =>
      Effect.gen(function*() {
        const prior = "http://example.test/start"
        const url = "http://example.test/204"
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const { facts, page, state } = yield* withPage({
          "browsingContext.navigate": Effect.gen(function*() {
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
            return yield* Effect.fail(
              new Protocol.ProtocolError({
                reason: new Protocol.Rejected({
                  method: "browsingContext.navigate",
                  reason: "Unrecognized",
                  code: "unknown error",
                  description: "NS_BINDING_ABORTED"
                })
              })
            )
          })
        })
        const handlers = Contexts.register(Network.register(Navigation.register(Kit.handlers<State.Event>())))
        const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
        const info = (navigation: string, timestamp: number) => ({ context: "C1", navigation, url, timestamp })
        event("browsingContext.navigationStarted", { ...info("prior", 1), url: prior })
        event("browsingContext.navigationCommitted", { ...info("prior", 2), url: prior })
        const running = yield* Effect.forkChild(
          Navigation.navigate(state, page.id, url, { referrer: Option.none(), referrerPolicy: Option.none() })
        )
        yield* Deferred.await(entered)
        const reserved = page.expected.list[0]!.id
        event("browsingContext.navigationFailed", { ...info("prior", 8), url: prior })
        const params = {
          ...info("A", 10),
          redirectCount: 0,
          isBlocked: false,
          request: { request: "request", url, method: "GET", headers: [], destination: "document", bodySize: 0 }
        }
        if (order === "before") event("browsingContext.load", { ...info("A", 10), url: prior })
        event("browsingContext.navigationStarted", info("A", 10))
        event("network.beforeRequestSent", params)
        if (order === "after") event("browsingContext.load", { ...info("A", 10), url: prior })
        event("browsingContext.navigationStarted", info("B", 19))
        event("network.responseStarted", {
          ...params,
          response: { url, status: 204, statusText: "", protocol: "HTTP/1.1", headers: [], fromCache: false }
        })
        event("network.fetchError", { ...params, errorText: "NS_BINDING_ABORTED" })
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(running)
        event("browsingContext.navigationFailed", info("B", 21))
        yield* state.buffer.flush
        const ends = facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) =>
          fact.navigation === reserved
        )
        assert.deepStrictEqual(ends.map((fact) => fact.outcome._tag), ["NoContent"])
        assert.strictEqual(state.requests.get("request")!.navigation!.id, reserved)
        assert.isEmpty(page.navigations)
        assert.isEmpty(state.navigations)
        assert.isEmpty(page.expected.list)
        assert.isEmpty(page.commandNavigations)
        assert.isEmpty(page.pendingTerminals)
      }))
  }

  // Captured from Firefox 158 on macOS: a popup opened on a slow page announces that first load only after a goto was
  // sent to it, and fails it when the goto replaces it. The late start is for another URL than the goto's.
  it.effect("leaves a command's navigation to its own URL when another URL's start arrives first", () =>
    Effect.gen(function*() {
      const slow = "http://example.test/slow-page"
      const url = "http://example.test/fixture?html=Arrived"
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const { facts, page, state } = yield* withPage({
        "browsingContext.navigate": Effect.gen(function*() {
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
          return { navigation: "goto", url }
        })
      })
      const handlers = Contexts.register(Network.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const info = (navigation: string, timestamp: number) => ({ context: "C1", navigation, url, timestamp })
      const running = yield* Effect.forkChild(
        Navigation.navigate(state, page.id, url, { referrer: Option.none(), referrerPolicy: Option.none() })
      )
      yield* Deferred.await(entered)
      const reserved = page.expected.list[0]!.id
      event("browsingContext.navigationStarted", { ...info("first", 1), url: slow })
      event("browsingContext.navigationFailed", { ...info("first", 2), url: slow })
      event("browsingContext.navigationStarted", info("goto", 3))
      event("browsingContext.navigationCommitted", info("goto", 4))
      yield* Deferred.succeed(release, undefined)
      assert.strictEqual(yield* Fiber.join(running), reserved)
      event("browsingContext.load", info("goto", 5))
      yield* state.buffer.flush
      const ends = facts.filter((fact) => fact._tag === "NavigationEnded")
      assert.deepStrictEqual(
        ends.filter((fact) => fact.navigation === reserved).map((fact) => fact.outcome._tag),
        ["Committed"]
      )
      const started = facts.filter((fact) => fact._tag === "NavigationStarted")
      const first = started.find((fact) => fact.url === slow)!
      assert.notStrictEqual(first.navigation, reserved)
      // It failed with no document error while the command waited for its navigation to start: the command replaced it
      assert.deepStrictEqual(
        ends.filter((fact) => fact.navigation === first.navigation).map((fact) => fact.outcome),
        [{ _tag: "Superseded", by: reserved }]
      )
      assert.isEmpty(page.expected.list)
      assert.isEmpty(page.commandNavigations)
    }))

  // Synthetic ordering: the failure is received before the second command even exists. Resolving the
  // first command's identity later cannot make that second command the cause of its already observed failure.
  it.effect("keeps a failure received before another command was sent when its reply resolves attribution", () =>
    Effect.gen(function*() {
      const first = "http://example.test/refused"
      const second = "http://example.test/later"
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let calls = 0
      const { facts, page, state } = yield* withPage({
        "browsingContext.navigate": Effect.suspend(() =>
          ++calls === 1
            ? Effect.gen(function*() {
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
              return { navigation: "first", url: first }
            })
            : Effect.succeed({ navigation: "second", url: second })
        )
      })
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      const running = yield* Effect.forkChild(
        Navigation.navigate(state, page.id, first, { referrer: Option.none(), referrerPolicy: Option.none() })
      )
      yield* Deferred.await(entered)
      handlers.apply("browsingContext.navigationFailed", {
        context: "C1",
        navigation: "first",
        url: first,
        timestamp: 1
      }, { state })
      assert.lengthOf(page.pendingTerminals, 1)
      yield* Navigation.navigate(state, page.id, second, { referrer: Option.none(), referrerPolicy: Option.none() })
      yield* Deferred.succeed(release, undefined)
      const failed = yield* Fiber.join(running)
      yield* state.buffer.flush
      assert.deepStrictEqual(
        facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) => fact.navigation === failed)
          .map((fact) => fact.outcome._tag),
        ["Failed"]
      )
    }))

  // The terminal handler already recognizes a received 204 as NoContent, including before fetchError arrives.
  it.effect("keeps a 204 navigation's no-content outcome while another command waits to start", () =>
    Effect.gen(function*() {
      const url = "http://example.test/204"
      const { facts, page, state } = yield* withPage({
        "browsingContext.navigate": { navigation: "later", url: "http://example.test/later" }
      })
      const handlers = Network.register(Navigation.register(Kit.handlers<State.Event>()))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const info = { context: "C1", navigation: "first", url, timestamp: 1 }
      event("browsingContext.navigationStarted", info)
      const first = state.navigations.get("first")!.id
      const request = {
        ...info,
        redirectCount: 0,
        isBlocked: false,
        request: { request: "request", url, method: "GET", headers: [], destination: "document", bodySize: 0 }
      }
      event("network.beforeRequestSent", request)
      event("network.responseStarted", {
        ...request,
        response: { url, status: 204, statusText: "", protocol: "HTTP/1.1", headers: [], fromCache: false }
      })
      yield* Navigation.navigate(state, page.id, "http://example.test/later", {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      event("browsingContext.navigationFailed", { ...info, timestamp: 2 })
      yield* state.buffer.flush
      assert.deepStrictEqual(
        facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) => fact.navigation === first)
          .map((fact) => fact.outcome._tag),
        ["NoContent"]
      )
    }))

  // Synthetic ordering: a wait:none reply binds a navigation before its start is observed. The reply
  // ends the command call, but its reservation still waits for that start when the old load fails.
  it.effect("keeps a replied command waiting for its start ahead of a later unanswered command", () =>
    Effect.gen(function*() {
      const old = "http://example.test/old"
      const first = "http://example.test/first"
      const second = "http://example.test/second"
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let calls = 0
      const { facts, page, state } = yield* withPage({
        "browsingContext.navigate": Effect.suspend(() =>
          ++calls === 1
            ? Effect.succeed({ navigation: "first", url: first })
            : Effect.gen(function*() {
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
              return { navigation: "second", url: second }
            })
        )
      })
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      const event = (method: string) =>
        handlers.apply(method, {
          context: "C1",
          navigation: "old",
          url: old,
          timestamp: 1
        }, { state })
      event("browsingContext.navigationStarted")
      const previous = state.navigations.get("old")!.id
      const earliest = yield* Navigation.navigate(state, page.id, first, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      assert.strictEqual(page.commandNavigations.get("first")!.id, earliest)
      const running = yield* Effect.forkChild(
        Navigation.navigate(state, page.id, second, { referrer: Option.none(), referrerPolicy: Option.none() })
      )
      yield* Deferred.await(entered)
      event("browsingContext.navigationFailed")
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(running)
      yield* state.buffer.flush
      assert.deepStrictEqual(
        facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) => fact.navigation === previous)
          .map((fact) => fact.outcome),
        [{ _tag: "Superseded", by: earliest }]
      )
    }))

  // Reduced from Firefox 158 navigating twice to the same fixture before its first load:
  // the delayed load names A before A starts, B commits, and the successful command replies with A.
  it.effect("correlates an early stale load when the replacement commits and the command replies with the first identity", () =>
    Effect.gen(function*() {
      const url = "http://example.test/fixture"
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const { facts, page, state } = yield* withPage({
        "browsingContext.navigate": Effect.gen(function*() {
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(release)
          return { navigation: "A", url }
        })
      })
      const handlers = Network.register(Navigation.register(Kit.handlers<State.Event>()))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const info = (navigation: string, timestamp: number) => ({ context: "C1", navigation, url, timestamp })
      event("browsingContext.navigationStarted", info("prior", 762))
      event("browsingContext.navigationCommitted", info("prior", 818))
      const running = yield* Effect.forkChild(
        Navigation.navigate(state, page.id, url, { referrer: Option.none(), referrerPolicy: Option.none() })
      )
      yield* Deferred.await(entered)
      const reserved = page.expected.list[0]!.id
      event("browsingContext.domContentLoaded", info("prior", 823))
      event("browsingContext.navigationFailed", info("prior", 833))
      event("browsingContext.load", info("A", 832))
      event("browsingContext.navigationStarted", info("A", 835))
      const params = {
        ...info("A", 835),
        redirectCount: 0,
        isBlocked: false,
        request: { request: "request", url, method: "GET", headers: [], destination: "document", bodySize: 0 }
      }
      event("network.beforeRequestSent", params)
      event("browsingContext.navigationStarted", info("B", 837))
      const response = { url, status: 200, statusText: "OK", protocol: "HTTP/1.1", headers: [], fromCache: false }
      event("network.responseStarted", { ...params, timestamp: 839, response })
      event("network.responseCompleted", { ...params, timestamp: 846, response })
      event("browsingContext.navigationCommitted", info("B", 859))
      event("browsingContext.domContentLoaded", info("B", 855))
      event("browsingContext.load", info("B", 856))
      yield* Deferred.succeed(release, undefined)
      assert.strictEqual(yield* Fiber.join(running), reserved)
      yield* state.buffer.flush
      const ends = facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) =>
        fact.navigation === reserved
      )
      assert.deepStrictEqual(ends.map((fact) => fact.outcome._tag), ["Committed"])
      const outcome = ends[0]!.outcome
      if (outcome._tag === "Committed") {
        assert.strictEqual(outcome.document, page.document!.id)
        assert.deepStrictEqual(outcome.response, Option.some(state.requests.get("request")!.hop))
      }
      assert.strictEqual(state.requests.get("request")!.navigation!.id, reserved)
      assert.isEmpty(page.navigations)
      assert.isEmpty(state.navigations)
      assert.isEmpty(page.expected.list)
      assert.isEmpty(page.commandNavigations)
      assert.isEmpty(page.pendingTerminals)
    }))

  it.effect("releases an early document request when it is evicted without a navigation start", () =>
    Effect.gen(function*() {
      const { page, state } = yield* withPage()
      const handlers = Network.register(Navigation.register(Kit.handlers<State.Event>()))
      const request = (key: string, navigation: string | null) => {
        const params = {
          context: "C1",
          navigation,
          timestamp: 1,
          redirectCount: 0,
          isBlocked: false,
          request: {
            request: key,
            url: "http://example.test/next",
            method: "GET",
            headers: [],
            destination: navigation === null ? "" : "document",
            bodySize: 0
          }
        }
        handlers.apply("network.beforeRequestSent", params, { state })
        handlers.apply("network.fetchError", { ...params, errorText: "NS_BINDING_ABORTED" }, { state })
      }
      request("early", "never-started")
      assert.isTrue(page.earlyDocumentRequests.has("never-started"))
      for (let index = 0; index < 1000; index++) request(`later-${index}`, null)
      assert.isFalse(state.requests.has("early"))
      assert.isFalse(page.earlyDocumentRequests.has("never-started"))
    }))

  for (const order of ["before", "after"] as const) {
    it.effect(`separates a same-URL navigation whose own document request arrives ${order} its start`, () =>
      Effect.gen(function*() {
        const { facts, state } = yield* withPage()
        const url = "http://example.test/next"
        const handlers = Network.register(Navigation.register(Kit.handlers<State.Event>()))
        const event = (method: string, navigation: string, timestamp: number) =>
          handlers.apply(method, {
            context: "C1",
            navigation,
            url,
            timestamp,
            redirectCount: 0,
            isBlocked: false,
            request: { request: navigation, url, method: "GET", headers: [], destination: "document", bodySize: 0 }
          }, { state })
        event("browsingContext.navigationStarted", "A", 10)
        const first = state.navigations.get("A")!.id
        event("network.beforeRequestSent", "A", 11)
        if (order === "before") event("network.beforeRequestSent", "B", 21)
        event("browsingContext.navigationStarted", "B", 20)
        if (order === "after") event("network.beforeRequestSent", "B", 21)
        event("browsingContext.navigationCommitted", "B", 30)
        yield* state.buffer.flush
        const ended = facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) =>
          fact.navigation === first
        )
        assert.deepStrictEqual(ended.map((fact) => fact.outcome._tag), ["Superseded"])
      }))
  }

  it.effect("attributes a redirected error page to the new navigation even when an earlier navigation failed at that URL", () =>
    Effect.gen(function*() {
      const { facts, page, state } = yield* withPage()
      const failing = "https://example.test/untrusted"
      const url = "http://example.test/redirect"
      const errorUrl = "about:certerror?e=nssBadCert&u=" + encodeURIComponent(failing)
      const handlers = Network.register(Navigation.register(Kit.handlers<State.Event>()))
      const event = (method: string, navigation: string, eventUrl: string, timestamp: number) =>
        handlers.apply(method, { context: "C1", navigation, url: eventUrl, timestamp }, { state })
      event("browsingContext.navigationStarted", "old", failing, 1)
      event("browsingContext.navigationFailed", "old", failing, 2)
      event("browsingContext.navigationStarted", "new", url, 3)
      const navigation = state.navigations.get("new")!.id
      const request = {
        context: "C1",
        navigation: "new",
        timestamp: 4,
        redirectCount: 0,
        isBlocked: false,
        request: { request: "redirect", url, method: "GET", headers: [], destination: "document", bodySize: 0 }
      }
      handlers.apply("network.beforeRequestSent", request, { state })
      handlers.apply("network.responseStarted", {
        ...request,
        response: { url, status: 302, statusText: "Found", protocol: "HTTP/1.1", headers: [], fromCache: false }
      }, { state })
      handlers.apply("network.beforeRequestSent", {
        ...request,
        timestamp: 5,
        redirectCount: 1,
        request: { ...request.request, url: failing }
      }, { state })
      event("browsingContext.navigationCommitted", "new", errorUrl, 6)
      yield* state.buffer.flush
      const committed = facts.find((fact) => fact._tag === "DocumentCommitted" && fact.document === page.document!.id)
      assert.deepStrictEqual(committed?._tag === "DocumentCommitted" && committed.createdBy, {
        _tag: "ErrorPage",
        navigation
      })
      const ended = facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) =>
        fact.navigation === navigation
      )
      assert.deepStrictEqual(ended.map((fact) => fact.outcome._tag), ["Failed"])
    }))

  // Reduced from Firefox 158 following a goto that failed on a self-signed certificate with a second goto: the
  // interrupted command rejects, A starts with its document request and response, and B starts the same URL again
  // with no request of its own and no stale load before it. B commits A's document, and the command replies with A.
  it.effect("correlates Firefox's restart of a navigation that follows an interrupted one, with no stale load", () =>
    Effect.gen(function*() {
      const prior = "http://proxy.test/socket"
      const failing = "https://proxy.test/"
      const url = "http://127.0.0.1/socks5-loopback"
      const entered = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const
      const release = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const
      let calls = 0
      const { facts, page, state } = yield* withPage({
        "browsingContext.navigate": Effect.suspend(() => {
          const call = calls++
          return Effect.gen(function*() {
            yield* Deferred.succeed(entered[call]!, undefined)
            yield* Deferred.await(release[call]!)
            if (call === 1) return { navigation: "A", url }
            return yield* Effect.fail(
              new Protocol.ProtocolError({
                reason: new Protocol.Rejected({
                  method: "browsingContext.navigate",
                  reason: "Unrecognized",
                  code: "unknown error",
                  description: "A new navigation interrupted an unfinished navigation"
                })
              })
            )
          })
        })
      })
      const handlers = Contexts.register(Network.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const info = (navigation: string, timestamp: number, eventUrl = url) => ({
        context: "C1",
        navigation,
        url: eventUrl,
        timestamp
      })
      const request = (navigation: string, id: string, timestamp: number, eventUrl = url) => ({
        ...info(navigation, timestamp, eventUrl),
        redirectCount: 0,
        isBlocked: false,
        request: { request: id, url: eventUrl, method: "GET", headers: [], destination: "document", bodySize: 0 }
      })
      event("browsingContext.navigationStarted", info("prior", 100, prior))
      event("browsingContext.navigationCommitted", info("prior", 110, prior))
      const options = { referrer: Option.none(), referrerPolicy: Option.none() }
      const interrupted = yield* Effect.forkChild(Navigation.navigate(state, page.id, failing, options))
      yield* Deferred.await(entered[0])
      event("browsingContext.navigationStarted", info("failing", 395, failing))
      event("network.beforeRequestSent", request("failing", "certificate", 396, failing))
      event("network.fetchError", {
        ...request("failing", "certificate", 403, failing),
        errorText: "SEC_ERROR_UNKNOWN_ISSUER"
      })
      const running = yield* Effect.forkChild(Navigation.navigate(state, page.id, url, options))
      yield* Deferred.await(entered[1])
      const reserved = page.expected.list.at(-1)!.id
      event("browsingContext.navigationFailed", info("failing", 410, failing))
      yield* Deferred.succeed(release[0], undefined)
      yield* Fiber.join(interrupted)
      event("browsingContext.navigationStarted", info("A", 424))
      event("network.beforeRequestSent", request("A", "document", 425))
      const response = { url, status: 200, statusText: "OK", protocol: "HTTP/1.1", headers: [], fromCache: false }
      event("network.responseStarted", { ...request("A", "document", 433), response })
      event("browsingContext.navigationStarted", info("B", 472))
      event("network.responseCompleted", { ...request("A", "document", 475), response })
      event("browsingContext.navigationCommitted", info("B", 486))
      yield* Deferred.succeed(release[1], undefined)
      assert.strictEqual(yield* Fiber.join(running), reserved)
      yield* state.buffer.flush
      const ends = facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) =>
        fact.navigation === reserved
      )
      assert.deepStrictEqual(ends.map((fact) => fact.outcome._tag), ["Committed"])
      const outcome = ends[0]!.outcome
      if (outcome._tag === "Committed") {
        assert.strictEqual(outcome.document, page.document!.id)
        assert.deepStrictEqual(outcome.response, Option.some(state.requests.get("document")!.hop))
      }
      assert.strictEqual(page.document!.url, url)
      assert.isEmpty(page.expected.list)
      assert.isEmpty(page.commandNavigations)
    }))

  // Firefox 158 over BiDi: a goto sent to a popup before the popup's own first load has started. Firefox starts
  // the goto's navigation (A), fails it, starts the first load (N), and answers the command with an error. These
  // cases hold A's and N's events in the order three runs sent them.
  const overtakenGoto = Effect.fnUntraced(function*(
    description = "A new navigation interrupted an unfinished navigation",
    method: "browsingContext.navigate" | "browsingContext.reload" = "browsingContext.navigate",
    // Holds the page's answer to an evaluation until it succeeds
    answer?: Deferred.Deferred<void>
  ) {
    const url = "http://example.test/arrived"
    const slow = "http://example.test/slow-page"
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    let commands = 0
    const { facts, page, sent, state } = yield* withPage({
      ...(answer && {
        "script.evaluate": Effect.as(Deferred.await(answer), {
          type: "success",
          realm: "R",
          result: { type: "number", value: 0 }
        })
      }),
      [method]: Effect.gen(function*() {
        // A second command succeeds, naming the navigation "S"
        if (++commands > 1) return { navigation: "S", url }
        yield* Deferred.succeed(entered, undefined)
        yield* Deferred.await(release)
        return yield* Effect.fail(
          new Protocol.ProtocolError({
            reason: new Protocol.Rejected({
              method,
              reason: "Unrecognized",
              code: "unknown error",
              description
            })
          })
        )
      })
    })
    const handlers = Contexts.register(Network.register(Navigation.register(Kit.handlers<State.Event>())))
    const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
    const info = (navigation: string, timestamp: number, eventUrl: string) => ({
      context: "C1",
      navigation,
      url: eventUrl,
      timestamp
    })
    const request = (navigation: string, id: string, timestamp: number, eventUrl: string) => ({
      ...info(navigation, timestamp, eventUrl),
      redirectCount: 0,
      isBlocked: false,
      request: { request: id, url: eventUrl, method: "GET", headers: [], destination: "document", bodySize: 0 }
    })
    const response = { url, status: 200, statusText: "OK", protocol: "HTTP/1.1", headers: [], fromCache: false }
    // A reload is of the document the page has
    if (method === "browsingContext.reload") {
      event("browsingContext.navigationCommitted", info("D", 1798250966000, url))
    }
    const goto = Navigation.navigate(state, page.id, url, { referrer: Option.none(), referrerPolicy: Option.none() })
    const running = yield* Effect.forkChild(
      method === "browsingContext.reload" ? Navigation.reload(state, page.id, { ignoreCache: false }) : goto
    )
    yield* Deferred.await(entered)
    const reserved = page.expected.list.at(-1)!.id
    const reply = Effect.gen(function*() {
      yield* Deferred.succeed(release, undefined)
      assert.strictEqual(yield* Fiber.join(running), reserved)
    })
    const ends = Effect.gen(function*() {
      yield* state.buffer.flush
      return facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) => fact.navigation === reserved)
    })
    const outcomes = (navigation: string) =>
      facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) => fact.navigation === navigation)
        .map((fact) => fact.outcome)
    const navigationOf = (id: string) =>
      facts.filter((fact) => fact._tag === "RequestSent").map((fact) => fact.request)
        .find((sent) => sent.hop === state.requests.get(id)!.hop)!.initiator
    return {
      url,
      slow,
      event,
      facts,
      info,
      request,
      response,
      reply,
      ends,
      goto,
      outcomes,
      navigationOf,
      page,
      sent,
      state,
      interrupt: Fiber.interrupt(running)
    }
  })

  for (
    const { day, slowRequest } of [
      { day: 22, slowRequest: "before" },
      { day: 25, slowRequest: "after" }
    ] as const
  ) {
    it.effect(`commits a goto Firefox restarts after failing it, the first load's request ${slowRequest} the restart`, () =>
      Effect.gen(function*() {
        const { ends, event, info, page, reply, request, response, slow, state, url } = yield* overtakenGoto()
        const at = day === 22
          ? (millis: number) => 1797952075000 + millis
          : (millis: number) => 1798212590000 + millis
        const t = day === 22
          ? { a: 921, aFailed: 923, n: 928, nFailed: 929, m: 929, aborted: 931, response: 931, completed: 934 }
          : { a: 424, aFailed: 427, n: 436, nFailed: 434, m: 434, aborted: 436, response: 445, completed: 450 }
        const [committed, contentLoaded, loaded] = day === 22 ? [939, 936, 937] : [455, 452, 453]
        const started = day === 22 ? 923 : 427
        event("browsingContext.navigationStarted", info("A", at(t.a), url))
        event("network.beforeRequestSent", request("A", "goto", at(t.a), url))
        event("browsingContext.navigationFailed", info("A", at(t.aFailed), url))
        event("browsingContext.navigationStarted", info("N", at(started), slow))
        yield* reply
        if (slowRequest === "before") {
          event("network.beforeRequestSent", request("N", "slow", at(t.n), slow))
          event("browsingContext.navigationFailed", info("N", at(t.nFailed), slow))
          event("browsingContext.navigationStarted", info("M", at(t.m), url))
          event("network.fetchError", { ...request("N", "slow", at(t.aborted), slow), errorText: "NS_BINDING_ABORTED" })
        } else {
          // Firefox labels the first load's request with the restart's identity
          event("browsingContext.navigationFailed", info("N", at(t.nFailed), slow))
          event("browsingContext.navigationStarted", info("M", at(t.m), url))
          event("network.beforeRequestSent", request("M", "slow", at(t.n), slow))
          event("network.fetchError", { ...request("M", "slow", at(t.aborted), slow), errorText: "NS_BINDING_ABORTED" })
        }
        event("network.responseStarted", { ...request("A", "goto", at(t.response), url), response })
        event("network.responseCompleted", { ...request("A", "goto", at(t.completed), url), response })
        event("browsingContext.navigationCommitted", info("M", at(committed!), url))
        event("browsingContext.domContentLoaded", info("M", at(contentLoaded!), url))
        event("browsingContext.load", info("M", at(loaded!), url))
        const ended = yield* ends
        assert.deepStrictEqual(ended.map((fact) => fact.outcome), [{
          _tag: "Committed",
          document: page.document!.id,
          response: Option.some(state.requests.get("goto")!.hop)
        }])
        assert.strictEqual(page.document!.url, url)
        assert.isEmpty(page.expected.list)
        assert.isEmpty(page.commandNavigations)
      }))
  }

  // Firefox 158, a goto sent just as the page's own navigation (N) starts: the goto has no start yet, its document
  // request goes out under N's identity, and the command fails. The goto's URL then starts under a new identity (M).
  const at = (millis: number) => 1798250967000 + millis

  it.effect("commits a goto Firefox starts only after failing it, its request labeled with the load that started first", () =>
    Effect.gen(function*() {
      const { ends, event, facts, info, page, reply, request, response, slow, state, url } = yield* overtakenGoto(
        "Error: NS_BINDING_ABORTED"
      )
      const reserved = page.expected.list.at(-1)!.id
      event("browsingContext.navigationStarted", info("N", at(903), slow))
      const first = state.navigations.get("N")!.id
      event("network.beforeRequestSent", request("N", "goto", at(904), url))
      event("network.beforeRequestSent", request("N", "slow", at(906), slow))
      yield* reply
      event("browsingContext.navigationFailed", info("N", at(908), slow))
      event("browsingContext.navigationStarted", info("M", at(908), url))
      event("network.fetchError", { ...request("N", "slow", at(910), slow), errorText: "NS_BINDING_ABORTED" })
      event("network.responseStarted", { ...request("N", "goto", at(912), url), response })
      event("network.responseCompleted", { ...request("N", "goto", at(919), url), response })
      event("browsingContext.navigationCommitted", info("M", at(935), url))
      event("browsingContext.domContentLoaded", info("M", at(927), url))
      event("browsingContext.load", info("M", at(928), url))
      assert.deepStrictEqual((yield* ends).map((fact) => fact.outcome), [{
        _tag: "Committed",
        document: page.document!.id,
        response: Option.some(state.requests.get("goto")!.hop)
      }])
      assert.deepStrictEqual(
        facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) => fact.navigation === first)
          .map((fact) => fact.outcome),
        [{ _tag: "Superseded", by: reserved }]
      )
      assert.strictEqual(page.document!.url, url)
      assert.isEmpty(page.expected.list)
      assert.isEmpty(page.commandNavigations)
    }))

  it.effect("supersedes a goto Firefox drops after sending its request under the load that started first", () =>
    Effect.gen(function*() {
      const { ends, event, facts, info, page, reply, request, response, slow, state, url } = yield* overtakenGoto(
        "Error: NS_BINDING_ABORTED"
      )
      event("browsingContext.navigationStarted", info("N", at(903), slow))
      const first = state.navigations.get("N")!.id
      event("network.beforeRequestSent", request("N", "goto", at(904), url))
      event("network.beforeRequestSent", request("N", "slow", at(906), slow))
      yield* reply
      event("network.fetchError", { ...request("N", "goto", at(910), url), errorText: "NS_BINDING_ABORTED" })
      event("network.responseStarted", { ...request("N", "slow", at(912), slow), response: { ...response, url: slow } })
      event("browsingContext.navigationCommitted", info("N", at(935), slow))
      assert.deepStrictEqual((yield* ends).map((fact) => fact.outcome), [{ _tag: "Superseded", by: first }])
      const committed = facts.filter((fact) => fact._tag === "NavigationEnded")
        .filter((fact) => fact.navigation === first)
      assert.deepStrictEqual(committed.map((fact) => fact.outcome), [{
        _tag: "Committed",
        document: page.document!.id,
        response: Option.some(state.requests.get("slow")!.hop)
      }])
      assert.strictEqual(page.document!.url, slow)
    }))

  // Firefox 158 drops the load of a page that navigates elsewhere or calls `window.stop()`, and may send nothing more
  // for it. The page's answer, held here until every event is applied, is what shows whether a navigation replaced it.
  const droppedLoad = Effect.fnUntraced(function*() {
    const url = "http://example.test/arrived"
    const slow = "http://example.test/slow-page"
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const answer = yield* Deferred.make<void>()
    const { facts, page, state } = yield* withPage({
      "browsingContext.navigate": Effect.gen(function*() {
        yield* Deferred.succeed(entered, undefined)
        yield* Deferred.await(release)
        return yield* Effect.fail(
          new Protocol.ProtocolError({
            reason: new Protocol.Rejected({
              method: "browsingContext.navigate",
              reason: "Unrecognized",
              code: "unknown error",
              description: "Error: NS_BINDING_ABORTED"
            })
          })
        )
      }),
      "script.evaluate": Effect.as(Deferred.await(answer), {
        type: "success",
        realm: "R",
        result: { type: "number", value: 0 }
      })
    })
    const handlers = Contexts.register(Network.register(Navigation.register(Kit.handlers<State.Event>())))
    const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
    const info = (navigation: string, eventUrl = url) => ({
      context: "C1",
      navigation,
      url: eventUrl,
      timestamp: navigation === "B" || navigation === "M" ? 1798250967020 : 1798250967000
    })
    const request = (navigation: string, id = "goto", eventUrl = url) => ({
      ...info(navigation, eventUrl),
      redirectCount: 0,
      isBlocked: false,
      request: { request: id, url: eventUrl, method: "GET", headers: [], destination: "document", bodySize: 0 }
    })
    const respond = (navigation: string) =>
      event("network.responseStarted", {
        ...request(navigation),
        response: { url, status: 200, statusText: "OK", protocol: "HTTP/1.1", headers: [], fromCache: false }
      })
    const drop = (navigation: string, errorText: string, id = "goto") =>
      event("network.fetchError", { ...request(navigation, id), errorText })
    const goto = Effect.gen(function*() {
      const running = yield* Effect.forkChild(
        Navigation.navigate(state, page.id, url, { referrer: Option.none(), referrerPolicy: Option.none() })
      )
      yield* Deferred.await(entered)
      const reserved = page.expected.list.at(-1)!.id
      return {
        reserved,
        reply: Effect.gen(function*() {
          yield* Deferred.succeed(release, undefined)
          assert.strictEqual(yield* Fiber.join(running), reserved)
        })
      }
    })
    /** Answers the page's evaluation, then returns how the navigation ended. */
    const outcomes = Effect.fnUntraced(function*(navigation: PageNavigation.Id) {
      yield* Deferred.succeed(answer, undefined)
      for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow
      yield* state.buffer.flush
      return facts.filter((fact) => fact._tag === "NavigationEnded")
        .filter((fact) => fact.navigation === navigation).map((fact) => fact.outcome)
    })
    return { url, slow, event, facts, info, request, respond, drop, goto, outcomes, page, state }
  })

  const noParent = "NS_ERROR_DOCUMENT_LOAD_LISTENER_NO_PARENT_CHANNEL"
  const failedWith = (outcomes: ReadonlyArray<Adapter.NavigationOutcome>, error: RegExp) => {
    assert.lengthOf(outcomes, 1)
    const outcome = outcomes[0]!
    assert(outcome._tag === "Failed", outcome._tag)
    assert.match(outcome.error, error)
  }

  it.effect("supersedes a goto whose response a busy page drops by navigating elsewhere", () =>
    Effect.gen(function*() {
      const { drop, event, facts, goto, info, outcomes, respond, request, slow, state } = yield* droppedLoad()
      const { reply, reserved } = yield* goto
      event("browsingContext.navigationStarted", info("A"))
      event("network.beforeRequestSent", request("A"))
      respond("A")
      drop("A", noParent)
      yield* reply
      event("browsingContext.navigationFailed", info("A"))
      event("browsingContext.navigationStarted", info("B", slow))
      const by = state.navigations.get("B")!.id
      assert.deepStrictEqual(yield* outcomes(reserved), [{ _tag: "Superseded", by }])
      const failed = facts.find((fact) => fact._tag === "RequestFailed")
      assert.isTrue(failed?.canceled)
    }))

  for (
    const { error, name, response } of [
      { name: "a busy page stops as its response arrives", error: noParent, response: true },
      { name: "the page stops before its response", error: "NS_BINDING_ABORTED", response: false }
    ]
  ) {
    for (const first of ["reply", "request's error"] as const) {
      it.effect(`fails a goto with its command's error when ${name}, the ${first} first`, () =>
        Effect.gen(function*() {
          const { drop, event, goto, info, outcomes, request, respond } = yield* droppedLoad()
          const { reply, reserved } = yield* goto
          event("browsingContext.navigationStarted", info("A"))
          event("network.beforeRequestSent", request("A"))
          if (response) respond("A")
          if (first === "reply") yield* reply
          drop("A", error)
          if (first !== "reply") yield* reply
          failedWith(yield* outcomes(reserved), /^(?!NS_).*NS_BINDING_ABORTED/)
        }))
    }
  }

  for (
    const { error, name, response } of [
      { name: "a busy page stops as its response arrives", error: noParent, response: true },
      { name: "the page stops before its response", error: "NS_BINDING_ABORTED", response: false }
    ]
  ) {
    it.effect(`fails the page's own navigation with its request's error when ${name}`, () =>
      Effect.gen(function*() {
        const { drop, event, info, outcomes, request, respond, state } = yield* droppedLoad()
        event("browsingContext.navigationStarted", info("A"))
        const navigation = state.navigations.get("A")!.id
        event("network.beforeRequestSent", request("A"))
        if (response) respond("A")
        drop("A", error)
        failedWith(yield* outcomes(navigation), new RegExp(`^${error}$`))
      }))
  }

  it.effect("supersedes the page's own navigation whose response it drops by navigating elsewhere", () =>
    Effect.gen(function*() {
      const { drop, event, info, outcomes, request, respond, slow, state } = yield* droppedLoad()
      event("browsingContext.navigationStarted", info("A"))
      const navigation = state.navigations.get("A")!.id
      event("network.beforeRequestSent", request("A"))
      respond("A")
      drop("A", noParent)
      event("browsingContext.navigationFailed", info("A"))
      event("browsingContext.navigationStarted", info("B", slow))
      const by = state.navigations.get("B")!.id
      assert.deepStrictEqual(yield* outcomes(navigation), [{ _tag: "Superseded", by }])
    }))

  for (const first of ["reply", "request's error"] as const) {
    it.effect(`supersedes a goto Firefox drops without a parent channel under another load, the ${first} first`, () =>
      Effect.gen(function*() {
        const { drop, event, goto, info, outcomes, request, slow, state } = yield* droppedLoad()
        const { reply, reserved } = yield* goto
        event("browsingContext.navigationStarted", info("N", slow))
        const by = state.navigations.get("N")!.id
        event("network.beforeRequestSent", request("N"))
        event("network.beforeRequestSent", request("N", "slow", slow))
        if (first === "reply") yield* reply
        drop("N", noParent)
        if (first !== "reply") yield* reply
        assert.deepStrictEqual(yield* outcomes(reserved), [{ _tag: "Superseded", by }])
      }))
  }

  it.effect("fails a goto Firefox starts only after dropping its request, with nothing to replace it", () =>
    Effect.gen(function*() {
      const { drop, event, goto, info, outcomes, request, slow } = yield* droppedLoad()
      const { reply, reserved } = yield* goto
      event("browsingContext.navigationStarted", info("N", slow))
      event("network.beforeRequestSent", request("N"))
      event("network.beforeRequestSent", request("N", "slow", slow))
      yield* reply
      event("browsingContext.navigationFailed", info("N", slow))
      drop("N", noParent)
      event("browsingContext.navigationStarted", info("M"))
      failedWith(yield* outcomes(reserved), /NS_BINDING_ABORTED/)
    }))

  it.effect("fails a rejected goto with no competing load after draining only the events observed at its reply", () =>
    Effect.gen(function*() {
      const url = "http://example.test/arrived"
      const method = "browsingContext.navigate"
      const error = new Protocol.ProtocolError({
        reason: new Protocol.Rejected({
          method,
          reason: "Unrecognized",
          code: "unknown error",
          description: "Error: NS_ERROR_MALFORMED_URI"
        })
      })
      const { root, sent } = session({}, { [method]: () => error })
      let drains = 0
      const { facts, page, state } = yield* withPage({}, {}, {
        ...root,
        drainObserved: Effect.sync(() => {
          drains++
        })
      })
      const navigation = yield* Navigation.navigate(state, page.id, url, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      yield* state.buffer.flush
      assert.deepStrictEqual(sent, [method])
      assert.strictEqual(page.failedNavigation?.id, navigation)
      assert.deepStrictEqual(facts.filter((fact) => fact._tag === "NavigationEnded"), [{
        _tag: "NavigationEnded",
        navigation,
        outcome: { _tag: "Failed", error: error.message, errorDocument: Option.none() },
        evidence: "bidi:browsingContext.navigate"
      }])
      assert.strictEqual(drains, 1)
    }))

  it.effect("fails a goto at once when its command fails during another load with no request of its own", () =>
    Effect.gen(function*() {
      const { ends, event, info, reply, request, sent, slow } = yield* overtakenGoto("Error: NS_BINDING_ABORTED")
      event("browsingContext.navigationStarted", info("N", at(903), slow))
      event("network.beforeRequestSent", request("N", "slow", at(906), slow))
      yield* reply
      const ended = yield* ends
      assert.deepStrictEqual(ended.map((fact) => fact.outcome._tag), ["Failed"])
      const outcome = ended[0]!.outcome
      if (outcome._tag === "Failed") assert.include(outcome.error, "NS_BINDING_ABORTED")
      assert.isFalse(sent.includes("script.evaluate"))
    }))

  // The orders of three traces of Firefox 158
  it.effect("commits an overtaken goto whose own start brings the other load's request under its identity", () =>
    Effect.gen(function*() {
      const t = yield* overtakenGoto("Error: NS_BINDING_ABORTED")
      const { event, info, page, request, response, slow, state, url } = t
      const reserved = page.expected.list.at(-1)!.id
      event("browsingContext.navigationStarted", info("N", at(199), slow))
      const first = state.navigations.get("N")!.id
      event("network.beforeRequestSent", request("N", "goto", at(200), url))
      yield* t.reply
      event("browsingContext.navigationFailed", info("N", at(201), slow))
      event("browsingContext.navigationStarted", info("M", at(201), url))
      event("network.beforeRequestSent", request("M", "slow", at(201), slow))
      event("network.fetchError", { ...request("M", "slow", at(202), slow), errorText: "NS_BINDING_ABORTED" })
      event("network.responseStarted", { ...request("N", "goto", at(202), url), response })
      event("network.responseCompleted", { ...request("N", "goto", at(204), url), response })
      event("browsingContext.navigationCommitted", info("M", at(208), url))
      event("browsingContext.domContentLoaded", info("M", at(206), url))
      event("browsingContext.load", info("M", at(206), url))
      assert.deepStrictEqual((yield* t.ends).map((fact) => fact.outcome), [{
        _tag: "Committed",
        document: page.document!.id,
        response: Option.some(state.requests.get("goto")!.hop)
      }])
      assert.deepStrictEqual(t.outcomes(first), [{ _tag: "Superseded", by: reserved }])
      assert.deepInclude(t.navigationOf("slow"), { navigation: Option.some(first) })
      assert.deepInclude(t.navigationOf("goto"), { navigation: Option.some(reserved) })
    }))

  it.effect("returns the response of a goto whose request Firefox sends under the other load's restart", () =>
    Effect.gen(function*() {
      const t = yield* overtakenGoto()
      const { event, info, page, request, response, slow, state, url } = t
      event("browsingContext.navigationStarted", info("N", at(873), slow))
      event("browsingContext.navigationFailed", info("N", at(874), slow))
      event("browsingContext.navigationStarted", info("R", at(874), slow))
      event("network.beforeRequestSent", request("R", "slow", at(875), slow))
      event("network.beforeRequestSent", request("R", "goto", at(875), url))
      event("browsingContext.navigationFailed", info("R", at(877), slow))
      event("browsingContext.navigationStarted", info("M", at(877), url))
      yield* t.reply
      event("network.responseStarted", { ...request("R", "goto", at(877), url), response })
      event("network.fetchError", { ...request("R", "slow", at(878), slow), errorText: "NS_BINDING_ABORTED" })
      event("network.responseCompleted", { ...request("R", "goto", at(879), url), response })
      event("browsingContext.navigationCommitted", info("M", at(882), url))
      event("browsingContext.domContentLoaded", info("M", at(880), url))
      event("browsingContext.load", info("M", at(881), url))
      assert.deepStrictEqual((yield* t.ends).map((fact) => fact.outcome), [{
        _tag: "Committed",
        document: page.document!.id,
        response: Option.some(state.requests.get("goto")!.hop)
      }])
    }))

  it.effect("fails an overtaken goto with its request's error, its error page attributed", () =>
    Effect.gen(function*() {
      const t = yield* overtakenGoto("Error: NS_BINDING_ABORTED")
      const { event, info, page, request, slow, state, url } = t
      const reserved = page.expected.list.at(-1)!.id
      const error = `about:neterror?e=connectionFailure&u=${encodeURIComponent(url)}&c=UTF-8`
      event("browsingContext.navigationStarted", info("N", at(68), slow))
      const first = state.navigations.get("N")!.id
      event("network.beforeRequestSent", request("N", "goto", at(69), url))
      yield* t.reply
      event("browsingContext.navigationFailed", info("N", at(70), slow))
      event("browsingContext.navigationStarted", info("M", at(70), url))
      event("network.beforeRequestSent", request("M", "slow", at(70), slow))
      event("network.fetchError", { ...request("M", "slow", at(70), slow), errorText: "NS_BINDING_ABORTED" })
      event("network.fetchError", { ...request("N", "goto", at(70), url), errorText: "NS_ERROR_CONNECTION_REFUSED" })
      event("browsingContext.navigationCommitted", info("M", at(75), error))
      assert.deepStrictEqual((yield* t.ends).map((fact) => fact.outcome), [{
        _tag: "Failed",
        error: "NS_ERROR_CONNECTION_REFUSED",
        errorDocument: Option.none()
      }])
      assert.deepInclude(
        t.facts.filter((fact) => fact._tag === "DocumentCommitted").find((fact) => fact.document === page.document!.id),
        { createdBy: { _tag: "ErrorPage", navigation: reserved } }
      )
      assert.deepStrictEqual(t.outcomes(first), [{ _tag: "Superseded", by: reserved }])
    }))

  const openGoto = Effect.fnUntraced(function*(method?: "browsingContext.reload") {
    const t = yield* overtakenGoto("Error: NS_BINDING_ABORTED", method)
    t.event("browsingContext.navigationStarted", t.info("N", at(903), t.slow))
    t.event("network.beforeRequestSent", t.request("N", "goto", at(904), t.url))
    yield* t.reply
    return t
  })

  it.effect("keeps a held goto open when the page starts a navigation Firefox can't load", () =>
    Effect.gen(function*() {
      const t = yield* openGoto()
      assert.isEmpty(yield* t.ends)
      t.event("browsingContext.navigationStarted", t.info("app", at(906), "tel:123"))
      assert.deepStrictEqual((yield* t.ends).map((fact) => fact.outcome), [])
      t.event("browsingContext.navigationFailed", t.info("N", at(908), t.slow))
      const [ended] = yield* t.ends
      assert(ended?.outcome._tag === "Failed")
      assert.include(ended.outcome.error, "NS_BINDING_ABORTED")
    }))

  it.effect("fails an overtaken goto once the page answers that nothing replaced the other load", () =>
    Effect.gen(function*() {
      const t = yield* openGoto()
      assert.isEmpty(yield* t.ends)
      t.event("browsingContext.navigationFailed", t.info("N", at(908), t.slow))
      const ended = yield* t.ends
      assert.deepStrictEqual(ended.map((fact) => fact.outcome._tag), ["Failed"])
      const outcome = ended[0]!.outcome
      if (outcome._tag === "Failed") assert.include(outcome.error, "NS_BINDING_ABORTED")
      assert.strictEqual(t.sent.filter((method) => method === "script.evaluate").length, 1)
    }))

  it.effect("fails an overtaken goto that has started as its request fails, with no error page to wait for", () =>
    Effect.gen(function*() {
      const t = yield* openGoto()
      t.event("browsingContext.navigationFailed", t.info("N", at(908), t.slow))
      t.event("browsingContext.navigationStarted", t.info("M", at(908), t.url))
      t.event("network.fetchError", { ...t.request("N", "goto", at(910), t.url), errorText: "NS_ERROR_ABORT" })
      assert.deepStrictEqual((yield* t.ends).map((fact) => fact.outcome), [{
        _tag: "Failed",
        error: "NS_ERROR_ABORT",
        errorDocument: Option.none()
      }])
    }))

  it.effect("forgets the request of an overtaken goto interrupted before its reply", () =>
    Effect.gen(function*() {
      const t = yield* overtakenGoto("Error: NS_BINDING_ABORTED")
      t.event("browsingContext.navigationStarted", t.info("N", at(903), t.slow))
      t.event("network.beforeRequestSent", t.request("N", "goto", at(904), t.url))
      yield* t.interrupt
      yield* t.state.buffer.flush
      assert.strictEqual(t.page.heldCommands.size, 0)
    }))

  for (const status of [204, 205] as const) {
    it.effect(`ends an overtaken goto answered ${status} before its start as no content`, () =>
      Effect.gen(function*() {
        const t = yield* openGoto()
        t.event("network.responseStarted", {
          ...t.request("N", "goto", at(906), t.url),
          response: { ...t.response, status }
        })
        t.event("network.fetchError", { ...t.request("N", "goto", at(907), t.url), errorText: "NS_BINDING_ABORTED" })
        assert.deepStrictEqual((yield* t.ends).map((fact) => fact.outcome), [{
          _tag: "NoContent",
          status,
          response: Option.some(t.state.requests.get("goto")!.hop)
        }])
      }))
  }

  it.effect("names the navigation that replaced the first load when Firefox drops an overtaken goto", () =>
    Effect.gen(function*() {
      const t = yield* openGoto()
      const first = t.state.navigations.get("N")!.id
      const next = "http://example.test/next"
      t.event("browsingContext.navigationFailed", t.info("N", at(908), t.slow))
      t.event("browsingContext.navigationStarted", t.info("R", at(908), next))
      const replacement = t.state.navigations.get("R")!.id
      t.event("network.fetchError", { ...t.request("N", "goto", at(910), t.url), errorText: "NS_BINDING_ABORTED" })
      t.event("browsingContext.navigationCommitted", t.info("R", at(935), next))
      const ended = yield* t.ends
      assert.deepStrictEqual(t.outcomes(first), [{ _tag: "Superseded", by: replacement }])
      assert.deepStrictEqual(t.outcomes(replacement).map((outcome) => outcome._tag), ["Committed"])
      assert.deepStrictEqual(ended.map((fact) => fact.outcome), [{ _tag: "Superseded", by: replacement }])
    }))

  it.effect("keeps an overtaken goto's navigation on the request a response route sees before its start", () =>
    Effect.gen(function*() {
      const t = yield* overtakenGoto("Error: NS_BINDING_ABORTED")
      const registration = t.state.ids.registration()
      t.state.intercepts.set(registration, {
        registration,
        bidi: "route" as State.InterceptEntry["bidi"],
        scope: { _tag: "Browser" },
        globs: [],
        phases: ["response"]
      })
      t.event("browsingContext.navigationStarted", t.info("N", at(903), t.slow))
      t.event("network.beforeRequestSent", t.request("N", "goto", at(904), t.url))
      yield* t.reply
      t.event("network.responseStarted", {
        ...t.request("N", "goto", at(906), t.url),
        isBlocked: true,
        intercepts: ["route"],
        response: t.response
      })
      yield* t.state.buffer.flush
      const opened = t.facts.find((fact) => fact._tag === "ObligationOpened")
      assert(opened?.subject._tag === "PausedRequest")
      const sent = t.navigationOf("goto")
      assert.deepInclude(sent, { navigation: Option.some(t.page.expected.list[0]!.id) })
      assert.deepStrictEqual(opened.subject.request.initiator, sent)
    }))

  it.effect("ends an overtaken goto whose 204 and fetch error precede its start and command reply", () =>
    Effect.gen(function*() {
      const t = yield* overtakenGoto()
      t.event("browsingContext.navigationStarted", t.info("N", at(903), t.slow))
      t.event("network.beforeRequestSent", t.request("N", "goto", at(904), t.url))
      t.event("network.responseStarted", {
        ...t.request("N", "goto", at(905), t.url),
        response: { ...t.response, status: 204 }
      })
      t.event("network.fetchError", { ...t.request("N", "goto", at(906), t.url), errorText: "NS_BINDING_ABORTED" })
      t.event("browsingContext.navigationFailed", t.info("N", at(908), t.slow))
      t.event("browsingContext.navigationStarted", t.info("M", at(908), t.url))
      yield* t.reply
      assert.deepStrictEqual((yield* t.ends).map((fact) => fact.outcome), [{
        _tag: "NoContent",
        status: 204,
        response: Option.some(t.state.requests.get("goto")!.hop)
      }])
    }))

  // The goto's request aborted before Firefox has answered the command
  const abortedBeforeReply = Effect.fnUntraced(function*(answer?: Deferred.Deferred<void>) {
    const t = yield* overtakenGoto("Error: NS_BINDING_ABORTED", undefined, answer)
    t.event("browsingContext.navigationStarted", t.info("N", at(903), t.slow))
    t.event("network.beforeRequestSent", t.request("N", "goto", at(904), t.url))
    t.event("network.fetchError", { ...t.request("N", "goto", at(906), t.url), errorText: "NS_BINDING_ABORTED" })
    t.event("browsingContext.navigationFailed", t.info("N", at(908), t.slow))
    return t
  })

  it.effect("keeps an overtaken goto's abort on the navigation that starts after it", () =>
    Effect.gen(function*() {
      const answer = yield* Deferred.make<void>()
      const t = yield* abortedBeforeReply(answer)
      const reserved = t.page.expected.list[0]!.id
      t.event("browsingContext.navigationStarted", t.info("M", at(908), t.url))
      yield* t.reply
      // With its request aborted, a later start at the same URL is another navigation, not this one restarted. The
      // page's answer, held until it has started, would otherwise end a goto nothing has replaced
      t.event("browsingContext.navigationStarted", t.info("R", at(920), t.url))
      const later = t.state.navigations.get("R")!.id
      assert.notStrictEqual(later, reserved)
      yield* Deferred.succeed(answer, undefined)
      for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow
      assert.deepStrictEqual((yield* t.ends).map((fact) => fact.outcome), [{ _tag: "Superseded", by: later }])
    }))

  it.effect("fails an overtaken goto whose request is aborted before the other load fails with nothing started", () =>
    Effect.gen(function*() {
      const t = yield* abortedBeforeReply()
      yield* t.reply
      const ended = yield* t.ends
      assert.deepStrictEqual(ended.map((fact) => fact.outcome._tag), ["Failed"])
      const outcome = ended[0]!.outcome
      if (outcome._tag === "Failed") assert.include(outcome.error, "NS_BINDING_ABORTED")
    }))

  it.effect("supersedes an overtaken goto for the load that interrupted the first, which is still open", () =>
    Effect.gen(function*() {
      const t = yield* openGoto()
      const next = "http://example.test/next"
      t.event("network.beforeRequestSent", t.request("N", "slow", at(906), t.slow))
      t.event("browsingContext.navigationFailed", t.info("N", at(908), t.slow))
      t.event("browsingContext.navigationStarted", t.info("R", at(908), next))
      const replacement = t.state.navigations.get("R")!.id
      assert.isFalse(t.state.navigations.get("N")!.ended)
      t.event("network.fetchError", { ...t.request("N", "goto", at(910), t.url), errorText: "NS_BINDING_ABORTED" })
      assert.deepStrictEqual((yield* t.ends).map((fact) => fact.outcome), [{ _tag: "Superseded", by: replacement }])
    }))

  it.effect("supersedes an overtaken goto for a later goto to its URL", () =>
    Effect.gen(function*() {
      const t = yield* openGoto()
      const second = yield* t.goto
      assert.deepStrictEqual((yield* t.ends).map((fact) => fact.outcome), [{ _tag: "Superseded", by: second }])
      t.event("browsingContext.navigationStarted", t.info("S", at(920), t.url))
      t.event("browsingContext.navigationCommitted", t.info("S", at(930), t.url))
      yield* t.state.buffer.flush
      assert.deepStrictEqual(t.outcomes(second).map((outcome) => outcome._tag), ["Committed"])
    }))

  it.effect("forgets an overtaken goto as its page closes", () =>
    Effect.gen(function*() {
      const t = yield* openGoto()
      t.event("browsingContext.contextDestroyed", {
        context: "C1",
        url: t.url,
        children: null,
        clientWindow: "W1",
        originalOpener: null,
        userContext: "default",
        parent: null
      })
      yield* t.ends
      assert.isTrue(t.page.removed)
      assert.strictEqual(t.page.heldCommands.size, 0)
      assert.isTrue(t.facts.some((fact) => fact._tag === "NavigableRemoved"))
    }))

  const overtakenReload = Effect.fnUntraced(function*(
    entered: Deferred.Deferred<void>,
    release: Deferred.Deferred<void>
  ) {
    const url = "http://example.test/arrived"
    const { facts, page, state } = yield* withPage({
      "browsingContext.reload": Effect.andThen(
        Deferred.succeed(entered, undefined),
        Effect.as(Deferred.await(release), { navigation: "M", url })
      )
    })
    const handlers = Evaluation.register(
      Contexts.register(Network.register(Navigation.register(Kit.handlers<State.Event>())))
    )
    const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
    const info = (navigation: string, millis: number) => ({
      context: "C1",
      navigation,
      url,
      timestamp: 1798661068000 + millis
    })
    const request = (navigation: string, millis: number) => ({
      ...info(navigation, millis),
      redirectCount: 0,
      isBlocked: false,
      request: { request: navigation, url, method: "GET", headers: [], destination: "document", bodySize: 0 }
    })
    const response = { url, status: 200, statusText: "OK", protocol: "HTTP/1.1", headers: [], fromCache: false }
    event("browsingContext.navigationCommitted", info("D", 0))
    const ends = (navigation: string) =>
      Effect.map(
        state.buffer.flush,
        () => facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) => fact.navigation === navigation)
      )
    return { ends, event, info, page, request, response, state, url }
  })

  // Firefox 158: a command sent while a load is in flight interrupts it, and Firefox can commit that load's document
  // under the new command's identity before the command's own navigation starts. It then commits its own document
  // under the same identity.
  const interrupting = Effect.fnUntraced(function*(options: {
    readonly method: "browsingContext.navigate" | "browsingContext.reload"
    /** What the interrupted load was loading; the last command loads `url` */
    readonly interrupted: string
    /** What Firefox commits of the interrupted load, under the last command's identity */
    readonly stale: string
    readonly fetchError?: string
    /** Who started the interrupted load: a command, or the page */
    readonly loadOf?: "command" | "page"
    /** Another command is interrupted before its navigation starts, and the last one is sent after it */
    readonly again?: boolean
    /** The last command's start is stamped before the commit preceding it, so it is dropped as too old */
    readonly lateStamp?: boolean
    /**
     * Firefox drops the last command's load for the old document: before starting it, or once its request is out. Or
     * it commits that document and then starts the reload under a third identity, which is no drop.
     */
    readonly drops?: "unstarted" | "aborted" | "restarted"
    /** The page's document as the reload is sent, when the interrupted load was loading another */
    readonly from?: string
    /**
     * The interrupted load commits, under the reload's identity or its own, and Firefox then reloads its document
     * under a third identity
     */
    readonly reloads?: "M" | "N"
    /** Where the last command resumes: before the old commit is read, before its own start, or after its load */
    readonly reply: "first" | "between" | "last"
  }) {
    const url = "http://example.test/arrived"
    const loadOf = options.loadOf ?? "command"
    const last = options.again === true ? 2 : 1
    const entered = [yield* Deferred.make<void>(), yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const
    const release = yield* Deferred.make<void>()
    // The page's own load takes no command
    let commands = loadOf === "page" ? 1 : 0
    const { facts, page, state } = yield* withPage({
      "script.evaluate": { type: "success", realm: "R2", result: { type: "number", value: 0 } },
      [options.method]: Effect.suspend(() => {
        const call = commands++
        return Effect.andThen(
          Deferred.succeed(entered[call]!, undefined),
          // An earlier command's caller gives up on it, as the interrupted reload's does
          call < last ? Effect.never : Effect.as(Deferred.await(release), { navigation: "M", url })
        )
      })
    })
    const handlers = Evaluation.register(
      Contexts.register(Network.register(Navigation.register(Kit.handlers<State.Event>())))
    )
    const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
    const info = (navigation: string, millis: number, eventUrl: string) => ({
      context: "C1",
      navigation,
      url: eventUrl,
      timestamp: 1798661068000 + millis
    })
    const request = (navigation: string, id: string, millis: number, eventUrl: string) => ({
      ...info(navigation, millis, eventUrl),
      redirectCount: 0,
      isBlocked: false,
      request: { request: id, url: eventUrl, method: "GET", headers: [], destination: "document", bodySize: 0 }
    })
    const response = { url, status: 200, statusText: "OK", protocol: "HTTP/1.1", headers: [], fromCache: false }
    let realm = "R1"
    const replaceRealm = (next: string) => {
      event("script.realmDestroyed", { realm })
      event("script.realmCreated", { type: "window", context: "C1", realm: next, origin: "http://example.test" })
      realm = next
    }
    const run = () =>
      Effect.forkChild(
        options.method === "browsingContext.reload"
          ? Navigation.reload(state, page.id, { ignoreCache: false })
          : Navigation.navigate(state, page.id, commands === 0 ? options.interrupted : url, {
            referrer: Option.none(),
            referrerPolicy: Option.none()
          })
      )
    // A reload is of the document the page has
    event("browsingContext.navigationCommitted", info("D", 0, options.from ?? options.interrupted))

    const first = loadOf === "command" ? yield* run() : undefined
    if (first !== undefined) yield* Deferred.await(entered[0])
    event("browsingContext.navigationStarted", info("N", 472, options.interrupted))
    event("network.beforeRequestSent", request("N", "first", 473, options.interrupted))
    const interrupted = state.navigations.get("N")!.id
    if (first !== undefined) yield* Fiber.interrupt(first)

    let command = yield* run()
    yield* Deferred.await(entered[1])
    if (options.fetchError === undefined) {
      const answered = { ...response, url: options.interrupted }
      event("network.responseStarted", {
        ...request("N", "first", 520, options.interrupted),
        response: answered
      })
      event("network.responseCompleted", {
        ...request("N", "first", 521, options.interrupted),
        response: answered
      })
    } else {
      event("network.fetchError", { ...request("N", "first", 521, options.interrupted), errorText: options.fetchError })
    }
    event("browsingContext.navigationFailed", info("N", 525, options.interrupted))
    if (options.again === true) {
      yield* Fiber.interrupt(command)
      command = yield* run()
      yield* Deferred.await(entered[2])
    }
    const reserved = page.expected.list.at(-1)!.id
    const reply = Effect.gen(function*() {
      yield* Deferred.succeed(release, undefined)
      assert.strictEqual(yield* Fiber.join(command), reserved)
    })
    replaceRealm("R2")
    const outcomes = (navigation: string) =>
      facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) => fact.navigation === navigation)
        .map((fact) => fact.outcome)
    const createdBy = (document: string) => {
      const by = facts.filter((fact) => fact._tag === "DocumentCommitted")
        .find((fact) => fact.document === document)!.createdBy
      return "navigation" in by ? by.navigation : undefined
    }
    if (options.reloads !== undefined) {
      const loaded = options.interrupted
      if (options.reply === "first") yield* reply
      event("browsingContext.navigationCommitted", info(options.reloads, 530, loaded))
      const old = page.document!.id
      event("browsingContext.domContentLoaded", info("M", 526, loaded))
      if (options.reply === "between") yield* reply
      event("browsingContext.load", info("M", 527, loaded))
      event("browsingContext.navigationStarted", info("T", 533, loaded))
      event("network.beforeRequestSent", request("T", "third", 534, loaded))
      event("network.responseStarted", { ...request("T", "third", 540, loaded), response })
      event("network.responseCompleted", { ...request("T", "third", 541, loaded), response })
      replaceRealm("R3")
      event("browsingContext.navigationCommitted", info("T", 546, loaded))
      event("browsingContext.load", info("T", 547, loaded))
      if (options.reply === "last") yield* reply
      for (let turn = 0; turn < 10; turn++) yield* state.buffer.flush
      assert.deepStrictEqual(outcomes(reserved), [{
        _tag: "Committed",
        document: page.document!.id,
        response: Option.some(state.requests.get("third")!.hop)
      }])
      assert.notStrictEqual(page.document!.id, old)
      assert.strictEqual(createdBy(old), interrupted)
      assert.strictEqual(outcomes(interrupted).length, 1)
      return
    }
    if (options.drops !== undefined) {
      if (options.drops === "aborted") {
        event("browsingContext.navigationStarted", info("M", 527, url))
        event("network.beforeRequestSent", request("M", "second", 528, url))
        event("network.fetchError", { ...request("M", "second", 529, url), errorText: "NS_BINDING_ABORTED" })
      }
      if (options.reply === "first") yield* reply
      event("browsingContext.navigationCommitted", info("M", 530, options.stale))
      const old = page.document!.id
      event("browsingContext.domContentLoaded", info("M", 526, options.stale))
      if (options.reply === "between") yield* reply
      event("browsingContext.load", info("M", 527, options.stale))
      if (options.drops === "restarted") {
        event("browsingContext.navigationStarted", info("T", 533, url))
        event("network.beforeRequestSent", request("T", "third", 534, url))
        event("network.responseStarted", { ...request("T", "third", 540, url), response })
        event("network.responseCompleted", { ...request("T", "third", 541, url), response })
        replaceRealm("R3")
        event("browsingContext.navigationCommitted", info("T", 546, url))
        event("browsingContext.load", info("T", 547, url))
      }
      if (options.reply === "last") yield* reply
      // The page answers twice before the command ends
      for (let turn = 0; turn < 10; turn++) yield* state.buffer.flush
      assert.deepStrictEqual(
        outcomes(reserved),
        [
          options.drops === "restarted"
            ? {
              _tag: "Committed",
              document: page.document!.id,
              response: Option.some(state.requests.get("third")!.hop)
            }
            : { _tag: "Superseded", by: interrupted }
        ]
      )
      assert.strictEqual(page.document!.id === old, options.drops !== "restarted")
      assert.strictEqual(createdBy(old), interrupted)
      assert.deepStrictEqual(outcomes(interrupted).map((outcome) => outcome._tag), ["Superseded"])
      return
    }
    if (options.reply === "first") yield* reply
    event("browsingContext.navigationCommitted", info("M", 530, options.stale))
    const stale = page.document!.id
    event("browsingContext.domContentLoaded", info("M", 526, options.stale))
    if (options.reply === "between") yield* reply
    event("browsingContext.navigationStarted", info("M", options.lateStamp === true ? 529 : 533, url))
    event("network.beforeRequestSent", request("M", "second", 534, url))
    event("network.responseStarted", { ...request("M", "second", 540, url), response })
    event("network.responseCompleted", { ...request("M", "second", 541, url), response })
    replaceRealm("R3")
    event("browsingContext.navigationCommitted", info("M", 546, url))
    event("browsingContext.domContentLoaded", info("M", 542, url))
    event("browsingContext.load", info("M", 544, url))
    // As in Firefox's trace: the reply is read just after the commit, but the command resumes only once everything
    // read with it, through this load, is folded
    if (options.reply === "last") yield* reply
    yield* state.buffer.flush

    assert.deepStrictEqual(outcomes(reserved), [{
      _tag: "Committed",
      document: page.document!.id,
      // A dropped start takes no request
      response: options.lateStamp === true ? Option.none() : Option.some(state.requests.get("second")!.hop)
    }])
    assert.notStrictEqual(page.document!.id, stale)
    assert.strictEqual(createdBy(stale), interrupted)
    // The interrupted load keeps its one outcome
    assert.deepStrictEqual(
      outcomes(interrupted).map((outcome) => outcome._tag),
      [options.fetchError === undefined ? "Superseded" : "Failed"]
    )
  })

  const arrived = "http://example.test/arrived"
  const slowPage = "http://example.test/slow-page"

  // Variants of the earlier load's commit, with other starts or commands interleaved. The replies identify M and N.
  const overlappingReload = Effect.fnUntraced(
    function*(scenario: "answer" | "reject" | "busy" | "changed" | "interrupt" = "answer") {
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let calls = 0
      const { facts, page, sent, state } = yield* withPage({
        "browsingContext.reload": Effect.suspend(() =>
          calls++ === 0
            ? Effect.andThen(
              Deferred.succeed(entered, undefined),
              Effect.as(Deferred.await(release), { navigation: "M", url: arrived })
            )
            : Effect.succeed({ navigation: "N", url: arrived })
        ),
        "browsingContext.navigate": { navigation: "N", url: arrived },
        "script.evaluate": scenario === "busy"
          ? Effect.never
          : scenario === "reject"
          ? Effect.fail(
            new Protocol.ProtocolError({
              reason: new Protocol.Rejected({
                method: "script.evaluate",
                reason: "Unrecognized",
                code: "unknown error",
                description: "TypeError: can't access property \"context\", realm is null"
              })
            })
          )
          : { type: "success", realm: "R2", result: { type: "number", value: 0 } }
      })
      const handlers = Evaluation.register(Contexts.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (name: string, navigation: string, timestamp: number, url = arrived) =>
        handlers.apply(`browsingContext.${name}`, { context: "C1", navigation, url, timestamp }, { state })
      const ends = (id: string) =>
        facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) => fact.navigation === id)
          .map((fact) => fact.outcome)
      const reload = Navigation.reload(state, page.id, { ignoreCache: false })
      const goto = Navigation.navigate(state, page.id, arrived, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      event("navigationCommitted", "D", 500, scenario === "changed" ? slowPage : arrived)
      event("navigationStarted", "A", 510)
      const command = yield* Effect.forkChild(reload)
      yield* Deferred.await(entered)
      const first = page.expected.list.at(-1)!.id
      event("navigationFailed", "A", 520)
      event("navigationCommitted", "M", 530)
      if (scenario === "interrupt") {
        yield* Fiber.interrupt(command)
      } else {
        yield* Deferred.succeed(release, undefined)
        assert.strictEqual(yield* Fiber.join(command), first)
      }
      const loaded = Effect.gen(function*() {
        event("load", "M", 531)
        for (let turn = 0; turn < 10; turn++) yield* state.buffer.flush
        if (scenario === "busy" || scenario === "reject") assert.include(sent, "script.evaluate")
      })
      const committed = Effect.fnUntraced(function*(id: string, navigation: string) {
        handlers.apply("script.realmDestroyed", { realm: "R1" }, { state })
        handlers.apply("script.realmCreated", {
          type: "window",
          context: "C1",
          realm: "R2",
          origin: new URL(arrived).origin
        }, { state })
        event("navigationCommitted", navigation, 546)
        yield* state.buffer.flush
        assert.deepStrictEqual(ends(id), [{ _tag: "Committed", document: page.document!.id, response: Option.none() }])
      })
      return { committed, ends, event, first, goto, loaded, reload }
    }
  )

  // Firefox 158 keeps one navigation per tab: once the reload's identity is registered, it never starts after another
  it.effect("returns the document of another identity's start at the URL the reload loads", () =>
    Effect.gen(function*() {
      const t = yield* overlappingReload("changed")
      t.event("navigationStarted", "N", 533)
      yield* t.committed(t.first, "N")
    }))

  it.effect("supersedes a registered reload with a start at another URL", () =>
    Effect.gen(function*() {
      const t = yield* overlappingReload()
      t.event("navigationStarted", "N", 533, slowPage)
      yield* t.loaded
      assert.deepStrictEqual(t.ends(t.first).map((outcome) => outcome._tag), ["Superseded"])
    }))

  it.effect("keeps a reload through a page's start received before its reply and folded after it", () =>
    Effect.gen(function*() {
      const { facts, page, state } = yield* withPage({
        "browsingContext.reload": Effect.flatMap(ProtocolClient.ReplyReceived, (received) =>
          Effect.sync(() => {
            received?.(11)
            return { navigation: "M", url: arrived }
          }))
      })
      const handlers = Evaluation.register(Contexts.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (name: string, navigation: string, timestamp: number, received: number, url = arrived) =>
        handlers.apply(`browsingContext.${name}`, { context: "C1", navigation, url, timestamp }, { state, received })
      event("navigationCommitted", "D", 500, 1)
      const id = yield* Navigation.reload(state, page.id, { ignoreCache: false })
      event("navigationStarted", "N", 510, 10, slowPage)
      event("navigationStarted", "M", 520, 12)
      handlers.apply("script.realmDestroyed", { realm: "R1" }, { state, received: 13 })
      handlers.apply("script.realmCreated", {
        type: "window",
        context: "C1",
        realm: "R2",
        origin: new URL(arrived).origin
      }, { state, received: 14 })
      event("navigationCommitted", "M", 530, 15)
      yield* state.buffer.flush
      assert.deepStrictEqual(
        facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) => fact.navigation === id)
          .map((fact) => fact.outcome),
        [{ _tag: "Committed", document: page.document!.id, response: Option.none() }]
      )
    }))

  for (const other of ["reload", "goto"] as const) {
    it.effect(`keeps a second ${other}'s named start when a reload waits at the same URL`, () =>
      Effect.gen(function*() {
        const t = yield* overlappingReload()
        const second = yield* t[other]
        t.event("navigationStarted", "N", 533)
        yield* t.committed(second, "N")
        assert.deepStrictEqual(t.ends(t.first), [{ _tag: "Superseded", by: second }])
      }))
  }

  it.effect("leaves a reload pending when the page evaluation is rejected", () =>
    Effect.gen(function*() {
      const t = yield* overlappingReload("reject")
      yield* t.loaded
      assert.deepStrictEqual(t.ends(t.first), [])
    }))

  it.effect("lets a reload finish while its page evaluation is still pending", () =>
    Effect.gen(function*() {
      const t = yield* overlappingReload("busy")
      yield* t.loaded
      t.event("navigationStarted", "M", 540)
      yield* t.committed(t.first, "M")
    }))

  it.effect("ends a later reload at its own commit with no start after the earlier load superseded the first reload", () =>
    Effect.gen(function*() {
      const t = yield* overlappingReload()
      yield* t.loaded
      assert.deepStrictEqual(t.ends(t.first).map((outcome) => outcome._tag), ["Superseded"])
      const next = yield* t.reload
      yield* t.committed(next, "N")
    }))

  it.effect("ends a later reload at its own commit with no start after the first caller is interrupted", () =>
    Effect.gen(function*() {
      const t = yield* overlappingReload("interrupt")
      const next = yield* t.reload
      yield* t.committed(next, "N")
    }))

  it.effect("ignores an old start while checking whether Firefox dropped a reload", () =>
    Effect.gen(function*() {
      const t = yield* overlappingReload()
      t.event("navigationStarted", "N", 519, slowPage)
      yield* t.loaded
      assert.deepStrictEqual(t.ends(t.first).map((outcome) => outcome._tag), ["Superseded"])
    }))

  const reloads = { method: "browsingContext.reload", interrupted: arrived, stale: arrived } as const
  const gotos = { method: "browsingContext.navigate", interrupted: slowPage, stale: slowPage } as const
  const errorPages = {
    ...gotos,
    stale: `about:neterror?e=connectionFailure&u=${encodeURIComponent(slowPage)}&c=UTF-8`,
    fetchError: "NS_ERROR_CONNECTION_REFUSED"
  } as const

  for (const reply of ["first", "between", "last"] as const) {
    const when = {
      first: "read before the commit",
      between: "read before the command's start",
      last: "read after its load"
    }[reply]

    it.effect(`commits a reload's own document when the interrupted reload's commits under its identity, the reply ${when}`, () =>
      interrupting({ ...reloads, reply }))

    it.effect(`commits a goto's own document when the interrupted load's commits under its identity, the reply ${when}`, () =>
      interrupting({ ...gotos, reply }))

    it.effect(`commits a goto's own document when the interrupted load's error page commits under its identity, the reply ${when}`, () =>
      interrupting({ ...errorPages, reply }))
  }

  // Recorded from Firefox 158: a command sent as the old document was about to commit, whose load Firefox dropped
  for (const reply of ["first", "between", "last"] as const) {
    const when = {
      first: "read before the commit",
      between: "read after the commit",
      last: "read after the load"
    }[reply]
    for (const [name, options] of [["goto", gotos], ["reload", reloads]] as const) {
      for (const loadOf of ["command", "page"] as const) {
        it.effect(`supersedes a ${name} Firefox drops before starting it, for a ${loadOf}'s load, the reply ${when}`, () =>
          interrupting({ ...options, loadOf, drops: "unstarted", reply }))

        // Firefox answers at that commit, so the command can't resume before it
        if (reply !== "first") {
          it.effect(`supersedes a ${name} Firefox drops once its request is out, for a ${loadOf}'s load, the reply ${when}`, () =>
            interrupting({ ...options, loadOf, drops: "aborted", reply }))
        }
      }
    }

    it.effect(`keeps a reload that starts under a third identity after the old load, the reply ${when}`, () =>
      interrupting({ ...reloads, drops: "restarted", reply }))

    for (const identity of ["M", "N"] as const) {
      for (const loadOf of ["command", "page"] as const) {
        it.effect(`follows a reload to the document a ${loadOf}'s load commits under ${identity === "M" ? "the reload's identity" : "its own"}, the reply ${when}`, () =>
          interrupting({
            ...reloads,
            interrupted: slowPage,
            stale: slowPage,
            from: arrived,
            reloads: identity,
            loadOf,
            reply
          }))
      }
    }
  }

  it.effect("commits a reload's own document when the page's interrupted load commits under its identity", () =>
    interrupting({ ...reloads, loadOf: "page", reply: "last" }))

  it.effect("commits a reload's own document when the load an interrupted reload replaced commits under its identity", () =>
    interrupting({ ...reloads, again: true, reply: "last" }))

  it.effect("ends a reload at its commit when its start is stamped before the old load's commit", () =>
    interrupting({ ...reloads, lateStamp: true, reply: "first" }))

  // Firefox 158 commits a page's own same-URL navigation (`location.href = location.href`) with no start, so nothing
  // says that such a load is in flight until a start follows the commit
  for (const reply of ["between", "last"] as const) {
    it.effect(`commits a reload's own document when a load never seen to start commits under its identity, the reply read ${reply === "last" ? "after its load" : "before the reload's start"}`, () =>
      Effect.gen(function*() {
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const { ends, event, info, page, request, response, state, url } = yield* overtakenReload(entered, release)
        const command = yield* Effect.forkChild(Navigation.reload(state, page.id, { ignoreCache: false }))
        yield* Deferred.await(entered)
        const reserved = page.expected.list.at(-1)!.id
        const resume = Effect.andThen(Deferred.succeed(release, undefined), Fiber.join(command))
        event("browsingContext.navigationCommitted", info("M", 530))
        const stale = page.document!.id
        if (reply === "between") yield* resume
        event("browsingContext.navigationStarted", info("M", 533))
        event("network.beforeRequestSent", request("M", 534))
        event("network.responseStarted", { ...request("M", 540), response })
        event("network.responseCompleted", { ...request("M", 541), response })
        event("script.realmDestroyed", { realm: "R1" })
        event("script.realmCreated", { type: "window", context: "C1", realm: "R2", origin: new URL(url).origin })
        event("browsingContext.navigationCommitted", info("M", 546))
        event("browsingContext.load", info("M", 544))
        if (reply === "last") yield* resume
        assert.deepStrictEqual((yield* ends(reserved)).map((fact) => fact.outcome), [{
          _tag: "Committed",
          document: page.document!.id,
          response: Option.some(state.requests.get("M")!.hop)
        }])
        assert.notStrictEqual(page.document!.id, stale)
      }))
  }

  it.effect("returns a goto's own response when the page's load fails before the goto starts, its late request labeled with the goto's", () =>
    Effect.gen(function*() {
      const { ends, event, info, navigationOf, page, request, response, slow, state, url } = yield* overtakenGoto(
        "Error: NS_BINDING_ABORTED"
      )
      event("browsingContext.navigationStarted", info("N", at(899), slow))
      const first = state.navigations.get("N")!.id
      event("browsingContext.navigationFailed", info("N", at(901), slow))
      event("browsingContext.navigationStarted", info("M", at(904), url))
      event("network.beforeRequestSent", request("M", "goto", at(905), url))
      event("network.beforeRequestSent", request("M", "slow", at(906), slow))
      event("network.fetchError", { ...request("M", "slow", at(907), slow), errorText: "NS_BINDING_ABORTED" })
      event("network.responseStarted", { ...request("M", "goto", at(910), url), response })
      event("network.responseCompleted", { ...request("M", "goto", at(912), url), response })
      event("browsingContext.navigationCommitted", info("M", at(919), url))
      event("browsingContext.domContentLoaded", info("M", at(916), url))
      event("browsingContext.load", info("M", at(919), url))
      assert.deepStrictEqual((yield* ends).map((fact) => fact.outcome), [{
        _tag: "Committed",
        document: page.document!.id,
        response: Option.some(state.requests.get("goto")!.hop)
      }])
      assert.deepInclude(navigationOf("slow"), { navigation: Option.some(first) })
    }))

  it.effect("commits an overtaken reload", () =>
    Effect.gen(function*() {
      const t = yield* openGoto("browsingContext.reload")
      t.event("browsingContext.navigationFailed", t.info("N", at(908), t.slow))
      t.event("browsingContext.navigationStarted", t.info("M", at(908), t.url))
      t.event("network.responseStarted", { ...t.request("N", "goto", at(912), t.url), response: t.response })
      t.event("browsingContext.navigationCommitted", t.info("M", at(935), t.url))
      assert.deepStrictEqual((yield* t.ends).map((fact) => fact.outcome), [{
        _tag: "Committed",
        document: t.page.document!.id,
        response: Option.some(t.state.requests.get("goto")!.hop)
      }])
    }))

  it.effect("supersedes a goto Firefox fails and drops for the load that started after it", () =>
    Effect.gen(function*() {
      const { ends, event, info, reply, request, slow, state, url } = yield* overtakenGoto()
      event("browsingContext.navigationStarted", info("A", 1796508684777, url))
      event("network.beforeRequestSent", request("A", "goto", 1796508684777, url))
      event("browsingContext.navigationFailed", info("A", 1796508684781, url))
      event("browsingContext.navigationStarted", info("N", 1796508684781, slow))
      const first = state.navigations.get("N")!.id
      yield* reply
      event("network.fetchError", { ...request("A", "goto", 1796508684785, url), errorText: "NS_BINDING_ABORTED" })
      event("network.beforeRequestSent", request("N", "slow", 1796508684786, slow))
      const ended = yield* ends
      assert.deepStrictEqual(ended.map((fact) => fact.outcome), [{ _tag: "Superseded", by: first }])
    }))

  it.effect("fails a goto Firefox fails with no start after it, once the page has answered", () =>
    Effect.gen(function*() {
      const { ends, event, info, reply, request, url } = yield* overtakenGoto()
      event("browsingContext.navigationStarted", info("A", 100, url))
      event("network.beforeRequestSent", request("A", "goto", 100, url))
      event("browsingContext.navigationFailed", info("A", 110, url))
      yield* reply
      let ended = yield* ends
      while (ended.length === 0) {
        yield* Effect.yieldNow
        ended = yield* ends
      }
      assert.deepStrictEqual(ended.map((fact) => fact.outcome), [
        { _tag: "Failed", error: "navigation failed", errorDocument: Option.none() }
      ])
    }))

  for (
    const { how, method } of [
      { how: "commits", method: "browsingContext.navigationCommitted" },
      { how: "fails for its own cause", method: "network.fetchError" }
    ] as const
  ) {
    it.effect(`supersedes a held goto when the load that started after it ${how}`, () =>
      Effect.gen(function*() {
        const { ends, event, info, reply, request, slow, state, url } = yield* overtakenGoto()
        event("browsingContext.navigationStarted", info("A", 100, url))
        event("network.beforeRequestSent", request("A", "goto", 100, url))
        event("browsingContext.navigationFailed", info("A", 110, url))
        event("browsingContext.navigationStarted", info("N", 110, slow))
        const first = state.navigations.get("N")!.id
        event("network.beforeRequestSent", request("N", "slow", 111, slow))
        yield* reply
        assert.isEmpty(yield* ends)
        event(
          method,
          method === "network.fetchError"
            ? { ...request("N", "slow", 112, slow), errorText: "NS_ERROR_CONNECTION_REFUSED" }
            : info("N", 112, slow)
        )
        // A failed request's navigation ends at its command's reply or here, with none
        const ended = yield* ends
        assert.deepStrictEqual(ended.map((fact) => fact.outcome), [{ _tag: "Superseded", by: first }])
      }))
  }

  it.effect("keeps each request of a goto Firefox drops before sending it, whichever identity labels it", () =>
    Effect.gen(function*() {
      const { ends, event, facts, info, page, reply, request, response, slow, state, url } = yield* overtakenGoto()
      event("browsingContext.navigationStarted", info("A", 100, url))
      yield* reply
      event("browsingContext.navigationFailed", info("A", 101, url))
      event("browsingContext.navigationStarted", info("N", 101, slow))
      const first = state.navigations.get("N")!.id
      event("network.beforeRequestSent", request("N", "slow", 102, slow))
      event("network.beforeRequestSent", request("N", "goto", 102, url))
      event("network.fetchError", { ...request("N", "goto", 103, url), errorText: "NS_BINDING_ABORTED" })
      event("network.responseStarted", {
        ...request("N", "slow", 104, slow),
        response: { ...response, url: slow }
      })
      event("browsingContext.navigationCommitted", info("N", 105, slow))
      const ended = yield* ends
      assert.deepStrictEqual(ended.map((fact) => fact.outcome), [{ _tag: "Superseded", by: first }])
      const committed = facts.find((fact) => fact._tag === "NavigationEnded" && fact.navigation === first)
      assert(committed?._tag === "NavigationEnded" && committed.outcome._tag === "Committed")
      assert.deepStrictEqual(committed.outcome.response, Option.some(state.requests.get("slow")!.hop))
      assert.strictEqual(page.document!.url, slow)
    }))

  // Firefox 158 on Linux, location.href = "/slow-page" followed by a timer setting it to "/arrived" 5 ms later.
  // The slow request's abort arrives before the pair of navigation events stamped in the same millisecond.
  it.effect("supersedes a page navigation whose request Firefox aborted before navigationFailed", () =>
    Effect.gen(function*() {
      const { facts, state } = yield* withPage()
      const handlers = Contexts.register(Network.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const first = { context: "C1", navigation: "A", url: "http://example.test/slow-page" }
      const second = { context: "C1", navigation: "N", url: "http://example.test/arrived" }
      const request = (url: string) => ({
        redirectCount: 0,
        isBlocked: false,
        request: { request: url, url, method: "GET", headers: [], destination: "document", bodySize: 0 }
      })
      event("browsingContext.navigationStarted", { ...first, timestamp: 1798222293327 })
      const a = state.navigations.get("A")!.id
      event("network.beforeRequestSent", { ...first, ...request(first.url), timestamp: 1798222293329 })
      event("network.fetchError", {
        ...first,
        ...request(first.url),
        timestamp: 1798222293333,
        errorText: "NS_BINDING_ABORTED"
      })
      event("browsingContext.navigationFailed", { ...first, timestamp: 1798222293334 })
      event("browsingContext.navigationStarted", { ...second, timestamp: 1798222293334 })
      const n = state.navigations.get("N")!.id
      event("network.beforeRequestSent", { ...second, ...request(second.url), timestamp: 1798222293335 })
      event("browsingContext.navigationCommitted", { ...second, timestamp: 1798222293340 })
      yield* state.buffer.flush
      assert.deepStrictEqual(
        facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) => fact.navigation === a)
          .map((fact) => fact.outcome),
        [{ _tag: "Superseded", by: n }]
      )
    }))

  it.effect("commits a goto Firefox interrupts and restarts twice with one document request", () =>
    Effect.gen(function*() {
      const { ends, event, info, page, reply, request, response, slow, state, url } = yield* overtakenGoto()
      event("browsingContext.navigationStarted", info("A", 100, url))
      event("network.beforeRequestSent", request("A", "goto", 100, url))
      event("browsingContext.navigationFailed", info("A", 101, url))
      event("browsingContext.navigationStarted", info("N", 101, slow))
      yield* reply
      event("browsingContext.navigationFailed", info("N", 102, slow))
      event("browsingContext.navigationStarted", info("M", 102, url))
      event("browsingContext.navigationFailed", info("M", 103, url))
      event("browsingContext.navigationStarted", info("P", 103, slow))
      event("browsingContext.navigationFailed", info("P", 104, slow))
      event("browsingContext.navigationStarted", info("Q", 104, url))
      event("network.responseStarted", { ...request("A", "goto", 105, url), response })
      event("browsingContext.navigationCommitted", info("Q", 106, url))
      assert.deepStrictEqual((yield* ends).map((fact) => fact.outcome), [{
        _tag: "Committed",
        document: page.document!.id,
        response: Option.some(state.requests.get("goto")!.hop)
      }])
    }))

  for (const order of ["before", "after"] as const) {
    it.effect(`identifies who superseded whom when a third navigation to the goto URL sends its request ${order} its start`, () =>
      Effect.gen(function*() {
        const { ends, event, facts, info, reply, request, slow, state, url } = yield* overtakenGoto()
        event("browsingContext.navigationStarted", info("A", 100, url))
        event("network.beforeRequestSent", request("A", "goto", 100, url))
        event("browsingContext.navigationFailed", info("A", 101, url))
        event("browsingContext.navigationStarted", info("N", 101, slow))
        const n = state.navigations.get("N")!.id
        yield* reply
        event("network.beforeRequestSent", request("N", "slow", 102, slow))
        event("browsingContext.navigationFailed", info("N", 103, slow))
        if (order === "before") event("network.beforeRequestSent", request("M", "third", 103, url))
        event("browsingContext.navigationStarted", info("M", 103, url))
        if (order === "after") event("network.beforeRequestSent", request("M", "third", 104, url))
        const m = state.navigations.get("M")!.id
        event("browsingContext.navigationCommitted", info("M", 105, url))
        assert.deepStrictEqual((yield* ends).map((fact) => fact.outcome), [{ _tag: "Superseded", by: n }])
        assert.deepStrictEqual(
          facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) => fact.navigation === n)
            .map((fact) => fact.outcome),
          [{ _tag: "Superseded", by: m }]
        )
      }))
  }

  it.effect("keeps the replacement provisional when the middle request aborts before the third request", () =>
    Effect.gen(function*() {
      const { ends, event, facts, info, reply, request, slow, state, url } = yield* overtakenGoto()
      event("browsingContext.navigationStarted", info("A", 100, url))
      event("network.beforeRequestSent", request("A", "goto", 100, url))
      event("browsingContext.navigationFailed", info("A", 101, url))
      event("browsingContext.navigationStarted", info("N", 101, slow))
      const n = state.navigations.get("N")!.id
      yield* reply
      event("network.beforeRequestSent", request("N", "slow", 102, slow))
      event("browsingContext.navigationFailed", info("N", 103, slow))
      event("browsingContext.navigationStarted", info("M", 103, url))
      // The abort says N lost, but only M's own request distinguishes M from a restart of A.
      event("network.fetchError", { ...request("N", "slow", 104, slow), errorText: "NS_BINDING_ABORTED" })
      event("network.beforeRequestSent", request("M", "third", 105, url))
      const m = state.navigations.get("M")!.id
      event("browsingContext.navigationCommitted", info("M", 106, url))
      assert.deepStrictEqual((yield* ends).map((fact) => fact.outcome), [{ _tag: "Superseded", by: n }])
      assert.deepStrictEqual(
        facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) => fact.navigation === n)
          .map((fact) => fact.outcome),
        [{ _tag: "Superseded", by: m }]
      )
    }))

  it.effect("keeps a same-URL start until its own request arrives after the evaluation reply", () =>
    Effect.gen(function*() {
      const { ends, event, facts, info, reply, request, url } = yield* overtakenGoto()
      event("browsingContext.navigationStarted", info("A", 100, url))
      event("network.beforeRequestSent", request("A", "goto", 100, url))
      event("browsingContext.navigationFailed", info("A", 101, url))
      event("browsingContext.navigationStarted", info("N", 101, url))
      yield* reply
      yield* Effect.yieldNow
      event("network.beforeRequestSent", request("N", "second", 102, url))
      event("browsingContext.navigationCommitted", info("N", 103, url))
      const ended = yield* ends
      const committed = facts.filter((fact) => fact._tag === "NavigationEnded").find((fact) =>
        fact.outcome._tag === "Committed"
      )
      assert.isDefined(committed)
      assert.deepStrictEqual(ended.map((fact) => fact.outcome), [{ _tag: "Superseded", by: committed.navigation }])
    }))

  it.effect("supersedes a page's own navigation that Firefox fails for another of its own", () =>
    Effect.gen(function*() {
      const first = "http://example.test/first"
      const second = "http://example.test/second"
      const { facts, state } = yield* withPage()
      const handlers = Contexts.register(Network.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const info = (navigation: string, timestamp: number, url: string) => ({
        context: "C1",
        navigation,
        url,
        timestamp
      })
      event("browsingContext.navigationStarted", info("A", 100, first))
      event("network.beforeRequestSent", {
        ...info("A", 100, first),
        redirectCount: 0,
        isBlocked: false,
        request: { request: "r", url: first, method: "GET", headers: [], destination: "document", bodySize: 0 }
      })
      const a = state.navigations.get("A")!.id
      event("browsingContext.navigationFailed", info("A", 101, first))
      event("browsingContext.navigationStarted", info("N", 101, second))
      const n = state.navigations.get("N")!.id
      event("browsingContext.navigationCommitted", info("N", 110, second))
      yield* state.buffer.flush
      assert.deepStrictEqual(
        facts.filter((fact) => fact._tag === "NavigationEnded").map((fact) => [fact.navigation, fact.outcome._tag]),
        [[n, "Committed"], [a, "Superseded"]]
      )
    }))

  // Firefox 158 over BiDi: a goto overlapping the certificate error page the previous goto is still loading. Firefox
  // fails the interrupted navigation, commits its error page under the new navigation's identity, replies with it, then commits the new document
  // under the same identity.
  it.effect("keeps a navigation pending past an error page committed under its identity for another URL", () =>
    Effect.gen(function*() {
      const prior = "http://proxy.test/socket"
      const failing = "https://proxy.test/"
      const url = "http://127.0.0.1/socks5-loopback"
      const certificateError = "about:certerror?e=nssBadCert&u=https%3A//proxy.test/&c=UTF-8&d=%20&a="
      const entered = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const
      const release = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const
      let calls = 0
      const { facts, page, state } = yield* withPage({
        "browsingContext.navigate": Effect.suspend(() => {
          const call = calls++
          return Effect.gen(function*() {
            yield* Deferred.succeed(entered[call]!, undefined)
            yield* Deferred.await(release[call]!)
            return call === 0 ? { navigation: "F", url: failing } : { navigation: "E", url: certificateError }
          })
        })
      })
      const handlers = Contexts.register(Network.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const info = (navigation: string, timestamp: number, eventUrl = url) => ({
        context: "C1",
        navigation,
        url: eventUrl,
        timestamp
      })
      const request = (navigation: string, id: string, timestamp: number, eventUrl = url) => ({
        ...info(navigation, timestamp, eventUrl),
        redirectCount: 0,
        isBlocked: false,
        request: { request: id, url: eventUrl, method: "GET", headers: [], destination: "document", bodySize: 0 }
      })
      event("browsingContext.navigationStarted", info("prior", 100, prior))
      event("browsingContext.navigationCommitted", info("prior", 110, prior))
      const options = { referrer: Option.none(), referrerPolicy: Option.none() }
      const first = yield* Effect.forkChild(Navigation.navigate(state, page.id, failing, options))
      yield* Deferred.await(entered[0])
      event("browsingContext.navigationStarted", info("F", 337, failing))
      event("network.beforeRequestSent", request("F", "certificate", 337, failing))
      event("network.fetchError", {
        ...request("F", "certificate", 337, failing),
        errorText: "SEC_ERROR_UNKNOWN_ISSUER"
      })
      const running = yield* Effect.forkChild(Navigation.navigate(state, page.id, url, options))
      yield* Deferred.await(entered[1])
      const reserved = page.expected.list.at(-1)!.id
      // Firefox fails the navigation the new one interrupts before starting the new one
      event("browsingContext.navigationFailed", info("F", 388, failing))
      event("browsingContext.navigationStarted", info("E", 389))
      event("network.beforeRequestSent", request("E", "document", 389))
      event("browsingContext.navigationCommitted", info("E", 389, certificateError))
      yield* Deferred.succeed(release[1], undefined)
      const response = { url, status: 200, statusText: "OK", protocol: "HTTP/1.1", headers: [], fromCache: false }
      event("network.responseStarted", { ...request("E", "document", 391), response })
      event("network.responseCompleted", { ...request("E", "document", 392), response })
      event("browsingContext.navigationCommitted", info("E", 422))
      yield* Deferred.succeed(release[0], undefined)
      yield* Fiber.join(first)
      assert.strictEqual(yield* Fiber.join(running), reserved)
      yield* state.buffer.flush
      const ends = facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) =>
        fact.navigation === reserved
      )
      assert.deepStrictEqual(ends.map((fact) => fact.outcome._tag), ["Committed"])
      const outcome = ends[0]!.outcome
      if (outcome._tag === "Committed") {
        assert.strictEqual(outcome.document, page.document!.id)
        assert.deepStrictEqual(outcome.response, Option.some(state.requests.get("document")!.hop))
      }
      assert.strictEqual(page.document!.url, url)
      assert.isEmpty(page.expected.list)
      assert.isEmpty(page.commandNavigations)
    }))

  // Firefox's network.failRequest cancels the document with NS_ERROR_ABORT. A clicked link has no
  // browsingContext.navigate reply; Firefox stops this load without an error-page commit or navigationFailed.
  it.effect("ends a clicked navigation whose intercepted document request is failed", () =>
    Effect.gen(function*() {
      const { facts, page, state } = yield* withPage()
      const handlers = Network.register(Navigation.register(Kit.handlers<State.Event>()))
      const url = "http://site.test/abort"
      const info = { context: "C1", navigation: "clicked", url, timestamp: 10 }
      handlers.apply("browsingContext.navigationStarted", info, { state })
      const navigation = state.navigations.get("clicked")!.id
      const request = {
        ...info,
        redirectCount: 0,
        isBlocked: true,
        intercepts: [],
        request: { request: "clicked-document", url, method: "GET", headers: [], destination: "document", bodySize: 0 }
      }
      handlers.apply("network.beforeRequestSent", request, { state })
      handlers.apply("network.fetchError", {
        ...request,
        timestamp: 11,
        isBlocked: false,
        errorText: "NS_ERROR_ABORT"
      }, { state })
      yield* state.buffer.flush
      const ends = facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) =>
        fact.navigation === navigation
      )
      assert.deepStrictEqual(ends.map((fact) => fact.outcome), [{
        _tag: "Failed",
        error: "NS_ERROR_ABORT",
        errorDocument: Option.none()
      }])
      assert.strictEqual(page.document!.url, "about:blank")
    }))

  // Firefox 158: clicking an HTTP link whose 302 points to an unknown protocol ends with fetchError alone.
  // Firefox suppresses the error page for page-triggered unknown protocols and sends no navigationFailed.
  it.effect("ends a clicked navigation redirected to an unknown protocol without an error page", () =>
    Effect.gen(function*() {
      const { facts, document, page, state } = yield* withPage()
      const handlers = Network.register(Navigation.register(Kit.handlers<State.Event>()))
      const url = "http://site.test/redirect"
      const info = { context: "C1", navigation: "clicked", url, timestamp: 10 }
      handlers.apply("browsingContext.navigationStarted", info, { state })
      const navigation = state.navigations.get("clicked")!.id
      const request = {
        ...info,
        redirectCount: 0,
        isBlocked: false,
        request: { request: "clicked-document", url, method: "GET", headers: [], destination: "document", bodySize: 0 }
      }
      handlers.apply("network.beforeRequestSent", request, { state })
      handlers.apply("network.responseStarted", {
        ...request,
        response: {
          url,
          status: 302,
          statusText: "Found",
          protocol: "HTTP/1.1",
          headers: [{ name: "location", value: { type: "string", value: "strider-unknown-protocol://example/" } }],
          fromCache: false
        }
      }, { state })
      handlers.apply("network.fetchError", {
        ...request,
        timestamp: 11,
        errorText: "NS_ERROR_UNKNOWN_PROTOCOL"
      }, { state })
      yield* state.buffer.flush
      const ends = facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) =>
        fact.navigation === navigation
      )
      assert.deepStrictEqual(ends.map((fact) => fact.outcome), [{
        _tag: "Failed",
        error: "NS_ERROR_UNKNOWN_PROTOCOL",
        errorDocument: Option.none()
      }])
      assert.strictEqual(page.document, document)
    }))

  // Firefox 158 over BiDi, from a launched context's proxy case: a goto to a host that doesn't resolve, then a goto
  // sent a millisecond after its fetch error, before Firefox has loaded the error page or answered the command. Firefox
  // fails the first navigation as interrupted, starts the second, aborts its document request after a 200, commits the
  // first one's error page under the second's identity, and fails the second command with the first one's error.
  // Nothing else arrives for the context.
  it.effect("settles a failed navigation and the goto overlapping it when Firefox's error page wins the race", () =>
    Effect.gen(function*() {
      const prior = "http://127.0.0.1/"
      const failing = "http://proxied.test/"
      const url = "http://127.0.0.1/again"
      const dnsError = "about:neterror?e=dnsNotFound&u=http%3A//proxied.test/&c=UTF-8&captivePortalState=unknown&a="
      const entered = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const
      const release = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const
      const rejected = (description: string) =>
        new Protocol.ProtocolError({
          reason: new Protocol.Rejected({
            method: "browsingContext.navigate",
            reason: "Unrecognized",
            code: "unknown error",
            description
          })
        })
      let calls = 0
      const { facts, page, state } = yield* withPage({
        "browsingContext.navigate": Effect.suspend(() => {
          const call = calls++
          return Effect.gen(function*() {
            yield* Deferred.succeed(entered[call]!, undefined)
            yield* Deferred.await(release[call]!)
            return yield* Effect.fail(
              rejected(
                call === 0 ? "A new navigation interrupted an unfinished navigation" : "NS_ERROR_UNKNOWN_HOST"
              )
            )
          })
        })
      })
      const handlers = Contexts.register(Network.register(Navigation.register(Kit.handlers<State.Event>())))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const info = (navigation: string, timestamp: number, eventUrl = url) => ({
        context: "C1",
        navigation,
        url: eventUrl,
        timestamp
      })
      const request = (navigation: string, id: string, timestamp: number, eventUrl = url) => ({
        ...info(navigation, timestamp, eventUrl),
        redirectCount: 0,
        isBlocked: false,
        request: { request: id, url: eventUrl, method: "GET", headers: [], destination: "document", bodySize: 0 }
      })
      const endsOf = (navigation: PageNavigation.Id) =>
        facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) => fact.navigation === navigation)
      event("browsingContext.navigationStarted", info("prior", 100, prior))
      event("browsingContext.navigationCommitted", info("prior", 110, prior))
      const options = { referrer: Option.none(), referrerPolicy: Option.none() }
      const first = yield* Effect.forkChild(Navigation.navigate(state, page.id, failing, options))
      yield* Deferred.await(entered[0])
      const failed = page.expected.list.at(-1)!.id
      event("browsingContext.navigationStarted", info("F", 702, failing))
      event("network.beforeRequestSent", request("F", "dns", 743, failing))
      event("network.fetchError", { ...request("F", "dns", 840, failing), errorText: "NS_ERROR_UNKNOWN_HOST" })
      yield* state.buffer.flush
      // Firefox is still running the navigation: its error page hasn't loaded, its command hasn't answered
      assert.isEmpty(endsOf(failed))
      const running = yield* Effect.forkChild(Navigation.navigate(state, page.id, url, options))
      yield* Deferred.await(entered[1])
      const reserved = page.expected.list.at(-1)!.id
      event("browsingContext.navigationFailed", info("F", 842, failing))
      yield* Deferred.succeed(release[0], undefined)
      yield* Fiber.join(first)
      event("browsingContext.navigationStarted", info("E", 843))
      event("network.beforeRequestSent", request("E", "document", 843))
      const response = { url, status: 200, statusText: "OK", protocol: "HTTP/1.1", headers: [], fromCache: false }
      event("network.responseStarted", { ...request("E", "document", 844), response })
      event("network.fetchError", { ...request("E", "document", 845), errorText: "NS_BINDING_ABORTED" })
      event("browsingContext.navigationCommitted", info("E", 950, dnsError))
      yield* Deferred.succeed(release[1], undefined)
      assert.strictEqual(yield* Fiber.join(running), reserved)
      yield* state.buffer.flush
      const failedEnds = endsOf(failed)
      assert.deepStrictEqual(failedEnds.map((fact) => fact.outcome._tag), ["Failed"])
      const failedOutcome = failedEnds[0]!.outcome
      if (failedOutcome._tag === "Failed") assert.strictEqual(failedOutcome.error, "NS_ERROR_UNKNOWN_HOST")
      const errorDocument = facts.findLast((fact) => fact._tag === "DocumentCommitted")!
      assert.strictEqual(errorNavigation(facts, errorDocument), failed)
      // The overlapping goto's own request was aborted and its command failed: it ends with that failure
      const ends = endsOf(reserved)
      assert.deepStrictEqual(ends.map((fact) => fact.outcome._tag), ["Failed"])
      const outcome = ends[0]!.outcome
      if (outcome._tag === "Failed") {
        assert.include(outcome.error, "NS_ERROR_UNKNOWN_HOST")
        assert.isTrue(Option.isNone(outcome.errorDocument))
      }
      assert.strictEqual(page.document!.url, dnsError)
      assert.isEmpty(page.expected.list)
      assert.isEmpty(page.commandNavigations)
      assert.isEmpty(page.pendingTerminals)
    }))

  for (const initial of [true, false]) {
    it.effect(`correlates a same-URL restart after an early load ${initial ? "on the initial document" : "and a known identity's repeated start"}`, () =>
      Effect.gen(function*() {
        const { facts, page, state } = yield* withPage()
        const url = "http://example.test/next"
        const handlers = Network.register(Navigation.register(Kit.handlers<State.Event>()))
        const event = (method: string, navigation: string, timestamp: number, eventUrl = url) =>
          handlers.apply(method, { context: "C1", navigation, url: eventUrl, timestamp }, { state })
        if (!initial) {
          event("browsingContext.navigationStarted", "prior", 1)
          event("browsingContext.navigationCommitted", "prior", 2)
          event("browsingContext.navigationStarted", "known", 3)
        }
        event("browsingContext.load", "A", 9, page.document!.url)
        if (!initial) event("browsingContext.navigationStarted", "known", 3)
        event("browsingContext.navigationStarted", "A", 10)
        const navigation = state.navigations.get("A")!
        handlers.apply("network.beforeRequestSent", {
          context: "C1",
          navigation: "A",
          url,
          timestamp: 11,
          redirectCount: 0,
          isBlocked: false,
          request: { request: "request", url, method: "GET", headers: [], destination: "document", bodySize: 0 }
        }, { state })
        event("browsingContext.navigationStarted", "B", 12)
        event("browsingContext.navigationCommitted", "B", 13)
        yield* state.buffer.flush
        const ends = facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) =>
          fact.navigation === navigation.id
        )
        assert.deepStrictEqual(ends.map((fact) => fact.outcome._tag), ["Committed"])
      }))
  }

  it.effect("ignores a delayed start older than the active navigation after a load naming it", () =>
    Effect.gen(function*() {
      const { page, state } = yield* withPage()
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      const event = (method: string, navigation: string, timestamp: number) =>
        handlers.apply(method, { context: "C1", navigation, url: "http://example.test/", timestamp }, { state })
      event("browsingContext.navigationStarted", "prior", 1)
      event("browsingContext.navigationCommitted", "prior", 2)
      event("browsingContext.navigationStarted", "current", 20)
      const current = state.navigations.get("current")!
      event("browsingContext.load", "old", 9)
      event("browsingContext.navigationStarted", "old", 10)
      assert.isFalse(state.navigations.has("old"))
      assert.isFalse(current.ended)
      assert.strictEqual(page.document!.url, "http://example.test/")
    }))

  for (
    const competition of ["same-URL command", "page request", "fresh load", "other context", "no request"] as const
  ) {
    it.effect(`decides a same-URL second start after a load with ${competition}`, () =>
      Effect.gen(function*() {
        const { facts, page, state } = yield* withPage()
        const url = "http://example.test/fixture"
        const handlers = Network.register(Navigation.register(Kit.handlers<State.Event>()))
        const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
        const info = (navigation: string, timestamp: number) => ({ context: "C1", navigation, url, timestamp })
        const reserved = Kit.expect(state.ids, page.expected, url)
        event("browsingContext.navigationStarted", info("A", 10))
        const request = (navigation: string, id: string) => ({
          ...info(navigation, 11),
          redirectCount: 0,
          isBlocked: false,
          request: { request: id, url, method: "GET", headers: [], destination: "document", bodySize: 0 }
        })
        if (competition !== "no request") event("network.beforeRequestSent", request("A", "first"))
        event("browsingContext.load", {
          ...info("A", competition === "fresh load" ? 11 : 9),
          context: competition === "other context" ? "other" : "C1",
          url: "about:blank"
        })
        const second = competition === "same-URL command" ? Kit.expect(state.ids, page.expected, url) : undefined
        event("browsingContext.navigationStarted", info("B", 12))
        if (competition === "page request") event("network.beforeRequestSent", request("B", "second"))
        event("browsingContext.navigationCommitted", info("B", 13))
        event("browsingContext.navigationFailed", info("A", 14))
        yield* state.buffer.flush
        const ended = facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) =>
          fact.navigation === reserved
        )
        assert.lengthOf(ended, 1)
        // Only a second start that commits with no document request of its own is the first one restarted.
        assert.strictEqual(
          ended[0]!.outcome._tag,
          competition === "fresh load" || competition === "other context" ? "Committed" : "Superseded"
        )
        if (second !== undefined && ended[0]!.outcome._tag === "Superseded") {
          assert.strictEqual(ended[0]!.outcome.by, second)
        }
        assert.isEmpty(page.navigations)
        assert.isEmpty(state.navigations)
      }))
  }

  it.effect("ignores a delayed start older than the active navigation", () =>
    Effect.gen(function*() {
      const { facts, page, state } = yield* withPage()
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      const event = (method: string, navigation: string, timestamp: number) =>
        handlers.apply(method, { context: "C1", navigation, url: "http://example.test/", timestamp }, { state })
      event("browsingContext.navigationStarted", "current", 20)
      const current = state.navigations.get("current")!
      event("browsingContext.navigationStarted", "old", 10)
      assert.isFalse(current.ended)
      assert.isFalse(state.navigations.has("old"))
      event("browsingContext.navigationCommitted", "current", 30)
      event("browsingContext.navigationStarted", "old", 10)
      yield* state.buffer.flush
      assert.lengthOf(facts.filter((fact) => fact._tag === "NavigationStarted"), 1)
      assert.isEmpty(state.navigations)
      assert.isEmpty(current.starts)
      assert.isEmpty(page.navigations)
    }))

  it.effect("releases navigation identity evidence when its context is removed", () =>
    Effect.gen(function*() {
      const { page, state } = yield* withPage()
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      handlers.apply("browsingContext.navigationStarted", {
        context: "C1",
        navigation: "active",
        url: "http://example.test/",
        timestamp: 10
      }, { state })
      const navigation = state.navigations.get("active")!
      handlers.apply("browsingContext.load", {
        context: "C1",
        navigation: "active",
        url: "about:blank",
        timestamp: 9
      }, { state })
      Tree.removeNavigable(state, page, new Target.PageClosed({ by: "command" }), "test")
      assert.isEmpty(navigation.starts)
      assert.isEmpty(state.navigations)
    }))

  for (const status of [204, 205, 500]) {
    for (const completion of ["reply", "rejected", "interrupted"] as const) {
      it.effect(`keeps request identity and ${status === 500 ? "fetch failure" : status} completion observable before command ${completion}`, () =>
        Effect.gen(function*() {
          const url = "http://example.com/next"
          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const { facts, page, state } = yield* withPage({
            "browsingContext.navigate": Effect.gen(function*() {
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
              if (completion === "rejected") {
                return yield* Effect.fail(
                  new Protocol.ProtocolError({
                    reason: new Protocol.Rejected({
                      method: "browsingContext.navigate",
                      reason: "Unrecognized",
                      code: "unknown error",
                      description: "failed"
                    })
                  })
                )
              }
              return { navigation: "next", url }
            })
          })
          const handlers = Network.register(Navigation.register(Kit.handlers<State.Event>()))
          const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
          const running = yield* Effect.forkChild(
            Navigation.navigate(state, page.id, url, { referrer: Option.none(), referrerPolicy: Option.none() })
          )
          yield* Deferred.await(entered)
          const reserved = page.expected.list[0]!.id
          // An unrelated unidentified terminal event must not hold this start or its network consumers.
          event("browsingContext.navigationFailed", {
            context: "C1",
            navigation: "old",
            url: "http://old.example/",
            timestamp: 1
          })
          event("browsingContext.navigationStarted", { context: "C1", navigation: "next", url, timestamp: 2 })
          const params = {
            context: "C1",
            navigation: "next",
            timestamp: 3,
            redirectCount: 0,
            isBlocked: false,
            request: { request: "request", url, method: "GET", headers: [], destination: "document", bodySize: 0 }
          }
          event("network.beforeRequestSent", params)
          const request = state.requests.get("request")!
          assert.strictEqual(request.navigation?.id, reserved)
          event("network.responseStarted", {
            ...params,
            response: { url, status, statusText: "", protocol: "HTTP/1.1", headers: [], fromCache: false }
          })
          event("network.fetchError", {
            ...params,
            errorText: status === 500 ? "connection refused" : "NS_BINDING_ABORTED"
          })
          // Duplicate terminal events cannot add another outcome, before or after the reply.
          event("browsingContext.navigationFailed", { context: "C1", navigation: "next", url, timestamp: 4 })
          if (completion === "interrupted") yield* Fiber.interrupt(running)
          else {
            yield* Deferred.succeed(release, undefined)
            assert.strictEqual(yield* Fiber.join(running), reserved)
          }
          event("browsingContext.navigationAborted", { context: "C1", navigation: "next", url, timestamp: 5 })
          yield* state.buffer.flush
          const ended = facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) =>
            fact.navigation === reserved
          )
          assert.lengthOf(ended, 1)
          assert.strictEqual(ended[0]!.outcome._tag, status === 500 ? "Failed" : "NoContent")
          if (ended[0]!.outcome._tag === "NoContent") {
            assert.strictEqual(ended[0]!.outcome.status, status)
            assert.deepStrictEqual(ended[0]!.outcome.response, Option.some(request.hop))
          }
          const sent = facts.find((fact) => fact._tag === "RequestSent")!
          assert.strictEqual(sent._tag, "RequestSent")
          if (sent._tag === "RequestSent") {
            assert.deepStrictEqual(sent.request.initiator, {
              _tag: "Document",
              navigable: page.id,
              navigation: Option.some(reserved)
            })
          }
          assert.strictEqual(page.document!.url, "about:blank")
          assert.isEmpty(page.pendingTerminals)
          assert.isEmpty(page.expected.list)
          assert.isEmpty(page.commandNavigations)
          assert.isEmpty(page.navigationCommands)
          assert.isEmpty(state.navigations)
        }))
    }
  }

  for (const association of [false, true]) {
    for (const frame of [false, true]) {
      it.effect(`folds late ${association ? "association" : "outcome"} without changing the newer ${frame ? "frame" : "page"} document or readiness`, () =>
        Effect.scoped(Effect.gen(function*() {
          const first = "http://first.example/"
          const second = "http://second.example/"
          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          let calls = 0
          const { facts, page, state, realm } = yield* withPage({
            "browsingContext.navigate": Effect.suspend(() => {
              calls++
              if (association && calls === 1) {
                return Effect.fail(
                  new Protocol.ProtocolError({
                    reason: new Protocol.Rejected({
                      method: "browsingContext.navigate",
                      reason: "Unrecognized",
                      code: "unknown error",
                      description: "refused"
                    })
                  })
                )
              }
              if (calls === (association ? 2 : 1)) {
                return Effect.gen(function*() {
                  yield* Deferred.succeed(entered, undefined)
                  yield* Deferred.await(release)
                  return { navigation: association ? "other" : "error", url: first }
                })
              }
              return Effect.succeed({ navigation: "newer", url: second })
            })
          })
          const target = frame
            ? Tree.addNavigable(state, {
              context: "F1" as BrowsingContext.BrowsingContext,
              parent: "C1" as BrowsingContext.BrowsingContext,
              userContext: "default",
              originalOpener: null,
              url: "about:blank"
            }, false)!
            : page
          const fold = yield* Fold.make({ release: () => Effect.void })
          let cursor = 0
          const pump = Effect.fnUntraced(function*() {
            yield* state.buffer.flush
            while (cursor < facts.length) yield* fold.sink(facts[cursor++]!)
          })
          yield* pump()
          const modelPage = Option.getOrThrow(fold.page(page.id))
          const handlers = Obligations.register(Navigation.register(Kit.handlers<State.Event>()))
          const event = (method: string, navigation: string, url: string) =>
            handlers.apply(method, { context: target.bidi, navigation, url, timestamp: 1 }, { state })
          const prior = association
            ? yield* Navigation.navigate(state, target.id, first, {
              referrer: Option.none(),
              referrerPolicy: Option.none()
            })
            : undefined
          const running = yield* Effect.forkChild(
            Navigation.navigate(state, target.id, first, { referrer: Option.none(), referrerPolicy: Option.none() })
          )
          yield* Deferred.await(entered)
          const reserved = target.expected.list[0]!.id
          const errorUrl = "about:neterror?e=dnsNotFound&u=" + encodeURIComponent(first)
          event("browsingContext.navigationCommitted", "error", errorUrl)
          yield* pump()
          const oldId = target.document!.id
          const oldDocument = Option.getOrThrow(fold.document(oldId))
          assert.strictEqual((yield* oldDocument.state.get).url, errorUrl)
          assert.strictEqual(Option.getOrThrow(yield* fold.documentOf(target.id)), oldId)
          yield* Navigation.navigate(state, target.id, second, {
            referrer: Option.none(),
            referrerPolicy: Option.none()
          })
          event("browsingContext.navigationStarted", "newer", second)
          event("browsingContext.navigationCommitted", "newer", second)
          event("browsingContext.load", "newer", second)
          handlers.apply("browsingContext.userPromptOpened", {
            context: "C1",
            type: "alert",
            message: "still open",
            defaultValue: ""
          }, { state })
          yield* pump()
          const current = target.document!.id
          const modelDocument = Option.getOrThrow(fold.document(current))
          const pageBefore = yield* modelPage.state.get
          assert.strictEqual(pageBefore.status._tag, "Open")
          if (pageBefore.status._tag === "Open") assert.isTrue(Option.isSome(pageBefore.status.prompt))
          const documentBefore = yield* modelDocument.state.get
          assert.strictEqual(documentBefore.readiness, "complete")
          assert.isTrue(yield* Deferred.isDone(oldDocument.ended))
          const realmsBefore = facts.filter((fact) =>
            fact._tag === "RealmAdded" || fact._tag === "RealmDocumentAdded"
          ).length
          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(running)
          yield* pump()
          assert.deepStrictEqual(yield* modelPage.state.get, pageBefore)
          assert.deepStrictEqual(yield* modelDocument.state.get, documentBefore)
          assert.strictEqual(Option.getOrThrow(yield* fold.documentOf(target.id)), current)
          assert.isTrue(yield* Deferred.isDone(oldDocument.ended))
          assert.isFalse(realm.ended)
          assert.lengthOf(
            facts.filter((fact) => fact._tag === "RealmAdded" || fact._tag === "RealmDocumentAdded"),
            realmsBefore
          )
          const observed = facts.find((fact) => fact._tag === "DocumentCommitted" && fact.document === oldId)!
          assert.strictEqual(
            observed._tag === "DocumentCommitted" && errorNavigation(facts, observed),
            association ? prior : reserved
          )
          if (association) {
            const outcome = yield* Deferred.await((yield* fold.navigation(prior!)).outcome)
            assert.strictEqual(outcome._tag, "Failed")
            if (outcome._tag === "Failed") assert.isTrue(Option.isNone(outcome.errorDocument))
          } else {
            const outcome = yield* Deferred.await((yield* fold.navigation(reserved)).outcome)
            assert.strictEqual(outcome._tag, "Failed")
            if (outcome._tag === "Failed") assert.deepStrictEqual(outcome.errorDocument, Option.some(oldId))
          }
          assert.isEmpty(target.pendingTerminals)
          Tree.removeNavigable(state, page, new Target.PageClosed({ by: "command" }), "test")
          yield* pump()
        })))
    }
  }

  it.effect("does not consume an overlapping same-URL reservation when a fragment already has reply identity", () =>
    Effect.gen(function*() {
      const url = "about:blank#same"
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let calls = 0
      const { facts, page, state } = yield* withPage({
        "browsingContext.navigate": Effect.suspend(() =>
          ++calls === 1
            ? Effect.gen(function*() {
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
              return { navigation: "first", url }
            })
            : Effect.succeed({ navigation: "second", url })
        )
      })
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      const event = (method: string, navigation: string) =>
        handlers.apply(method, { context: "C1", navigation, url, timestamp: 1 }, { state })
      const running = yield* Effect.forkChild(
        Navigation.navigate(state, page.id, url, { referrer: Option.none(), referrerPolicy: Option.none() })
      )
      yield* Deferred.await(entered)
      const first = page.expected.list[0]!.id
      const second = yield* Navigation.navigate(state, page.id, url, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      event("browsingContext.fragmentNavigated", "second")
      yield* Deferred.succeed(release, undefined)
      assert.strictEqual(yield* Fiber.join(running), first)
      event("browsingContext.fragmentNavigated", "first")
      yield* state.buffer.flush
      const outcomes = (id: PageNavigation.Id) =>
        facts.flatMap((fact) => fact._tag === "NavigationEnded" && fact.navigation === id ? [fact.outcome._tag] : [])
      assert.deepStrictEqual(outcomes(second), ["SameDocument"])
      assert.deepStrictEqual(outcomes(first), ["SameDocument"])
      assert.isEmpty(page.expected.list)
      assert.isEmpty(page.commandNavigations)
      assert.isEmpty(page.navigationCommands)
    }))

  for (const source of ["live", "history", "interrupted"] as const) {
    it.effect(`claims one same-document identity with ${source} correlation and overlapping URL reservations`, () =>
      Effect.gen(function*() {
        const url = "about:blank#same"
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        let calls = 0
        const { facts, page, state } = yield* withPage({
          "browsingContext.navigate": Effect.suspend(() => {
            calls++
            const held = source === "live" ? calls === 2 : calls === 1
            return held ?
              Effect.gen(function*() {
                yield* Deferred.succeed(entered, undefined)
                yield* Deferred.await(release)
                return { navigation: source === "live" ? "second" : "first", url }
              }) :
              Effect.succeed({ navigation: source === "live" ? "first" : "second", url })
          })
        })
        const handlers = Navigation.register(Kit.handlers<State.Event>())
        const event = (method: string, navigation: string | null) =>
          handlers.apply(method, {
            context: "C1",
            navigation,
            url,
            timestamp: 1
          }, { state })
        const live = source === "live"
          ? yield* Navigation.navigate(state, page.id, url, {
            referrer: Option.none(),
            referrerPolicy: Option.none()
          }) :
          undefined
        if (source === "live") event("browsingContext.navigationStarted", "first")
        const running = yield* Effect.forkChild(
          Navigation.navigate(state, page.id, url, { referrer: Option.none(), referrerPolicy: Option.none() })
        )
        yield* Deferred.await(entered)
        const held = page.expected.list[0]!.id
        const bound = source === "live" ?
          undefined
          : yield* Navigation.navigate(state, page.id, url, { referrer: Option.none(), referrerPolicy: Option.none() })
        if (source === "history") {
          // History carries no protocol navigation identity: it can claim one matching expectation,
          // while the exact reply binding for the other command remains its own.
          event("browsingContext.historyUpdated", null)
          event("browsingContext.fragmentNavigated", "second")
        } else {
          event("browsingContext.fragmentNavigated", source === "live" ? "first" : "second")
          assert.deepStrictEqual(page.expected.list.map((expected) => expected.id), [held])
        }
        if (source === "interrupted") yield* Fiber.interrupt(running)
        else {
          yield* Deferred.succeed(release, undefined)
          assert.strictEqual(yield* Fiber.join(running), held)
          if (source === "live") event("browsingContext.fragmentNavigated", "second")
        }
        yield* state.buffer.flush
        const outcomes = (id: PageNavigation.Id) =>
          facts.flatMap((fact) => fact._tag === "NavigationEnded" && fact.navigation === id ? [fact.outcome] : [])
        const heldOutcomes = outcomes(held)
        assert.lengthOf(heldOutcomes, source === "interrupted" ? 0 : 1)
        if (source !== "interrupted") {
          assert.deepStrictEqual(heldOutcomes[0], {
            _tag: "SameDocument",
            document: page.document!.id,
            via: source === "history" ? "historyApi" : "fragment"
          })
        }
        const other = outcomes((live ?? bound)!)
        assert.lengthOf(other, 1)
        assert.deepStrictEqual(other[0], { _tag: "SameDocument", document: page.document!.id, via: "fragment" })
        assert.strictEqual(page.document!.url, url)
        assert.isEmpty(page.expected.list)
        assert.isEmpty(page.commandNavigations)
        assert.isEmpty(page.navigationCommands)
        assert.isEmpty(page.pendingTerminals)
        assert.isEmpty(page.navigations)
        assert.isEmpty(state.navigations)
      }))
  }

  it.effect("keeps a late failed-navigation commit from taking the next navigation id", () =>
    Effect.gen(function*() {
      const facts: Array<Adapter.Fact> = []
      const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
      buffer.connect(control)
      const state = State.make({
        cleanupScope: yield* Effect.scope,
        connect: { sink: () => Effect.void, ownership: "launched" },
        ids: Kit.makeIds(),
        buffer,
        control,
        root: () => ({ drainObserved: Effect.void }) as ProtocolClient.Session
      })
      const page = Tree.addNavigable(state, {
        context: "C1" as BrowsingContext.BrowsingContext,
        userContext: "default",
        originalOpener: null,
        url: "about:blank"
      }, false)!
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      const refusedUrl = "http://127.0.0.1:9/refused"
      const refused = Kit.expect(state.ids, page.expected, refusedUrl)
      // The command has rejected; no navigation event has arrived yet.
      yield* Kit.neverStarted(buffer, {
        drained: Effect.void,
        expectations: page.expected,
        navigable: page.id,
        navigation: refused,
        url: refusedUrl,
        error: "browsingContext.navigate rejected: Unrecognized (Error: deniedPortAccess)",
        evidence: "bidi:browsingContext.navigate"
      })
      const nextUrl = "http://127.0.0.1:12345/hello"
      const next = Kit.expect(state.ids, page.expected, nextUrl)
      // Synthesized ordering inferred from the live failure, not captured protocol traffic.
      // A late error-page commit arrives after the next command reserved its id.
      handlers.apply("browsingContext.navigationCommitted", {
        context: "C1",
        navigation: "browser-refused",
        timestamp: 1,
        url: "about:neterror?e=deniedPortAccess&u=http%3A//127.0.0.1%3A9/refused"
      }, { state })
      handlers.apply("browsingContext.navigationStarted", {
        context: "C1",
        navigation: "browser-hello",
        timestamp: 2,
        url: nextUrl
      }, { state })
      handlers.apply("browsingContext.navigationCommitted", {
        context: "C1",
        navigation: "browser-hello",
        timestamp: 3,
        url: nextUrl
      }, { state })
      yield* buffer.flush
      const ended = facts.filter((fact) => fact._tag === "NavigationEnded")
      const nextEnded = ended.find((fact) => fact.navigation === next)
      assert.isDefined(nextEnded)
      assert.strictEqual(nextEnded!.outcome._tag, "Committed")
    }))

  it.effect("keeps a late failed-navigation commit from taking the id of a retry to the same URL", () =>
    Effect.gen(function*() {
      const facts: Array<Adapter.Fact> = []
      const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
      buffer.connect(control)
      const state = State.make({
        cleanupScope: yield* Effect.scope,
        connect: { sink: () => Effect.void, ownership: "launched" },
        ids: Kit.makeIds(),
        buffer,
        control,
        root: () => ({ drainObserved: Effect.void }) as ProtocolClient.Session
      })
      const page = Tree.addNavigable(state, {
        context: "C1" as BrowsingContext.BrowsingContext,
        userContext: "default",
        originalOpener: null,
        url: "about:blank"
      }, false)!
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      const refusedUrl = "http://127.0.0.1:9/refused"
      const refused = Kit.expect(state.ids, page.expected, refusedUrl)
      // The command has rejected; no navigation event has arrived yet.
      yield* Kit.neverStarted(buffer, {
        drained: Effect.void,
        expectations: page.expected,
        navigable: page.id,
        navigation: refused,
        url: refusedUrl,
        error: "browsingContext.navigate rejected: Unrecognized (Error: deniedPortAccess)",
        evidence: "bidi:browsingContext.navigate"
      })
      // The retry goes to the same URL, which the server now accepts.
      const nextUrl = refusedUrl
      const next = Kit.expect(state.ids, page.expected, nextUrl)
      // Synthesized ordering inferred from the live failure, not captured protocol traffic.
      // A late error-page commit arrives after the next command reserved its id.
      handlers.apply("browsingContext.navigationCommitted", {
        context: "C1",
        navigation: "browser-refused",
        timestamp: 1,
        url: "about:neterror?e=deniedPortAccess&u=http%3A//127.0.0.1%3A9/refused"
      }, { state })
      handlers.apply("browsingContext.navigationStarted", {
        context: "C1",
        navigation: "browser-retry",
        timestamp: 2,
        url: nextUrl
      }, { state })
      handlers.apply("browsingContext.navigationCommitted", {
        context: "C1",
        navigation: "browser-retry",
        timestamp: 3,
        url: nextUrl
      }, { state })
      yield* buffer.flush
      const ended = facts.filter((fact) => fact._tag === "NavigationEnded")
      const nextEnded = ended.find((fact) => fact.navigation === next)
      assert.isDefined(nextEnded)
      assert.strictEqual(nextEnded!.outcome._tag, "Committed")
    }))

  for (
    const scenario of [
      { name: "matches an ordinary error-page commit to its command reply id", started: false, matches: true },
      { name: "keeps a started navigation correlated through a redirected error page", started: true, matches: false },
      { name: "keeps a started navigation correlated through its own error page", started: true, matches: true }
    ]
  ) {
    it.effect(scenario.name, () =>
      Effect.gen(function*() {
        const { facts, page, state } = yield* withPage({
          "browsingContext.navigate": { navigation: "N1", url: "http://example.com/" }
        })
        const handlers = Navigation.register(Kit.handlers<State.Event>())
        const url = "http://example.com/"
        const reserved = scenario.started
          ? Kit.expect(state.ids, page.expected, url)
          : yield* Navigation.navigate(state, page.id, url, { referrer: Option.none(), referrerPolicy: Option.none() })
        const next = Kit.expect(state.ids, page.expected, "http://next.example/")
        const errorUrl = "about:neterror?e=dnsNotFound&u=" +
          encodeURIComponent(scenario.matches ? url : "http://redirect.example/")
        if (scenario.started) {
          // The start names the URL the command asked for; a redirect shows only in the network events and the commit
          handlers.apply("browsingContext.navigationStarted", {
            context: "C1",
            navigation: "N1",
            timestamp: 1,
            url
          }, { state })
          assert.strictEqual(state.navigations.get("N1")?.id, reserved)
        }
        handlers.apply("browsingContext.navigationCommitted", {
          context: "C1",
          navigation: "N1",
          timestamp: 2,
          url: errorUrl
        }, { state })
        const document = page.document!
        assert.strictEqual(document.url, errorUrl)
        assert.deepStrictEqual(page.expected.list.map((entry) => entry.id), [next])
        // The error document belongs to the reserved navigation even without a start event.
        yield* state.buffer.flush
        const ended = facts.find((fact) => fact._tag === "NavigationEnded" && fact.navigation === reserved)
        assert.isDefined(ended)
        assert.strictEqual(ended!._tag === "NavigationEnded" && ended!.outcome._tag, "Failed")
        const committed = facts.find((fact) => fact._tag === "DocumentCommitted" && fact.document === document.id)
        assert.isDefined(committed)
        assert.deepStrictEqual(committed!._tag === "DocumentCommitted" && committed!.createdBy, {
          _tag: "ErrorPage",
          navigation: reserved
        })
      }))
  }

  for (const beforeReply of [true, false]) {
    for (const late of [true, false]) {
      it.effect(`correlates ${late ? "a same-URL retry" : "an ordinary error page"} with events ${beforeReply ? "before" : "after"} its reply`, () =>
        Effect.gen(function*() {
          const url = "http://example.com/"
          const errorUrl = "about:neterror?e=dnsNotFound&u=" + encodeURIComponent(url)
          let deliver = () => {}
          let reject = late
          const { facts, page, state } = yield* withPage({
            "browsingContext.navigate": Effect.suspend(() => {
              if (reject) {
                reject = false
                return Effect.fail(
                  new Protocol.ProtocolError({
                    reason: new Protocol.Rejected({
                      method: "browsingContext.navigate",
                      reason: "Unrecognized",
                      code: "unknown error",
                      description: "connection refused"
                    })
                  })
                )
              }
              if (beforeReply) deliver()
              return Effect.succeed({ navigation: "own", url })
            })
          })
          const handlers = Navigation.register(Kit.handlers<State.Event>())
          const event = (method: string, navigation: string, url: string) =>
            handlers.apply(method, { context: "C1", navigation, url, timestamp: 1 }, { state })
          deliver = () => {
            if (late) event("browsingContext.navigationCommitted", "old", errorUrl)
            if (late) event("browsingContext.navigationStarted", "own", url)
            event("browsingContext.navigationCommitted", "own", late ? url : errorUrl)
          }
          const refused = late
            ? yield* Navigation.navigate(state, page.id, url, {
              referrer: Option.none(),
              referrerPolicy: Option.none()
            })
            : undefined
          const reserved = yield* Navigation.navigate(state, page.id, url, {
            referrer: Option.none(),
            referrerPolicy: Option.none()
          })
          if (!beforeReply) deliver()
          yield* state.buffer.flush
          const ended = facts.filter((fact) => fact._tag === "NavigationEnded").filter((fact) =>
            fact.navigation === reserved
          )
          assert.lengthOf(ended, 1)
          assert.strictEqual(ended[0]!.outcome._tag, late ? "Committed" : "Failed")
          assert.strictEqual(page.document!.url, late ? url : errorUrl)
          if (late) {
            assert.deepStrictEqual(
              facts.filter((fact) => fact._tag === "NavigationStarted").map((fact) => fact.navigation),
              [refused, reserved]
            )
            const errorDocument = facts.find((fact) =>
              fact._tag === "DocumentCommitted" &&
              (fact.createdBy._tag === "ErrorPage" || fact.createdBy._tag === "UnattributedErrorPage")
            )
            assert.isDefined(errorDocument)
            assert.strictEqual(
              errorDocument!._tag === "DocumentCommitted" && errorNavigation(facts, errorDocument!),
              refused!
            )
          }
          assert.isEmpty(page.expected.list)
          assert.isEmpty(page.commandNavigations)
          assert.isEmpty(page.navigationCommands)
          assert.isEmpty(page.pendingTerminals)
          assert.isUndefined(page.failedNavigation)
        }))
    }
  }

  it.effect("ends a download navigation whose start waits behind a late failure of the download before it", () =>
    Effect.gen(function*() {
      const noContent = "http://example.com/first-download"
      const download = "http://example.com/download"
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let calls = 0
      const { facts, page, state } = yield* withPage({
        "browsingContext.navigate": Effect.suspend(() =>
          ++calls === 1
            ? Effect.succeed({ navigation: "n1", url: noContent })
            : Effect.andThen(
              Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(release)),
              Effect.succeed({ navigation: "n2", url: download })
            )
        )
      })
      const handlers = Contexts.register(Navigation.register(Kit.handlers<State.Event>()))
      const event = (method: string, params: Record<string, unknown>) =>
        handlers.apply(method, { context: "C1", timestamp: 1, ...params }, { state })
      // Synthesized ordering, not captured protocol traffic.
      // The first navigation becomes a download, which ends it before the next command is sent.
      const first = yield* Navigation.navigate(state, page.id, noContent, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      event("browsingContext.navigationStarted", { navigation: "n1", url: noContent })
      event("browsingContext.downloadWillBegin", {
        navigation: "n1",
        url: noContent,
        download: "D0",
        suggestedFilename: "first.bin"
      })
      // The next command's reply is held. A late terminal event for the ended first navigation arrives,
      // then the download navigation starts, and its download begins.
      const running = yield* Effect.forkChild(
        Navigation.navigate(state, page.id, download, { referrer: Option.none(), referrerPolicy: Option.none() })
      )
      yield* Deferred.await(entered)
      event("browsingContext.navigationFailed", { navigation: "n1", url: noContent })
      event("browsingContext.navigationStarted", { navigation: "n2", url: download })
      event("browsingContext.downloadWillBegin", {
        navigation: "n2",
        url: download,
        download: "D1",
        suggestedFilename: "file.bin"
      })
      yield* Deferred.succeed(release, undefined)
      const reserved = yield* Fiber.join(running)
      yield* state.buffer.flush
      const outcomes = (id: unknown) =>
        facts.flatMap((fact) => fact._tag === "NavigationEnded" && fact.navigation === id ? [fact.outcome._tag] : [])
      assert.deepStrictEqual(outcomes(first), ["Download"])
      assert.deepStrictEqual(outcomes(reserved), ["Download"])
      handlers.apply("browsingContext.downloadEnd", {
        context: "C1",
        download: "D1",
        status: "complete",
        filepath: "/tmp/download"
      }, { state })
      yield* state.buffer.flush
      // Navigation and download completion are separate observations; neither may be lost behind correlation.
      assert.isTrue(facts.some((fact) => fact._tag === "DownloadEnded" && fact.outcome._tag === "Completed"))
      assert.isEmpty(page.pendingTerminals)
      assert.isEmpty(page.expected.list)
      assert.isEmpty(page.commandNavigations)
      assert.isEmpty(page.navigationCommands)
    }))

  it.effect("keeps a navigation whose commit waits behind a held error page from being superseded by a later start", () =>
    Effect.gen(function*() {
      const refusedUrl = "http://127.0.0.1:9/refused"
      const first = "http://first.example/"
      const second = "http://second.example/"
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let calls = 0
      const { facts, page, state } = yield* withPage({
        "browsingContext.navigate": Effect.suspend(() => {
          calls++
          if (calls === 1) {
            return Effect.fail(
              new Protocol.ProtocolError({
                reason: new Protocol.Rejected({
                  method: "browsingContext.navigate",
                  reason: "Unrecognized",
                  code: "unknown error",
                  description: "connection refused"
                })
              })
            )
          }
          return calls === 2
            ? Effect.andThen(
              Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(release)),
              Effect.succeed({ navigation: "na", url: first })
            )
            : Effect.succeed({ navigation: "nb", url: second })
        })
      })
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      const event = (method: string, navigation: string, url: string) =>
        handlers.apply(method, { context: "C1", navigation, url, timestamp: 1 }, { state })
      yield* Navigation.navigate(state, page.id, refusedUrl, { referrer: Option.none(), referrerPolicy: Option.none() })
      // Synthesized ordering, not captured protocol traffic.
      // The first command's reply is held. Its navigation starts, the refused navigation's late error page
      // arrives and is held, and the first navigation commits behind it.
      const running = yield* Effect.forkChild(
        Navigation.navigate(state, page.id, first, { referrer: Option.none(), referrerPolicy: Option.none() })
      )
      yield* Deferred.await(entered)
      event("browsingContext.navigationStarted", "na", first)
      event(
        "browsingContext.navigationCommitted",
        "browser-refused",
        "about:neterror?e=connectionFailure&u=" + encodeURIComponent(refusedUrl)
      )
      event("browsingContext.navigationCommitted", "na", first)
      // On the wire the first navigation has committed when the second starts.
      const reserved = yield* Navigation.navigate(state, page.id, second, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      event("browsingContext.navigationStarted", "nb", second)
      yield* Deferred.succeed(release, undefined)
      const firstId = yield* Fiber.join(running)
      event("browsingContext.navigationCommitted", "nb", second)
      yield* state.buffer.flush
      const outcomes = (id: unknown) =>
        facts.flatMap((fact) => fact._tag === "NavigationEnded" && fact.navigation === id ? [fact.outcome._tag] : [])
      assert.deepStrictEqual(outcomes(firstId), ["Committed"])
      assert.deepStrictEqual(outcomes(reserved), ["Committed"])
      assert.strictEqual(page.document!.url, second)
    }))

  for (const commitFirst of [true, false]) {
    for (const completion of ["reply", "rejected", "interrupted"] as const) {
      it.effect(`orders a queued start after ${commitFirst ? "a commit" : "an in-flight navigation"} when its command is ${completion}`, () =>
        Effect.gen(function*() {
          const refusedUrl = "http://refused.example/"
          const first = "http://first.example/"
          const second = "http://second.example/"
          const entered = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const secondEntered = yield* Deferred.make<void>()
          const secondRelease = yield* Deferred.make<void>()
          let calls = 0
          let secondReserved: PageNavigation.Id | undefined
          let startSecond = () => {}
          const rejected = () =>
            new Protocol.ProtocolError({
              reason: new Protocol.Rejected({
                method: "browsingContext.navigate",
                reason: "Unrecognized",
                code: "unknown error",
                description: "refused"
              })
            })
          const { facts, page, state } = yield* withPage({
            "browsingContext.navigate": Effect.suspend(() => {
              const call = calls++
              if (call === 0) return Effect.fail(rejected())
              if (call === 1) {
                return Effect.gen(function*() {
                  yield* Deferred.succeed(entered, undefined)
                  yield* Deferred.await(release)
                  return { navigation: "na", url: first }
                })
              }
              return Effect.gen(function*() {
                secondReserved = page.expected.list.find((entry) => entry.url === second)!.id
                startSecond()
                yield* Deferred.succeed(secondEntered, undefined)
                yield* Deferred.await(secondRelease)
                if (completion === "rejected") return yield* Effect.fail(rejected())
                return { navigation: "nb", url: second }
              })
            })
          })
          const handlers = Navigation.register(Kit.handlers<State.Event>())
          const event = (method: string, navigation: string, url: string) =>
            handlers.apply(method, { context: "C1", navigation, url, timestamp: 1 }, { state })
          startSecond = () => event("browsingContext.navigationStarted", "nb", second)
          const refused = yield* Navigation.navigate(state, page.id, refusedUrl, {
            referrer: Option.none(),
            referrerPolicy: Option.none()
          })
          const running = yield* Effect.forkChild(
            Navigation.navigate(state, page.id, first, { referrer: Option.none(), referrerPolicy: Option.none() })
          )
          yield* Deferred.await(entered)
          const firstReserved = page.expected.list.find((entry) => entry.url === first)!.id
          event("browsingContext.navigationStarted", "na", first)
          const errorUrl = "about:neterror?e=connectionFailure&u=" + encodeURIComponent(refusedUrl)
          event("browsingContext.navigationCommitted", "browser-refused", errorUrl)
          if (commitFirst) event("browsingContext.navigationCommitted", "na", first)
          const secondRunning = yield* Effect.forkChild(
            Navigation.navigate(state, page.id, second, { referrer: Option.none(), referrerPolicy: Option.none() })
          )
          yield* Deferred.await(secondEntered)
          if (!commitFirst) event("browsingContext.navigationCommitted", "na", first)
          if (completion === "interrupted") yield* Fiber.interrupt(secondRunning)
          else {
            yield* Deferred.succeed(secondRelease, undefined)
            assert.strictEqual(yield* Fiber.join(secondRunning), secondReserved)
          }
          yield* Deferred.succeed(release, undefined)
          assert.strictEqual(yield* Fiber.join(running), firstReserved)
          event("browsingContext.navigationCommitted", "nb", second)
          yield* state.buffer.flush
          const ended = facts.filter((fact) => fact._tag === "NavigationEnded")
          assert.deepStrictEqual(
            ended.filter((fact) => fact.navigation === firstReserved).map((fact) => fact.outcome._tag),
            [commitFirst ? "Committed" : "Superseded"]
          )
          assert.deepStrictEqual(
            ended.filter((fact) => fact.navigation === secondReserved).map((fact) => fact.outcome._tag),
            ["Committed"]
          )
          assert.deepStrictEqual(
            facts.filter((fact) => fact._tag === "NavigationStarted").map((fact) => fact.navigation),
            [refused, firstReserved, secondReserved!]
          )
          const documents = facts.filter((fact) => fact._tag === "DocumentCommitted")
          assert.deepStrictEqual(documents.find((fact) => fact.url === first)!.createdBy, {
            _tag: "Navigation",
            navigation: firstReserved
          })
          assert.strictEqual(errorNavigation(facts, documents.find((fact) => fact.url === errorUrl)!), refused)
          assert.deepStrictEqual(documents.at(-1)!.createdBy, { _tag: "Navigation", navigation: secondReserved! })
          assert.strictEqual(page.document!.url, second)
          assert.isEmpty(page.expected.list)
          assert.isEmpty(page.commandNavigations)
          assert.isEmpty(page.navigationCommands)
          assert.isEmpty(page.pendingTerminals)
          assert.isEmpty(page.navigations)
          assert.isEmpty(state.navigations)
        }))
    }
  }

  it.effect("clears queued starts and their retained command identities when the page closes", () =>
    Effect.gen(function*() {
      const first = "http://first.example/"
      const second = "http://second.example/"
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let calls = 0
      const { facts, page, state } = yield* withPage({
        "browsingContext.navigate": Effect.suspend(() =>
          ++calls === 1
            ? Effect.gen(function*() {
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
              return { navigation: "na", url: first }
            })
            : Effect.succeed({ navigation: "nb", url: second })
        )
      })
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      const event = (method: string, navigation: string, url: string) =>
        handlers.apply(method, { context: "C1", navigation, url, timestamp: 1 }, { state })
      const running = yield* Effect.forkChild(
        Navigation.navigate(state, page.id, first, { referrer: Option.none(), referrerPolicy: Option.none() })
      )
      yield* Deferred.await(entered)
      const firstReserved = page.expected.list[0]!.id
      event("browsingContext.navigationStarted", "na", first)
      event("browsingContext.navigationCommitted", "older", "about:neterror?e=dnsNotFound&u=http://older.example/")
      const secondReserved = yield* Navigation.navigate(state, page.id, second, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      event("browsingContext.navigationStarted", "nb", second)
      assert.strictEqual(state.navigations.get("nb")?.id, secondReserved)
      assert.isNotEmpty(page.pendingTerminals)
      const firstEntry = state.navigations.get("nb")!
      Tree.removeNavigable(state, page, new Target.PageClosed({ by: "command" }), "test")
      assert.isTrue(firstEntry.ended)
      yield* Deferred.succeed(release, undefined)
      assert.strictEqual(yield* Fiber.join(running), firstReserved)
      yield* state.buffer.flush
      assert.deepStrictEqual(facts.filter((fact) => fact._tag === "NavigationStarted").map((fact) => fact.navigation), [
        firstReserved,
        secondReserved
      ])
      assert.lengthOf(facts.filter((fact) => fact._tag === "DocumentCommitted"), 2)
      assert.isEmpty(page.expected.list)
      assert.isEmpty(page.commandNavigations)
      assert.isEmpty(page.navigationCommands)
      assert.isEmpty(page.pendingTerminals)
      assert.isEmpty(page.navigations)
      assert.isEmpty(state.navigations)
    }))

  it.effect("keeps an overlapping command's early error commit for that command when another navigation starts", () =>
    Effect.gen(function*() {
      const first = "http://first.example/"
      const second = "http://second.example/"
      const errorUrl = "about:neterror?e=dnsNotFound&u=" + encodeURIComponent(first)
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let calls = 0
      const { facts, page, state } = yield* withPage({
        "browsingContext.navigate": Effect.suspend(() =>
          ++calls === 1
            ? Effect.andThen(
              Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(release)),
              Effect.succeed({ navigation: "na", url: first })
            )
            : Effect.succeed({ navigation: "nb", url: second })
        )
      })
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      const event = (method: string, navigation: string, url: string) =>
        handlers.apply(method, { context: "C1", navigation, url, timestamp: 1 }, { state })
      // Synthesized ordering, not captured protocol traffic.
      // The first command's error page commits, unannounced, before the first command's reply.
      const running = yield* Effect.forkChild(
        Navigation.navigate(state, page.id, first, { referrer: Option.none(), referrerPolicy: Option.none() })
      )
      yield* Deferred.await(entered)
      event("browsingContext.navigationCommitted", "na", errorUrl)
      // A second command overlaps it; its navigation starts before the first command's reply.
      const reserved = yield* Navigation.navigate(state, page.id, second, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      event("browsingContext.navigationStarted", "nb", second)
      yield* Deferred.succeed(release, undefined)
      const refused = yield* Fiber.join(running)
      event("browsingContext.navigationCommitted", "nb", second)
      yield* state.buffer.flush
      const ended = (id: unknown) => facts.filter((fact) => fact._tag === "NavigationEnded" && fact.navigation === id)
      assert.lengthOf(ended(reserved), 1)
      // The first command's error page belongs to it: its navigation ends Failed, with that error document.
      assert.lengthOf(ended(refused), 1)
      const outcome = ended(refused)[0]!
      assert.strictEqual(outcome._tag === "NavigationEnded" && outcome.outcome._tag, "Failed")
      assert.isEmpty(page.commandNavigations)
    }))

  for (const kind of ["commit", "failure", "abort"] as const) {
    for (const completion of ["reply", "rejected", "interrupted"] as const) {
      for (const newerCommitsFirst of [false, true]) {
        it.effect(`retains an overlapping ${kind} until ${completion}, newer commit ${newerCommitsFirst ? "before" : "after"} completion`, () =>
          Effect.gen(function*() {
            const first = "http://first.example/"
            const second = "http://second.example/"
            const errorUrl = "about:neterror?e=dnsNotFound&u=" + encodeURIComponent(first)
            const entered = yield* Deferred.make<void>()
            const release = yield* Deferred.make<void>()
            let calls = 0
            const { facts, page, state } = yield* withPage({
              "browsingContext.navigate": Effect.suspend(() =>
                ++calls === 1
                  ? Effect.gen(function*() {
                    yield* Deferred.succeed(entered, undefined)
                    yield* Deferred.await(release)
                    if (completion === "rejected") {
                      return yield* Effect.fail(
                        new Protocol.ProtocolError({
                          reason: new Protocol.Rejected({
                            method: "browsingContext.navigate",
                            reason: "Unrecognized",
                            code: "unknown error",
                            description: "refused"
                          })
                        })
                      )
                    }
                    return { navigation: "na", url: first }
                  })
                  : Effect.succeed({ navigation: "nb", url: second })
              )
            })
            const handlers = Navigation.register(Kit.handlers<State.Event>())
            const event = (method: string, navigation: string, url: string) =>
              handlers.apply(method, { context: "C1", navigation, url, timestamp: 1 }, { state })
            const running = yield* Effect.forkChild(
              Navigation.navigate(state, page.id, first, { referrer: Option.none(), referrerPolicy: Option.none() })
            )
            yield* Deferred.await(entered)
            const firstReserved = page.expected.list[0]!.id
            if (kind !== "commit") {
              event(
                kind === "failure" ? "browsingContext.navigationFailed" : "browsingContext.navigationAborted",
                "na",
                first
              )
            }
            event("browsingContext.navigationCommitted", "na", errorUrl)
            const secondReserved = yield* Navigation.navigate(state, page.id, second, {
              referrer: Option.none(),
              referrerPolicy: Option.none()
            })
            event("browsingContext.navigationStarted", "nb", second)
            assert.isNotEmpty(page.pendingTerminals)
            if (newerCommitsFirst) {
              event("browsingContext.navigationCommitted", "nb", second)
              event("browsingContext.load", "nb", second)
              event("browsingContext.fragmentNavigated", "fragment", second + "#new")
            }
            if (completion === "interrupted") yield* Fiber.interrupt(running)
            else {
              yield* Deferred.succeed(release, undefined)
              assert.strictEqual(yield* Fiber.join(running), firstReserved)
            }
            if (!newerCommitsFirst) {
              event("browsingContext.navigationCommitted", "nb", second)
              event("browsingContext.load", "nb", second)
              event("browsingContext.fragmentNavigated", "fragment", second + "#new")
            }
            yield* state.buffer.flush
            const ended = facts.filter((fact) => fact._tag === "NavigationEnded")
            const firstEnded = ended.filter((fact) => fact.navigation === firstReserved)
            if (completion === "interrupted") assert.isEmpty(firstEnded)
            else {
              assert.lengthOf(firstEnded, 1)
              assert.strictEqual(firstEnded[0]!.outcome._tag, "Failed")
            }
            const secondEnded = ended.filter((fact) => fact.navigation === secondReserved)
            assert.lengthOf(secondEnded, 1)
            assert.strictEqual(secondEnded[0]!.outcome._tag, "Committed")
            const documents = facts.filter((fact) => fact._tag === "DocumentCommitted")
            const errorDocument = documents.find((fact) => fact.url === errorUrl)!
            assert.isDefined(errorDocument)
            if (completion === "interrupted") assert.isUndefined(errorNavigation(facts, errorDocument))
            else assert.strictEqual(errorNavigation(facts, errorDocument), firstReserved)
            assert.strictEqual(documents.at(-1)!.url, second)
            assert.strictEqual(page.document!.url, second + "#new")
            assert.isTrue(page.document!.complete)
            assert.deepStrictEqual(documents.at(-1)!.createdBy, { _tag: "Navigation", navigation: secondReserved })
            assert.isEmpty(page.expected.list)
            assert.isEmpty(page.commandNavigations)
            assert.isEmpty(page.navigationCommands)
            assert.isEmpty(page.pendingTerminals)
            assert.isUndefined(page.failedNavigation)
          }))
      }
    }
  }

  for (const mode of ["rejected", "unsupported", "interrupted", "removed"] as const) {
    it.effect(`cleans up navigation correlation when the command is ${mode}`, () =>
      Effect.gen(function*() {
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        let deliver = () => {}
        const url = "http://example.com/"
        const { facts, page, state } = yield* withPage({
          "browsingContext.navigate": Effect.gen(function*() {
            deliver()
            yield* Deferred.succeed(entered, undefined)
            if (mode === "interrupted" || mode === "removed") yield* Deferred.await(release)
            if (mode === "rejected") {
              return yield* Effect.fail(
                new Protocol.ProtocolError({
                  reason: new Protocol.Rejected({
                    method: "browsingContext.navigate",
                    reason: "Unrecognized",
                    code: "unknown error",
                    description: "refused"
                  })
                })
              )
            }
            if (mode === "unsupported") {
              return yield* Effect.fail(
                new Protocol.ProtocolError({
                  reason: new Protocol.Unsupported({ method: "browsingContext.navigate" })
                })
              )
            }
            return { navigation: "own", url }
          })
        })
        const handlers = Navigation.register(Kit.handlers<State.Event>())
        deliver = () =>
          handlers.apply("browsingContext.navigationCommitted", {
            context: "C1",
            navigation: "own",
            timestamp: 1,
            url: "about:neterror?e=dnsNotFound&u=" + encodeURIComponent(url)
          }, { state })
        const running = yield* Effect.forkChild(Effect.exit(
          Navigation.navigate(state, page.id, url, { referrer: Option.none(), referrerPolicy: Option.none() })
        ))
        yield* Deferred.await(entered)
        if (mode === "interrupted") yield* Fiber.interrupt(running)
        else {
          if (mode === "removed") {
            Tree.removeNavigable(state, page, new Target.PageClosed({ by: "command" }), "test")
            yield* Deferred.succeed(release, undefined)
          }
          const exit = yield* Fiber.join(running)
          assert.strictEqual(exit._tag, mode === "unsupported" ? "Failure" : "Success")
        }
        yield* state.buffer.flush
        assert.isEmpty(page.expected.list)
        assert.isEmpty(page.navigationCommands)
        assert.isEmpty(page.commandNavigations)
        assert.isEmpty(page.pendingTerminals)
        assert.isUndefined(page.failedNavigation)
        if (mode === "rejected") {
          const ended = facts.filter((fact) => fact._tag === "NavigationEnded")
          assert.lengthOf(ended, 1)
          assert.strictEqual(ended[0]!.outcome._tag, "Failed")
          const errorDocument = facts.find((fact) =>
            fact._tag === "DocumentCommitted" &&
            (fact.createdBy._tag === "ErrorPage" || fact.createdBy._tag === "UnattributedErrorPage")
          )
          assert.isDefined(errorDocument)
          assert.strictEqual(
            errorDocument!._tag === "DocumentCommitted" && errorNavigation(facts, errorDocument!),
            ended[0]!.navigation
          )
        }
      }))
  }

  for (const beforeReply of [true, false]) {
    it.effect(`keeps a failed navigation's late document with events ${beforeReply ? "before" : "after"} its reply`, () =>
      Effect.gen(function*() {
        let deliver = () => {}
        const url = "http://example.com/"
        const { facts, page, state } = yield* withPage({
          "browsingContext.navigate": Effect.sync(() => {
            if (beforeReply) deliver()
            return { navigation: "own", url }
          })
        })
        const handlers = Navigation.register(Kit.handlers<State.Event>())
        const event = (method: string, url: string) =>
          handlers.apply(method, { context: "C1", navigation: "own", timestamp: 1, url }, { state })
        deliver = () => {
          event("browsingContext.navigationFailed", url)
          event("browsingContext.navigationCommitted", "about:neterror?e=dnsNotFound&u=" + encodeURIComponent(url))
        }
        const reserved = yield* Navigation.navigate(state, page.id, url, {
          referrer: Option.none(),
          referrerPolicy: Option.none()
        })
        if (!beforeReply) deliver()
        yield* state.buffer.flush
        const ended = facts.filter((fact) => fact._tag === "NavigationEnded")
        assert.lengthOf(ended, 1)
        assert.strictEqual(ended[0]!.navigation, reserved)
        assert.strictEqual(ended[0]!.outcome._tag, "Failed")
        const document = facts.findLast((fact) => fact._tag === "DocumentCommitted")!
        assert.strictEqual(errorNavigation(facts, document), reserved)
        assert.isEmpty(page.commandNavigations)
        assert.isEmpty(page.pendingTerminals)
        assert.isUndefined(page.failedNavigation)
      }))
  }

  for (const beforeReply of [true, false]) {
    it.effect(`correlates a reload's unannounced error commit ${beforeReply ? "before" : "after"} its reply`, () =>
      Effect.gen(function*() {
        let deliver = () => {}
        const url = "http://example.com/"
        const { facts, page, state } = yield* withPage({
          "browsingContext.reload": Effect.sync(() => {
            if (beforeReply) deliver()
            return { navigation: "reload", url }
          })
        })
        page.document!.url = url
        const handlers = Navigation.register(Kit.handlers<State.Event>())
        deliver = () =>
          handlers.apply("browsingContext.navigationCommitted", {
            context: "C1",
            navigation: "reload",
            timestamp: 1,
            url: "about:neterror?e=dnsNotFound&u=" + encodeURIComponent(url)
          }, { state })
        const reserved = yield* Navigation.reload(state, page.id, { ignoreCache: false })
        if (!beforeReply) deliver()
        yield* state.buffer.flush
        const ended = facts.filter((fact) => fact._tag === "NavigationEnded")
        assert.lengthOf(ended, 1)
        assert.strictEqual(ended[0]!.navigation, reserved)
        assert.strictEqual(ended[0]!.outcome._tag, "Failed")
        const started = facts.filter((fact) => fact._tag === "NavigationStarted")
        assert.lengthOf(started, 1)
        assert.strictEqual(started[0]!.initiatedAs, "reload")
        assert.isEmpty(page.expected.list)
        assert.isEmpty(page.commandNavigations)
        assert.isEmpty(page.pendingTerminals)
      }))
  }

  it.effect("drops a reply binding when its page closes before the event", () =>
    Effect.gen(function*() {
      const { page, state } = yield* withPage({
        "browsingContext.navigate": { navigation: "own", url: "http://example.com/" }
      })
      yield* Navigation.navigate(state, page.id, "http://example.com/", {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      assert.strictEqual(page.commandNavigations.size, 1)
      Tree.removeNavigable(state, page, new Target.PageClosed({ by: "command" }), "test")
      assert.isEmpty(page.commandNavigations)
      assert.isEmpty(page.expected.list)
    }))

  it.effect("fails an operation on a page that ended as Gone, with why it ended", () =>
    Effect.gen(function*() {
      const { page, state } = yield* withPage()
      Tree.removeNavigable(state, page, new Target.PageClosed({ by: "command" }), "test")
      const error = yield* State.navigableById(state, page.id).pipe(Effect.flip)
      assert.deepStrictEqual(error.reason, {
        _tag: "Gone",
        target: { _tag: "Page", id: page.id },
        reason: new Target.PageClosed({ by: "command" })
      })
      const foreign = yield* State.navigableById(state, Kit.makeIds().navigable()).pipe(Effect.flip)
      assert.strictEqual(foreign.reason._tag, "Foreign")
    }))

  it.effect("fails the realm of a document that ended as Gone, and a realm that ended", () =>
    Effect.gen(function*() {
      const { document, page, realm, state } = yield* withPage()
      Tree.removeNavigable(state, page, new Target.PageClosed({ by: "command" }), "test")
      const replaced = yield* Evaluation.realm(state, document.id, { _tag: "Main" }).pipe(Effect.flip)
      assert.deepStrictEqual(replaced.reason, {
        _tag: "Gone",
        target: { _tag: "Document", id: document.id },
        reason: new Target.DocumentReplaced({})
      })
      const ended = yield* Evaluation.evaluate(state, realm.id, {
        functionDeclaration: "() => 1",
        arguments: [],
        awaitPromise: false,
        result: "value",
        userActivation: false
      }).pipe(Effect.flip)
      assert.strictEqual(ended.reason._tag, "Gone")
    }))

  it.effect("drops the pending realms of a page that is removed, reporting none of them", () =>
    Effect.gen(function*() {
      const { page, state } = yield* withPage()
      const pending: State.RealmEntry = {
        id: state.ids.realm(),
        bidi: "R2" as Script.Realm,
        aliases: new Set(),
        aliasIds: new Set(),
        navigable: page,
        world: { _tag: "Main" },
        origin: "null",
        ended: false,
        pending: true,
        delivered: false,
        held: [],
        workers: new Set(),
        heldMessages: new Map()
      }
      state.realms.set(pending.bidi, pending)
      state.realmsById.set(pending.id, pending)
      page.pendingRealms.push(pending)
      Tree.removeNavigable(state, page, new Target.PageClosed({ by: "command" }), "test")
      assert.isTrue(pending.ended)
      assert.isFalse(state.realms.has(pending.bidi))
      assert.isFalse(state.realmsById.has(pending.id))
      assert.strictEqual(page.pendingRealms.length, 0)
    }))

  it.effect("skips late handle release when the reply omits its required realm", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire)
      const fiber = yield* client.root.send(Script.evaluate({
        expression: "({})",
        target: { realm: "REQUEST" as Script.Realm },
        awaitPromise: false,
        resultOwnership: "root"
      })).pipe(Effect.forkChild)
      const sent = yield* browser.next
      yield* Fiber.interrupt(fiber)
      yield* browser.receive({
        type: "success",
        id: sent.id,
        result: { type: "success", result: { type: "object", handle: "H" } }
      })
      yield* browser.delivered
      assert.isTrue(Option.isNone(yield* browser.next.pipe(BrowserClock.timeoutOn(BrowserClock.live, 100))))
    }))

  for (const mode of ["consumed", "custom"] as const) {
    it.effect(`keeps BiDi ${mode} results under their caller's control`, () =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire)
        const late = yield* Deferred.make<Protocol.LateReply>()
        const fiber = yield* client.root.send(Script.evaluate({
          expression: "({})",
          target: { realm: "REQUEST" as Script.Realm },
          awaitPromise: false,
          resultOwnership: "root"
        })).pipe(
          Protocol.withLateReplyHandler((reply) => Deferred.succeed(late, reply).pipe(Effect.asVoid)),
          Effect.forkChild
        )
        const sent = yield* browser.next
        if (mode === "custom") yield* Fiber.interrupt(fiber)
        const result = { type: "success", realm: "REPLY", result: { type: "object", handle: "H" } }
        yield* browser.receive({ type: "success", id: sent.id, result })
        yield* browser.delivered
        if (mode === "consumed") assert.deepStrictEqual<unknown>(yield* Fiber.join(fiber), result)
        const cleanup = yield* browser.next.pipe(BrowserClock.timeoutOn(BrowserClock.live, 100))
        assert.isTrue(Option.isNone(cleanup))
        if (mode === "custom") {
          const reply = yield* Deferred.await(late)
          assert.deepStrictEqual(reply.result, result)
          const release = yield* reply.release.pipe(Effect.forkChild)
          const command = yield* browser.next
          assert.strictEqual(command.method, "script.disown")
          assert.deepStrictEqual(command.params, { handles: ["H"], target: { realm: "REPLY" } })
          yield* browser.receive({ type: "success", id: command.id, result: {} })
          yield* Fiber.join(release)
        }
      }))
  }

  for (const method of ["callFunction", "evaluate"] as const) {
    for (const kind of ["success", "exception"] as const) {
      for (const ending of ["interrupt", "timeout"] as const) {
        for (const ownership of ["root", "none"] as const) {
          it.effect(`late ${method} ${kind} after ${ending} with ${ownership} ownership`, () =>
            Effect.gen(function*() {
              const browser = yield* makeBrowser
              const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire)
              const common = {
                target: { realm: "REQUEST" as Script.Realm },
                awaitPromise: false,
                resultOwnership: ownership
              }
              const send = method === "evaluate"
                ? client.root.send(Script.evaluate({ ...common, expression: "({})" }))
                : client.root.send(Script.callFunction({ ...common, functionDeclaration: "() => ({})" }))
              const fiber = yield* send.pipe(
                Protocol.withCommandTimeout(ending === "timeout" ? "20 millis" : "30 seconds"),
                Effect.forkChild
              )
              const sent = yield* browser.next
              if (ending === "interrupt") yield* Fiber.interrupt(fiber)
              else yield* Fiber.await(fiber)
              const value = ownership === "root" ? { type: "object", handle: "LATE" } : { type: "undefined" }
              yield* browser.receive({
                type: "success",
                id: sent.id,
                result: kind === "success"
                  ? { type: kind, realm: "REPLY", result: value }
                  : {
                    type: kind,
                    realm: "REPLY",
                    exceptionDetails: {
                      exception: value,
                      text: "boom",
                      lineNumber: 0,
                      columnNumber: 0,
                      stackTrace: { callFrames: [] }
                    }
                  }
              })
              yield* browser.delivered
              const cleanup = yield* browser.next.pipe(BrowserClock.timeoutOn(BrowserClock.live, 100))
              if (ownership === "none") assert.isTrue(Option.isNone(cleanup))
              else {
                assert(Option.isSome(cleanup), "late root handle must be disowned")
                assert.strictEqual(cleanup.value.method, "script.disown")
                assert.deepStrictEqual(cleanup.value.params, { handles: ["LATE"], target: { realm: "REPLY" } })
                yield* browser.receive({ type: "success", id: cleanup.value.id, result: {} })
              }
            }))
        }
      }
    }
  }

  for (const ending of ["realm", "document", "page", "cancel", "reply"] as const) {
    it.effect(`settles a pending evaluation on ${ending} and cleans up late replies`, () =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire)
        const { page, realm, state } = yield* withPage({}, {}, client.root)
        const handlers = Evaluation.register(Kit.handlers<State.Event>())
        const running = yield* Evaluation.evaluate(state, realm.id, {
          functionDeclaration: "() => new Promise(() => {})",
          arguments: [],
          awaitPromise: true,
          result: "handle",
          userActivation: false
        }).pipe(Effect.result, Effect.forkChild)
        const sent = yield* browser.next
        // Another realm's event must neither end this call nor send it again.
        handlers.apply("script.realmDestroyed", { realm: "UNRELATED" }, { state })
        yield* state.buffer.flush
        assert.isUndefined(running.pollUnsafe())
        if (ending === "cancel") yield* Fiber.interrupt(running)
        else if (ending !== "reply") {
          if (ending === "realm") handlers.apply("script.realmDestroyed", { realm: realm.bidi }, { state })
          else if (ending === "document") {
            Tree.commit(
              state,
              page,
              "http://next.example/",
              "http://next.example",
              { _tag: "InitialBlank" },
              undefined,
              "test"
            )
            // A commit alone can preserve the initial blank document's realm.
            yield* state.buffer.flush
            assert.isUndefined(running.pollUnsafe())
            handlers.apply("script.realmDestroyed", { realm: realm.bidi }, { state })
          } else Tree.removeNavigable(state, page, new Target.PageClosed({ by: "command" }), "test")
          yield* state.buffer.flush
          const settled = yield* Fiber.join(running).pipe(BrowserClock.timeoutOn(BrowserClock.live, 1000))
          assert(Option.isSome(settled), "realm loss must end a call even without a protocol reply")
          assert.strictEqual(settled.value._tag, "Failure")
          if (settled.value._tag === "Failure") assert.strictEqual(settled.value.failure.reason._tag, "Gone")
        }
        yield* browser.receive({
          type: "success",
          id: sent.id,
          result: { type: "success", realm: realm.bidi, result: { type: "object", handle: "LATE" } }
        })
        yield* browser.delivered
        if (ending === "reply") {
          // An awaited object might be a thenable: a second call settles it, and the first result's handle goes
          const settle = yield* browser.next
          assert.strictEqual(settle.method, "script.callFunction")
          assert.deepStrictEqual((settle.params as { this: unknown }).this, { handle: "LATE" })
          yield* browser.receive({
            type: "success",
            id: settle.id,
            result: { type: "success", realm: realm.bidi, result: { type: "object", handle: "SETTLED" } }
          })
          const disown = yield* browser.next
          assert.strictEqual(disown.method, "script.disown")
          assert.deepStrictEqual((disown.params as { handles: unknown }).handles, ["LATE"])
          yield* browser.receive({ type: "success", id: disown.id, result: {} })
          const result = yield* Fiber.join(running)
          assert.strictEqual(result._tag, "Success")
          assert.strictEqual(state.handles.size, 1)
          handlers.apply("script.realmDestroyed", { realm: realm.bidi }, { state })
          yield* state.buffer.flush
        } else {
          assert.strictEqual(state.handles.size, 0)
          const cleanup = yield* browser.next.pipe(BrowserClock.timeoutOn(BrowserClock.live, 1000))
          assert(Option.isSome(cleanup), "abandoned root handles must use protocol late-reply cleanup")
          assert.strictEqual(cleanup.value.method, "script.disown")
          yield* browser.receive({ type: "success", id: cleanup.value.id, result: {} })
        }
      }))
  }

  for (const answer of ["result", "refusal"] as const) {
    it.effect(`a call whose page closed under it takes the browser's ${answer}, which comes after the realm's end`, () =>
      Effect.gen(function*() {
        const browser = yield* makeBrowser
        const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire)
        const { page, realm, state } = yield* withPage({}, {}, client.root)
        const running = yield* Evaluation.evaluate(state, realm.id, {
          functionDeclaration: "() => { window.close(); return 'ran' }",
          arguments: [],
          awaitPromise: true,
          result: "value",
          userActivation: false
        }).pipe(Effect.result, Effect.forkChild)
        const sent = yield* browser.next
        Tree.removeNavigable(state, page, new Target.PageClosed({ by: "script" }), "test")
        yield* state.buffer.flush
        yield* browser.receive(
          answer === "result"
            ? {
              type: "success",
              id: sent.id,
              result: { type: "success", realm: realm.bidi, result: { type: "string", value: "ran" } }
            }
            : { type: "error", id: sent.id, error: "no such frame", message: "BrowsingContext does no longer exist" }
        )
        const settled = yield* Fiber.join(running).pipe(BrowserClock.timeoutOn(BrowserClock.live, 1000))
        assert(Option.isSome(settled), "the browser's answer must end the call")
        if (answer === "result") {
          assert(settled.value._tag === "Success")
          assert.deepStrictEqual(settled.value.success, { _tag: "Value", value: { type: "string", value: "ran" } })
        } else {
          assert(settled.value._tag === "Failure")
          const reason = settled.value.failure.reason
          assert(reason._tag === "Gone")
          assert.deepStrictEqual(reason.reason, new Target.PageClosed({ by: "script" }))
        }
      }))
  }

  it.effect("preserves the command timeout when a closed page's evaluation reply misses its deadline", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const replyClock = yield* Effect.service(Clock.Clock)
      const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire, { replyClock })
      const { page, realm, state } = yield* withPage({}, {}, client.root)
      const running = yield* Evaluation.evaluate(state, realm.id, {
        functionDeclaration: "() => { window.close(); return new Promise(() => {}) }",
        arguments: [],
        awaitPromise: true,
        result: "value",
        userActivation: false
      }).pipe(Protocol.withCommandTimeout("100 millis"), Effect.flip, Effect.forkChild)
      const sent = yield* browser.next
      Tree.removeNavigable(state, page, new Target.PageClosed({ by: "script" }), "test")
      yield* state.buffer.flush
      assert.isUndefined(running.pollUnsafe())
      yield* TestClock.adjust("100 millis")
      const failure = yield* Fiber.join(running)
      yield* browser.receive({
        type: "error",
        id: sent.id,
        error: "no such frame",
        message: "BrowsingContext does no longer exist"
      })
      assert.strictEqual(failure.reason._tag, "Protocol")
      if (failure.reason._tag === "Protocol") assert.strictEqual(failure.reason.error.reason._tag, "NoReply")
    }))

  it.effect("refuses a call in a realm that ended before it, sending nothing", () =>
    Effect.gen(function*() {
      const methods: Array<string> = []
      const { page, realm, state } = yield* withPage({}, {
        "script.callFunction": () => {
          methods.push("script.callFunction")
          return new Protocol.ProtocolError({ reason: new Protocol.Unsupported({ method: "script.callFunction" }) })
        }
      })
      Tree.removeNavigable(state, page, new Target.PageClosed({ by: "script" }), "test")
      yield* state.buffer.flush
      const failure = yield* Evaluation.evaluate(state, realm.id, {
        functionDeclaration: "() => 1",
        arguments: [],
        awaitPromise: true,
        result: "value",
        userActivation: false
      }).pipe(Effect.flip)
      assert.strictEqual(failure.reason._tag, "Gone")
      assert.deepStrictEqual(methods, [])
    }))

  it.effect("disowns a root-owned handle returned after evaluation was interrupted", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire)
      const { realm, state } = yield* withPage({}, {}, client.root)
      const evaluation = yield* Evaluation.evaluate(state, realm.id, {
        functionDeclaration: "() => ({})",
        arguments: [],
        awaitPromise: false,
        result: "handle",
        userActivation: false
      }).pipe(Effect.forkChild)
      const sent = yield* browser.next
      assert.strictEqual(sent.method, "script.callFunction")
      assert.strictEqual(sent.params?.resultOwnership, "root")
      yield* Fiber.interrupt(evaluation)
      yield* browser.receive({
        type: "success",
        id: sent.id,
        result: { type: "success", realm: realm.bidi, result: { type: "object", handle: "H1" } }
      })
      yield* browser.delivered
      // The caller has no handle to release; cleanup must use the late reply's remote handle and realm.
      assert.strictEqual(state.handles.size, 0)
      const cleanup = yield* browser.next.pipe(BrowserClock.timeoutOn(BrowserClock.live, 1000))
      assert(Option.isSome(cleanup), "the abandoned root-owned handle must be disowned while its realm is live")
      assert.strictEqual(cleanup.value.method, "script.disown")
      assert.deepStrictEqual(cleanup.value.params, { handles: ["H1"], target: { realm: realm.bidi } })
      yield* browser.receive({ type: "success", id: cleanup.value.id, result: {} })
    }))

  it.effect("disowns the root-owned exception of a call whose reply it consumed", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire)
      const { realm, state } = yield* withPage({}, {}, client.root)
      const evaluation = yield* Evaluation.evaluate(state, realm.id, {
        functionDeclaration: "() => { throw new Error('boom') }",
        arguments: [],
        awaitPromise: false,
        result: "handle",
        userActivation: false
      }).pipe(Effect.forkChild)
      const sent = yield* browser.next
      assert.strictEqual(sent.params?.resultOwnership, "root")
      yield* browser.receive({
        type: "success",
        id: sent.id,
        result: {
          type: "exception",
          realm: realm.bidi,
          exceptionDetails: {
            exception: { type: "error", handle: "E1" },
            text: "Error: boom",
            lineNumber: 0,
            columnNumber: 0,
            stackTrace: { callFrames: [] }
          }
        }
      })
      const read = yield* browser.next
      assert.deepStrictEqual(read.params?.this, { handle: "E1" })
      // The declaration has 33 characters, so Firefox's call of it is at column 37 of its one line
      const stack = "run@https://example.test/app.js:3:9\n@https://example.test/:1:36\n@https://example.test/:1:37\n"
      yield* browser.receive({
        type: "success",
        id: read.id,
        result: {
          type: "success",
          realm: realm.bidi,
          result: { type: "array", value: ["Error", "boom", stack].map((value) => ({ type: "string", value })) }
        }
      })
      yield* browser.delivered
      const result = yield* Fiber.join(evaluation)
      assert.strictEqual(result._tag, "Exception")
      assert.deepStrictEqual(
        result._tag === "Exception" ? result.stack : undefined,
        Option.some("Error: boom\n    at run (https://example.test/app.js:3:9)\n    at https://example.test/:1:36")
      )
      // The caller gets no handle for the exception, so nothing else can ever release it.
      assert.deepStrictEqual(result._tag === "Exception" ? result.exception : undefined, {
        type: "error",
        handle: undefined
      })
      const cleanup = yield* browser.next.pipe(BrowserClock.timeoutOn(BrowserClock.live, 200))
      assert(Option.isSome(cleanup), "a root-owned exception nobody can reach must be disowned")
      assert.strictEqual(cleanup.value.method, "script.disown")
      assert.deepStrictEqual(cleanup.value.params, { handles: ["E1"], target: { realm: realm.bidi } })
      yield* browser.receive({ type: "success", id: cleanup.value.id, result: {} })
    }))

  it.effect("keeps the connection when a hand-written release's parameters overlap", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire)
      const make = Protocol.command("probe.make", undefined, Schema.Unknown, {
        status: "stable",
        createsResource: true,
        release: [{
          method: "probe.free",
          param: "id",
          from: "/id",
          paramsFrom: { "/target": "/realm", "/target/realm": "/realm" }
        }]
      })
      const fiber = yield* client.root.send(make()).pipe(Effect.forkChild)
      const sent = yield* browser.next
      yield* Fiber.interrupt(fiber)
      yield* browser.receive({ type: "success", id: sent.id, result: { id: "I", realm: "R" } })
      yield* browser.delivered
      const after = yield* client.root.send(
        Protocol.command("probe.after", undefined, Schema.Unknown, {
          status: "stable"
        })()
      ).pipe(Effect.forkChild)
      const next = yield* browser.next
      const command = next.method === "probe.free" ? yield* browser.next : next
      assert.strictEqual(command.method, "probe.after")
      yield* browser.receive({ type: "success", id: command.id, result: {} })
      yield* Fiber.join(after)
    }))
  for (const kind of ["success", "none", "handleless", "release", "failure", "interruption"] as const) {
    it.effect(`preserves evaluation ownership with ${kind} cleanup`, () =>
      Effect.gen(function*() {
        const entered = yield* Deferred.make<void>()
        const interrupted = yield* Deferred.make<void>()
        yield* Effect.scoped(
          Effect.gen(function*() {
            const cleanup = Effect.gen(function*() {
              assert.deepStrictEqual(yield* Effect.service(Deadline.CurrentDeadline), Option.none())
              yield* Deferred.succeed(entered, undefined)
              if (kind === "interruption") {
                return yield* Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)))
              }
            })
            const { realm, sent, state, commands } = yield* withPage(
              {
                "script.callFunction": kind === "success"
                  ? { type: "success", realm: "R2", result: { type: "object", handle: "H1" } }
                  : {
                    type: "exception",
                    realm: "R2",
                    exceptionDetails: {
                      text: "Error: boom",
                      exception: kind === "handleless" ? { type: "error" } : { type: "error", handle: "E1" },
                      lineNumber: 0,
                      columnNumber: 0,
                      stackTrace: { callFrames: [] }
                    }
                  },
                "script.disown": cleanup
              },
              kind === "failure"
                ? {
                  "script.disown": () =>
                    new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "targetDestroyed" }) })
                }
                : {}
            )
            const result = yield* Evaluation.evaluate(state, realm.id, {
              functionDeclaration: "() => { throw new Error('boom') }",
              arguments: [],
              awaitPromise: false,
              result: kind === "none" ? "value" : "handle",
              userActivation: false
            })
            if (kind === "success") {
              assert.strictEqual(result._tag, "Value")
              assert.strictEqual(state.handles.size, 1)
              assert.strictEqual([...state.handles.values()][0]?.handle, "H1")
            } else {
              assert.deepStrictEqual(result, {
                _tag: "Exception",
                text: "Error: boom",
                exception: { type: "error", handle: undefined },
                stack: Option.none()
              })
              assert.strictEqual(state.handles.size, 0)
            }
            if (kind === "interruption") yield* Deferred.await(entered)
            yield* Effect.yieldNow
            if (kind === "release" || kind === "failure" || kind === "interruption") {
              assert.deepStrictEqual(commands[2]?.params, { handles: ["E1"], target: { realm: "R2" } })
            }
            // The second call reads the Error's stack, before its handle goes
            assert.deepStrictEqual(
              sent,
              kind === "release" || kind === "failure" || kind === "interruption"
                ? ["script.callFunction", "script.callFunction", "script.disown"]
                : ["script.callFunction"]
            )
          }).pipe(Effect.provideService(
            Deadline.CurrentDeadline,
            Option.some(0 as MonotonicInstant.MonotonicInstant)
          ))
        )
        if (kind === "interruption") yield* Deferred.await(interrupted)
      }))
  }

  it.effect("fails a handle it doesn't hold as Gone, and sends nothing", () =>
    Effect.gen(function*() {
      const { realm, sent, state } = yield* withPage()
      const call = (handle: Adapter.HandleId) =>
        Evaluation.evaluate(state, realm.id, {
          functionDeclaration: "(object) => typeof object",
          arguments: [{ _tag: "Handle", handle }],
          awaitPromise: false,
          result: "value",
          userActivation: false
        }).pipe(Effect.flip)
      const released = yield* call(state.ids.handle())
      assert.deepStrictEqual(released.reason, {
        _tag: "Gone",
        target: { _tag: "Realm", id: realm.id },
        reason: new Target.RealmDestroyed({})
      })
      const foreign = yield* call(Kit.makeIds().handle())
      assert.strictEqual(foreign.reason._tag, "Foreign")
      assert.deepStrictEqual(sent, [])
    }))

  it.effect("fails a call cut short when its page closes as Gone, and any other failure as the protocol's", () =>
    Effect.gen(function*() {
      const call = {
        functionDeclaration: "() => 1",
        arguments: [],
        awaitPromise: false,
        result: "value",
        userActivation: false
      } as const
      const refused = () =>
        new Protocol.ProtocolError({ reason: new Protocol.Unsupported({ method: "script.callFunction" }) })
      // The realm ends while the call is in flight, and the browser answers it with an error
      let ending: State.RealmEntry | undefined
      const cut = yield* withPage({}, {
        "script.callFunction": () => {
          if (ending !== undefined) ending.ended = true
          return refused()
        }
      })
      ending = cut.realm
      const ended = yield* Evaluation.evaluate(cut.state, cut.realm.id, call).pipe(Effect.flip)
      assert.deepStrictEqual(ended.reason, {
        _tag: "Gone",
        target: { _tag: "Realm", id: cut.realm.id },
        reason: new Target.RealmDestroyed({})
      })
      // The session ending is the page's closing, too
      const closed = yield* withPage({}, {
        "script.callFunction": () =>
          new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "targetDestroyed" }) })
      })
      const sessionEnded = yield* Evaluation.evaluate(closed.state, closed.realm.id, call).pipe(Effect.flip)
      assert.strictEqual(sessionEnded.reason._tag, "Gone")
      // A refusal from a realm that is still there is the protocol's own error
      const live = yield* withPage({}, { "script.callFunction": refused })
      const unsupported = yield* Evaluation.evaluate(live.state, live.realm.id, call).pipe(Effect.flip)
      assert.strictEqual(unsupported.reason._tag, "Unsupported")
    }))

  it.effect("fails a screenshot whose base64 doesn't decode, rather than giving empty bytes", () =>
    Effect.gen(function*() {
      const { page, state } = yield* withPage({ "browsingContext.captureScreenshot": { data: "not base64!" } })
      const error = yield* Capture.screenshot(state, page.id, {
        format: "png",
        quality: Option.none(),
        clip: Option.none(),
        fullPage: false,
        scale: "device",
        omitBackground: false,
        clipScale: 1
      }).pipe(Effect.flip)
      assert.strictEqual(error.reason._tag, "Protocol")
    }))

  it.effect("ignores omitBackground for JPEG screenshots and keeps refusing it for PNG and WebP", () =>
    Effect.gen(function*() {
      const { commands, page, sent, state } = yield* withPage({
        "browsingContext.captureScreenshot": { data: "AA==" }
      })
      const jpeg = yield* Capture.screenshot(state, page.id, {
        format: "jpeg",
        quality: Option.some(90),
        clip: Option.none(),
        fullPage: false,
        scale: "device",
        omitBackground: true,
        clipScale: 1
      })
      assert.deepStrictEqual(Array.from(jpeg), [0])
      assert.deepStrictEqual(sent, ["browsingContext.captureScreenshot"])
      assert.deepInclude(commands[0]!.params as Record<string, unknown>, {
        format: { type: "image/jpeg", quality: 0.9 }
      })
      for (
        const [format, quality] of [
          ["png", Option.none()],
          ["webp", Option.some(90)]
        ] as const
      ) {
        const error = yield* Capture.screenshot(state, page.id, {
          format,
          quality,
          clip: Option.none(),
          fullPage: false,
          scale: "device",
          omitBackground: true,
          clipScale: 1
        }).pipe(Effect.flip)
        assert.deepInclude(error.reason, { _tag: "Unsupported", capability: "screenshot.omitBackground" })
      }
      assert.lengthOf(sent, 1)
    }))
})

it.effect("does not reuse a blank tab missing with its page from a rebuilt tree", () =>
  Effect.gen(function*() {
    const { page, state } = yield* withPage()
    const windows = Windows.of(state)
    // A reused window was closed while events were lost. The fresh tree has neither tab.
    windows.pages.set(page.bidi, "blank")
    windows.blanks.add("blank")
    Tree.reconcile(state, { contexts: [] })
    assert.isTrue(page.removed)
    assert.isUndefined(Windows.take(state), "the next page must not reference a blank tab absent from the tree")
  }))

it.effect("keeps reusing a blank tab a rebuilt tree lists, though its page is missing", () =>
  Effect.gen(function*() {
    const { page, state } = yield* withPage()
    const windows = Windows.of(state)
    windows.pages.set(page.bidi, "blank")
    windows.blanks.add("blank")
    Tree.reconcile(state, {
      contexts: [{
        context: "blank" as BrowsingContext.BrowsingContext,
        userContext: "default" as BrowsingContext.Info["userContext"],
        originalOpener: null,
        clientWindow: "window" as BrowsingContext.Info["clientWindow"],
        url: "about:blank",
        children: [],
        parent: null
      }]
    })
    assert.isTrue(page.removed)
    assert.isFalse(state.navigables.has("blank"), "the blank tab stays hidden")
    assert.strictEqual(Windows.take(state), "blank", "the window it keeps is idle")
  }))

it.effect("keeps a blank tab whose creation answered after the rebuilt tree was asked for", () =>
  Effect.gen(function*() {
    const { state } = yield* withPage()
    const windows = Windows.of(state)
    windows.blanks.add("blank")
    windows.idle.push("blank")
    Tree.reconcile(state, { contexts: [] }, new Set())
    assert.isTrue(windows.blanks.has("blank"))
    assert.strictEqual(Windows.take(state), "blank")
  }))

it.effect("forgets a page's window when its context's removal answers before the page's contextDestroyed", () =>
  Effect.gen(function*() {
    let state!: State.State
    const handlers = Contexts.register(Kit.handlers<State.Event>())
    const info = {
      context: "alone" as BrowsingContext.BrowsingContext,
      userContext: "removed" as BrowsingContext.Info["userContext"],
      originalOpener: null,
      clientWindow: "window" as BrowsingContext.Info["clientWindow"],
      url: "about:blank",
      children: null,
      parent: null
    }
    const world = yield* withPage({
      "browser.createUserContext": { userContext: "removed" },
      "browsingContext.create": Effect.sync(() => {
        handlers.apply("browsingContext.contextCreated", info, { state })
        return { context: "alone" }
      }),
      // Firefox 158 answers before the page alone in its window reports its end, about 40 ms later
      "browser.removeUserContext": {}
    })
    state = world.state
    const id = yield* Contexts.createUserContext(state, { proxy: Option.none(), acceptInsecureCerts: false })
    yield* Contexts.createPage(state, id)
    assert.isTrue(Windows.of(state).pages.has("alone"), "the page is alone in a window Strider opened")
    yield* Contexts.removeUserContext(state, id)
    handlers.apply("browsingContext.contextDestroyed", info, { state })
    assert.isFalse(state.navigables.has("alone"))
    assert.isFalse(Windows.of(state).pages.has("alone"), "the removed page's window is still recorded")
  }))

it.effect("idles a reused window's blank tab when its page's context removal answers before the page's contextDestroyed", () =>
  Effect.gen(function*() {
    let state!: State.State
    const handlers = Contexts.register(Kit.handlers<State.Event>())
    const info = {
      context: "reusing" as BrowsingContext.BrowsingContext,
      userContext: "removed" as BrowsingContext.Info["userContext"],
      originalOpener: null,
      clientWindow: "window" as BrowsingContext.Info["clientWindow"],
      url: "about:blank",
      children: null,
      parent: null
    }
    const world = yield* withPage({
      "browser.createUserContext": { userContext: "removed" },
      "browsingContext.create": Effect.sync(() => {
        handlers.apply("browsingContext.contextCreated", info, { state })
        return { context: "reusing" }
      }),
      "browser.removeUserContext": {}
    })
    state = world.state
    // An idle window, kept by its blank tab, which the page reuses
    Windows.of(state).blanks.add("blank")
    Windows.of(state).idle.push("blank")
    const id = yield* Contexts.createUserContext(state, { proxy: Option.none(), acceptInsecureCerts: false })
    yield* Contexts.createPage(state, id)
    assert.strictEqual(Windows.of(state).pages.get("reusing"), "blank", "the page reuses the idle window")
    assert.deepStrictEqual(Windows.of(state).idle, [])
    yield* Contexts.removeUserContext(state, id)
    handlers.apply("browsingContext.contextDestroyed", info, { state })
    assert.isFalse(Windows.of(state).pages.has("reusing"))
    assert.deepStrictEqual(Windows.of(state).idle, ["blank"], "the window is idle again")
  }))

it.effect("removes a context's proxy auth interceptor and attempts, retaining only the browser-cache binding", () =>
  Effect.gen(function*() {
    const { state, commands } = yield* withPage({
      "browser.createUserContext": { userContext: "proxy-context" },
      "network.addIntercept": { intercept: "proxy-intercept" }
    })
    const id = yield* Contexts.createUserContext(state, {
      proxy: Option.some({
        scheme: "http",
        server: "proxy.test:8080",
        bypass: [],
        credentials: { username: "user", password: Redacted.make("fixture-password") }
      }),
      acceptInsecureCerts: false
    })
    const entry = state.contexts.get(id)!
    entry.proxyAttempts!.add("request")
    yield* Contexts.removeUserContext(state, id)
    assert.strictEqual(entry.proxyAttempts?.size, 0)
    assert.isUndefined(entry.proxyIntercept)
    assert.isUndefined(entry.proxy)
    assert.isTrue(
      commands.some((command) =>
        command.method === "network.removeIntercept" &&
        (command.params as { intercept: string }).intercept === "proxy-intercept"
      )
    )
    assert.isTrue(state.proxyBindings.has("http://proxy.test:8080"))
    State.releaseProxy(state)
    assert.strictEqual(state.proxyBindings.size, 0)
  }))

it.effect("releases a Firefox proxy credential binding when its context is never created", () =>
  Effect.gen(function*() {
    // The browser refuses the first creation, so no context ever authenticated with these credentials
    // and Firefox's proxy authentication cache holds nothing for the endpoint.
    let refuse = true
    const { state } = yield* withPage({
      "browser.createUserContext": Effect.suspend(() =>
        refuse
          ? Effect.fail(
            new Protocol.ProtocolError({ reason: new Protocol.Unsupported({ method: "browser.createUserContext" }) })
          )
          : Effect.succeed({ userContext: "proxy-context" })
      ),
      "network.addIntercept": { intercept: "proxy-intercept" }
    })
    const create = (password: string) =>
      Contexts.createUserContext(state, {
        proxy: Option.some({
          scheme: "http",
          server: "proxy.test:8080",
          bypass: [],
          credentials: { username: "user", password: Redacted.make(password) }
        }),
        acceptInsecureCerts: false
      })
    yield* create("mistyped-password").pipe(Effect.flip)
    refuse = false
    // Correcting the password must not be refused as a conflict with a binding nothing used.
    yield* create("corrected-password")
  }))

it("recovers only the first website challenge, including escaped realms", () => {
  assert.deepStrictEqual(
    Obligations.websiteChallenge("Basic realm=\"site\\\"realm\", charset=\"UTF-8\", Digest realm=\"other\""),
    { scheme: "Basic", realm: "site\"realm" }
  )
  assert.deepStrictEqual(Obligations.websiteChallenge("Negotiate token==, Basic realm=\"other\""), {
    scheme: "Negotiate",
    realm: ""
  })
  assert.isUndefined(Obligations.websiteChallenge(""))
})

for (const configured of [true, false]) {
  it.effect(`keeps website auth routes separate with proxy credentials ${configured ? "configured" : "omitted"}`, () =>
    Effect.gen(function*() {
      const { state, page, commands, facts } = yield* withPage()
      if (configured) {
        page.context.proxy = {
          scheme: "http",
          server: "proxy.test:8080",
          bypass: [],
          credentials: { username: "proxy-user", password: Redacted.make("proxy-password") }
        }
      }
      const registration = state.ids.registration()
      state.intercepts.set(registration, {
        registration,
        bidi: "website-auth" as State.InterceptEntry["bidi"],
        scope: { _tag: "Browser" },
        globs: [],
        phases: ["auth"]
      })
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const params = {
        context: "C1",
        userContext: "default",
        navigation: null,
        timestamp: 1,
        redirectCount: 0,
        isBlocked: false,
        request: {
          request: "ambiguous",
          url: "http://site.test/",
          method: "GET",
          headers: [],
          destination: "document",
          bodySize: 0
        }
      }
      handlers.apply("network.beforeRequestSent", params, { state })
      handlers.apply("network.authRequired", {
        ...params,
        isBlocked: true,
        intercepts: ["website-auth"],
        response: {
          status: 407,
          headers: [
            { name: "Proxy-Authenticate", value: { type: "string", value: "Basic realm=\"spoofed\"" } },
            { name: "WWW-Authenticate", value: { type: "string", value: "Basic realm=\"website\"" } }
          ],
          authChallenges: configured ? [{ scheme: "Basic", realm: "spoofed" }] : undefined
        }
      }, { state })
      yield* state.buffer.flush
      assert.isFalse(commands.some((command) => command.method === "network.continueWithAuth"))
      const fact = facts.find((fact) => fact._tag === "ObligationOpened" && fact.subject._tag === "PausedRequest")
      assert.isDefined(fact)
      if (fact?._tag === "ObligationOpened" && fact.subject._tag === "PausedRequest") {
        assert.isUndefined(fact.subject.authSource, "conflicting 407 headers cannot identify a website")
        assert.deepStrictEqual(
          fact.subject.challenge,
          configured ? Option.some({ origin: "http://site.test", scheme: "Basic", realm: "website" }) : Option.none()
        )
      }
      assert.isUndefined(page.context.proxyAttempts)
    }))
}

for (
  const sample of [
    {
      name: "a website 401 with only a proxy header",
      status: 401,
      proxy: true,
      website: false,
      attempted: false,
      source: undefined
    },
    {
      name: "a proxy 407 with conflicting headers",
      status: 407,
      proxy: true,
      website: true,
      attempted: true,
      source: undefined
    },
    {
      name: "an unconfirmed 407 with only a website header",
      status: 407,
      proxy: false,
      website: true,
      attempted: false,
      source: undefined
    },
    {
      name: "a website 401 with an extra proxy header",
      status: 401,
      proxy: true,
      website: true,
      attempted: false,
      source: "server"
    },
    {
      name: "a stale 407 after this request's proxy authentication",
      status: 407,
      proxy: false,
      website: true,
      attempted: true,
      source: "server"
    }
  ] as const
) {
  it.effect(`classifies conservatively: ${sample.name}`, () =>
    Effect.gen(function*() {
      const { state, page, commands, facts } = yield* withPage()
      page.context.proxy = {
        scheme: "http",
        server: "proxy.test:8080",
        bypass: [],
        credentials: { username: "proxy-user", password: Redacted.make("proxy-secret") }
      }
      if (sample.attempted) page.context.proxyAttempts = new Set(["challenge"])
      const registration = state.ids.registration()
      state.intercepts.set(registration, {
        registration,
        bidi: "auth" as State.InterceptEntry["bidi"],
        scope: { _tag: "Browser" },
        globs: [],
        phases: ["auth"]
      })
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const params = {
        context: "C1",
        userContext: "default",
        navigation: null,
        timestamp: 1,
        redirectCount: 0,
        isBlocked: false,
        request: {
          request: "challenge",
          url: "http://site.test/",
          method: "GET",
          headers: [],
          destination: "document",
          bodySize: 0
        }
      }
      handlers.apply("network.beforeRequestSent", params, { state })
      handlers.apply("network.authRequired", {
        ...params,
        isBlocked: true,
        intercepts: ["auth"],
        response: {
          status: sample.status,
          headers: [
            ...(sample.proxy
              ? [{ name: "Proxy-Authenticate", value: { type: "string", value: "Basic realm=\"proxy\"" } }]
              : []),
            ...(sample.website
              ? [{ name: "WWW-Authenticate", value: { type: "string", value: "Basic realm=\"website\"" } }]
              : [])
          ],
          authChallenges: sample.proxy ? [{ scheme: "Basic", realm: "proxy" }] : []
        }
      }, { state })
      yield* state.buffer.flush
      assert.isFalse(commands.some((command) =>
        command.method === "network.continueWithAuth" &&
        (command.params as { action?: string }).action === "provideCredentials"
      ))
      const fact = facts.find((fact) => fact._tag === "ObligationOpened" && fact.subject._tag === "PausedRequest")
      assert.isDefined(fact)
      if (fact?._tag === "ObligationOpened" && fact.subject._tag === "PausedRequest") {
        assert.strictEqual(fact.subject.authSource, sample.source)
      }
    }))
}

describe("Firefox proxy reservation lifetime", () => {
  const options = (password: string): Adapter.UserContextOptions => ({
    proxy: Option.some({
      scheme: "http",
      server: "proxy.test:8080",
      bypass: [],
      credentials: { username: "user", password: Redacted.make(password) }
    }),
    acceptInsecureCerts: false
  })
  const refused = () =>
    new Protocol.ProtocolError({ reason: new Protocol.Unsupported({ method: "browser.createUserContext" }) })
  const uncertain = () =>
    new Protocol.ProtocolError({
      reason: new Protocol.NoReply({ method: "browser.createUserContext", timeout: Duration.seconds(1) })
    })

  for (const otherSucceeds of [true, false]) {
    it.effect(`releases only its own concurrent reservation when the other creation ${otherSucceeds ? "succeeds" : "fails"}`, () =>
      Effect.gen(function*() {
        const first = yield* Deferred.make<void>()
        const firstEntered = yield* Deferred.make<void>()
        const second = yield* Deferred.make<void>()
        const entered = yield* Deferred.make<void>()
        let calls = 0
        const { state } = yield* withPage({
          "browser.createUserContext": Effect.suspend(() => {
            const call = ++calls
            if (call === 1) {
              return Deferred.succeed(firstEntered, undefined).pipe(
                Effect.andThen(Deferred.await(first)),
                Effect.andThen(Effect.fail(refused()))
              )
            }
            if (call === 2) {
              return Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(second)),
                Effect.andThen(otherSucceeds ? Effect.succeed({ userContext: "second" }) : Effect.fail(refused()))
              )
            }
            return Effect.succeed({ userContext: "corrected" })
          }),
          "network.addIntercept": { intercept: "auth" }
        })
        const a = yield* Effect.forkChild(Contexts.createUserContext(state, options("same")).pipe(Effect.exit))
        yield* Deferred.await(firstEntered)
        const b = yield* Effect.forkChild(Contexts.createUserContext(state, options("same")).pipe(Effect.exit))
        yield* Deferred.await(entered)
        yield* Deferred.succeed(first, undefined)
        yield* Fiber.join(a)
        const conflict = yield* Contexts.createUserContext(state, options("different")).pipe(Effect.flip)
        assert.strictEqual(conflict.reason._tag, "Unsupported")
        assert.strictEqual(calls, 2)
        yield* Deferred.succeed(second, undefined)
        yield* Fiber.join(b)
        if (otherSucceeds) {
          const retained = yield* Contexts.createUserContext(state, options("different")).pipe(Effect.flip)
          assert.strictEqual(retained.reason._tag, "Unsupported")
        } else yield* Contexts.createUserContext(state, options("different"))
      }))
  }

  it.effect("retains an earlier successful binding after another creation is rejected", () =>
    Effect.gen(function*() {
      let reject = false
      const { state } = yield* withPage({
        "browser.createUserContext": Effect.suspend(() =>
          reject ? Effect.fail(refused()) : Effect.succeed({ userContext: "created" })
        ),
        "network.addIntercept": { intercept: "auth" }
      })
      yield* Contexts.createUserContext(state, options("same"))
      reject = true
      yield* Contexts.createUserContext(state, options("same")).pipe(Effect.flip)
      const conflict = yield* Contexts.createUserContext(state, options("different")).pipe(Effect.flip)
      assert.strictEqual(conflict.reason._tag, "Unsupported")
    }))

  for (const outcome of ["confirmed unused", "uncertain removal", "used"] as const) {
    it.effect(`handles setup rollback with ${outcome} outcome`, () =>
      Effect.gen(function*() {
        let failSetup = true
        const { state } = yield* withPage({
          "browser.createUserContext": { userContext: "created" },
          "network.addIntercept": Effect.suspend(() => {
            if (!failSetup) return Effect.succeed({ intercept: "auth" })
            if (outcome === "used") {
              Tree.addNavigable(state, {
                context: "during-setup" as BrowsingContext.BrowsingContext,
                userContext: "created",
                originalOpener: null,
                url: "http://proxy.test/"
              }, false)
            }
            return Effect.fail(refused())
          }),
          "browser.removeUserContext": outcome === "uncertain removal" ? Effect.fail(uncertain()) : {}
        })
        yield* Contexts.createUserContext(state, options("mistyped")).pipe(Effect.flip)
        failSetup = false
        if (outcome === "confirmed unused") yield* Contexts.createUserContext(state, options("corrected"))
        else {
          const conflict = yield* Contexts.createUserContext(state, options("corrected")).pipe(Effect.flip)
          assert.strictEqual(conflict.reason._tag, "Unsupported")
        }
      }))
  }

  for (const interrupted of [true, false]) {
    it.effect(`retains a binding when creation ${interrupted ? "is interrupted" : "has no reply"}`, () =>
      Effect.gen(function*() {
        const { state } = yield* withPage({
          "browser.createUserContext": interrupted ? Effect.interrupt : Effect.fail(uncertain())
        })
        yield* Contexts.createUserContext(state, options("original")).pipe(Effect.exit)
        const conflict = yield* Contexts.createUserContext(state, options("different")).pipe(Effect.flip)
        assert.strictEqual(conflict.reason._tag, "Unsupported")
      }))
  }

  it.effect("uses the supported global proxy auth intercept parameters", () =>
    Effect.gen(function*() {
      const { state, commands } = yield* withPage({
        "browser.createUserContext": { userContext: "proxy-context" },
        "network.addIntercept": { intercept: "auth" }
      })
      yield* Contexts.createUserContext(state, options("secret"))
      const intercept = commands.find((command) => command.method === "network.addIntercept")
      assert.deepStrictEqual(intercept?.params, { phases: ["authRequired"] })
    }))
})

for (const kind of ["InvalidArgument", "Encode", "Decode", "Unrecognized"] as const) {
  it.effect(`handles a proxy creation ${kind} without mistaking uncertainty for rejection`, () =>
    Effect.gen(function*() {
      let failing = true
      const method = "browser.createUserContext"
      const reason = kind === "Encode" ?
        new Protocol.Encode({ method, issue: "fixture" })
        : kind === "Decode" ?
        new Protocol.Decode({ method, issue: "fixture" })
        : new Protocol.Rejected({
          method,
          reason: kind,
          code: kind === "InvalidArgument" ? "invalid argument" : "unknown error",
          description: "fixture"
        })
      const { state } = yield* withPage({
        [method]: Effect.suspend(() =>
          failing ? Effect.fail(new Protocol.ProtocolError({ reason })) : Effect.succeed({ userContext: "created" })
        ),
        "network.addIntercept": { intercept: "auth" }
      })
      const create = (password: string) =>
        Contexts.createUserContext(state, {
          proxy: Option.some({
            scheme: "http",
            server: "proxy.test:8080",
            bypass: [],
            credentials: { username: "user", password: Redacted.make(password) }
          }),
          acceptInsecureCerts: false
        })
      yield* create("original").pipe(Effect.flip)
      failing = false
      if (kind === "Encode" || kind === "InvalidArgument") yield* create("corrected")
      else {
        const conflict = yield* create("corrected").pipe(Effect.flip)
        assert.strictEqual(conflict.reason._tag, "Unsupported")
      }
    }))
}

describe("BiDi request body identity", () => {
  it.effect("refuses a redirect during getData and does not read ambiguous later-hop data", () =>
    Effect.gen(function*() {
      const called = yield* Deferred.make<void>()
      const reply = yield* Deferred.make<{ bytes: { type: string; value: string } }>()
      const { page, state, sent } = yield* withPage({
        "network.getData": Deferred.succeed(called, undefined).pipe(Effect.andThen(Deferred.await(reply)))
      })
      state.registry.add({ _tag: "Page", page: page.id }, {
        _tag: "BodyCollection",
        bodies: ["request"],
        maxBytes: 100
      }, state.ids.registration())
      const handlers = Network.register(Kit.handlers<State.Event>())
      const params = {
        context: "C1",
        userContext: "default",
        navigation: null,
        timestamp: 1,
        redirectCount: 0,
        isBlocked: false,
        request: {
          request: "body",
          url: "http://site.test/send",
          method: "POST",
          headers: [],
          destination: "",
          bodySize: 3
        }
      }
      handlers.apply("network.beforeRequestSent", params, { state })
      const entry = [...state.requests.values()][0]!
      const snapshot = new Request.NetworkRequest({
        hop: entry.hop,
        method: "POST",
        url: "http://site.test/send" as Request.NetworkRequest["url"],
        headerFields: [],
        headers: Headers.empty,
        resourceType: "fetch",
        cause: Option.none(),
        initiator: { _tag: "Unattributed" },
        wallTime: 0,
        at: 0 as Request.NetworkRequest["at"]
      })
      const reading = yield* Network.captureRequestBody(state, snapshot, 100).pipe(Effect.forkChild)
      yield* Deferred.await(called)
      handlers.apply("network.beforeRequestSent", { ...params, redirectCount: 1 }, { state })
      yield* Deferred.succeed(reply, { bytes: { type: "base64", value: "bmV3" } })
      assert.deepStrictEqual(yield* Fiber.join(reading), { _tag: "Unavailable", why: "redirect" })
      const later = new Request.NetworkRequest({ ...snapshot, hop: entry.hop })
      assert.deepStrictEqual(yield* Network.captureRequestBody(state, later, 100), {
        _tag: "Unavailable",
        why: "redirect"
      })
      assert.deepStrictEqual(sent, ["network.getData"])
    }))
})

describe("BiDi request collector limits", () => {
  it.effect("preserves legacy encoded limits while reserving native encoding overhead only for decoded subscriptions", () =>
    Effect.gen(function*() {
      for (const decoded of [false, true]) {
        const { state, page, commands } = yield* withPage({
          "network.addDataCollector": { collector: "body-collector" }
        })
        yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
          _tag: "BodyCollection",
          bodies: ["request"],
          maxBytes: 4,
          ...(decoded ? { decodedRequestBytes: true } : {})
        })
        const command = commands.find((command) => command.method === "network.addDataCollector")!
        assert.deepInclude(command.params, { maxEncodedDataSize: decoded ? 8 : 4 })
      }
    }))
})

const preload = (source: string): Adapter.Declaration => ({
  _tag: "InitScript",
  source,
  world: { _tag: "Main" },
  phase: "user",
  workers: false,
  timing: "beforeAuthorScript",
  after: []
})

it.effect("keeps the order of scripts in a document opened between Firefox preload commands", () =>
  Effect.gen(function*() {
    const native = new Map<string, string>()
    const orders: Array<string> = []
    let serial = 0
    let changing = false
    const root = {
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        Effect.sync(() => {
          const script = `P${++serial}`
          if (command.method === "script.addPreloadScript") {
            native.set(script, (command.params as { functionDeclaration: string }).functionDeclaration)
          } else if (command.method === "script.removePreloadScript") {
            native.delete((command.params as { script: string }).script)
          }
          // Start a fresh document after each command, running its preloads in registration order.
          if (changing) {
            const document = vm.createContext({ order: "" })
            for (const source of native.values()) vm.runInContext(`(${source})()`, document)
            orders.push(document.order)
          }
          return { script }
        })
    } as unknown as ProtocolClient.Session
    const { state, page } = yield* withPage({}, {}, root)
    const scope = { _tag: "Page", page: page.id } as const
    yield* Declare.declare(state, { _tag: "UserContext", context: page.context.id }, preload("globalThis.order += 'a'"))
    yield* Declare.declare(state, scope, preload("globalThis.order += 'b'"))
    changing = true
    yield* Declare.declare(state, scope, preload("globalThis.other = true"))
    changing = false
    assert.isNotEmpty(orders)
    assert.deepStrictEqual(orders, orders.map(() => "ab"))
  }))

// A browser that keeps preload scripts in the order they were added, and runs them in a fresh document after each
// command while `watch` is set. While `silent` is set, a removal takes effect, as Firefox's does once it handles the
// command, and gets no reply.
const preloadBrowser = () => {
  const native = new Map<string, string>()
  const orders: Array<string> = []
  const removals: Array<string> = []
  const browser = { orders, removals, watch: false, silent: false, open: () => "" }
  let serial = 0
  browser.open = () => {
    const routing = { dispatch: () => {}, retain: () => {} }
    const document = vm.createContext({
      order: "",
      // What a routing preload asks for a shim already in the document
      WebSocket: function() {
        return routing
      }
    })
    for (const source of native.values()) vm.runInContext(`(${source})()`, document)
    return String(document.order)
  }
  const root = {
    // What a route's host bridge listens with
    subscribe: () => Effect.succeed(Stream.empty),
    send: (command: Protocol.Command<string, unknown, unknown>) =>
      Effect.suspend(() => {
        const params = command.params as { functionDeclaration: string; script: string }
        let script = ""
        if (command.method === "script.addPreloadScript") {
          script = `P${++serial}`
          native.set(script, params.functionDeclaration)
        } else if (command.method === "script.removePreloadScript") {
          removals.push(params.script)
          if (!native.delete(params.script)) {
            return Effect.fail(
              new Protocol.ProtocolError({
                reason: new Protocol.Rejected({
                  method: command.method,
                  reason: "Unrecognized",
                  code: "no such script",
                  description: "no such script"
                })
              })
            )
          }
        }
        if (browser.watch) orders.push(browser.open())
        if (browser.silent && command.method === "script.removePreloadScript") return Effect.never
        return Effect.succeed({ script })
      })
  } as unknown as ProtocolClient.Session
  return { browser, root }
}

const appends = (letter: string) => preload(`globalThis.order += '${letter}'`)

it.effect("runs a new Firefox context script before page scripts after the add returns despite a lost removal reply", () =>
  Effect.gen(function*() {
    const { browser, root } = preloadBrowser()
    let loseReply = false
    const session = {
      ...root,
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        root.send(command).pipe(Effect.tap(() => {
          if (!loseReply || command.method !== "script.removePreloadScript") return Effect.void
          // Firefox removed the last page script, but its answer never arrived.
          loseReply = false
          return Effect.fail(
            new Protocol.ProtocolError({
              reason: new Protocol.NoReply({ method: command.method, timeout: Duration.seconds(5) })
            })
          )
        }))
    } as unknown as ProtocolClient.Session
    const { state, page } = yield* withPage({}, {}, session)
    const scope = { _tag: "Page", page: page.id } as const
    yield* Declare.declare(state, scope, appends("a"))
    yield* Declare.declare(state, scope, appends("b"))
    loseReply = true
    yield* Declare.declare(state, { _tag: "UserContext", context: page.context.id }, appends("c"))
    assert.strictEqual(browser.open(), "cab")
  }))

for (const front of [false, true]) {
  const where = front ? "ahead of them" : "after them"
  it.effect(`keeps the order of scripts where Firefox answers no preload removal, adding one ${where}`, () =>
    Effect.gen(function*() {
      const { browser, root } = preloadBrowser()
      const { state, page } = yield* withPage({}, {}, root)
      const scope = { _tag: "Page", page: page.id } as const
      for (const letter of ["a", "b", "c"]) yield* Declare.declare(state, scope, appends(letter))
      browser.removals.length = 0
      browser.silent = true
      browser.watch = true
      const adding = yield* Declare.declare(
        state,
        front ? { _tag: "UserContext", context: page.context.id } : scope,
        appends("d")
      ).pipe(
        // On the test clock, so the budget can run out without waiting for it
        Effect.provideService(
          BrowserClock.CurrentClock,
          BrowserClock.fromClock(yield* Clock.clockWith(Effect.succeed))
        ),
        Effect.forkChild({ startImmediately: true })
      )
      // Unanswered, they are all sent once their turns run out, and then the one budget they share does
      while (browser.removals.length < 1) yield* Effect.yieldNow
      yield* TestClock.adjust("40 millis")
      while (browser.removals.length < 3) yield* Effect.yieldNow
      yield* TestClock.adjust("5 seconds")
      yield* Fiber.join(adding)
      const expected = front ? "dabc" : "abcd"
      assert.strictEqual(browser.open(), expected)
      assert.lengthOf(browser.removals, 3)
      assert.lengthOf(state.unconfirmedPreloads, 3)
      // Opened partway, a document has the old scripts in their order, though the one being added may run late
      for (const order of browser.orders) assert.strictEqual(order.replace("d", ""), "abc", order)
      browser.silent = false
      yield* Declare.declare(state, scope, preload("globalThis.other = 1"))
      assert.lengthOf(state.unconfirmedPreloads, 0)
      assert.lengthOf(state.preloads, 5)
      assert.strictEqual(browser.open(), expected)
    }))
}

it.effect("runs a kept context route before a page's script while another route is released", () =>
  Effect.gen(function*() {
    const { browser, root } = preloadBrowser()
    const { state, page } = yield* withPage({}, {}, root)
    const context = { _tag: "UserContext", context: page.context.id } as const
    const bridges = yield* Scope.make()
    const route = (letter: string): Adapter.Declaration => ({
      ...appends(letter),
      source: `__strider_webSocketRouting__ ??= { retain() {} }; globalThis.order += '${letter}';`,
      hostBridge: {
        name: `bridge-${letter}`,
        token: letter,
        scope: bridges,
        captured: () => Effect.void,
        receive: () => false,
        ended: () => {},
        failed: () => {}
      } as unknown as Adapter.HostBridge
    } as Adapter.Declaration)
    const released = yield* Scope.make()
    yield* Declare.declare(state, context, route("k"))
    yield* Declare.declare(state, context, route("r")).pipe(Scope.provide(released))
    yield* Declare.declare(state, { _tag: "Page", page: page.id }, appends("p"))
    browser.watch = true
    yield* Scope.close(released, Exit.void)
    assert.isNotEmpty(browser.orders)
    for (const order of browser.orders) assert.isBelow(order.indexOf("k"), order.indexOf("p"), order)
    assert.strictEqual(browser.open(), "kp")
  }))

it.effect("serializes overlapping preload addition and removal against the latest registry", () =>
  Effect.gen(function*() {
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const native = new Map<string, string>()
    let serial = 0
    let hold = false
    const root = {
      send: Effect.fnUntraced(function*(command: Protocol.Command<string, unknown, unknown>) {
        if (command.method === "script.addPreloadScript") {
          const script = `P${++serial}`
          native.set(script, (command.params as { functionDeclaration: string }).functionDeclaration)
          if (hold) {
            hold = false
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(release)
          }
          return { script }
        }
        if (command.method === "script.removePreloadScript") {
          native.delete((command.params as { script: string }).script)
        }
        return {}
      })
    } as unknown as ProtocolClient.Session
    const { state } = yield* withPage({}, {}, root)
    const firstScope = yield* Scope.fork(yield* Effect.scope)
    const nextScope = yield* Scope.fork(yield* Effect.scope)
    yield* Declare.declare(state, { _tag: "Browser" }, preload("first")).pipe(Scope.provide(firstScope))
    hold = true
    const adding = yield* Declare.declare(state, { _tag: "Browser" }, preload("next")).pipe(
      Scope.provide(nextScope),
      Effect.forkChild
    )
    yield* Deferred.await(entered)
    const removing = yield* Scope.close(firstScope, Exit.void).pipe(Effect.forkChild)
    yield* Effect.yieldNow
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(adding)
    yield* Fiber.join(removing)
    assert.strictEqual(native.size, 1)
    assert([...native.values()].every((body) => body.includes("next") && !body.includes("first")))
    yield* Scope.close(nextScope, Exit.void)
    assert.strictEqual(native.size, 0)
  }))

it.effect("rolls back every staged preload after a partial replacement fails", () =>
  Effect.gen(function*() {
    const native = new Map<string, string>()
    let serial = 0
    let failNext = false
    const root = {
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        Effect.suspend(() => {
          if (command.method === "script.addPreloadScript") {
            if (
              failNext && (command.params as { functionDeclaration: string }).functionDeclaration.includes("second")
            ) {
              return Effect.fail(
                new Protocol.ProtocolError({ reason: new Protocol.Unsupported({ method: command.method }) })
              )
            }
            const script = `P${++serial}`
            native.set(script, (command.params as { functionDeclaration: string }).functionDeclaration)
            return Effect.succeed({ script })
          }
          if (command.method === "script.removePreloadScript") {
            native.delete((command.params as { script: string }).script)
          }
          return Effect.succeed({})
        })
    } as unknown as ProtocolClient.Session
    const { state } = yield* withPage({}, {}, root)
    const firstScope = yield* Scope.fork(yield* Effect.scope)
    const secondScope = yield* Scope.fork(yield* Effect.scope)
    yield* Declare.declare(state, { _tag: "Browser" }, preload("first")).pipe(Scope.provide(firstScope))
    const previous = [...native.keys()]
    failNext = true
    const result = yield* Declare.declare(state, { _tag: "Browser" }, preload("second")).pipe(
      Scope.provide(secondScope),
      Effect.exit
    )
    assert(Exit.isFailure(result))
    assert.deepStrictEqual([...native.keys()], previous)
    failNext = false
    yield* Scope.close(secondScope, Exit.void)
    yield* Scope.close(firstScope, Exit.void)
    assert.strictEqual(native.size, 0)
  }))

it.effect("retires a Firefox missing realm without a handler error and reclaims every route lease", () =>
  Effect.gen(function*() {
    const errors: Array<unknown> = []
    const ready = yield* Deferred.make<void>()
    const trigger = yield* Deferred.make<void>()
    const replaced = yield* Deferred.make<void>()
    const tail = yield* Deferred.make<void>()
    let rejected = 0
    const root = {
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        Effect.suspend(() => {
          const params = command.params as { functionDeclaration: string; target: { realm: string } }
          if (params.target.realm === "R1" && params.functionDeclaration.includes("\"type\":\"send\"")) {
            return Effect.fail(
              new Protocol.ProtocolError({
                reason: new Protocol.Rejected({
                  method: command.method,
                  reason: "NoSuchFrame",
                  code: "no such frame",
                  description: "Realm with id R1 not found"
                })
              })
            )
          }
          if (params.functionDeclaration.includes("\"reason\":\"constructor admission\"")) rejected++
          return Effect.succeed({ type: "success", realm: params.target.realm, result: { type: "undefined" } })
        }),
      drainObserved: Effect.void
    } as unknown as ProtocolClient.Session
    const { state, realm, facts } = yield* withPage({}, {}, root)
    const replacement: State.RealmEntry = {
      ...realm,
      id: state.ids.realm(),
      bidi: "R2" as Script.Realm,
      aliases: new Set(),
      aliasIds: new Set(),
      held: [],
      workers: new Set(),
      heldMessages: new Map()
    }
    state.realms.set(replacement.bidi, replacement)
    state.realmsById.set(replacement.id, replacement)
    yield* webSocketHarness(
      (getBridge) =>
        Effect.gen(function*() {
          const context = yield* Browser.newContext()
          const old: Array<WebSocketRoute.Connection> = []
          const next: Array<WebSocketRoute.Connection> = []
          const registration = yield* context.routeWebSocket(
            "**",
            Effect.fnUntraced(function*(socket) {
              const decision = yield* socket.open({})
              if (socket.realm === realm.id) {
                old.push(socket)
                if (old.length === 14) yield* Deferred.succeed(ready, undefined)
                if (socket.id.endsWith(":1")) {
                  yield* Deferred.await(trigger)
                  yield* socket.page.send({ _tag: "Text", data: "after realm destruction" })
                }
              } else {
                next.push(socket)
                if (next.length === 14) yield* Deferred.succeed(replaced, undefined)
              }
              return decision
            }),
            { implementation: "script" }
          )
          const bridge = getBridge()
          for (const target of [realm, replacement]) {
            const handle = state.ids.handle()
            state.handles.set(handle, { handle: "shim" as Script.Handle, realm: target.bidi })
            yield* bridge.captured(target.id, handle)
          }
          const create = (target: State.RealmEntry, id: number) =>
            bridge.receive(
              target.id,
              Effect.succeed(
                JSON.stringify({
                  token: bridge.token,
                  type: "create",
                  id: String(id),
                  url: "ws://example.com/",
                  protocols: []
                })
              ),
              { _tag: "Worker", realm: target.id },
              { isAlive: () => !target.ended }
            )
          for (let id = 1; id <= 14; id++) assert.isTrue(create(realm, id))
          yield* Deferred.await(ready)
          yield* Deferred.succeed(trigger, undefined)
          yield* old[0]!.status.changes.pipe(Stream.filter((status) => status === "closed"), Stream.runHead)
          assert.deepStrictEqual(errors, [], "ordinary realm loss is not a failed user handler")
          assert.isTrue(realm.ended)
          assert.isFalse(state.realmsById.has(realm.id))
          assert.strictEqual(facts.filter((fact) => fact._tag === "RealmRemoved" && fact.realm === realm.id).length, 1)
          for (const socket of old) {
            yield* socket.status.changes.pipe(Stream.filter((status) => status === "closed"), Stream.runHead)
          }
          bridge.ended(realm.id)
          bridge.ended(realm.id)
          for (let id = 1; id <= 15; id++) {
            assert.isTrue(create(replacement, id))
          }
          assert.isTrue(
            bridge.receive(
              replacement.id,
              Effect.yieldNow.pipe(
                Effect.andThen(Deferred.succeed(tail, undefined)),
                Effect.as(JSON.stringify({ token: "ignored", type: "ready", id: "" }))
              ),
              { _tag: "Worker", realm: replacement.id },
              { isAlive: () => !replacement.ended }
            )
          )
          yield* Deferred.await(replaced)
          yield* Deferred.await(tail)
          assert.strictEqual(next.length, 14, "all fourteen reservations must be usable again")
          assert.strictEqual(rejected, 1, "duplicate death must not grant a fifteenth reservation")
          assert.isFalse(replacement.ended)
          yield* registration.remove
        }),
      (id, call) => Evaluation.evaluate(state, id, call),
      { capture: false }
    ).pipe(
      Effect.provideService(
        Logger.CurrentLoggers,
        new Set([Logger.make((entry) => {
          if (entry.logLevel === "Error") errors.push(entry.message)
        })])
      )
    )
  }))

it.effect("removes an obsolete preload even when reinstalling its survivor fails", () =>
  Effect.gen(function*() {
    const native = new Map<string, string>()
    let serial = 0
    let failing = false
    const root = {
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        Effect.suspend(() => {
          if (command.method === "script.addPreloadScript") {
            if (failing) {
              return Effect.fail(
                new Protocol.ProtocolError({ reason: new Protocol.Unsupported({ method: command.method }) })
              )
            }
            const script = `P${++serial}`
            native.set(script, (command.params as { functionDeclaration: string }).functionDeclaration)
            return Effect.succeed({ script })
          }
          if (command.method === "script.removePreloadScript") {
            native.delete((command.params as { script: string }).script)
          }
          return Effect.succeed({})
        })
    } as unknown as ProtocolClient.Session
    const { state } = yield* withPage({}, {}, root)
    const first = yield* Scope.fork(yield* Effect.scope)
    const survivor = yield* Scope.fork(yield* Effect.scope)
    yield* Declare.declare(state, { _tag: "Browser" }, preload("removed")).pipe(Scope.provide(first))
    yield* Declare.declare(state, { _tag: "Browser" }, preload("survivor")).pipe(Scope.provide(survivor))
    failing = true
    yield* Scope.close(first, Exit.void)
    assert.strictEqual(native.size, 1)
    assert([...native.values()].every((body) => body.includes("survivor") && !body.includes("removed")))
    failing = false
    yield* Scope.close(survivor, Exit.void)
    assert.strictEqual(native.size, 0)
  }))

it.effect("releases a download folder under a budget of its own, not the declaring call's", () =>
  Effect.gen(function*() {
    const clock = BrowserClock.fromClock(yield* Clock.clockWith(Effect.succeed))
    /** How long the release's command may wait, `after` the call that declared the folder, with a 30 s deadline. */
    const budgetAfter = Effect.fnUntraced(function*(after: Duration.Input) {
      let releasing = false
      const budgets: Array<number | undefined> = []
      const root = {
        send: Effect.fnUntraced(function*() {
          if (releasing) {
            const deadline = yield* ProtocolClient.CommandDeadline
            budgets.push(Option.getOrUndefined(Option.map(deadline, (at) => BrowserClock.millisLeft(clock, at))))
          }
          return {}
        })
      } as unknown as ProtocolClient.Session
      const { state } = yield* withPage({}, {}, root)
      const scope = yield* Scope.make()
      yield* Declare.declare(state, { _tag: "Browser" }, {
        _tag: "Downloads",
        behavior: { _tag: "Allow", directory: "/downloads" }
      }).pipe(
        Scope.provide(scope),
        Effect.provideService(ProtocolClient.CommandDeadline, Option.some(yield* BrowserClock.after(30_000)))
      )
      yield* TestClock.adjust(after)
      releasing = true
      yield* Scope.close(scope, Exit.void)
      assert.lengthOf(budgets, 1)
      return budgets[0]
    }, Effect.provideService(BrowserClock.CurrentClock, clock))
    const soon = yield* budgetAfter("1 second")
    const late = yield* budgetAfter("31 seconds")
    // No deadline at all leaves the command its usual timeout, which is its own too
    assert.strictEqual(soon, late, "milliseconds the release may wait, 1 s and 31 s after the declaring call")
    assert.strictEqual(late, 5000)
  }))

it.effect("limits a preload release to five seconds even when reinstalling a survivor gets no answer", () =>
  Effect.gen(function*() {
    const clock = yield* Clock.Clock
    const browser = yield* makeBrowser
    const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire, { replyClock: clock })
    const { state } = yield* withPage({}, {}, client.root)
    let serial = 0
    let silent = false
    yield* Effect.gen(function*() {
      while (true) {
        const command = yield* browser.next
        if (silent) continue
        const result = command.method === "script.addPreloadScript" ? { script: `P${++serial}` } : {}
        yield* browser.receive({ type: "success", id: command.id, result })
      }
    }).pipe(Effect.forkScoped)
    const first = yield* Scope.make()
    yield* Declare.declare(state, { _tag: "Browser" }, preload("removed")).pipe(Scope.provide(first))
    yield* Declare.declare(state, { _tag: "Browser" }, preload("survivor"))
    silent = true
    const closing = yield* Scope.close(first, Exit.void).pipe(
      Effect.timed,
      Effect.forkChild({ startImmediately: true })
    )
    yield* TestClock.adjust("10 seconds")
    silent = false
    const [elapsed] = yield* Fiber.join(closing)
    assert.isAtMost(Duration.toMillis(elapsed), 5000)
  }).pipe(Effect.provideServiceEffect(BrowserClock.CurrentClock, Effect.map(Clock.Clock, BrowserClock.fromClock))))

it.effect("bounds the whole preload-removal loop once, not once per preload", () =>
  Effect.gen(function*() {
    const clock = yield* Clock.clockWith(Effect.succeed)
    let stalled = false
    const root = {
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        Effect.suspend(() => {
          if (command.method === "script.addPreloadScript") return Effect.succeed({ script: `P${Math.random()}` })
          if (command.method === "script.removePreloadScript" && stalled) return Effect.never
          return Effect.succeed({})
        })
    } as unknown as ProtocolClient.Session
    yield* Effect.gen(function*() {
      const { state } = yield* withPage({}, {}, root)
      const scopes = yield* Effect.forEach(["a", "b", "c"], () => Scope.fork(Scope.makeUnsafe()))
      for (const [index, scope] of scopes.entries()) {
        yield* Declare.declare(state, { _tag: "Browser" }, preload(`s${index}`)).pipe(Scope.provide(scope))
      }
      stalled = true
      const closing = yield* Scope.close(scopes[0]!, Exit.void).pipe(Effect.forkChild)
      yield* TestClock.adjust(Duration.millis(5001))
      for (let index = 0; index < 20; index++) yield* Effect.yieldNow
      assert.isDefined(closing.pollUnsafe(), "three stalled removals must share one five-second budget")
    }).pipe(Effect.provideService(BrowserClock.CurrentClock, BrowserClock.fromClock(clock)))
  }))

describe("BiDi response body completion", () => {
  for (const successor of ["none", "waiting", "reading"] as const) {
    it.effect(`keeps terminal completion and body identity with successor ${successor}`, () =>
      Effect.gen(function*() {
        const called = yield* Deferred.make<void>()
        const reply = yield* Deferred.make<{ bytes: { type: string; value: string } }>()
        const { state, page, sent } = yield* withPage({
          "network.getData": Deferred.succeed(called, undefined).pipe(Effect.andThen(Deferred.await(reply)))
        })
        const retired: Array<string> = []
        const tracked = {
          ...state,
          retire: (key: string) => {
            retired.push(key)
            state.retire(key)
          }
        }
        const handlers = Network.register(Kit.handlers<State.Event>())
        const params = {
          context: "C1",
          userContext: "default",
          navigation: null,
          timestamp: 1,
          redirectCount: 0,
          isBlocked: false,
          request: {
            request: "response-body",
            url: "http://site.test/",
            method: "GET",
            headers: [],
            destination: "",
            bodySize: 0
          }
        }
        const apply = (method: string, extra: object = {}) =>
          handlers.apply(method, { ...params, ...extra }, { state: tracked })
        const complete = () =>
          apply("network.responseCompleted", {
            response: { status: 200, bytesReceived: 8, headers: [] }
          })
        apply("network.beforeRequestSent")
        page.context.proxyAttempts = new Set(["response-body"])
        const entry = state.requests.get("response-body")!
        const hop = entry.hop
        const reading = yield* Network.responseBody(state, hop).pipe(Effect.result, Effect.forkChild)
        yield* Effect.yieldNow
        if (successor === "waiting") apply("network.beforeRequestSent", { redirectCount: 1 })
        complete()
        // Isolate the in-flight identity check even on an adapter whose completion latch is broken.
        if (successor === "reading") Deferred.doneUnsafe(entry.finished, Effect.void)
        assert.isTrue(Deferred.isDoneUnsafe(entry.finished), "completed responses release body reads")
        if (successor !== "waiting") {
          yield* Deferred.await(called)
          if (successor === "reading") apply("network.beforeRequestSent", { redirectCount: 1 })
        }
        yield* Deferred.succeed(reply, { bytes: { type: "string", value: "terminal" } })
        const result = yield* Fiber.join(reading)
        if (successor === "none") {
          assert.strictEqual(result._tag, "Success")
          if (result._tag === "Success") assert.strictEqual(new TextDecoder().decode(result.success), "terminal")
        } else {
          assert.strictEqual(result._tag, "Failure")
          if (result._tag === "Failure") {
            assert.strictEqual(result.failure.reason._tag, "Unsupported")
            if (result.failure.reason._tag === "Unsupported") {
              assert.strictEqual(result.failure.reason.capability, "body.redirect")
            }
          }
        }
        assert.deepStrictEqual(sent, successor === "waiting" ? [] : ["network.getData"])
        assert.isFalse(page.context.proxyAttempts.has("response-body"))
        assert.deepStrictEqual(retired, ["response-body"])
      }))
  }
})

describe("BiDi refused body reads", () => {
  /** A `network.getData` error reply, classified as the wire classifies it. */
  const refusal = (code: string, message: string) => () =>
    new Protocol.ProtocolError({
      reason: ProtocolClient.classify(BidiWire.errors, "network.getData", { code, message })
    })
  // Recorded from Firefox 158.0
  const undecodable = refusal(
    "unknown error",
    `[Exception... "Component returned failure code: 0x804b001b (NS_ERROR_INVALID_CONTENT_ENCODING) [nsIStreamListener.onDataAvailable]"  nsresult: "0x804b001b (NS_ERROR_INVALID_CONTENT_ENCODING)"]`
  )
  const notFound = refusal(
    "no such network data",
    "Network data for request id 1 and DataType response not found"
  )
  // As Firefox's source words it
  const evicted = refusal(
    "unavailable network data",
    "Network data content for request id 1 and DataType response is unavailable (reason: evicted)"
  )
  const other = refusal("unknown error", "something else went wrong")

  /** The error a body read of a finished hop fails with. */
  const read = Effect.fnUntraced(function*(
    failure: () => Protocol.ProtocolError,
    options: { readonly fromCache?: boolean; readonly forgotten?: boolean; readonly side?: "request" } = {}
  ) {
    const { page, state } = yield* withPage({}, { "network.getData": failure })
    state.registry.add({ _tag: "Page", page: page.id }, {
      _tag: "BodyCollection",
      bodies: [options.side ?? "response"],
      maxBytes: 100
    }, state.ids.registration())
    const handlers = Network.register(Kit.handlers<State.Event>())
    const params = {
      context: "C1",
      userContext: "default",
      navigation: null,
      timestamp: 1,
      redirectCount: 0,
      isBlocked: false,
      request: {
        request: "refused-body",
        url: "http://site.test/",
        method: "POST",
        headers: [],
        destination: "",
        bodySize: 4
      }
    }
    handlers.apply("network.beforeRequestSent", params, { state })
    const hop = state.requests.get("refused-body")!.hop
    const response = {
      url: params.request.url,
      status: 200,
      fromCache: options.fromCache ?? false,
      statusText: "OK",
      protocol: "http/1.1",
      bytesReceived: 8,
      headers: []
    }
    handlers.apply("network.responseStarted", { ...params, response }, { state })
    handlers.apply("network.responseCompleted", { ...params, response }, { state })
    if (options.forgotten === true) state.hops.delete(hop)
    const body: Effect.Effect<unknown, Adapter.AdapterError> = options.side === "request"
      ? Network.requestBody(state, hop)
      : Network.responseBody(state, hop)
    const error = yield* Effect.flip(body)
    assert(error.reason._tag === "Unsupported", error.message)
    return error.reason
  })

  it.effect("does not blame a missing collection when Firefox has no data for a covered page", () =>
    Effect.gen(function*() {
      const reason = yield* read(notFound)
      assert.notInclude(reason.hint, "nothing was collecting")
    }))

  it.effect("limits the cache hint to the missing body", () =>
    Effect.gen(function*() {
      const reason = yield* read(notFound, { fromCache: true })
      assert.notInclude(reason.hint, "Firefox keeps no body for a response served from its cache")
    }))

  it.effect("does not report an aborted collection as dropped to make room", () =>
    Effect.gen(function*() {
      const reason = yield* read(refusal(
        "unavailable network data",
        "Network data content for request id 1 and DataType response is unavailable (reason: aborted)"
      ))
      assert.strictEqual(reason.capability, "body.refused")
      assert.notInclude(reason.hint, "make room")
    }))

  it.effect("keeps URL query values out of a refusal hint", () =>
    Effect.gen(function*() {
      const reason = yield* read(refusal("unknown error", "Cannot read https://site.test/data?token=private-value"))
      assert.notInclude(reason.hint, "private-value")
    }))

  it.effect("gives a complete hint when Firefox sends an empty message", () =>
    Effect.gen(function*() {
      const reason = yield* read(refusal("unknown error", ""))
      assert.notMatch(reason.hint, /:\s*$/)
    }))

  for (
    const [name, failure, options, capability] of [
      ["an undecodable body", undecodable, {}, "body.undecodable"],
      ["an undecodable cached body", undecodable, { fromCache: true }, "body.undecodable"],
      ["no data for a cached response", notFound, { fromCache: true }, "network.responseBody.fromCache"],
      ["no data for a response", notFound, {}, "body.notCollected"],
      ["no data for a request", notFound, { side: "request" }, "body.notCollected"],
      ["data Firefox evicted", evicted, {}, "body.evicted"],
      ["data Firefox evicted, for a cached response", evicted, { fromCache: true }, "body.evicted"],
      ["another refusal", other, {}, "body.refused"],
      ["a request no longer kept", other, { forgotten: true }, "body.forgotten"]
    ] as const
  ) {
    it.effect(`reports ${name} as ${capability}`, () =>
      Effect.gen(function*() {
        const reason = yield* read(failure, options)
        assert.strictEqual(reason.capability, capability)
        if (capability === "body.refused") {
          assert.include(reason.hint, "unknown error")
          assert.notInclude(reason.hint, "something else went wrong")
        }
      }))
  }
})

it.effect("retires terminal BiDi responses without evicting an active redirect successor", () =>
  Effect.gen(function*() {
    const { state } = yield* withPage({ "network.getData": { bytes: { type: "string", value: "final" } } })
    const handlers = Network.register(Kit.handlers<State.Event>())
    const apply = (method: string, key: string, redirectCount = 0) =>
      handlers.apply(method, {
        context: "C1",
        userContext: "default",
        navigation: null,
        timestamp: 1,
        redirectCount,
        isBlocked: false,
        request: { request: key, url: "http://site.test/", method: "GET", headers: [], destination: "", bodySize: 0 },
        response: { status: redirectCount === 1 ? 200 : 302, bytesReceived: 5, headers: [] }
      }, { state })
    apply("network.beforeRequestSent", "active")
    apply("network.responseCompleted", "active")
    const active = state.requests.get("active")!
    const first = active.hop
    apply("network.beforeRequestSent", "active", 1)
    assert.isFalse(Deferred.isDoneUnsafe(active.finished), "each successor waits for its own completion")
    for (let i = 0; i < 1001; i++) {
      apply("network.beforeRequestSent", `terminal-${i}`)
      apply("network.responseCompleted", `terminal-${i}`)
    }
    assert.strictEqual(state.requests.get("active"), active)
    assert.isFalse(state.requests.has("terminal-0"))
    assert.strictEqual(state.requests.size, 1001)
    apply("network.responseCompleted", "active", 1)
    assert.strictEqual(new TextDecoder().decode(yield* Network.responseBody(state, active.hop)), "final")
    for (let i = 0; i < 1000; i++) {
      apply("network.beforeRequestSent", `later-${i}`)
      apply("network.responseCompleted", `later-${i}`)
    }
    assert.isFalse(state.requests.has("active"))
    assert.isFalse(state.hops.has(first))
    assert.isFalse(state.hops.has(active.hop))
    assert.strictEqual(state.requests.size, 1000)
  }))

/**
 * Firefox 158 says a `data:` load its parent process makes (a navigation, an iframe, the page's icon) is blocked
 * under an intercept, at both phases, but never holds it: a continue fails with "no such request".
 */
describe("BiDi blocked local URLs", () => {
  const blocked = (request: string, url: string, destination: string) => ({
    context: "C1",
    userContext: "default",
    navigation: null,
    timestamp: 1,
    redirectCount: 0,
    isBlocked: true,
    request: {
      request,
      url,
      method: "GET",
      headers: [],
      initiatorType: null,
      destination,
      bodySize: 0
    },
    response: {
      url,
      status: 200,
      statusText: "OK",
      protocol: "",
      headers: [],
      fromCache: false,
      bytesReceived: 0
    }
  })
  const continues = Effect.fnUntraced(function*(params: ReturnType<typeof blocked>, ...events: Array<string>) {
    const { state, page, sent } = yield* withPage({
      "network.continueRequest": {},
      "network.continueResponse": {}
    })
    page.document!.url = "http://site.test/"
    const handlers = Network.register(Kit.handlers<State.Event>())
    for (const event of events) {
      handlers.apply(event, params, { state })
      // The fold's flush can run before the next event arrives, so nothing later in it can take the command back
      yield* state.buffer.flush
      yield* Effect.yieldNow
    }
    return sent.filter((method) => method.startsWith("network.continue"))
  })

  it.effect("sends no continueRequest for a data: request", () =>
    Effect.gen(function*() {
      const params = blocked("local", "data:image/png;base64,AAAA", "image")
      assert.deepStrictEqual(yield* continues(params, "network.beforeRequestSent"), [])
    }))

  it.effect("sends no continueResponse for a data: response", () =>
    Effect.gen(function*() {
      const params = blocked("local", "data:image/png;base64,AAAA", "image")
      assert.deepStrictEqual(yield* continues(params, "network.responseStarted"), [])
    }))

  it.effect("continues a blocked HTTP site icon at both phases", () =>
    Effect.gen(function*() {
      const params = blocked("icon", "http://site.test/favicon.ico", "image")
      assert.deepStrictEqual(yield* continues(params, "network.beforeRequestSent", "network.responseStarted"), [
        "network.continueRequest",
        "network.continueResponse"
      ])
    }))
})

describe("BiDi site icon lifetime", () => {
  for (const ending of ["terminal redirect", "context close"] as const) {
    it.effect(`forgets a hidden icon after ${ending}`, () =>
      Effect.gen(function*() {
        const { state, page } = yield* withPage()
        page.document!.url = "http://site.test/"
        const handlers = Network.register(Kit.handlers<State.Event>())
        const params = {
          context: "C1",
          userContext: "default",
          navigation: null,
          timestamp: 1,
          redirectCount: 0,
          isBlocked: false,
          request: {
            request: "icon",
            url: "http://site.test/favicon.ico",
            method: "GET",
            headers: [],
            initiatorType: null,
            destination: "image",
            bodySize: 0
          },
          response: {
            url: "http://site.test/favicon.ico",
            status: 302,
            statusText: "Found",
            protocol: "HTTP/1.1",
            headers: [],
            fromCache: false,
            bytesReceived: 0
          }
        }
        handlers.apply("network.beforeRequestSent", params, { state })
        assert.isTrue(state.siteIcons.has("icon"))
        if (ending === "terminal redirect") {
          // A 302 without Location ends here, as in the terminal redirect body cases below.
          handlers.apply("network.responseStarted", params, { state })
          handlers.apply("network.responseCompleted", params, { state })
        } else {
          Tree.removeNavigable(
            state,
            page,
            new Target.PageClosed({ by: "command" }),
            "bidi:browsingContext.contextDestroyed"
          )
        }
        assert.isFalse(state.siteIcons.has("icon"))
      }))
  }
})

describe("BiDi terminal redirect body refusal", () => {
  for (
    const sample of [
      { status: 299, headers: [], refused: false },
      { status: 300, headers: [], refused: false },
      { status: 301, headers: [], refused: true },
      { status: 302, headers: [], refused: true },
      { status: 303, headers: [], refused: true },
      { status: 304, headers: [], refused: false },
      { status: 306, headers: [], refused: false },
      { status: 307, headers: [], refused: true },
      { status: 308, headers: [], refused: true },
      { status: 309, headers: [], refused: false },
      { status: 399, headers: [], refused: false },
      { status: 400, headers: [], refused: false },
      { status: 302, headers: [{ name: "lOcAtIoN", value: { type: "string", value: "/next" } }], refused: false },
      { status: 302, headers: [{ name: "Location", value: { type: "string", value: "" } }], refused: false }
    ]
  ) {
    it.effect(`bounds refusal to status ${sample.status} with ${sample.headers.length} Location headers (${sample.headers[0]?.value.value ?? "absent"})`, () =>
      Effect.gen(function*() {
        const { state, sent } = yield* withPage({ "network.getData": { bytes: { type: "string", value: "body" } } })
        const handlers = Network.register(Kit.handlers<State.Event>())
        const params = {
          context: "C1",
          userContext: "default",
          navigation: null,
          timestamp: 1,
          redirectCount: 0,
          isBlocked: false,
          request: {
            request: "terminal",
            url: "http://site.test/",
            method: "GET",
            headers: [],
            destination: "",
            bodySize: 0
          },
          response: {
            url: "http://site.test/",
            status: sample.status,
            statusText: "",
            protocol: "HTTP/1.1",
            headers: sample.headers,
            fromCache: false,
            bytesReceived: 4
          }
        }
        handlers.apply("network.beforeRequestSent", params, { state })
        handlers.apply("network.responseStarted", params, { state })
        const entry = state.requests.get("terminal")!
        if (sample.refused) {
          // No completion event is needed to identify this unsupported native read.
          const reading = yield* Network.responseBody(state, entry.hop).pipe(Effect.result, Effect.forkChild)
          yield* Effect.yieldNow
          assert.isDefined(reading.pollUnsafe(), "refusal must not wait for response completion")
          const result = yield* Fiber.join(reading)
          assert.strictEqual(result._tag, "Failure")
          if (result._tag === "Failure") {
            assert.deepStrictEqual(result.failure.reason, {
              _tag: "Unsupported",
              capability: "network.responseBody.terminalRedirect",
              hint:
                "Firefox does not answer network.getData for a terminal response with status 301, 302, 303, 307, or 308 without a Location header"
            })
          }
          assert.deepStrictEqual(sent, [])
          // A followed successor must clear the refusal and wait for its own completion.
          const next = { ...params, redirectCount: 1, response: { ...params.response, status: 200 } }
          handlers.apply("network.beforeRequestSent", next, { state })
          handlers.apply("network.responseStarted", next, { state })
          assert.isFalse(Deferred.isDoneUnsafe(entry.finished))
          handlers.apply("network.responseCompleted", next, { state })
          assert.strictEqual(new TextDecoder().decode(yield* Network.responseBody(state, entry.hop)), "body")
        } else {
          handlers.apply("network.responseCompleted", params, { state })
          assert.strictEqual(new TextDecoder().decode(yield* Network.responseBody(state, entry.hop)), "body")
        }
      }))
  }
})

it.effect("refuses a terminal BiDi response learned while a body read waits", () =>
  Effect.gen(function*() {
    const { state, sent } = yield* withPage({ "network.getData": { bytes: { type: "string", value: "wrong" } } })
    const handlers = Network.register(Kit.handlers<State.Event>())
    const params = {
      context: "C1",
      userContext: "default",
      navigation: null,
      timestamp: 1,
      redirectCount: 0,
      isBlocked: false,
      request: {
        request: "late-response",
        url: "http://site.test/",
        method: "GET",
        headers: [],
        destination: "",
        bodySize: 0
      },
      response: {
        url: "http://site.test/",
        status: 302,
        statusText: "",
        protocol: "HTTP/1.1",
        headers: [],
        fromCache: false,
        bytesReceived: 4
      }
    }
    handlers.apply("network.beforeRequestSent", params, { state })
    const entry = state.requests.get("late-response")!
    const reading = yield* Network.responseBody(state, entry.hop).pipe(Effect.result, Effect.forkChild)
    yield* Effect.yieldNow
    handlers.apply("network.responseStarted", params, { state })
    handlers.apply("network.responseCompleted", params, { state })
    const result = yield* Fiber.join(reading)
    assert.strictEqual(result._tag, "Failure")
    if (result._tag === "Failure") {
      assert.deepInclude(result.failure.reason, {
        _tag: "Unsupported",
        capability: "network.responseBody.terminalRedirect"
      })
    }
    assert.deepStrictEqual(sent, [])
  }))

it.effect("rejects a sandbox realm created in a replacement document while acquisition is pending", () =>
  Effect.gen(function*() {
    let create: Effect.Effect<unknown> = Effect.void
    const { document, page, state } = yield* withPage({
      "script.evaluate": Effect.suspend(() => create)
    })
    const handlers = Evaluation.register(Kit.handlers<State.Event>())
    create = Effect.sync(() => {
      Tree.commit(state, page, "https://example.test/", "https://example.test", { _tag: "Adopted" }, undefined, "test")
      handlers.apply("script.realmCreated", {
        realm: "replacement-utility",
        type: "window",
        context: "C1",
        origin: "https://example.test",
        sandbox: "utility"
      }, { state })
      return { type: "success", realm: "replacement-utility", result: { type: "number", value: 0 } }
    })
    const result = yield* Evaluation.realm(state, document.id, { _tag: "Isolated", name: "utility" }).pipe(Effect.exit)
    assert(
      Exit.isFailure(result),
      "realm acquisition must refuse the ended document instead of returning its replacement's realm"
    )
    if (Exit.isFailure(result)) {
      const error = yield* Effect.failCause(result.cause).pipe(Effect.flip)
      assert.strictEqual(error.reason._tag, "Gone")
      if (error.reason._tag === "Gone") {
        assert.deepStrictEqual(error.reason.target, { _tag: "Document", id: document.id })
      }
    }
  }).pipe(Effect.scoped))

it.effect("keeps the browser's closing reason when Firefox rejects a pending call before realmDestroyed", () =>
  Effect.gen(function*() {
    const browser = yield* makeBrowser
    const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire)
    const { realm, state } = yield* withPage({}, {}, client.root)
    const running = yield* Evaluation.evaluate(state, realm.id, {
      functionDeclaration: "() => new Promise(() => {})",
      arguments: [],
      awaitPromise: true,
      result: "value",
      userActivation: false
    }).pipe(Effect.flip, Effect.forkChild)
    const sent = yield* browser.next
    yield* Kit.closing(state)(new Target.BrowserClosed({}))
    // Firefox can reject a call naming a destroyed realm before its realmDestroyed event arrives.
    yield* browser.receive({
      type: "error",
      id: sent.id,
      error: "no such frame",
      message: `Realm with id ${realm.bidi} not found`
    })
    const error = yield* Fiber.join(running)
    assert.strictEqual(error.reason._tag, "Gone")
    if (error.reason._tag === "Gone") {
      assert.deepStrictEqual(error.reason.reason, new Target.BrowserClosed({}))
    }
    assert.deepStrictEqual(realm.endedWith, new Target.BrowserClosed({}))
  }))

const replayBridge = Effect.fnUntraced(function*(until: "adoption" | "scope closes" | "realm ends") {
  const browser = yield* makeBrowser
  const handlers = Evaluation.register(Contexts.register(Kit.handlers<State.Event>()))
  let state: State.State
  const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire, {
    fold: () => ({
      events: handlers.events,
      apply: (_session, method, params, received) =>
        Effect.sync(() => handlers.apply(method, params, { state, received })).pipe(
          Effect.andThen(Effect.suspend(() => state.buffer.flush))
        ),
      lost: () => Effect.void,
      ended: () => Effect.void
    })
  })
  const fixture = yield* withPage({}, {}, client.root)
  state = fixture.state
  const barrier = yield* Deferred.make<void>()
  const captureBarrier = yield* Deferred.make<void>()
  const received: Array<string> = []
  const scope = yield* Scope.make()
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
  const bridge: Adapter.HostBridge = {
    name: "test-channel",
    token: "test-token",
    scope,
    captured: (_realm, _handle, alive) =>
      Effect.sync(() => {
        received.push(alive?.() ? "captured-live" : "captured-ended")
      }),
    receive: (_realm, payload) => {
      // The payloads below are Effect.succeed values, delivered through the normal subscriber.
      state.buffer.start(Effect.flatMap(payload, (value) =>
        Effect.sync(() => {
          received.push(value)
          if (value === "capture-barrier") Deferred.doneUnsafe(captureBarrier, Effect.void)
          if (value === "barrier") Deferred.doneUnsafe(barrier, Effect.void)
        })))
      return true
    },
    ended: () => {
      received.push("ended")
    },
    failed: () => {}
  }
  const preparing = yield* HostBridge.prepare(state, { _tag: "Browser" }, bridge).pipe(Effect.forkChild)
  const command = yield* browser.next
  yield* browser.receive({
    type: "success",
    id: command.id,
    result: { type: "success", realm: fixture.realm.bidi, result: { type: "undefined" } }
  })
  yield* Fiber.join(preparing)
  const info = {
    context: "held-tab",
    userContext: "default",
    originalOpener: null,
    parent: null,
    children: null,
    clientWindow: "window",
    url: "about:blank"
  }
  yield* browser.receive({ type: "event", method: "browsingContext.contextCreated", params: info })
  const tree = yield* browser.next
  assert.strictEqual(tree.method, "browsingContext.getTree")
  // Its realm and message come while its tree is pending
  yield* browser.receive({
    type: "event",
    method: "script.realmCreated",
    params: {
      realm: "held-main",
      type: "window",
      context: "held-tab",
      origin: "null"
    }
  })
  for (
    const [realm, context, value] of [
      ["held-main", "held-tab", "held-message"],
      [fixture.realm.bidi, fixture.page.bidi, "barrier"]
    ]
  ) {
    yield* browser.receive({
      type: "event",
      method: "script.message",
      params: {
        channel: bridge.name,
        data: { type: "string", value },
        source: { realm, context }
      }
    })
  }
  yield* Deferred.await(barrier)
  if (until !== "adoption") {
    yield* browser.receive({
      type: "event",
      method: "script.message",
      params: {
        channel: bridge.name,
        data: { type: "object", handle: "installation" },
        source: { realm: "held-main", context: "held-tab" }
      }
    })
    yield* browser.receive({
      type: "event",
      method: "script.message",
      params: {
        channel: bridge.name,
        data: { type: "string", value: "capture-barrier" },
        source: { realm: fixture.realm.bidi, context: fixture.page.bidi }
      }
    })
    yield* Deferred.await(captureBarrier)
    if (until === "realm ends") {
      yield* browser.receive({ type: "event", method: "script.realmDestroyed", params: { realm: "held-main" } })
    } else {
      yield* Effect.gen(function*() {
        while (true) {
          const command = yield* browser.next
          assert.strictEqual(command.method, "script.disown")
          assert.deepStrictEqual(command.params, { handles: ["installation"], target: { realm: "held-main" } })
          received.push("disown")
          yield* browser.receive({ type: "success", id: command.id, result: {} })
        }
      }).pipe(Effect.forkScoped)
      yield* Scope.close(scope, Exit.void)
    }
  }
  assert.notInclude(received, "held-message", "a held realm's message was delivered before a tab held it")
  yield* browser.receive({
    type: "success",
    id: tree.id,
    result: { contexts: [{ ...info, context: fixture.page.bidi }, info] }
  })
  for (let turn = 0; turn < 10 && !received.includes("held-message"); turn++) yield* Effect.yieldNow
  assert.isTrue(state.navigables.has("held-tab"), "the tree reply must have been folded")
  return received
})

it.effect("delivers a held tab's host-bridge message when its realm is adopted", () =>
  Effect.map(replayBridge("adoption"), (received) => assert.include(received, "held-message")))

it.effect("drops a held tab's queued message and disowns its capture when the bridge closes before adoption", () =>
  Effect.map(replayBridge("scope closes"), (received) => {
    assert.notInclude(received, "held-message")
    assert.deepStrictEqual(received.filter((event) => event === "disown"), ["disown"])
  }))

it.effect("delivers a held bridge capture before ending its realm in the same replay", () =>
  Effect.map(
    replayBridge("realm ends"),
    (received) =>
      assert.deepStrictEqual(received.filter((value) => value.startsWith("captured-") || value === "ended"), [
        "captured-live",
        "ended"
      ])
  ))

it.effect("passes a closing page's reason to the WebSocket bridge after the realm is folded away", () =>
  Effect.gen(function*() {
    const browser = yield* makeBrowser
    const handlers = Evaluation.register(Kit.handlers<State.Event>())
    let state: State.State
    const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire, {
      fold: () => ({
        events: handlers.events,
        apply: (_session, method, params) => Effect.sync(() => handlers.apply(method, params, { state })),
        lost: () => Effect.void,
        ended: () => Effect.void
      })
    })
    const fixture = yield* withPage({}, {}, client.root)
    state = fixture.state
    const received = yield* Deferred.make<void>()
    const ended = yield* Deferred.make<Target.CloseReason | undefined>()
    const bridge: Adapter.HostBridge = {
      name: "test-channel",
      token: "test-token",
      scope: yield* Effect.scope,
      captured: () => Effect.void,
      receive: () => {
        Deferred.doneUnsafe(received, Effect.void)
        return true
      },
      ended: (_realm, reason) => {
        Deferred.doneUnsafe(ended, Effect.succeed(reason))
      },
      failed: () => {}
    }
    const preparing = yield* HostBridge.prepare(state, { _tag: "Browser" }, bridge).pipe(Effect.forkChild)
    const command = yield* browser.next
    yield* browser.receive({
      type: "success",
      id: command.id,
      result: { type: "success", realm: fixture.realm.bidi, result: { type: "undefined" } }
    })
    yield* Fiber.join(preparing)
    yield* browser.receive({
      type: "event",
      method: "script.message",
      params: {
        channel: bridge.name,
        data: { type: "string", value: "payload" },
        source: { realm: fixture.realm.bidi, context: fixture.page.bidi }
      }
    })
    yield* Deferred.await(received)
    fixture.page.closing = new Target.PageClosed({ by: "command" })
    yield* browser.receive({
      type: "event",
      method: "script.realmDestroyed",
      params: { realm: fixture.realm.bidi }
    })
    const reason = yield* Deferred.await(ended)
    assert.isFalse(state.realms.has(fixture.realm.bidi))
    assert.deepStrictEqual(reason, new Target.PageClosed({ by: "command" }))
  }))

it.effect("ends the WebSocket bridge when a download gives the same window a new realm", () =>
  Effect.gen(function*() {
    const browser = yield* makeBrowser
    const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
    const folded = yield* Deferred.make<void>()
    let state: State.State
    const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire, {
      fold: () => ({
        events: handlers.events,
        apply: (_session, method, params) =>
          Effect.sync(() => {
            handlers.apply(method, params, { state })
            if (method === "script.realmCreated") Deferred.doneUnsafe(folded, Effect.void)
          }),
        lost: () => Effect.void,
        ended: () => Effect.void
      })
    })
    const fixture = yield* withPage({}, {}, client.root)
    state = fixture.state
    const received = yield* Deferred.make<void>()
    const ended = yield* Deferred.make<Target.CloseReason | undefined>()
    const bridge: Adapter.HostBridge = {
      name: "test-channel",
      token: "test-token",
      scope: yield* Effect.scope,
      captured: () => Effect.void,
      receive: () => {
        Deferred.doneUnsafe(received, Effect.void)
        return true
      },
      ended: (_realm, reason) => {
        Deferred.doneUnsafe(ended, Effect.succeed(reason))
      },
      failed: () => {}
    }
    const preparing = yield* HostBridge.prepare(state, { _tag: "Browser" }, bridge).pipe(Effect.forkChild)
    const command = yield* browser.next
    yield* browser.receive({
      type: "success",
      id: command.id,
      result: { type: "success", realm: fixture.realm.bidi, result: { type: "undefined" } }
    })
    yield* Fiber.join(preparing)
    yield* browser.receive({
      type: "event",
      method: "script.message",
      params: {
        channel: bridge.name,
        data: { type: "string", value: "payload" },
        source: { realm: fixture.realm.bidi, context: fixture.page.bidi }
      }
    })
    yield* Deferred.await(received)
    // Firefox's download sequence: the old realm is never reported destroyed.
    const navigation = { context: fixture.page.bidi, navigation: "N1", url: "http://127.0.0.1/download", timestamp: 1 }
    for (
      const [method, params] of [
        ["browsingContext.navigationStarted", navigation],
        ["browsingContext.downloadWillBegin", { ...navigation, download: "D1", suggestedFilename: "file.txt" }],
        ["script.realmCreated", { realm: "same-window", context: fixture.page.bidi, type: "window", origin: "null" }]
      ] as const
    ) {
      yield* browser.receive({ type: "event", method, params })
    }
    yield* Deferred.await(folded)
    yield* state.buffer.flush
    yield* Effect.yieldNow
    assert.isTrue(fixture.realm.ended)
    assert.isFalse(state.realms.has(fixture.realm.bidi))
    assert.isTrue(Deferred.isDoneUnsafe(ended), "the bridge must release the old realm without a realmDestroyed event")
    assert.deepStrictEqual(yield* Deferred.await(ended), new Target.RealmDestroyed({}))
  }))

it.effect("holds a pending window realm's host-bridge messages until RealmAdded reaches the sink on commit", () =>
  Effect.gen(function*() {
    const browser = yield* makeBrowser
    const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
    const committed = yield* Deferred.make<void>()
    let state: State.State
    const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire, {
      fold: () => ({
        events: handlers.events,
        apply: (_session, method, params, received) =>
          Effect.sync(() => handlers.apply(method, params, { state, received })).pipe(
            Effect.andThen(Effect.suspend(() => state.buffer.flush)),
            Effect.andThen(
              method === "browsingContext.navigationCommitted"
                ? Deferred.succeed(committed, undefined).pipe(Effect.asVoid)
                : Effect.void
            )
          ),
        lost: () => Effect.void,
        ended: () => Effect.void
      })
    })
    const fixture = yield* withPage({}, {}, client.root)
    state = fixture.state
    yield* state.buffer.flush
    const barrier = yield* Deferred.make<void>()
    const capturedDone = yield* Deferred.make<void>()
    const receivedDone = yield* Deferred.make<void>()
    const timeline: Array<string> = []
    const isRealmDelivered = (realm: Target.RealmId) =>
      fixture.facts.some((fact) => fact._tag === "RealmAdded" && fact.realm === realm)
    const bridge: Adapter.HostBridge = {
      name: "test-channel",
      token: "test-token",
      scope: yield* Effect.scope,
      captured: (realm) =>
        Effect.sync(() => {
          if (realm === fixture.realm.id) return
          timeline.push(`captured:${isRealmDelivered(realm) ? "after" : "before"}`)
          Deferred.doneUnsafe(capturedDone, Effect.void)
        }),
      receive: (realm, payload) => {
        const after = isRealmDelivered(realm)
        if (realm !== fixture.realm.id) timeline.push("receive")
        state.buffer.start(Effect.flatMap(payload, (value) =>
          Effect.sync(() => {
            if (value === "barrier") {
              Deferred.doneUnsafe(barrier, Effect.void)
              return
            }
            timeline.push(`receive:${after ? "after" : "before"}:${value}`)
            Deferred.doneUnsafe(receivedDone, Effect.void)
          })))
        return true
      },
      ended: () => {},
      failed: () => {}
    }
    const preparing = yield* HostBridge.prepare(state, { _tag: "Browser" }, bridge).pipe(Effect.forkChild)
    const command = yield* browser.next
    yield* browser.receive({
      type: "success",
      id: command.id,
      result: { type: "success", realm: fixture.realm.bidi, result: { type: "undefined" } }
    })
    yield* Fiber.join(preparing)

    const navigation = {
      context: fixture.page.bidi,
      navigation: "N1",
      url: "https://fixture.test/page",
      timestamp: 1
    }
    yield* browser.receive({ type: "event", method: "browsingContext.navigationStarted", params: navigation })
    yield* browser.receive({
      type: "event",
      method: "script.realmCreated",
      params: { realm: "pending-main", type: "window", context: fixture.page.bidi, origin: "https://fixture.test" }
    })
    yield* browser.receive({
      type: "event",
      method: "script.message",
      params: {
        channel: bridge.name,
        data: { type: "object", handle: "holder-2" },
        source: { realm: "pending-main", context: fixture.page.bidi }
      }
    })
    yield* browser.receive({
      type: "event",
      method: "script.message",
      params: {
        channel: bridge.name,
        data: { type: "string", value: "socket-created" },
        source: { realm: "pending-main", context: fixture.page.bidi }
      }
    })
    yield* browser.receive({
      type: "event",
      method: "script.message",
      params: {
        channel: bridge.name,
        data: { type: "string", value: "barrier" },
        source: { realm: fixture.realm.bidi, context: fixture.page.bidi }
      }
    })
    yield* Deferred.await(barrier)

    const pendingRealm = state.realms.get("pending-main")
    assert.isDefined(pendingRealm, "pending window realm must be tracked before navigationCommitted")
    assert.isTrue(pendingRealm.pending, "replacement window realm must stay pending until navigationCommitted")
    assert.isFalse(
      isRealmDelivered(pendingRealm.id),
      "RealmAdded must not reach sink before navigationCommitted"
    )
    assert.deepStrictEqual(
      [...timeline],
      [],
      "host bridge must not fire for a pending window realm before RealmAdded reaches the sink"
    )

    yield* browser.receive({
      type: "event",
      method: "browsingContext.navigationCommitted",
      params: { ...navigation, timestamp: 2 }
    })
    yield* Deferred.await(committed)
    yield* Effect.all([Deferred.await(capturedDone), Deferred.await(receivedDone)]).pipe(
      Effect.timeoutOption("1 second"),
      TestClock.withLive
    )
    assert.isTrue(isRealmDelivered(pendingRealm.id), "RealmAdded must reach the sink on navigationCommitted")
    assert.deepStrictEqual(timeline, ["captured:after", "receive", "receive:after:socket-created"])
  }))

it.effect("discards parked host-bridge messages and disowns handles when a pending window realm ends before commit", () =>
  Effect.gen(function*() {
    const browser = yield* makeBrowser
    const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
    const destroyed = yield* Deferred.make<void>()
    let state: State.State
    const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire, {
      fold: () => ({
        events: handlers.events,
        apply: (_session, method, params, received) =>
          Effect.sync(() => handlers.apply(method, params, { state, received })).pipe(
            Effect.andThen(Effect.suspend(() => state.buffer.flush)),
            Effect.andThen(
              method === "script.realmDestroyed"
                ? Deferred.succeed(destroyed, undefined).pipe(Effect.asVoid)
                : Effect.void
            )
          ),
        lost: () => Effect.void,
        ended: () => Effect.void
      })
    })
    const fixture = yield* withPage({}, {}, client.root)
    state = fixture.state
    yield* state.buffer.flush
    const barrier = yield* Deferred.make<void>()
    const calls: Array<string> = []
    const bridge: Adapter.HostBridge = {
      name: "test-channel",
      token: "test-token",
      scope: yield* Effect.scope,
      captured: (realm) =>
        Effect.sync(() => {
          if (realm !== fixture.realm.id) calls.push("captured")
        }),
      receive: (realm, payload) => {
        state.buffer.start(Effect.flatMap(payload, (value) =>
          Effect.sync(() => {
            if (realm === fixture.realm.id && value === "barrier") {
              Deferred.doneUnsafe(barrier, Effect.void)
              return
            }
            calls.push(`receive:${value}`)
          })))
        return true
      },
      ended: (realm) => {
        if (realm !== fixture.realm.id) calls.push("ended")
      },
      failed: (realm) => {
        if (realm !== fixture.realm.id) calls.push("failed")
      }
    }
    const preparing = yield* HostBridge.prepare(state, { _tag: "Browser" }, bridge).pipe(Effect.forkChild)
    const command = yield* browser.next
    yield* browser.receive({
      type: "success",
      id: command.id,
      result: { type: "success", realm: fixture.realm.bidi, result: { type: "undefined" } }
    })
    yield* Fiber.join(preparing)

    const navigation = {
      context: fixture.page.bidi,
      navigation: "N1",
      url: "https://discard-pending.test/page",
      timestamp: 1
    }
    yield* browser.receive({ type: "event", method: "browsingContext.navigationStarted", params: navigation })
    yield* browser.receive({
      type: "event",
      method: "script.realmCreated",
      params: {
        realm: "pending-discard",
        type: "window",
        context: fixture.page.bidi,
        origin: "https://discard-pending.test"
      }
    })
    yield* browser.receive({
      type: "event",
      method: "script.message",
      params: {
        channel: bridge.name,
        data: { type: "object", handle: "holder-pending-1" },
        source: { realm: "pending-discard", context: fixture.page.bidi }
      }
    })
    yield* browser.receive({
      type: "event",
      method: "script.message",
      params: {
        channel: bridge.name,
        data: { type: "object", handle: "holder-pending-2" },
        source: { realm: "pending-discard", context: fixture.page.bidi }
      }
    })
    yield* browser.receive({
      type: "event",
      method: "script.message",
      params: {
        channel: bridge.name,
        data: { type: "string", value: "socket-created" },
        source: { realm: "pending-discard", context: fixture.page.bidi }
      }
    })
    yield* browser.receive({
      type: "event",
      method: "script.message",
      params: {
        channel: bridge.name,
        data: { type: "string", value: "barrier" },
        source: { realm: fixture.realm.bidi, context: fixture.page.bidi }
      }
    })
    yield* Deferred.await(barrier)
    assert.deepStrictEqual(calls, [])

    yield* browser.receive({
      type: "event",
      method: "script.realmDestroyed",
      params: { realm: "pending-discard" }
    })
    yield* Deferred.await(destroyed)
    // The realm is first asked whether its document was restored
    assert.strictEqual((yield* browser.next).method, "script.evaluate")
    const disown = yield* browser.next
    assert.strictEqual(disown.method, "script.disown")
    assert.deepStrictEqual(disown.params, {
      handles: ["holder-pending-1", "holder-pending-2"],
      target: { realm: "pending-discard" }
    })
    yield* browser.receive({ type: "success", id: disown.id, result: {} })
    yield* browser.receive({
      type: "event",
      method: "browsingContext.navigationCommitted",
      params: { ...navigation, timestamp: 2 }
    })
    yield* state.buffer.flush
    yield* Effect.yieldNow
    assert.deepStrictEqual(calls, [], "a pending realm destroyed before commit must never fire host-bridge callbacks")
  }))

it.effect("orders RealmAdded in the sink before bridge.receive and bridge.captured during Preloads.defer replay", () =>
  Effect.gen(function*() {
    const browser = yield* makeBrowser
    const handlers = Evaluation.register(Contexts.register(Kit.handlers<State.Event>()))
    let state: State.State
    const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire, {
      fold: () => ({
        events: handlers.events,
        apply: (_session, method, params, received) =>
          Effect.sync(() => handlers.apply(method, params, { state, received })).pipe(
            Effect.andThen(Effect.suspend(() => state.buffer.flush))
          ),
        lost: () => Effect.void,
        ended: () => Effect.void
      })
    })
    const fixture = yield* withPage({}, {}, client.root)
    state = fixture.state
    yield* state.buffer.flush
    const barrier = yield* Deferred.make<void>()
    const capturedDone = yield* Deferred.make<void>()
    const receivedDone = yield* Deferred.make<void>()
    const timeline: Array<string> = []
    const isRealmDelivered = (realm: Target.RealmId) =>
      fixture.facts.some((fact) => fact._tag === "RealmAdded" && fact.realm === realm)
    const bridge: Adapter.HostBridge = {
      name: "test-channel",
      token: "test-token",
      scope: yield* Effect.scope,
      captured: (realm) =>
        Effect.sync(() => {
          if (realm === fixture.realm.id) return
          timeline.push(`captured:${isRealmDelivered(realm) ? "after" : "before"}`)
          Deferred.doneUnsafe(capturedDone, Effect.void)
        }),
      receive: (realm, payload) => {
        const after = isRealmDelivered(realm)
        state.buffer.start(Effect.flatMap(payload, (value) =>
          Effect.sync(() => {
            if (value === "barrier") {
              Deferred.doneUnsafe(barrier, Effect.void)
              return
            }
            timeline.push(`receive:${after ? "after" : "before"}:${value}`)
            Deferred.doneUnsafe(receivedDone, Effect.void)
          })))
        return true
      },
      ended: () => {},
      failed: () => {}
    }
    const preparing = yield* HostBridge.prepare(state, { _tag: "Browser" }, bridge).pipe(Effect.forkChild)
    const command = yield* browser.next
    yield* browser.receive({
      type: "success",
      id: command.id,
      result: { type: "success", realm: fixture.realm.bidi, result: { type: "undefined" } }
    })
    yield* Fiber.join(preparing)

    const info = {
      context: "held-tab-order",
      userContext: "default",
      originalOpener: null,
      parent: null,
      children: null,
      clientWindow: "window",
      url: "about:blank"
    }
    yield* browser.receive({ type: "event", method: "browsingContext.contextCreated", params: info })
    const tree = yield* browser.next
    assert.strictEqual(tree.method, "browsingContext.getTree")
    yield* browser.receive({
      type: "event",
      method: "script.realmCreated",
      params: { realm: "held-main-order", type: "window", context: "held-tab-order", origin: "null" }
    })
    yield* browser.receive({
      type: "event",
      method: "script.message",
      params: {
        channel: bridge.name,
        data: { type: "object", handle: "holder-preload" },
        source: { realm: "held-main-order", context: "held-tab-order" }
      }
    })
    yield* browser.receive({
      type: "event",
      method: "script.message",
      params: {
        channel: bridge.name,
        data: { type: "string", value: "preload-msg" },
        source: { realm: "held-main-order", context: "held-tab-order" }
      }
    })
    yield* browser.receive({
      type: "event",
      method: "script.message",
      params: {
        channel: bridge.name,
        data: { type: "string", value: "barrier" },
        source: { realm: fixture.realm.bidi, context: fixture.page.bidi }
      }
    })
    yield* Deferred.await(barrier)
    assert.deepStrictEqual(timeline, [])

    yield* browser.receive({
      type: "success",
      id: tree.id,
      result: { contexts: [{ ...info, context: fixture.page.bidi }, info] }
    })
    yield* Effect.all([Deferred.await(capturedDone), Deferred.await(receivedDone)]).pipe(
      Effect.timeoutOption("1 second"),
      TestClock.withLive
    )
    const heldRealm = state.realms.get("held-main-order")
    assert.isDefined(heldRealm)
    assert.isTrue(isRealmDelivered(heldRealm.id))
    assert.deepStrictEqual(
      timeline.filter((entry) => entry.startsWith("captured:")),
      ["captured:after"]
    )
    assert.deepStrictEqual(
      timeline.filter((entry) => entry.startsWith("receive:")),
      ["receive:after:preload-msg"]
    )
  }))

it.effect("does not retain a preload removed before its reply timed out", () =>
  Effect.gen(function*() {
    const clock = yield* Clock.Clock
    const browser = yield* makeBrowser
    const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire, { replyClock: clock })
    const { state } = yield* withPage({}, {}, client.root)
    const native = new Set<string>()
    const removed = yield* Deferred.make<void>()
    let serial = 0
    let hold = false
    yield* Effect.gen(function*() {
      while (true) {
        const command = yield* browser.next
        if (command.method === "script.addPreloadScript") {
          const script = `P${++serial}`
          native.add(script)
          yield* browser.receive({ type: "success", id: command.id, result: { script } })
        } else if (command.method === "script.removePreloadScript") {
          const existed = native.delete(command.params?.script as string)
          if (hold) {
            hold = false
            yield* Deferred.succeed(removed, undefined)
            continue
          }
          yield* browser.receive(
            existed
              ? { type: "success", id: command.id, result: {} }
              : { type: "error", id: command.id, error: "no such script", message: "Script not found" }
          )
        }
      }
    }).pipe(Effect.forkScoped)
    yield* Declare.declare(state, { _tag: "Browser" }, preload("first"))
    hold = true
    const replacing = yield* Declare.declare(state, { _tag: "Browser" }, preload("second")).pipe(Effect.forkChild)
    yield* Deferred.await(removed)
    yield* TestClock.adjust("5 seconds")
    yield* Fiber.join(replacing)
    assert.deepStrictEqual(state.preloads.map(({ script }) => script).sort(), [...native].sort())
    // The next reconciliation asks again, and Firefox's "no such script" settles the removal.
    yield* Declare.declare(state, { _tag: "Browser" }, preload("third"))
    assert.deepStrictEqual(state.preloads.map(({ script }) => script).sort(), [...native].sort())
    assert.deepStrictEqual(state.unconfirmedPreloads, [])
  }).pipe(Effect.provideServiceEffect(BrowserClock.CurrentClock, Effect.map(Clock.Clock, BrowserClock.fromClock))))

describe("BiDi readiness of a context's first document", () => {
  const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, { discard: true })
  const readyState = (value: string) => ({ type: "success", realm: "PR", result: { type: "string", value } })

  // Firefox sends no navigation or load events for a popup's initial about:blank, so its readiness is asked
  const openPopup = Effect.fnUntraced(function*(answer: Effect.Effect<unknown>) {
    const setup = yield* withPage({ "script.evaluate": answer })
    const popup = Tree.addNavigable(setup.state, {
      context: "C2" as BrowsingContext.BrowsingContext,
      userContext: "default",
      originalOpener: "C1",
      url: "about:blank"
    }, false)!
    const document = popup.document!
    const readiness = () =>
      setup.facts.flatMap((fact) =>
        fact._tag === "DocumentReadiness" && fact.document === document.id ? [fact.readiness] : []
      )
    yield* setup.state.buffer.flush
    yield* settle
    return { ...setup, popup, document, readiness }
  })

  it.effect("reports the readiness the document answers", () =>
    Effect.gen(function*() {
      const { commands, readiness, state } = yield* openPopup(Effect.succeed(readyState("complete")))
      assert.deepStrictEqual(commands.map((command) => command.params), [{
        expression: "document.readyState",
        target: { context: "C2", sandbox: WorldNames.wire(state.worlds, "__strider_utility__") },
        awaitPromise: false,
        resultOwnership: "none"
      }])
      assert.deepStrictEqual(readiness(), ["interactive", "complete"])
    }))

  it.effect("waits without a limit for a document already there as the client attached", () =>
    Effect.gen(function*() {
      const floors: Array<Option.Option<number>> = []
      const { state } = yield* withPage({
        "script.evaluate": Effect.map(Effect.service(ProtocolClient.CommandFloor), (floor) => {
          floors.push(floor)
          return readyState("complete")
        })
      })
      Tree.addNavigable(state, {
        context: "C2" as BrowsingContext.BrowsingContext,
        userContext: "default",
        originalOpener: null,
        url: "http://busy.example/"
      }, true)
      yield* state.buffer.flush
      yield* settle
      assert.deepStrictEqual(floors, [Option.some(Number.POSITIVE_INFINITY)])
    }))

  for (const end of ["its tab closes", "another document commits"] as const) {
    it.effect(`stops waiting for an adopted document's readiness when ${end}`, () =>
      Effect.gen(function*() {
        const started = yield* Deferred.make<void>()
        const stopped = yield* Deferred.make<void>()
        const { state } = yield* withPage({
          "script.evaluate": Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(Deferred.succeed(stopped, undefined))
          )
        })
        const tab = Tree.addNavigable(state, {
          context: "C2" as BrowsingContext.BrowsingContext,
          userContext: "default",
          originalOpener: null,
          url: "http://busy.example/"
        }, true)!
        yield* state.buffer.flush
        yield* Deferred.await(started)
        assert.isFalse(yield* Deferred.isDone(stopped))
        if (end === "its tab closes") {
          Tree.removeNavigable(state, tab, new Target.PageClosed({ by: "script" }), "test")
          assert.isTrue(tab.removed)
        } else {
          const document = tab.document
          const handlers = Navigation.register(Kit.handlers<State.Event>())
          const navigation = { context: tab.bidi, navigation: "N1", url: "http://next.example/" }
          handlers.apply("browsingContext.navigationStarted", { ...navigation, timestamp: 1 }, { state })
          handlers.apply("browsingContext.navigationCommitted", { ...navigation, timestamp: 2 }, { state })
          assert.notStrictEqual(tab.document, document)
        }
        yield* state.buffer.flush
        yield* settle
        assert.isTrue(yield* Deferred.isDone(stopped), "still waiting for the old document's readyState")
      }))
  }

  it.effect("drops an answer when a navigation started after it was asked", () =>
    Effect.gen(function*() {
      const gate = yield* Deferred.make<void>()
      const { document, popup, readiness, state } = yield* openPopup(
        Effect.as(Deferred.await(gate), readyState("complete"))
      )
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      handlers.apply("browsingContext.navigationStarted", {
        context: popup.bidi,
        navigation: "N1",
        url: "http://next.example/",
        timestamp: 1
      }, { state })
      yield* state.buffer.flush
      yield* Deferred.succeed(gate, undefined)
      yield* settle
      assert.strictEqual(popup.document, document)
      assert.deepStrictEqual(readiness(), [])
    }))
})

describe("BiDi frame removal without contextDestroyed", () => {
  const evaluated = { type: "success", realm: "PR", result: { type: "number", value: 0 } }
  const tree = (children: ReadonlyArray<string>) => ({
    contexts: [{
      context: "C1",
      url: "http://127.0.0.1/",
      userContext: "default",
      originalOpener: null,
      clientWindow: "W1",
      parent: null,
      children: children.map((context) => ({
        context,
        url: "http://localhost/child",
        userContext: "default",
        originalOpener: null,
        clientWindow: "W1",
        children: null
      }))
    }]
  })
  // Lets the probe the fold started run to its end
  const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, { discard: true })

  // The recorded failure: a cross-site iframe is removed, its window and sandbox realms end, and Firefox's
  // `browsingContext.contextDestroyed` for it never comes
  const withFrame = Effect.fnUntraced(function*(
    replies: Readonly<Record<string, unknown>>,
    failures: Readonly<Record<string, () => Protocol.ProtocolError>> = {}
  ) {
    const setup = yield* withPage(replies, failures)
    const frame = Tree.addNavigable(setup.state, {
      context: "F1" as BrowsingContext.BrowsingContext,
      parent: "C1" as BrowsingContext.BrowsingContext,
      userContext: "default",
      originalOpener: null,
      url: "about:blank"
    }, false)!
    const handlers = Contexts.register(Evaluation.register(Kit.handlers<State.Event>()))
    const created = (realm: string, sandbox?: string) =>
      handlers.apply("script.realmCreated", {
        realm,
        context: frame.bidi,
        type: "window",
        origin: "http://localhost",
        sandbox
      }, { state: setup.state })
    created("FR")
    created("FS", WorldNames.wire(setup.state.worlds, "__strider_utility__"))
    yield* setup.state.buffer.flush
    // The frame's first document asks its readiness as it's added, which isn't the probe
    yield* settle
    setup.commands.length = 0
    setup.sent.length = 0
    const destroyRealms = Effect.fnUntraced(function*() {
      handlers.apply("script.realmDestroyed", { realm: "FR" }, { state: setup.state })
      handlers.apply("script.realmDestroyed", { realm: "FS" }, { state: setup.state })
      yield* setup.state.buffer.flush
    })
    const removed = () => setup.facts.filter((fact) => fact._tag === "NavigableRemoved" && fact.navigable === frame.id)
    return { ...setup, frame, handlers, destroyRealms, removed }
  })

  it.effect("ends the frame when the tree after its parent's reply no longer lists it", () =>
    Effect.gen(function*() {
      const { commands, destroyRealms, frame, removed, state } = yield* withFrame({
        "script.evaluate": evaluated,
        "browsingContext.getTree": tree([])
      })
      yield* destroyRealms()
      yield* settle
      assert.deepStrictEqual(commands.map((command) => command.method), [
        "script.evaluate",
        "browsingContext.getTree"
      ])
      assert.deepStrictEqual(commands[0]!.params, {
        expression: "0",
        target: { context: "C1", sandbox: WorldNames.wire(state.worlds, "__strider_utility__") },
        awaitPromise: false,
        resultOwnership: "none"
      })
      assert.deepStrictEqual(commands[1]!.params, { root: "C1", maxDepth: 1 })
      assert.isTrue(frame.removed)
      assert.isFalse(state.navigables.has(frame.bidi))
      const ends = removed()
      assert.strictEqual(ends.length, 1)
      assert.instanceOf((ends[0] as Extract<Adapter.Fact, { _tag: "NavigableRemoved" }>).reason, Target.FrameDetached)
    }))

  it.effect("keeps the frame, asking once, while the tree still lists it", () =>
    Effect.gen(function*() {
      const { commands, destroyRealms, frame, removed } = yield* withFrame({
        "script.evaluate": evaluated,
        "browsingContext.getTree": tree(["F1"])
      })
      yield* destroyRealms()
      yield* settle
      assert.deepStrictEqual(commands.map((command) => command.method), [
        "script.evaluate",
        "browsingContext.getTree"
      ])
      assert.isFalse(frame.removed)
      assert.isEmpty(removed())
    }))

  it.effect("asks nothing for a frame whose next window realm has already arrived", () =>
    Effect.gen(function*() {
      const { commands, frame, handlers, state } = yield* withFrame({
        "script.evaluate": evaluated,
        "browsingContext.getTree": tree([])
      })
      handlers.apply("script.realmCreated", {
        realm: "FR2",
        context: frame.bidi,
        type: "window",
        origin: "http://localhost"
      }, { state })
      handlers.apply("script.realmDestroyed", { realm: "FR" }, { state })
      yield* state.buffer.flush
      yield* settle
      assert.isEmpty(commands)
      assert.isFalse(frame.removed)
    }))

  it.effect("asks for no tree when its parent can't answer", () =>
    Effect.gen(function*() {
      const { commands, destroyRealms, frame, removed } = yield* withFrame({
        "browsingContext.getTree": tree([])
      }, {
        "script.evaluate": () =>
          new Protocol.ProtocolError({
            reason: new Protocol.Rejected({
              method: "script.evaluate",
              reason: "NoSuchFrame",
              code: "no such frame",
              description: "Browsing context with id C1 not found"
            })
          })
      })
      yield* destroyRealms()
      yield* settle
      assert.deepStrictEqual(commands.map((command) => command.method), ["script.evaluate"])
      assert.isFalse(frame.removed)
      assert.isEmpty(removed())
    }))

  it.effect("waits for the parent reply and observed events before reading the tree", () =>
    Effect.gen(function*() {
      const reply = yield* Deferred.make<unknown>()
      const drained = yield* Deferred.make<void>()
      let draining = false
      const { commands, destroyRealms, frame, state } = yield* withFrame({
        "script.evaluate": Deferred.await(reply),
        "browsingContext.getTree": tree([])
      })
      Object.assign(state.root(), {
        drainObserved: Effect.sync(() => {
          draining = true
        }).pipe(Effect.andThen(Deferred.await(drained)))
      })
      yield* destroyRealms()
      yield* settle
      assert.strictEqual(commands.length, 1)
      assert.isFalse(draining)
      yield* Deferred.succeed(reply, evaluated)
      yield* settle
      assert.isTrue(draining)
      assert.strictEqual(commands.length, 1)
      assert.isFalse(frame.removed)
      yield* Deferred.succeed(drained, undefined)
      yield* settle
      assert.strictEqual(commands.length, 2)
      assert.isTrue(frame.removed)
    }))

  // Firefox answers `browsingContext.getTree` from the browser's process, so its reply can list a removed frame and
  // still come before the frame's `contextDestroyed`. The parent frame's reply comes after it
  it.effect("has ended a removed frame once settled returns, when a tree read answers before contextDestroyed", () =>
    Effect.gen(function*() {
      const parentReply = yield* Deferred.make<unknown>()
      const { destroyRealms, frame, handlers, removed, state } = yield* withFrame({
        "script.evaluate": Deferred.await(parentReply),
        "browsingContext.getTree": tree(["F1"])
      })
      yield* destroyRealms()
      const settling = yield* Evaluation.settled(state, frame.id, Option.none()).pipe(
        Effect.andThen(Effect.sync(() => ({ removed: frame.removed, ends: removed().length }))),
        Effect.forkChild
      )
      // Any tree read has its reply by now
      yield* settle
      handlers.apply("browsingContext.contextDestroyed", {
        context: "F1",
        url: "http://localhost/child",
        userContext: "default",
        originalOpener: null,
        clientWindow: "W1",
        parent: "C1",
        children: null
      }, { state })
      yield* state.buffer.flush
      yield* Deferred.succeed(parentReply, evaluated)
      assert.deepStrictEqual(yield* Fiber.join(settling), { removed: true, ends: 1 })
      assert.instanceOf(
        (removed()[0] as Extract<Adapter.Fact, { _tag: "NavigableRemoved" }>).reason,
        Target.FrameDetached
      )
    }))

  const destroyedContext = (context: string) => ({
    context,
    url: "http://localhost/child",
    userContext: "default",
    originalOpener: null,
    clientWindow: "W1",
    parent: "C1",
    children: null
  })
  const nextRealm = { realm: "FR2", context: "F1", type: "window", origin: "http://localhost" }
  const methods = (commands: ReadonlyArray<{ readonly method: string }>) => commands.map((command) => command.method)

  it.effect("has ended a removed frame once settled returns, when its contextDestroyed never comes", () =>
    Effect.gen(function*() {
      const { frame, removed, state } = yield* withFrame({
        "script.evaluate": evaluated,
        "browsingContext.getTree": tree([])
      })
      yield* Evaluation.settled(state, frame.id, Option.none())
      assert.isTrue(frame.removed)
      assert.strictEqual(removed().length, 1)
    }))

  it.effect("keeps through settled a frame its parent's tree still lists", () =>
    Effect.gen(function*() {
      const { commands, frame, state } = yield* withFrame({
        "script.evaluate": evaluated,
        "browsingContext.getTree": tree(["F1"])
      })
      yield* Evaluation.settled(state, frame.id, Option.none())
      assert.deepStrictEqual(methods(commands), ["script.evaluate", "browsingContext.getTree"])
      assert.isFalse(frame.removed)
    }))

  it.effect("returns from settled, keeping the frame, when its parent refuses the command", () =>
    Effect.gen(function*() {
      const { commands, frame, state } = yield* withFrame({}, {
        "script.evaluate": () =>
          new Protocol.ProtocolError({
            reason: new Protocol.Rejected({
              method: "script.evaluate",
              reason: "NoSuchFrame",
              code: "no such frame",
              description: "Browsing context with id C1 not found"
            })
          })
      })
      yield* Evaluation.settled(state, frame.id, Option.none())
      assert.deepStrictEqual(methods(commands), ["script.evaluate"])
      assert.isFalse(frame.removed)
    }))

  it.effect("has ended a frame and its removed outer frame once settled returns for the inner one", () =>
    Effect.gen(function*() {
      const { facts, frame, state } = yield* withFrame({})
      const inner = Tree.addNavigable(state, {
        context: "F2" as BrowsingContext.BrowsingContext,
        parent: frame.bidi,
        userContext: "default",
        originalOpener: null,
        url: "about:blank"
      }, false)!
      yield* state.buffer.flush
      yield* settle
      // The outer frame is gone: it refuses, and the page no longer lists it. Neither frame gets an event
      Object.assign(state.root(), {
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          command.method === "browsingContext.getTree"
            ? Effect.succeed(tree([]))
            : (command.params as { target: { context: string } }).target.context === "C1"
            ? Effect.succeed(evaluated)
            : Effect.fail(
              new Protocol.ProtocolError({
                reason: new Protocol.Rejected({
                  method: command.method,
                  reason: "NoSuchFrame",
                  code: "no such frame",
                  description: "Browsing context not found"
                })
              })
            )
      })
      yield* Evaluation.settled(state, inner.id, Option.none())
      assert.isTrue(frame.removed)
      assert.isTrue(inner.removed)
      assert.deepStrictEqual(
        facts.flatMap((fact) => fact._tag === "NavigableRemoved" ? [[fact.navigable, fact.reason._tag]] : []),
        [[inner.id, "FrameDetached"], [frame.id, "FrameDetached"]]
      )
    }))

  describe("settled, with a parent that never answers", () => {
    const stalled = Effect.gen(function*() {
      const setup = yield* withFrame({ "script.evaluate": Effect.never })
      const lost = setup.frame.document!.id
      const settling = (document: Option.Option<Target.DocumentId>) =>
        Evaluation.settled(setup.state, setup.frame.id, document).pipe(Effect.forkChild)
      const next = Effect.gen(function*() {
        setup.handlers.apply("script.realmCreated", nextRealm, { state: setup.state })
        yield* setup.state.buffer.flush
      })
      const commit = Effect.gen(function*() {
        Tree.commit(
          setup.state,
          setup.frame,
          "http://localhost/next",
          "http://localhost",
          { _tag: "InitialBlank" },
          undefined,
          "test"
        )
        yield* setup.state.buffer.flush
      })
      return { ...setup, lost, settling, next, commit }
    })

    for (const committed of [false, true]) {
      const when = committed ? "committed" : "pending its document"
      it.effect(`returns at once for a frame whose next window realm, ${when}, came before the call`, () =>
        Effect.gen(function*() {
          const { commands, commit, destroyRealms, frame, lost, next, settling } = yield* stalled
          yield* destroyRealms()
          yield* next
          if (committed) yield* commit
          yield* settle
          commands.length = 0
          yield* Fiber.join(yield* settling(Option.some(lost)))
          assert.isEmpty(commands)
          assert.isFalse(frame.removed)
        }))
    }

    it.effect("returns once a navigated frame's next window realm comes during the wait", () =>
      Effect.gen(function*() {
        const { destroyRealms, frame, lost, next, settling } = yield* stalled
        yield* destroyRealms()
        const waiting = yield* settling(Option.some(lost))
        yield* settle
        assert.isUndefined(waiting.pollUnsafe())
        yield* next
        yield* Fiber.join(waiting)
        assert.isFalse(frame.removed)
      }))

    it.effect("waits for a frame's removal, not its next window realm, when no document was lost", () =>
      Effect.gen(function*() {
        const { handlers, next, settling, state } = yield* stalled
        yield* next
        const waiting = yield* settling(Option.none())
        yield* settle
        assert.isUndefined(waiting.pollUnsafe())
        handlers.apply("browsingContext.contextDestroyed", destroyedContext("F1"), { state })
        yield* state.buffer.flush
        yield* Fiber.join(waiting)
      }))

    // A commit can keep the initial `about:blank`'s realms for its document, which a removal then ends
    for (const carried of [false, true]) {
      const which = carried ? "whose realms were carried to its next document" : "removed"
      it.effect(`returns for a frame ${which} once contextDestroyed arrives`, () =>
        Effect.gen(function*() {
          const { commit, destroyRealms, frame, handlers, lost, removed, settling, state } = yield* stalled
          if (carried) {
            yield* commit
            assert.notStrictEqual(frame.document!.id, lost)
          }
          yield* destroyRealms()
          const waiting = yield* settling(Option.some(lost))
          yield* settle
          assert.isUndefined(waiting.pollUnsafe())
          handlers.apply("browsingContext.contextDestroyed", destroyedContext("F1"), { state })
          yield* state.buffer.flush
          yield* Fiber.join(waiting)
          assert.instanceOf(
            (removed()[0] as Extract<Adapter.Fact, { _tag: "NavigableRemoved" }>).reason,
            Target.FrameDetached
          )
        }))
    }
  })

  for (const method of ["script.evaluate", "browsingContext.getTree"] as const) {
    it.effect(`keeps the frame without logging when ${method} fails`, () => {
      const messages: Array<unknown> = []
      return Effect.gen(function*() {
        const { commands, destroyRealms, frame, removed } = yield* withFrame({
          "script.evaluate": evaluated,
          "browsingContext.getTree": tree([])
        }, {
          [method]: () =>
            new Protocol.ProtocolError({
              reason: new Protocol.Rejected({
                method,
                reason: "Unrecognized",
                code: "unknown error",
                description: "The browser could not complete the command"
              })
            })
        })
        yield* destroyRealms()
        yield* settle
        assert.strictEqual(commands.length, method === "script.evaluate" ? 1 : 2)
        assert.isFalse(frame.removed)
        assert.isEmpty(removed())
        assert.isEmpty(messages)
      }).pipe(Effect.provideService(
        Logger.CurrentLoggers,
        new Set([Logger.make((entry) => messages.push(entry.message))])
      ))
    })
  }

  for (const phase of ["parent reply", "tree reply"] as const) {
    it.effect(`keeps the frame when its page starts closing before the ${phase}`, () =>
      Effect.gen(function*() {
        const reply = yield* Deferred.make<unknown>()
        const { commands, destroyRealms, frame, page, removed } = yield* withFrame({
          "script.evaluate": phase === "parent reply" ? Deferred.await(reply) : evaluated,
          "browsingContext.getTree": phase === "tree reply" ? Deferred.await(reply) : tree([])
        })
        yield* destroyRealms()
        yield* settle
        assert.strictEqual(commands.length, phase === "parent reply" ? 1 : 2)
        page.closeRequested = new Target.PageClosed({ by: "command" })
        yield* Deferred.succeed(reply, phase === "parent reply" ? evaluated : tree([]))
        yield* settle
        assert.isFalse(frame.removed, "the page's teardown must supply the frame's close reason")
        assert.isEmpty(removed())
        assert.strictEqual(commands.length, phase === "parent reply" ? 1 : 2)
      }))
  }

  for (const order of ["before the probe", "after the probe"] as const) {
    it.effect(`ends the frame once when contextDestroyed also comes ${order}`, () =>
      Effect.gen(function*() {
        const { destroyRealms, frame, handlers, removed, state } = yield* withFrame({
          "script.evaluate": evaluated,
          "browsingContext.getTree": tree([])
        })
        const destroyed = () =>
          handlers.apply("browsingContext.contextDestroyed", {
            context: "F1",
            url: "http://localhost/child",
            userContext: "default",
            originalOpener: null,
            clientWindow: "W1",
            parent: "C1",
            children: null
          }, { state })
        if (order === "before the probe") {
          handlers.apply("script.realmDestroyed", { realm: "FR" }, { state })
          destroyed()
          yield* state.buffer.flush
          yield* settle
        } else {
          yield* destroyRealms()
          yield* settle
          destroyed()
          yield* state.buffer.flush
        }
        assert.isTrue(frame.removed)
        assert.strictEqual(removed().length, 1)
      }))
  }
})

it.effect("keeps proxy credential bindings separate by scheme at the same host and port", () =>
  Effect.gen(function*() {
    let next = 0
    const { state } = yield* withPage({
      "browser.createUserContext": () => Effect.succeed({ userContext: `proxy-${next++}` }),
      "network.addIntercept": { intercept: "proxy-intercept" }
    })
    for (const scheme of ["http", "socks5", "socks4"] as const) {
      yield* Contexts.createUserContext(state, {
        proxy: Option.some({
          scheme,
          server: "proxy.test:8080",
          bypass: [],
          ...(scheme === "http"
            ? { credentials: { username: "user", password: Redacted.make("fixture-password") } }
            : {})
        }),
        acceptInsecureCerts: false
      })
    }
    assert.deepStrictEqual([...state.proxyBindings.keys()], [
      "http://proxy.test:8080",
      "socks5://proxy.test:8080",
      "socks4://proxy.test:8080"
    ])
  }))

describe("BiDi adopted popup openers", () => {
  it.effect("links surviving popups when their shared opener frame arrives after one popup ends", () =>
    Effect.scoped(Effect.gen(function*() {
      const { state, page, facts } = yield* withPage()
      const fold = yield* Fold.make({ release: () => Effect.void })
      let cursor = 0
      const pump = Effect.fnUntraced(function*() {
        yield* state.buffer.flush
        while (cursor < facts.length) yield* fold.sink(facts[cursor++]!)
      })
      const popups = ["P1", "P2", "P3"].map((context) =>
        Tree.addNavigable(state, {
          context: context as BrowsingContext.BrowsingContext,
          userContext: "default",
          originalOpener: "F1",
          url: "about:blank"
        }, true)!
      )
      yield* pump()
      const entries = popups.map((popup) => Option.getOrThrow(fold.page(popup.id)))
      for (const entry of entries) assert.strictEqual(entry.opener, undefined)
      const reserved = state.reservedIds.get("F1")!
      Tree.removeNavigable(state, popups[0]!, new Target.PageClosed({ by: "command" }), "test")
      yield* pump()
      assert.deepStrictEqual(reserved.popups, new Set(popups.slice(1).map((popup) => popup.id)))
      const frame = Tree.addNavigable(state, {
        context: "F1" as BrowsingContext.BrowsingContext,
        parent: "C1",
        userContext: "default",
        originalOpener: null,
        url: "about:blank"
      }, true)!
      yield* pump()
      assert.strictEqual(frame.id, reserved.id)
      assert.strictEqual(state.reservedIds.size, 0)
      const opener = Option.getOrThrow(fold.page(page.id))
      assert.strictEqual(entries[0]!.opener, undefined)
      for (const entry of entries.slice(1)) assert.strictEqual(entry.opener?.page, opener)
    })))

  it.effect("resolves an iframe opener to its page when the popup is listed first", () =>
    Effect.scoped(Effect.gen(function*() {
      const { state, page, facts } = yield* withPage()
      const info = (context: string, originalOpener: string | null, children: Array<unknown> = []) => ({
        context,
        originalOpener,
        children,
        parent: null,
        userContext: "default",
        clientWindow: "W1",
        url: "about:blank"
      })
      // A getTree result may list the popup before the tree containing its original opener.
      const frame = { ...info("F1", null), parent: "C1" }
      Tree.reconcile(
        state,
        Schema.decodeUnknownSync(BrowsingContext.GetTreeResult)({
          contexts: [info("P1", "F1"), info("C1", null, [frame])]
        })
      )
      yield* state.buffer.flush
      const popup = state.navigables.get("P1")!
      const added = facts.find((fact) => fact._tag === "PageAdded" && fact.page === popup.id)
      assert(added?._tag === "PageAdded")
      assert.strictEqual(added.origin._tag, "Adopted")
      assert(added.origin._tag === "Adopted")
      assert.deepStrictEqual(added.origin.opener, Option.some(page.id))
    })))

  it.effect("releases an unresolved opener reservation when its last popup is removed", () =>
    Effect.scoped(Effect.gen(function*() {
      const { state } = yield* withPage()
      const popup = Tree.addNavigable(state, {
        context: "P1" as BrowsingContext.BrowsingContext,
        originalOpener: "already-closed",
        userContext: "default",
        url: "about:blank"
      }, true)!
      Tree.removeNavigable(
        state,
        popup,
        new Target.PageClosed({ by: "command" }),
        "bidi:browsingContext.contextDestroyed"
      )
      assert.strictEqual(state.reservedIds.size, 0)
    })))
})

describe("BiDi carried header lifetime", () => {
  it.effect("releases a carried manual redirect when its page closes", () =>
    Effect.gen(function*() {
      const { state, page, sent } = yield* withPage({ "network.addIntercept": { intercept: "carry" } })
      const registration = state.ids.registration()
      state.intercepts.set(registration, {
        registration,
        bidi: "route" as State.InterceptEntry["bidi"],
        scope: { _tag: "Browser" },
        globs: [],
        phases: ["request"]
      })
      const handlers = Network.register(Kit.handlers<State.Event>())
      const params = {
        context: "C1",
        userContext: "default",
        navigation: null,
        timestamp: 1,
        redirectCount: 0,
        isBlocked: true,
        intercepts: ["route"],
        request: {
          request: "manual",
          url: "http://site.test/redirect",
          method: "GET",
          headers: [],
          destination: "",
          bodySize: 0
        },
        response: {
          url: "http://site.test/redirect",
          status: 302,
          statusText: "Found",
          protocol: "HTTP/1.1",
          headers: [{ name: "Location", value: { type: "string", value: "/next" } }],
          fromCache: false,
          bytesReceived: 0
        }
      }
      handlers.apply("network.beforeRequestSent", params, { state })
      yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
        _tag: "Continue",
        overrides: Option.some({ headers: { "x-chain": "1" } })
      })
      handlers.apply("network.responseStarted", { ...params, isBlocked: false }, { state })
      handlers.apply("network.responseCompleted", { ...params, isBlocked: false }, { state })
      Tree.removeNavigable(
        state,
        page,
        new Target.PageClosed({ by: "command" }),
        "bidi:browsingContext.contextDestroyed"
      )
      yield* state.buffer.flush
      assert.strictEqual(state.carried.size, 0)
      assert.include(sent, "network.removeIntercept")
    }))

  it.effect("hands a route a rebuilt request for a redirect hop that carries a header change, naming the event's hop", () =>
    Effect.gen(function*() {
      const { state, facts } = yield* withPage({ "network.addIntercept": { intercept: "carry" } })
      const registration = state.ids.registration()
      state.intercepts.set(registration, {
        registration,
        bidi: "route" as State.InterceptEntry["bidi"],
        scope: { _tag: "Browser" },
        globs: [],
        phases: ["request"]
      })
      const handlers = Network.register(Kit.handlers<State.Event>())
      const params = {
        context: "C1",
        userContext: "default",
        navigation: null,
        timestamp: 1,
        redirectCount: 0,
        isBlocked: true,
        intercepts: ["route"],
        request: {
          request: "rebuilt",
          url: "http://site.test/redirect",
          method: "GET",
          headers: [],
          destination: "",
          bodySize: 0
        }
      }
      handlers.apply("network.beforeRequestSent", params, { state })
      yield* Obligations.resolve(state, [...state.obligations.keys()][0]!, {
        _tag: "Continue",
        overrides: Option.some({ headers: { "x-chain": "1" } })
      })
      handlers.apply("network.beforeRequestSent", {
        ...params,
        timestamp: 2,
        redirectCount: 1,
        request: { ...params.request, url: "http://site.test/next" }
      }, { state })
      yield* state.buffer.flush
      const paused = facts.findLast((fact) => fact._tag === "ObligationOpened")
      assert(paused?.subject._tag === "PausedRequest", "the route pauses the redirect hop")
      const routed = paused.subject.request
      const sentFact = facts.find((fact) => fact._tag === "RequestSent" && fact.request.hop === routed.hop)
      assert(sentFact?._tag === "RequestSent", "the redirect hop's request event names the paused request's hop")
      // A separate object from the event's, which the model accepts in its reads as handed to the route
      assert.notStrictEqual(routed, sentFact.request)
      assert.deepStrictEqual(Headers.get(routed.headers, "x-chain"), Option.some("1"))
    }))
})

describe("BiDi navigation of a page attached while it loads", () => {
  it.effect("binds an unannounced commit by reply identity without taking another reservation", () =>
    Effect.gen(function*() {
      const url = "http://same.example/"
      const { facts, page, state } = yield* withPage({
        "browsingContext.navigate": { navigation: "own", url }
      })
      const own = yield* Navigation.navigate(state, page.id, url, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      const other = Kit.expect(state.ids, page.expected, url)
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      handlers.apply("browsingContext.navigationCommitted", {
        context: page.bidi,
        navigation: "own",
        url,
        timestamp: 1
      }, { state })
      yield* state.buffer.flush
      const ended = facts.filter((fact) => fact._tag === "NavigationEnded")
      assert.lengthOf(ended, 1)
      assert.strictEqual(ended[0]!.navigation, own)
      const outcome = ended[0]!.outcome
      assert(outcome._tag === "Committed")
      assert.strictEqual(outcome.document, page.document!.id)
      assert.deepStrictEqual(page.expected.list.map((expected) => expected.id), [other])
      assert.isEmpty(page.commandNavigations)
    }))

  // Synthetic ordering, not captured Firefox traffic: a navigation that started before the adapter subscribed
  // commits after a later one has started
  it.effect("does not supersede a later navigation when an earlier one it never saw start commits", () =>
    Effect.gen(function*() {
      const { facts, page, state } = yield* withPage({})
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      handlers.apply("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "later",
        url: "http://later.example/",
        timestamp: 2
      }, { state })
      handlers.apply("browsingContext.navigationCommitted", {
        context: page.bidi,
        navigation: "earlier",
        url: "http://earlier.example/",
        timestamp: 3
      }, { state })
      handlers.apply("browsingContext.navigationCommitted", {
        context: page.bidi,
        navigation: "later",
        url: "http://later.example/",
        timestamp: 4
      }, { state })
      yield* state.buffer.flush
      const started = facts.find((fact) => fact._tag === "NavigationStarted" && fact.url === "http://later.example/")
      assert(started !== undefined && started._tag === "NavigationStarted")
      const ended = facts.filter((fact): fact is Extract<Adapter.Fact, { _tag: "NavigationEnded" }> =>
        fact._tag === "NavigationEnded" && fact.navigation === started.navigation
      )
      assert.deepStrictEqual(ended.map((fact) => fact.outcome._tag), ["Committed"])
    }))

  it.effect("does not take a pending command for an earlier commit to the same URL", () =>
    Effect.gen(function*() {
      const { facts, page, state } = yield* withPage({})
      const handlers = Navigation.register(Kit.handlers<State.Event>())
      const expected = Kit.expect(state.ids, page.expected, "http://later.example/")
      handlers.apply("browsingContext.navigationCommitted", {
        context: page.bidi,
        navigation: "earlier",
        url: "http://later.example/",
        timestamp: 3
      }, { state })
      handlers.apply("browsingContext.navigationStarted", {
        context: page.bidi,
        navigation: "later",
        url: "http://later.example/",
        timestamp: 3.5
      }, { state })
      handlers.apply("browsingContext.navigationCommitted", {
        context: page.bidi,
        navigation: "later",
        url: "http://later.example/",
        timestamp: 4
      }, { state })
      yield* state.buffer.flush
      const ended = facts.filter((fact): fact is Extract<Adapter.Fact, { _tag: "NavigationEnded" }> =>
        fact._tag === "NavigationEnded" && fact.navigation === expected
      )
      assert.deepStrictEqual(ended.map((fact) => fact.outcome._tag), ["Committed"])
      const outcome = ended[0]!.outcome
      assert(outcome._tag === "Committed")
      assert.strictEqual(
        outcome.document,
        page.document!.id,
        "the command must commit its own document, not the earlier load of the same URL"
      )
    }))
})

it.effect("reports a failed cache restore after a bypassing reload", () => {
  const warnings: Array<unknown> = []
  return Effect.gen(function*() {
    let calls = 0
    const { page, state } = yield* withPage({
      "network.setCacheBehavior": Effect.suspend(() =>
        ++calls === 1 ? Effect.succeed({}) : Effect.fail(
          new Protocol.ProtocolError({
            reason: new Protocol.Rejected({
              method: "network.setCacheBehavior",
              reason: "Unrecognized",
              code: "unknown error",
              description: "Cache restore failed"
            })
          })
        )
      ),
      "browsingContext.reload": Effect.fail(
        new Protocol.ProtocolError({ reason: new Protocol.Unsupported({ method: "browsingContext.reload" }) })
      )
    })
    const result = yield* Navigation.reload(state, page.id, { ignoreCache: true }).pipe(Effect.exit)
    assert.strictEqual(calls, 2)
    assert.isTrue(
      Exit.isFailure(result) || warnings.length > 0,
      "A failed restore must be reported: the live page still bypasses its declared cache"
    )
  }).pipe(Effect.provideService(Logger.CurrentLoggers, new Set([Logger.make((entry) => warnings.push(entry.message))])))
})

it.effect("restores the cache when bypass was applied but its reply is interrupted", () =>
  Effect.gen(function*() {
    const applied = yield* Deferred.make<void>()
    let nativeBypass = false
    const root = {
      key: undefined,
      send: Effect.fnUntraced(function*(command: Protocol.Command<string, unknown, unknown>) {
        if (command.method === "network.setCacheBehavior") {
          nativeBypass = (command.params as { cacheBehavior: string }).cacheBehavior === "bypass"
          if (nativeBypass) {
            yield* Deferred.succeed(applied, undefined)
            return yield* Effect.never
          }
        }
        return {}
      }),
      drainObserved: Effect.void
    } as unknown as ProtocolClient.Session
    const { page, state } = yield* withPage({}, {}, root)
    const reload = yield* Navigation.reload(state, page.id, { ignoreCache: true }).pipe(Effect.forkChild)
    yield* Deferred.await(applied)
    yield* Fiber.interrupt(reload)
    assert.isFalse(nativeBypass, "An unanswered bypass command can have changed the browser already")
    assert.isEmpty(state.cache.reloads)
  }))

it.effect("holds the cache bypassed for a reload past it until the reloaded document loads", () =>
  Effect.gen(function*() {
    const { page, state, commands } = yield* withPage({
      "network.setCacheBehavior": {},
      "browsingContext.reload": { navigation: "reload", url: "about:blank" }
    })
    const handlers = Navigation.register(Kit.handlers<State.Event>())
    const cache = () =>
      commands.filter((command) => command.method === "network.setCacheBehavior").map((command) => command.params)
    yield* Navigation.reload(state, page.id, { ignoreCache: true })
    const info = (timestamp: number) => ({ context: page.bidi, navigation: "reload", url: "about:blank", timestamp })
    handlers.apply("browsingContext.navigationStarted", info(3), { state })
    handlers.apply("browsingContext.navigationCommitted", info(4), { state })
    yield* state.buffer.flush
    // A frame the page creates after the commit takes the cache behavior then in force
    assert.deepStrictEqual(cache(), [{ cacheBehavior: "bypass", contexts: ["C1"] }])
    assert.strictEqual(state.cache.reloads.size, 1)
    handlers.apply("browsingContext.load", info(5), { state })
    yield* state.buffer.flush
    assert.isEmpty(state.cache.reloads)
    yield* Declare.declare(state, { _tag: "Page", page: page.id }, {
      _tag: "Override",
      override: { _tag: "CacheDisabled", disabled: false }
    }).pipe(Effect.scoped)
    assert.deepStrictEqual(cache(), [
      { cacheBehavior: "bypass", contexts: ["C1"] },
      { cacheBehavior: "default", contexts: ["C1"] }
    ])
  }))

it.effect("ends a reload's hold on the cache before another navigation's command is sent", () =>
  Effect.gen(function*() {
    const { page, state, commands } = yield* withPage({
      "network.setCacheBehavior": {},
      "browsingContext.reload": { navigation: "reload", url: "about:blank" },
      "browsingContext.navigate": { navigation: "goto", url: "about:blank" }
    })
    yield* Navigation.reload(state, page.id, { ignoreCache: true })
    yield* Navigation.navigate(state, page.id, "about:blank", {
      referrer: Option.none(),
      referrerPolicy: Option.none()
    })
    assert.deepStrictEqual(
      commands.filter((command) => command.method !== "browsingContext.getTree").map((command) =>
        command.method === "network.setCacheBehavior"
          ? (command.params as { cacheBehavior: string }).cacheBehavior
          : command.method
      ),
      ["bypass", "browsingContext.reload", "default", "browsingContext.navigate"]
    )
    assert.isEmpty(state.cache.reloads)
  }))

it.effect("restores a reload hold after the next navigation's cache restore is interrupted", () =>
  Effect.gen(function*() {
    const restoring = yield* Deferred.make<void>()
    let restores = 0
    let nativeBypass = false
    let navigatedWithBypass: boolean | undefined
    const root = {
      key: undefined,
      send: Effect.fnUntraced(function*(command: Protocol.Command<string, unknown, unknown>) {
        if (command.method === "network.setCacheBehavior") {
          const bypass = (command.params as { cacheBehavior: string }).cacheBehavior === "bypass"
          if (!bypass && ++restores === 1) {
            yield* Deferred.succeed(restoring, undefined)
            return yield* Effect.never
          }
          nativeBypass = bypass
          return {}
        }
        if (command.method === "browsingContext.navigate") navigatedWithBypass = nativeBypass
        return { navigation: command.method, url: "about:blank" }
      }),
      drainObserved: Effect.void
    } as unknown as ProtocolClient.Session
    const { page, state } = yield* withPage({}, {}, root)
    yield* Navigation.reload(state, page.id, { ignoreCache: true })
    const navigate = Navigation.navigate(state, page.id, "about:blank", {
      referrer: Option.none(),
      referrerPolicy: Option.none()
    })
    const interrupted = yield* navigate.pipe(Effect.forkChild)
    yield* Deferred.await(restoring)
    yield* Fiber.interrupt(interrupted)
    yield* navigate
    assert.isFalse(navigatedWithBypass, "The next navigation must reconcile an unanswered restore before dispatch")
  }))

it.effect("ends a reload hold when its successful reply has no navigation", () =>
  Effect.gen(function*() {
    const { page, state } = yield* withPage({
      "network.setCacheBehavior": {},
      "browsingContext.reload": { navigation: null, url: "about:blank" }
    })
    yield* Navigation.reload(state, page.id, { ignoreCache: true })
    yield* state.buffer.flush
    assert.isEmpty(state.cache.reloads, "A reply with no navigation leaves no load event to release the hold")
  }))

it.effect("keeps a reload whose start is folded after its null navigation reply", () =>
  Effect.gen(function*() {
    const handlers = Navigation.register(Kit.handlers<State.Event>())
    let foldStart = Effect.void
    const root = {
      key: undefined,
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        Effect.succeed(
          command.method === "browsingContext.reload"
            ? { navigation: null, url: "about:blank" }
            : {}
        ),
      drainObserved: Effect.suspend(() => foldStart)
    } as unknown as ProtocolClient.Session
    const { page, state, facts } = yield* withPage({}, {}, root)
    const info = (timestamp: number) => ({ context: page.bidi, navigation: "reload", url: "about:blank", timestamp })
    foldStart = state.buffer.run(() => {
      handlers.apply("browsingContext.navigationStarted", info(3), { state })
    })
    const navigation = yield* Navigation.reload(state, page.id, { ignoreCache: true })
    assert.isFalse(facts.some((fact) => fact._tag === "NavigationEnded" && fact.navigation === navigation))
    assert.strictEqual(state.cache.reloads.size, 1)
    yield* state.buffer.run(() => {
      handlers.apply("browsingContext.navigationCommitted", info(4), { state })
      handlers.apply("browsingContext.load", info(5), { state })
    })
    const ended = facts.filter((fact) => fact._tag === "NavigationEnded" && fact.navigation === navigation)
    assert.strictEqual(ended.length, 1)
    assert(ended[0]?._tag === "NavigationEnded")
    assert.strictEqual(ended[0].outcome._tag, "Committed")
    assert.isEmpty(state.cache.reloads)
  }))

it.effect("keeps each BiDi hop's wall time in request and later pause snapshots", () =>
  Effect.gen(function*() {
    const { state, facts } = yield* withPage()
    const handlers = Network.register(Kit.handlers<State.Event>())
    const paused: Array<number> = []
    for (const [redirectCount, timestamp] of [[0, 1_000_500], [1, 1_001_250]] as const) {
      const params = {
        context: "C1",
        navigation: null,
        timestamp,
        redirectCount,
        isBlocked: false,
        request: {
          request: "request",
          url: `https://example.test/${redirectCount}`,
          method: "GET",
          headers: [],
          destination: "",
          bodySize: 0
        }
      }
      handlers.apply("network.beforeRequestSent", params, { state })
      const entry = [...state.requests.values()][0]!
      // Response and auth pauses share this snapshot builder, after their later event arrives.
      const later = { ...params, timestamp: timestamp + 500 }
      paused.push(
        Obligations.requestSnapshot(later as unknown as Parameters<typeof Obligations.requestSnapshot>[0], entry)
          .wallTime
      )
    }
    yield* state.buffer.flush
    assert.deepStrictEqual(facts.flatMap((fact) => fact._tag === "RequestSent" ? [fact.request.wallTime] : []), [
      1_000_500,
      1_001_250
    ])
    assert.deepStrictEqual(paused, [1_000_500, 1_001_250])
  }).pipe(Effect.scoped))

it.effect("keeps a frameless redirect's sent and response-pause snapshots in agreement", () =>
  Effect.gen(function*() {
    const { state, page, facts } = yield* withPage()
    const frame = Tree.addNavigable(state, {
      context: "child" as BrowsingContext.BrowsingContext,
      parent: page.bidi,
      userContext: "default",
      originalOpener: null,
      url: "about:blank"
    }, false)!
    const handlers = Network.register(Kit.handlers<State.Event>())
    const first = {
      context: frame.bidi,
      navigation: null,
      timestamp: 1,
      redirectCount: 0,
      isBlocked: false,
      request: { request: "fetch", url: "https://example.test/start", method: "GET", headers: [], destination: "" }
    }
    handlers.apply("network.beforeRequestSent", first, { state })
    Tree.removeNavigable(state, frame, new Target.Vanished({}), "test")
    const redirected = {
      ...first,
      timestamp: 2,
      redirectCount: 1,
      request: { ...first.request, url: "https://example.test/end" }
    }
    handlers.apply("network.beforeRequestSent", redirected, { state })
    yield* state.buffer.flush
    const sent = facts.flatMap((fact) => fact._tag === "RequestSent" ? [fact.request] : [])
    assert.lengthOf(sent, 2)
    assert.deepStrictEqual(Request.frame(sent[0]!), Option.some(frame.id))
    assert.deepStrictEqual(Request.frame(sent[1]!), Option.none())
    const entry = [...state.requests.values()][0]!
    const snapshot = Obligations.requestSnapshot(
      redirected as unknown as Parameters<typeof Obligations.requestSnapshot>[0],
      entry
    )
    assert.strictEqual(snapshot.hop, sent[1]!.hop)
    assert.deepStrictEqual(snapshot.initiator, sent[1]!.initiator)
  }))

it.effect("routes a frameless redirect by its page's routes once its frame is removed", () =>
  Effect.gen(function*() {
    const { state, page, facts } = yield* withPage()
    const registration = state.ids.registration()
    state.intercepts.set(registration, {
      registration,
      bidi: "route" as State.InterceptEntry["bidi"],
      scope: { _tag: "Page", page: page.id },
      globs: [],
      phases: ["request"]
    })
    const frame = Tree.addNavigable(state, {
      context: "child" as BrowsingContext.BrowsingContext,
      parent: page.bidi,
      userContext: "default",
      originalOpener: null,
      url: "about:blank"
    }, false)!
    const handlers = Network.register(Kit.handlers<State.Event>())
    const first = {
      context: frame.bidi,
      navigation: null,
      timestamp: 1,
      redirectCount: 0,
      isBlocked: false,
      request: { request: "fetch", url: "https://example.test/start", method: "GET", headers: [], destination: "" }
    }
    handlers.apply("network.beforeRequestSent", first, { state })
    Tree.removeNavigable(state, frame, new Target.Vanished({}), "test")
    handlers.apply("network.beforeRequestSent", {
      ...first,
      timestamp: 2,
      redirectCount: 1,
      isBlocked: true,
      intercepts: ["route"],
      request: { ...first.request, url: "https://example.test/end" }
    }, { state })
    yield* state.buffer.flush
    const opened = facts.find((fact) => fact._tag === "ObligationOpened")
    assert(opened?.subject._tag === "PausedRequest", "the page's route matches the redirect")
    assert.deepStrictEqual(opened.subject.request.initiator, { _tag: "Unattributed" })
    assert.strictEqual(opened.subject.page, page.id)
  }))

describe("Firefox held challenge handling", () => {
  const requestParams = (
    request: string,
    url: string,
    redirectCount = 0,
    headers: ReadonlyArray<
      { readonly name: string; readonly value: { readonly type: "string"; readonly value: string } }
    > = []
  ) => ({
    context: "C1",
    userContext: "default",
    navigation: null,
    timestamp: 1,
    redirectCount,
    isBlocked: false,
    request: {
      request,
      url,
      method: "GET",
      headers,
      destination: "fetch",
      bodySize: 0,
      headersSize: 0,
      timings: {
        timeOrigin: 0,
        requestTime: 0,
        redirectStart: 0,
        redirectEnd: 0,
        fetchStart: 0,
        dnsStart: 0,
        dnsEnd: 0,
        connectStart: 0,
        connectEnd: 0,
        tlsStart: 0,
        requestStart: 0,
        responseStart: 0,
        responseEnd: 0
      }
    }
  })

  const challengeResponse = (
    request: string,
    url: string,
    status: 401 | 407 = 401,
    headerName = status === 407 ? "Proxy-Authenticate" : "WWW-Authenticate",
    requestHeaders: ReadonlyArray<
      { readonly name: string; readonly value: { readonly type: "string"; readonly value: string } }
    > = []
  ) => ({
    ...requestParams(request, url, 0, requestHeaders),
    response: {
      url,
      protocol: "http/1.1",
      status,
      statusText: status === 407 ? "Proxy Authentication Required" : "Unauthorized",
      fromCache: false,
      headers: [{ name: headerName, value: { type: "string", value: "Basic realm=\"r\"" } }],
      mimeType: "text/html",
      bytesReceived: 0,
      headersSize: 0,
      bodySize: 0,
      content: { size: 0 }
    }
  })

  it.effect("keeps the context owner of a response pause whose previously attributed page has closed", () =>
    Effect.gen(function*() {
      const { state, page, facts } = yield* withPage()
      const registration = state.ids.registration()
      state.intercepts.set(registration, {
        registration,
        bidi: "observe" as State.InterceptEntry["bidi"],
        scope: { _tag: "Browser" },
        globs: [],
        phases: ["response"]
      })
      const url = "https://example.test/resource"
      const handlers = Network.register(Kit.handlers<State.Event>())
      handlers.apply("network.beforeRequestSent", requestParams("R1", url), { state })
      Tree.removeNavigable(state, page, new Target.PageClosed({ by: "script" }), "test")
      const response = challengeResponse("R1", url)
      handlers.apply("network.responseStarted", {
        ...response,
        isBlocked: true,
        intercepts: ["observe"],
        response: { ...response.response, status: 200, statusText: "OK", headers: [] }
      }, { state })
      yield* state.buffer.flush
      const opened = facts.find((fact) => fact._tag === "ObligationOpened")
      assert(opened?.subject._tag === "PausedRequest")
      assert.deepStrictEqual(Request.frame(opened.subject.request), Option.some(page.id))
      assert.isUndefined(opened.subject.page)
      assert.strictEqual(opened.subject.context, page.context.id)
      const fold = yield* Fold.make({ release: () => Effect.void })
      for (const fact of facts) yield* fold.sink(fact)
      assert.isTrue((yield* fold.contexts.get).some((context) => context.id === page.context.id))
      const pause = yield* Queue.take(fold.obligations)
      assert(pause._tag === "PausedRequest")
      assert.deepStrictEqual(pause.owner.page, Option.none())
      assert.deepStrictEqual(Option.map(pause.owner.context, (context) => context.id), Option.some(page.context.id))
    }))

  it.effect("reports a 401 with only Proxy-Authenticate at headers", () =>
    Effect.gen(function*() {
      const { state, facts } = yield* withPage({})
      const url = "http://cached.test/resource"
      const handlers = Network.register(Kit.handlers<State.Event>())
      handlers.apply("network.beforeRequestSent", requestParams("R1", url), { state })
      handlers.apply("network.responseStarted", challengeResponse("R1", url, 401, "Proxy-Authenticate"), { state })
      yield* state.buffer.flush
      assert.isUndefined(state.requests.get("R1")?.challenge)
      assert.deepStrictEqual(
        facts.filter((fact) => fact._tag === "HopHeaders" || fact._tag === "ResponseReceived").map((fact) =>
          fact._tag === "ResponseReceived" ? fact.response.status : fact._tag
        ),
        ["HopHeaders", 401]
      )
    }))

  it.effect("emits a 407 with only WWW-Authenticate immediately without proxyAttempts, and holds it with proxyAttempts", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      const root = {
        key: undefined,
        send: (command: Protocol.Command<string, unknown, unknown>) => {
          sent.push(command.method)
          return Effect.succeed({})
        },
        drainObserved: Effect.void
      } as unknown as ProtocolClient.Session
      const { state, page, facts } = yield* withPage({}, {}, root)
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const url = "http://proxy.test/resource"
      // Without a prior proxy attempt, a 407 carrying only WWW-Authenticate is not a challenge
      handlers.apply("network.beforeRequestSent", requestParams("R1", url), { state })
      handlers.apply("network.responseStarted", challengeResponse("R1", url, 407, "WWW-Authenticate"), { state })
      yield* state.buffer.flush
      assert.isUndefined(state.requests.get("R1")?.challenge)
      assert.deepStrictEqual(
        facts.filter((fact) => fact._tag === "ResponseReceived").map((fact) => fact.response.status),
        [407]
      )
      // With a prior proxy attempt (Firefox's stale-407 rule), a 407 carrying WWW-Authenticate is held
      page.context.proxyAttempts = new Set(["R2"])
      handlers.apply("network.beforeRequestSent", requestParams("R2", url), { state })
      handlers.apply("network.responseStarted", challengeResponse("R2", url, 407, "WWW-Authenticate"), { state })
      yield* state.buffer.flush
      yield* Effect.yieldNow
      assert.isDefined(state.requests.get("R2")?.challenge)
      assert.isFalse(sent.includes("browsingContext.getTree"))
      assert.strictEqual(facts.filter((fact) => fact._tag === "ResponseReceived").length, 1)
      handlers.apply("network.responseCompleted", challengeResponse("R2", url, 407, "WWW-Authenticate"), { state })
      yield* state.buffer.flush
      assert.isUndefined(state.requests.get("R2")?.challenge)
      assert.deepStrictEqual(
        facts.filter((fact) => fact._tag === "ResponseReceived").map((fact) => fact.response.status),
        [407, 407]
      )
    }))

  for (const settlement of ["unblocked", "cancel", "default", "completed", "failed"] as const) {
    it.effect(`holds a challenged 401 without probing and settles it on ${settlement}`, () =>
      Effect.gen(function*() {
        const sent: Array<string> = []
        const root = {
          key: undefined,
          send: (command: Protocol.Command<string, unknown, unknown>) => {
            sent.push(command.method)
            return Effect.succeed({})
          },
          drainObserved: Effect.void
        } as unknown as ProtocolClient.Session
        const { state, facts } = yield* withPage({}, {}, root)
        const registration = state.ids.registration()
        state.intercepts.set(registration, {
          registration,
          bidi: "auth" as State.InterceptEntry["bidi"],
          scope: { _tag: "Browser" },
          globs: [],
          phases: ["auth"]
        })
        const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
        const url = "http://challenge.test/auth"
        const base = challengeResponse("R1", url)
        handlers.apply("network.beforeRequestSent", requestParams("R1", url), { state })
        handlers.apply("network.responseStarted", base, { state })
        yield* state.buffer.flush
        yield* Effect.yieldNow
        assert.isFalse(sent.includes("browsingContext.getTree"))
        assert.isDefined(state.requests.get("R1")?.challenge)
        assert.isFalse(facts.some((fact) => fact._tag === "HopHeaders" || fact._tag === "ResponseReceived"))
        if (settlement === "unblocked") {
          handlers.apply("network.authRequired", { ...base, isBlocked: false }, { state })
        } else if (settlement === "cancel" || settlement === "default") {
          handlers.apply("network.authRequired", { ...base, isBlocked: true, intercepts: ["auth"] }, { state })
          yield* state.buffer.flush
          assert.isFalse(facts.some((fact) => fact._tag === "ResponseReceived"))
          const obligation = [...state.obligations.keys()][0]!
          yield* Obligations.resolve(state, obligation, {
            _tag: settlement === "cancel" ? "CancelAuth" : "DefaultAuth"
          })
        } else if (settlement === "completed") {
          handlers.apply("network.responseCompleted", base, { state })
        } else {
          handlers.apply("network.fetchError", { ...requestParams("R1", url), errorText: "NS_BINDING_ABORTED" }, {
            state
          })
        }
        yield* state.buffer.flush
        yield* Effect.yieldNow
        assert.isFalse(sent.includes("browsingContext.getTree"))
        assert.isUndefined(state.requests.get("R1")?.challenge)
        const headersIndex = facts.findIndex((fact) => fact._tag === "HopHeaders")
        const responseIndex = facts.findIndex((fact) => fact._tag === "ResponseReceived")
        assert.isAtLeast(headersIndex, 0)
        assert.isBelow(headersIndex, responseIndex)
        const received = facts[responseIndex]
        assert(received?._tag === "ResponseReceived")
        assert.strictEqual(received.response.status, 401)
        if (settlement === "completed") {
          const finishedIndex = facts.findIndex((fact) => fact._tag === "RequestFinished")
          assert.isAbove(finishedIndex, responseIndex)
        } else if (settlement === "failed") {
          const failedIndex = facts.findIndex((fact) => fact._tag === "RequestFailed")
          assert.isAbove(failedIndex, responseIndex)
        }
      }))
  }

  it.effect("holds a response-phase paused 401 that no route matches without probing", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      const root = {
        key: undefined,
        send: (command: Protocol.Command<string, unknown, unknown>) => {
          sent.push(command.method)
          return Effect.succeed({})
        },
        drainObserved: Effect.void
      } as unknown as ProtocolClient.Session
      const { state, facts } = yield* withPage({}, {}, root)
      const registration = state.ids.registration()
      state.intercepts.set(registration, {
        registration,
        bidi: "other" as State.InterceptEntry["bidi"],
        scope: { _tag: "Browser" },
        globs: [/\/other$/],
        phases: ["response"]
      })
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      handlers.apply("network.beforeRequestSent", requestParams("R1", "http://unmatched.test/a"), { state })
      handlers.apply("network.responseStarted", {
        ...challengeResponse("R1", "http://unmatched.test/a"),
        isBlocked: true,
        intercepts: ["other"]
      }, { state })
      yield* state.buffer.flush
      yield* Effect.yieldNow
      assert.deepStrictEqual(sent, ["network.continueResponse"])
      assert.isDefined(state.requests.get("R1")?.challenge)
      assert.isFalse(state.requests.get("R1")?.challenge?.pendingContinue)
      assert.isFalse(facts.some((fact) => fact._tag === "HopHeaders" || fact._tag === "ResponseReceived"))
    }))

  it.effect("holds HopHeaders on a 401 across ProvideCredentials and retry until the authenticated responseStarted", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      const root = {
        key: undefined,
        send: (command: Protocol.Command<string, unknown, unknown>) => {
          sent.push(command.method)
          return Effect.succeed({})
        },
        drainObserved: Effect.void
      } as unknown as ProtocolClient.Session
      const { state, facts } = yield* withPage({}, {}, root)
      const registration = state.ids.registration()
      state.intercepts.set(registration, {
        registration,
        bidi: "auth" as State.InterceptEntry["bidi"],
        scope: { _tag: "Browser" },
        globs: [],
        phases: ["auth"]
      })
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const unauth = [{ name: "x-attempt", value: { type: "string" as const, value: "1" } }]
      const auth = [
        { name: "x-attempt", value: { type: "string" as const, value: "2" } },
        { name: "authorization", value: { type: "string" as const, value: "Basic c3RyaWRlcjpzZWNyZXQ=" } }
      ]
      const url = "http://retry-headers.test/a"
      handlers.apply("network.beforeRequestSent", requestParams("R1", url, 0, unauth), { state })
      handlers.apply(
        "network.responseStarted",
        challengeResponse("R1", url, 401, "WWW-Authenticate", unauth),
        { state }
      )
      yield* state.buffer.flush
      assert.isFalse(facts.some((fact) => fact._tag === "HopHeaders" || fact._tag === "ResponseReceived"))
      handlers.apply("network.authRequired", {
        ...challengeResponse("R1", url, 401, "WWW-Authenticate", unauth),
        isBlocked: true,
        intercepts: ["auth"]
      }, { state })
      yield* state.buffer.flush
      const obligation = [...state.obligations.keys()][0]!
      yield* Obligations.resolve(state, obligation, {
        _tag: "ProvideCredentials",
        username: "strider",
        password: "secret"
      })
      yield* state.buffer.flush
      assert.isDefined(state.requests.get("R1")?.challenge)
      assert.isFalse(facts.some((fact) => fact._tag === "HopHeaders" || fact._tag === "ResponseReceived"))
      // Retry at the same redirectCount emits no second RequestSent and no HopHeaders yet, and drops the held 401
      handlers.apply("network.beforeRequestSent", requestParams("R1", url, 0, auth), { state })
      yield* state.buffer.flush
      assert.strictEqual(facts.filter((fact) => fact._tag === "RequestSent").length, 1)
      assert.isUndefined(state.requests.get("R1")?.challenge)
      assert.isFalse(facts.some((fact) => fact._tag === "HopHeaders" || fact._tag === "ResponseReceived"))
      handlers.apply("network.responseStarted", {
        ...requestParams("R1", url, 0, auth),
        response: {
          url,
          protocol: "http/1.1",
          status: 200,
          statusText: "OK",
          fromCache: false,
          headers: [],
          mimeType: "text/plain",
          bytesReceived: 0,
          headersSize: 0,
          bodySize: 0,
          content: { size: 0 }
        }
      }, { state })
      yield* state.buffer.flush
      assert.isFalse(sent.includes("browsingContext.getTree"))
      const hopHeaders = facts.filter((fact) => fact._tag === "HopHeaders")
      assert.strictEqual(hopHeaders.length, 1)
      assert(hopHeaders[0]?._tag === "HopHeaders")
      assert.strictEqual(
        hopHeaders[0].fields.find((f) => f.name === "authorization")?.value,
        "Basic c3RyaWRlcjpzZWNyZXQ="
      )
      const responses = facts.filter((fact) => fact._tag === "ResponseReceived")
      assert.strictEqual(responses.length, 1)
      assert(responses[0]?._tag === "ResponseReceived")
      assert.strictEqual(responses[0].response.status, 200)
    }))

  it.effect("emits a held challenge before NavigableRemoved when its page closes", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      const root = {
        key: undefined,
        send: (command: Protocol.Command<string, unknown, unknown>) => {
          sent.push(command.method)
          return Effect.succeed({})
        },
        drainObserved: Effect.void
      } as unknown as ProtocolClient.Session
      const { state, page, facts } = yield* withPage({}, {}, root)
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      handlers.apply("network.beforeRequestSent", requestParams("R1", "http://closing.test/omit"), { state })
      handlers.apply("network.responseStarted", challengeResponse("R1", "http://closing.test/omit"), { state })
      yield* state.buffer.flush
      yield* Effect.yieldNow
      assert.isFalse(sent.includes("browsingContext.getTree"))
      assert.isFalse(facts.some((fact) => fact._tag === "HopHeaders" || fact._tag === "ResponseReceived"))
      Tree.removeNavigable(state, page, new Target.PageClosed({ by: "command" }), "test")
      yield* state.buffer.flush
      const headersIndex = facts.findIndex((fact) => fact._tag === "HopHeaders")
      const responseIndex = facts.findIndex((fact) => fact._tag === "ResponseReceived")
      const removedIndex = facts.findIndex((fact) => fact._tag === "NavigableRemoved")
      assert.isAtLeast(headersIndex, 0)
      assert.isBelow(headersIndex, responseIndex)
      assert.isBelow(responseIndex, removedIndex)
    }))

  it.effect("continues a response-phase paused 401 with pendingContinue, clearing on error and staying held after reply", () =>
    Effect.gen(function*() {
      const continueSent = yield* Deferred.make<void>()
      const continueReply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
      const sent: Array<string> = []
      let continueCalls = 0
      const root = {
        key: undefined,
        send: Effect.fnUntraced(function*(command: Protocol.Command<string, unknown, unknown>) {
          sent.push(command.method)
          if (command.method === "network.continueResponse") {
            if (++continueCalls === 1) {
              return yield* Effect.fail(
                new Protocol.ProtocolError({
                  reason: new Protocol.Rejected({
                    method: "network.continueResponse",
                    reason: "InvalidArgument",
                    code: "invalid argument",
                    description: "Invalid header: bad header"
                  })
                })
              )
            }
            yield* Deferred.succeed(continueSent, undefined)
            return yield* Deferred.await(continueReply)
          }
          return {}
        }),
        drainObserved: Effect.void
      } as unknown as ProtocolClient.Session
      const { state, facts } = yield* withPage({}, {}, root)
      const registration = state.ids.registration()
      state.intercepts.set(registration, {
        registration,
        bidi: "route" as State.InterceptEntry["bidi"],
        scope: { _tag: "Browser" },
        globs: [],
        phases: ["response"]
      })
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const reqHeaders = [{ name: "x-sent", value: { type: "string" as const, value: "yes" } }]
      const base = challengeResponse("R1", "http://routed-401.test/a", 401, "WWW-Authenticate", reqHeaders)
      handlers.apply("network.beforeRequestSent", requestParams("R1", "http://routed-401.test/a", 0, reqHeaders), {
        state
      })
      handlers.apply("network.responseStarted", { ...base, isBlocked: true, intercepts: ["route"] }, { state })
      yield* state.buffer.flush
      const entry = state.requests.get("R1")!
      assert.isUndefined(entry.challenge)
      assert.isUndefined(entry.answering)
      assert.isFalse(facts.some((fact) => fact._tag === "HopHeaders" || fact._tag === "ResponseReceived"))
      const obligation = [...state.obligations.keys()][0]!
      // 1. Refused ContinueResponse still carrying WWW-Authenticate clears entry.challenge on error
      const refused = yield* Effect.exit(Obligations.resolve(state, obligation, {
        _tag: "ContinueResponse",
        status: Option.none(),
        headers: Option.some({ "www-authenticate": "Basic realm=\"r\"", "bad header": "value" })
      }))
      assert(Exit.isFailure(refused))
      assert.isUndefined(entry.challenge)
      assert.isUndefined(entry.answering)
      // 2. Fallback Continue installs entry.challenge with pendingContinue: true and stays held after reply
      const resolving = yield* Obligations.resolve(state, obligation, {
        _tag: "Continue",
        overrides: Option.none()
      }).pipe(Effect.exit, Effect.forkChild)
      yield* Deferred.await(continueSent)
      const pending = state.requests.get("R1")!.challenge
      assert.isDefined(pending)
      assert.isTrue(pending.pendingContinue)
      assert.isUndefined(entry.answering)
      yield* Deferred.succeed(continueReply, {})
      assert(Exit.isSuccess(yield* Fiber.join(resolving)))
      yield* Effect.yieldNow
      assert.strictEqual(state.requests.get("R1")!.challenge, pending)
      assert.isFalse(pending.pendingContinue)
      assert.isFalse(sent.includes("browsingContext.getTree"))
      assert.isFalse(facts.some((fact) => fact._tag === "HopHeaders" || fact._tag === "ResponseReceived"))
      handlers.apply("network.responseCompleted", base, { state })
      yield* state.buffer.flush
      const headersIndex = facts.findIndex((fact) => fact._tag === "HopHeaders")
      const responseIndex = facts.findIndex((fact) => fact._tag === "ResponseReceived")
      assert.isAtLeast(headersIndex, 0)
      assert.isBelow(headersIndex, responseIndex)
      const received = facts[responseIndex]
      assert(received?._tag === "ResponseReceived")
      assert.strictEqual(received.response.status, 401)
    }))

  it.effect("drops a response-phase continued 401 without emitting when its page closes while pendingContinue", () =>
    Effect.gen(function*() {
      const continueSent = yield* Deferred.make<void>()
      const continueReply = yield* Deferred.make<unknown>()
      const root = {
        key: undefined,
        send: Effect.fnUntraced(function*(command: Protocol.Command<string, unknown, unknown>) {
          if (command.method === "network.continueResponse") {
            yield* Deferred.succeed(continueSent, undefined)
            return yield* Deferred.await(continueReply)
          }
          return {}
        }),
        drainObserved: Effect.void
      } as unknown as ProtocolClient.Session
      const { state, page, facts } = yield* withPage({}, {}, root)
      const registration = state.ids.registration()
      state.intercepts.set(registration, {
        registration,
        bidi: "route" as State.InterceptEntry["bidi"],
        scope: { _tag: "Browser" },
        globs: [],
        phases: ["response"]
      })
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      handlers.apply("network.beforeRequestSent", requestParams("R1", "http://routed-close.test/a"), { state })
      handlers.apply("network.responseStarted", {
        ...challengeResponse("R1", "http://routed-close.test/a"),
        isBlocked: true,
        intercepts: ["route"]
      }, { state })
      yield* state.buffer.flush
      const entry = state.requests.get("R1")!
      const obligation = [...state.obligations.keys()][0]!
      const resolving = yield* Obligations.resolve(state, obligation, {
        _tag: "Continue",
        overrides: Option.none()
      }).pipe(Effect.exit, Effect.forkChild)
      yield* Deferred.await(continueSent)
      assert.isTrue(entry.challenge?.pendingContinue)
      Tree.removeNavigable(state, page, new Target.PageClosed({ by: "command" }), "test")
      yield* state.buffer.flush
      assert.isUndefined(entry.challenge)
      assert.isFalse(facts.some((fact) => fact._tag === "ResponseReceived"))
      yield* Deferred.succeed(continueReply, {})
      assert(Exit.isSuccess(yield* Fiber.join(resolving)))
      yield* state.buffer.flush
      assert.isFalse(facts.some((fact) => fact._tag === "ResponseReceived"))
    }))

  for (const variant of ["status200", "strippedHeader"] as const) {
    it.effect(`uses entry.answering without holding when a response-phase route overrides a 401 (${variant})`, () =>
      Effect.gen(function*() {
        const continueSent = yield* Deferred.make<void>()
        const continueReply = yield* Deferred.make<unknown>()
        const sent: Array<string> = []
        const root = {
          key: undefined,
          send: Effect.fnUntraced(function*(command: Protocol.Command<string, unknown, unknown>) {
            sent.push(command.method)
            if (command.method === "network.continueResponse") {
              yield* Deferred.succeed(continueSent, undefined)
              return yield* Deferred.await(continueReply)
            }
            return {}
          }),
          drainObserved: Effect.void
        } as unknown as ProtocolClient.Session
        const { state, facts } = yield* withPage({}, {}, root)
        const registration = state.ids.registration()
        state.intercepts.set(registration, {
          registration,
          bidi: "route" as State.InterceptEntry["bidi"],
          scope: { _tag: "Browser" },
          globs: [],
          phases: ["response"]
        })
        const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
        handlers.apply("network.beforeRequestSent", requestParams("R1", "http://routed-override.test/a"), { state })
        handlers.apply("network.responseStarted", {
          ...challengeResponse("R1", "http://routed-override.test/a"),
          isBlocked: true,
          intercepts: ["route"]
        }, { state })
        yield* state.buffer.flush
        const entry = state.requests.get("R1")!
        const obligation = [...state.obligations.keys()][0]!
        const resolving = yield* Obligations.resolve(state, obligation, {
          _tag: "ContinueResponse",
          status: variant === "status200" ? Option.some(200) : Option.none(),
          headers: variant === "strippedHeader" ? Option.some({ "x-clean": "yes" }) : Option.none()
        }).pipe(Effect.exit, Effect.forkChild)
        yield* Deferred.await(continueSent)
        assert.isDefined(entry.answering)
        assert.isUndefined(entry.challenge)
        yield* Deferred.succeed(continueReply, {})
        assert(Exit.isSuccess(yield* Fiber.join(resolving)))
        yield* state.buffer.flush
        assert.isUndefined(entry.answering)
        assert.isFalse(sent.includes("browsingContext.getTree"))
        const headersIndex = facts.findIndex((fact) => fact._tag === "HopHeaders")
        const responseIndex = facts.findIndex((fact) => fact._tag === "ResponseReceived")
        assert.isAtLeast(headersIndex, 0)
        assert.isBelow(headersIndex, responseIndex)
        const received = facts[responseIndex]
        assert(received?._tag === "ResponseReceived")
        assert.strictEqual(received.response.status, variant === "status200" ? 200 : 401)
        if (variant === "strippedHeader") {
          assert.deepStrictEqual(received.response.headers, Headers.fromInput({ "x-clean": "yes" }))
        }
      }))
  }

  for (const outcome of ["completed", "failed", "authRequired"] as const) {
    it.effect(`handles ${outcome} arriving while a response-phase 401 continue is still pendingContinue`, () =>
      Effect.gen(function*() {
        const continueSent = yield* Deferred.make<void>()
        const continueReply = yield* Deferred.make<unknown>()
        const sent: Array<string> = []
        const root = {
          key: undefined,
          send: Effect.fnUntraced(function*(command: Protocol.Command<string, unknown, unknown>) {
            sent.push(command.method)
            if (command.method === "network.continueResponse") {
              yield* Deferred.succeed(continueSent, undefined)
              return yield* Deferred.await(continueReply)
            }
            return {}
          }),
          drainObserved: Effect.void
        } as unknown as ProtocolClient.Session
        const { state, page, facts } = yield* withPage({}, {}, root)
        const routeReg = state.ids.registration()
        state.intercepts.set(routeReg, {
          registration: routeReg,
          bidi: "route" as State.InterceptEntry["bidi"],
          scope: { _tag: "Browser" },
          globs: [],
          phases: ["response"]
        })
        const authReg = state.ids.registration()
        state.intercepts.set(authReg, {
          registration: authReg,
          bidi: "auth" as State.InterceptEntry["bidi"],
          scope: { _tag: "Browser" },
          globs: [],
          phases: ["auth"]
        })
        const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
        const base = challengeResponse("R1", "http://routed-pending.test/a")
        handlers.apply("network.beforeRequestSent", requestParams("R1", "http://routed-pending.test/a"), { state })
        handlers.apply("network.responseStarted", { ...base, isBlocked: true, intercepts: ["route"] }, { state })
        yield* state.buffer.flush
        const entry = state.requests.get("R1")!
        const obligation = [...state.obligations.keys()][0]!
        const resolving = yield* Obligations.resolve(state, obligation, {
          _tag: "ContinueResponse",
          status: Option.none(),
          headers: Option.some({ "www-authenticate": "Basic realm=\"r\"", "x-route": "one" })
        }).pipe(Effect.exit, Effect.forkChild)
        yield* Deferred.await(continueSent)
        assert.isTrue(entry.challenge?.pendingContinue)
        if (outcome === "completed") {
          handlers.apply("network.responseCompleted", {
            ...base,
            response: {
              ...base.response,
              headers: [
                { name: "www-authenticate", value: { type: "string", value: "Basic realm=\"r\"" } },
                { name: "x-delivered", value: { type: "string", value: "firefox" } }
              ]
            }
          }, { state })
        } else if (outcome === "failed") {
          handlers.apply("network.fetchError", {
            ...requestParams("R1", "http://routed-pending.test/a"),
            errorText: "NS_BINDING_ABORTED"
          }, { state })
        } else {
          handlers.apply("network.authRequired", { ...base, isBlocked: true, intercepts: ["auth"] }, { state })
        }
        yield* state.buffer.flush
        if (outcome === "authRequired") {
          assert.isDefined(entry.challenge)
          assert.isFalse(entry.challenge?.pendingContinue)
        } else {
          assert.isUndefined(entry.challenge)
        }
        yield* Deferred.succeed(continueReply, {})
        assert(Exit.isSuccess(yield* Fiber.join(resolving)))
        yield* state.buffer.flush
        yield* Effect.yieldNow
        assert.isFalse(sent.includes("browsingContext.getTree"))
        if (outcome === "completed") {
          const ordered = facts.filter((fact) =>
            fact._tag === "HopHeaders" || fact._tag === "ResponseReceived" || fact._tag === "RequestFinished"
          )
          assert.deepStrictEqual(ordered.map((fact) => fact._tag), [
            "HopHeaders",
            "ResponseReceived",
            "RequestFinished"
          ])
          assert(ordered[1]?._tag === "ResponseReceived")
          assert.strictEqual(ordered[1].response.headers["x-delivered"], "firefox")
        } else if (outcome === "failed") {
          assert.isFalse(facts.some((fact) => fact._tag === "ResponseReceived"))
          assert.isTrue(facts.some((fact) => fact._tag === "HopHeaders"))
          assert.isTrue(facts.some((fact) => fact._tag === "RequestFailed"))
        } else {
          assert.isFalse(facts.some((fact) => fact._tag === "ResponseReceived"))
          // Firefox already resumed the channel, so closing the page now emits the held 401
          Tree.removeNavigable(state, page, new Target.PageClosed({ by: "command" }), "test")
          yield* state.buffer.flush
          assert.strictEqual(facts.filter((fact) => fact._tag === "ResponseReceived").length, 1)
        }
      }))
  }

  it.effect("emits HopHeaders immediately for a non-challenge 200 paused at the response phase, with no duplicate on continue", () =>
    Effect.gen(function*() {
      const { state, facts } = yield* withPage({ "network.continueResponse": {} })
      const registration = state.ids.registration()
      state.intercepts.set(registration, {
        registration,
        bidi: "route" as State.InterceptEntry["bidi"],
        scope: { _tag: "Browser" },
        globs: [],
        phases: ["response"]
      })
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const reqHeaders = [{ name: "x-sent", value: { type: "string" as const, value: "yes" } }]
      handlers.apply("network.beforeRequestSent", requestParams("R1", "http://ok-paused.test/data", 0, reqHeaders), {
        state
      })
      handlers.apply("network.responseStarted", {
        ...requestParams("R1", "http://ok-paused.test/data", 0, reqHeaders),
        isBlocked: true,
        intercepts: ["route"],
        response: {
          url: "http://ok-paused.test/data",
          protocol: "http/1.1",
          status: 200,
          statusText: "OK",
          fromCache: false,
          headers: [{ name: "content-type", value: { type: "string", value: "text/plain" } }],
          mimeType: "text/plain",
          bytesReceived: 0,
          headersSize: 0,
          bodySize: 0,
          content: { size: 0 }
        }
      }, { state })
      yield* state.buffer.flush
      assert.strictEqual(facts.filter((fact) => fact._tag === "HopHeaders").length, 1)
      assert.isFalse(facts.some((fact) => fact._tag === "ResponseReceived"))
      const obligation = [...state.obligations.keys()][0]!
      yield* Obligations.resolve(state, obligation, { _tag: "Continue", overrides: Option.none() })
      yield* state.buffer.flush
      assert.strictEqual(facts.filter((fact) => fact._tag === "HopHeaders").length, 1)
      assert.strictEqual(facts.filter((fact) => fact._tag === "ResponseReceived").length, 1)
    }))

  it.effect("keeps the original frame on a same-hop retry after the frame was removed", () =>
    Effect.gen(function*() {
      const { state, page, facts } = yield* withPage()
      const frame = Tree.addNavigable(state, {
        context: "child" as BrowsingContext.BrowsingContext,
        parent: page.bidi,
        userContext: "default",
        originalOpener: null,
        url: "about:blank"
      }, false)!
      const url = "https://example.test/resource"
      const first = { ...requestParams("R1", url), context: frame.bidi }
      const handlers = Network.register(Kit.handlers<State.Event>())
      handlers.apply("network.beforeRequestSent", first, { state })
      Tree.removeNavigable(state, frame, new Target.Vanished({}), "test")
      handlers.apply("network.responseStarted", { ...challengeResponse("R1", url), context: frame.bidi }, { state })
      handlers.apply("network.beforeRequestSent", { ...first, timestamp: 2 }, { state })
      yield* state.buffer.flush
      const sent = facts.flatMap((fact) => fact._tag === "RequestSent" ? [fact.request] : [])
      assert.lengthOf(sent, 1, "the retry did not start a second hop")
      assert.deepStrictEqual(Request.frame(sent[0]!), Option.some(frame.id))
      const entry = state.requests.get("R1")!
      const paused = Obligations.requestSnapshot(
        first as unknown as Parameters<typeof Obligations.requestSnapshot>[0],
        entry
      )
      assert.strictEqual(paused.hop, sent[0]!.hop)
      assert.deepStrictEqual(Request.frame(paused), Request.frame(sent[0]!))
    }))

  it.effect("preserves the hop's wallTime across a same-hop credentials retry and its pause snapshots", () =>
    Effect.gen(function*() {
      const { state, facts } = yield* withPage({
        "network.continueWithAuth": {},
        "network.continueRequest": {},
        "network.continueResponse": {}
      })
      for (const [bidi, phases] of [["auth", ["auth"]], ["req", ["request"]], ["res", ["response"]]] as const) {
        const registration = state.ids.registration()
        state.intercepts.set(registration, {
          registration,
          bidi: bidi as State.InterceptEntry["bidi"],
          scope: { _tag: "Browser" },
          globs: [],
          phases: [...phases]
        })
      }
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const url = "http://retry-walltime.test/resource"
      const initial = { ...requestParams("R1", url), timestamp: 1_000_500 }
      handlers.apply("network.beforeRequestSent", initial, { state })
      handlers.apply("network.responseStarted", { ...challengeResponse("R1", url), timestamp: 1_000_700 }, { state })
      handlers.apply("network.authRequired", {
        ...challengeResponse("R1", url),
        timestamp: 1_000_750,
        isBlocked: true,
        intercepts: ["auth"]
      }, { state })
      yield* state.buffer.flush
      const authObligation = [...state.obligations.keys()][0]!
      yield* Obligations.resolve(state, authObligation, {
        _tag: "ProvideCredentials",
        username: "strider",
        password: "secret"
      })
      yield* state.buffer.flush
      // Same-hop credentials retry arrives with a later BiDi timestamp
      const retry = {
        ...requestParams("R1", url, 0, [
          { name: "authorization", value: { type: "string" as const, value: "Basic c3RyaWRlcjpzZWNyZXQ=" } }
        ]),
        timestamp: 1_001_250,
        isBlocked: true,
        intercepts: ["req"]
      }
      handlers.apply("network.beforeRequestSent", retry, { state })
      yield* state.buffer.flush
      assert.strictEqual(state.requests.get("R1")?.wallTime, 1_000_500)
      const requestObligation = [...state.obligations.keys()][0]!
      yield* Obligations.resolve(state, requestObligation, { _tag: "Continue", overrides: Option.none() })
      handlers.apply("network.responseStarted", {
        ...retry,
        timestamp: 1_001_500,
        isBlocked: true,
        intercepts: ["res"],
        response: {
          url,
          protocol: "http/1.1",
          status: 200,
          statusText: "OK",
          fromCache: false,
          headers: [],
          mimeType: "text/plain",
          bytesReceived: 0,
          headersSize: 0,
          bodySize: 0,
          content: { size: 0 }
        }
      }, { state })
      yield* state.buffer.flush
      const sentWallTimes = facts.flatMap((fact) => fact._tag === "RequestSent" ? [fact.request.wallTime] : [])
      const pausedWallTimes = facts.flatMap((fact) =>
        fact._tag === "ObligationOpened" && fact.subject._tag === "PausedRequest" ? [fact.subject.request.wallTime] : []
      )
      assert.deepStrictEqual(sentWallTimes, [1_000_500])
      assert.deepStrictEqual(pausedWallTimes, [1_000_500, 1_000_500, 1_000_500])
    }))
})

describe("BiDi response decisions", () => {
  for (const mode of ["unrouted", "continued", "refused"] as const) {
    it.effect(`reports one accepted response before completion when ${mode}`, () =>
      Effect.gen(function*() {
        let calls = 0
        let complete = () => {}
        const { facts, state } = yield* withPage({
          "network.continueResponse": Effect.suspend(() => {
            if (mode === "refused" && ++calls === 1) {
              return Effect.fail(
                new Protocol.ProtocolError({
                  reason: new Protocol.Rejected({
                    method: "network.continueResponse",
                    reason: "InvalidArgument",
                    code: "invalid argument",
                    description: "Expected \"header\" name to be a valid HTTP token, got \"bad header\""
                  })
                })
              )
            }
            // Completion can arrive before the continue command's reply.
            complete()
            return Effect.succeed({})
          })
        })
        const handlers = Network.register(Kit.handlers<State.Event>())
        const params = {
          context: "C1",
          userContext: "default",
          navigation: null,
          timestamp: 1,
          redirectCount: 0,
          isBlocked: false,
          request: { request: "response", url: "http://site.test/json", method: "GET", headers: [], bodySize: 0 },
          response: {
            url: "http://site.test/json",
            status: 200,
            statusText: "OK",
            protocol: "HTTP/1.1",
            headers: [{ name: "x-test", value: { type: "string", value: "yes" } }],
            fromCache: false,
            bytesReceived: 0
          }
        }
        complete = () => handlers.apply("network.responseCompleted", params, { state })
        if (mode !== "unrouted") {
          const registration = state.ids.registration()
          state.intercepts.set(registration, {
            registration,
            bidi: "route" as State.InterceptEntry["bidi"],
            scope: { _tag: "Browser" },
            globs: [],
            phases: ["response"]
          })
        }
        handlers.apply("network.beforeRequestSent", params, { state })
        handlers.apply("network.responseStarted", {
          ...params,
          isBlocked: mode !== "unrouted",
          intercepts: ["route"]
        }, { state })
        if (mode === "unrouted") complete()
        else {
          const obligation = [...state.obligations.keys()][0]!
          if (mode === "refused") {
            const rejected = yield* Effect.exit(Obligations.resolve(state, obligation, {
              _tag: "ContinueResponse",
              status: Option.none(),
              headers: Option.some({ "bad header": "value" })
            }))
            assert(Exit.isFailure(rejected))
          }
          yield* Obligations.resolve(state, obligation, { _tag: "Continue", overrides: Option.none() })
        }
        yield* state.buffer.flush
        const reported = facts.filter((fact) => fact._tag === "ResponseReceived" || fact._tag === "RequestFinished")
        assert.deepStrictEqual(reported.map((fact) => fact._tag), ["ResponseReceived", "RequestFinished"])
        const response = reported[0]!
        assert(response._tag === "ResponseReceived")
        assert.deepStrictEqual(response.response.headers, Headers.fromInput({ "x-test": "yes" }))
      }))
  }
})

describe("BiDi pending response answer lifetime", () => {
  for (
    const ending of [
      "completed",
      "failed",
      "page closed",
      "context closed",
      "redirected",
      "reply before completion",
      "completion before reply"
    ] as const
  ) {
    it.effect(
      ending === "redirected"
        ? "keeps a redirect successor's pending answer when its predecessor's reply arrives"
        : ending === "reply before completion" || ending === "completion before reply"
        ? `reports an accepted answer once with ${ending}`
        : `discards an unaccepted answer when ${ending} precedes a refusal`,
      () =>
        Effect.gen(function*() {
          const sent = yield* Deferred.make<void>()
          const reply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
          const nextSent = yield* Deferred.make<void>()
          const nextReply = yield* Deferred.make<unknown, Protocol.ProtocolError>()
          let calls = 0
          const { facts, page, state } = yield* withPage({
            "network.continueResponse": Effect.suspend(() =>
              ++calls === 1
                ? Deferred.succeed(sent, undefined).pipe(Effect.andThen(Deferred.await(reply)))
                : Deferred.succeed(nextSent, undefined).pipe(Effect.andThen(Deferred.await(nextReply)))
            )
          })
          // A removable user context, with a page of its own, for the context teardown path.
          const context = { ...page.context, id: state.ids.userContext(), bidi: "owned" as State.ContextEntry["bidi"] }
          state.contexts.set(context.id, context)
          state.contextsByBidi.set(context.bidi, context)
          const owned = Tree.addNavigable(state, {
            context: "C2" as BrowsingContext.BrowsingContext,
            userContext: context.bidi,
            originalOpener: null,
            url: "about:blank"
          }, false)!
          const registration = state.ids.registration()
          state.intercepts.set(registration, {
            registration,
            bidi: "route" as State.InterceptEntry["bidi"],
            scope: { _tag: "Browser" },
            globs: [],
            phases: ["response"]
          })
          const handlers = Network.register(Contexts.register(Kit.handlers<State.Event>()))
          const params = {
            context: owned.bidi,
            userContext: context.bidi,
            navigation: null,
            timestamp: 1,
            redirectCount: 0,
            isBlocked: false,
            request: { request: "pending", url: "http://site.test/json", method: "GET", headers: [], bodySize: 0 },
            response: {
              url: "http://site.test/json",
              status: ending === "redirected" ? 302 : 200,
              statusText: "OK",
              protocol: "HTTP/1.1",
              headers: ending === "redirected"
                ? [{ name: "location", value: { type: "string", value: "/second" } }]
                : [{ name: "x-test", value: { type: "string", value: "yes" } }],
              fromCache: false,
              bytesReceived: 0
            }
          }
          handlers.apply("network.beforeRequestSent", params, { state })
          handlers.apply("network.responseStarted", { ...params, isBlocked: true, intercepts: ["route"] }, { state })
          const entry = state.requests.get("pending")!
          const obligation = [...state.obligations.keys()][0]!
          const resolving = yield* Obligations.resolve(state, obligation, {
            _tag: "ContinueResponse",
            status: Option.none(),
            headers: Option.some(
              ending === "redirected" ?
                { location: "/second", "x-route": "one" }
                : ending === "reply before completion" || ending === "completion before reply" ?
                { "x-route": "one" }
                : { "bad header": "value" }
            )
          }).pipe(Effect.exit, Effect.forkChild)
          yield* Deferred.await(sent)
          assert.isDefined(entry.answering)
          if (ending === "reply before completion" || ending === "completion before reply") {
            // A completion that precedes the reply reports the headers Firefox delivered, the route's. One that
            // follows it keeps the original headers, so the route's can only come from the accepted answer.
            const delivered = {
              ...params,
              response: { ...params.response, headers: [{ name: "x-route", value: { type: "string", value: "one" } }] }
            }
            if (ending === "completion before reply") {
              handlers.apply("network.responseCompleted", delivered, { state })
            }
            yield* Deferred.succeed(reply, {})
            assert(Exit.isSuccess(yield* Fiber.join(resolving)))
            if (ending === "reply before completion") {
              handlers.apply("network.responseCompleted", params, { state })
            }
            yield* state.buffer.flush
            assert.isUndefined(entry.answering)
            const ordered = facts.filter((fact) => fact._tag === "ResponseReceived" || fact._tag === "RequestFinished")
            assert.deepStrictEqual(ordered.map((fact) => fact._tag), ["ResponseReceived", "RequestFinished"])
            assert(ordered[0]?._tag === "ResponseReceived")
            assert.deepStrictEqual(ordered[0].response.headers, Headers.fromInput({ "x-route": "one" }))
            return
          }
          if (ending === "redirected") {
            const next = {
              ...params,
              redirectCount: 1,
              request: { ...params.request, url: "http://site.test/second" },
              response: { ...params.response, status: 200, url: "http://site.test/second" }
            }
            handlers.apply("network.responseCompleted", params, { state })
            handlers.apply("network.beforeRequestSent", next, { state })
            handlers.apply("network.responseStarted", { ...next, isBlocked: true, intercepts: ["route"] }, { state })
            const nextObligation = [...state.obligations.keys()].find((id) => id !== obligation)!
            const nextResolving = yield* Obligations.resolve(state, nextObligation, {
              _tag: "ContinueResponse",
              status: Option.none(),
              headers: Option.some({ "bad header": "value" })
            }).pipe(Effect.exit, Effect.forkChild)
            yield* Deferred.await(nextSent)
            const candidate = entry.answering
            yield* Deferred.succeed(reply, {})
            assert(Exit.isSuccess(yield* Fiber.join(resolving)))
            const afterPreviousReply = entry.answering
            yield* Deferred.fail(
              nextReply,
              new Protocol.ProtocolError({
                reason: new Protocol.Rejected({
                  method: "network.continueResponse",
                  reason: "InvalidArgument",
                  code: "invalid argument",
                  description: "Invalid header: bad header"
                })
              })
            )
            assert(Exit.isFailure(yield* Fiber.join(nextResolving)))
            yield* state.buffer.flush
            assert.strictEqual(afterPreviousReply, candidate)
            assert.strictEqual(facts.filter((fact) => fact._tag === "ResponseReceived").length, 1)
            return
          }
          if (ending === "completed") handlers.apply("network.responseCompleted", params, { state })
          else if (ending === "failed") {
            handlers.apply("network.fetchError", { ...params, errorText: "NS_BINDING_ABORTED" }, { state })
          } else if (ending === "page closed") {
            handlers.apply("browsingContext.contextDestroyed", { context: owned.bidi }, { state })
          } else yield* Contexts.removeUserContext(state, context.id)
          yield* state.buffer.flush
          // Teardown must discard the candidate without waiting for the outstanding command's reply.
          const pendingAtEnd = entry.answering
          yield* Deferred.fail(
            reply,
            new Protocol.ProtocolError({
              reason: new Protocol.Rejected({
                method: "network.continueResponse",
                reason: "InvalidArgument",
                code: "invalid argument",
                description: "Invalid header: bad header"
              })
            })
          )
          assert(Exit.isFailure(yield* Fiber.join(resolving)))
          yield* state.buffer.flush
          assert.isUndefined(pendingAtEnd)
          assert.isUndefined(entry.answering)
          const responses = facts.filter((fact) => fact._tag === "ResponseReceived")
          if (ending === "completed") {
            assert.strictEqual(responses.length, 1)
            assert.deepStrictEqual(responses[0]!.response.headers, Headers.fromInput({ "x-test": "yes" }))
            const ordered = facts.filter((fact) => fact._tag === "ResponseReceived" || fact._tag === "RequestFinished")
            assert.deepStrictEqual(ordered.map((fact) => fact._tag), ["ResponseReceived", "RequestFinished"])
          } else assert.deepStrictEqual(responses, [])
        })
    )
  }
})

describe("Firefox capture document replacement", () => {
  for (const errorPage of [false, true]) {
    it.effect(
      errorPage
        ? "records a replacement realm's commit after an error document without committedAt"
        : "records a replacement realm's commit even when the timestamp matches",
      () =>
        Effect.gen(function*() {
          const { page, state } = yield* withPage()
          const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
          const url = errorPage
            ? "about:neterror?e=connectionFailure&u=http%3A%2F%2Flocalhost%3A1%2F"
            : "http://loop.example/"
          const info = { context: page.bidi, navigation: "N1", url, timestamp: 1 }
          const realm = (id: string) =>
            handlers.apply("script.realmCreated", {
              context: page.bidi,
              realm: id,
              type: "window",
              origin: "null"
            }, { state })
          realm("first")
          handlers.apply("browsingContext.navigationCommitted", info, { state })
          const first = page.document!
          assert.strictEqual(first.committedAt, errorPage ? undefined : 1)
          // Replaying the same notification without a replacement realm is still a duplicate.
          handlers.apply("browsingContext.navigationCommitted", info, { state })
          assert.strictEqual(page.document, first)
          handlers.apply("script.realmDestroyed", { realm: "first" }, { state })
          realm("second")
          // Firefox stamps commits with Date.now(), not a unique document identifier. A new main realm
          // proves replacement even if the timestamp collides, or the previous document has no timestamp.
          handlers.apply("browsingContext.navigationCommitted", {
            ...info,
            timestamp: errorPage ? 2 : 1
          }, { state })
          yield* state.buffer.flush
          assert.notStrictEqual(page.document!.id, first.id)
          assert.strictEqual(
            yield* Evaluation.realm(state, page.document!.id, { _tag: "Main" }),
            state.realms.get("second")!.id
          )
        })
    )
  }

  const options: Adapter.ScreenshotOptions = {
    format: "png",
    quality: Option.none(),
    clip: Option.none(),
    fullPage: false,
    scale: "device",
    clipScale: 1,
    omitBackground: false
  }
  const rejected = () =>
    new Protocol.ProtocolError({
      reason: new Protocol.Rejected({
        method: "browsingContext.captureScreenshot",
        code: "unknown error",
        reason: "Unrecognized",
        description: "Unable to capture screenshot: "
      })
    })

  /**
   * A page whose capture replies with sequence 10, and whose event worker folds a main-document commit received at
   * `received` only after the reply wakes the command, as the protocol client may.
   */
  const capturing = Effect.fnUntraced(function*(received: number, outcome: "image" | "rejection") {
    let fold: (() => void) | undefined
    const root = {
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        Effect.flatMap(ProtocolClient.ReplyReceived, (reply) =>
          Effect.suspend(() => {
            if (command.method !== "browsingContext.captureScreenshot") return Effect.succeed({})
            reply?.(10)
            fold?.()
            return outcome === "image" ? Effect.succeed({ data: "AA==" }) : Effect.fail(rejected())
          })),
      drainObserved: Effect.void
    } as unknown as ProtocolClient.Session
    const { document, page, state } = yield* withPage({}, {}, root)
    let replacement: Target.DocumentId | undefined
    fold = () => {
      replacement = Tree.commit(state, page, "about:blank", "null", { _tag: "InitialBlank" }, undefined, "test").id
      CaptureGuard.observe(state, received)
    }
    const exit = yield* Effect.exit(CaptureGuard.guard(state, page.id, Capture.screenshot(state, page.id, options)))
    assert.strictEqual(state.captures.size, 0)
    return { exit, document: document.id, replacement }
  })

  for (const outcome of ["image", "rejection"] as const) {
    it.effect(`fails a capture whose ${outcome} reply follows a replacement still queued in the worker`, () =>
      Effect.gen(function*() {
        const { document, exit, replacement } = yield* capturing(9, outcome)
        assert(Exit.isFailure(exit))
        const error = Option.getOrThrow(Exit.findErrorOption(exit))
        assert(error.reason._tag === "CaptureInvalidated")
        assert.deepStrictEqual([error.reason.document, error.reason.replacement], [document, replacement])
      }))
  }

  it.effect("keeps a reply received before the replacement", () =>
    Effect.gen(function*() {
      const { exit } = yield* capturing(11, "image")
      assert(Exit.isSuccess(exit))
      assert.deepStrictEqual(Array.from(exit.value), [0])
    }))

  it.effect("fails a capture whose document is replaced during its preparation", () =>
    Effect.gen(function*() {
      const { document, page, state } = yield* withPage({
        "script.evaluate": Effect.sync(() => {
          Tree.commit(state, page, "about:blank", "null", { _tag: "InitialBlank" }, undefined, "test")
          CaptureGuard.observe(state, 3)
          return { type: "success", realm: "R1", result: { type: "string", value: "[0,0,500,500,1,500,500]" } }
        }),
        "browsingContext.captureScreenshot": { data: "AA==" }
      })
      const error = yield* Effect.flip(
        CaptureGuard.guard(state, page.id, Capture.screenshot(state, page.id, { ...options, scale: "css" }))
      )
      assert(error.reason._tag === "CaptureInvalidated")
      assert.strictEqual(error.reason.document, document.id)
    }))

  it.effect("leaves a capture alone when only a frame's document is replaced", () =>
    Effect.gen(function*() {
      const { page, state } = yield* withPage({
        "browsingContext.captureScreenshot": Effect.sync(() => {
          Tree.commit(state, frame, "about:blank", "null", { _tag: "InitialBlank" }, undefined, "test")
          CaptureGuard.observe(state, 3)
          return { data: "AA==" }
        })
      })
      const frame = Tree.addNavigable(state, {
        context: "F1" as BrowsingContext.BrowsingContext,
        parent: page.bidi,
        userContext: "default",
        originalOpener: null,
        url: "about:blank"
      }, false)!
      const bytes = yield* CaptureGuard.guard(state, page.id, Capture.screenshot(state, page.id, options))
      assert.deepStrictEqual(Array.from(bytes), [0])
    }))
})

describe("BiDi uncaught exception stack", () => {
  it.effect("writes stack headers from wire text, trimming only an empty-message suffix, and drops none with frames", () =>
    Effect.gen(function*() {
      const { facts, page, realm, state } = yield* withPage()
      const handlers = Evaluation.register(Kit.handlers<State.Event>())
      const frame = {
        functionName: "f",
        url: "https://example.test/app.js",
        lineNumber: 2,
        columnNumber: 4
      }
      const line = "    at f (https://example.test/app.js:3:5)"
      const cases = [
        { text: "Error: ", stackTrace: { callFrames: [frame] }, expected: Option.some(`Error\n${line}`) },
        { text: "Error: foo: ", stackTrace: { callFrames: [frame] }, expected: Option.some(`Error: foo: \n${line}`) },
        {
          text: "uncaught exception: named",
          stackTrace: { callFrames: [frame] },
          expected: Option.some(`uncaught exception: named\n${line}`)
        },
        { text: "x", stackTrace: { callFrames: [frame] }, expected: Option.some(`x\n${line}`) },
        { text: "Error: no frames", stackTrace: undefined, expected: Option.none() }
      ]
      for (const [index, entry] of cases.entries()) {
        handlers.apply("log.entryAdded", {
          type: "javascript",
          level: "error",
          text: entry.text,
          timestamp: index + 1,
          source: { realm: realm.bidi, context: page.bidi },
          ...(entry.stackTrace === undefined ? {} : { stackTrace: entry.stackTrace })
        }, { state })
      }
      yield* state.buffer.flush
      const exceptions = facts.filter((fact) => fact._tag === "UncaughtException")
      assert.strictEqual(exceptions.length, cases.length)
      for (const [index, entry] of cases.entries()) {
        assert.deepStrictEqual(exceptions[index]!.exception.stack, entry.expected, entry.text)
      }
    }))
})

describe("BiDi null realm lookup retry", () => {
  const realmIsNull = `TypeError: can't access property "context", realm is null`
  const ofNull = `TypeError: can't access property "context" of null`
  const lookupStack =
    "#getWindowRealmInfos/<@chrome://remote/content/webdriver-bidi/modules/root/script.sys.mjs:961:25\n" +
    "#getWindowRealmInfos@chrome://remote/content/webdriver-bidi/modules/root/script.sys.mjs:960:8\n"
  /** An error reply as the client classifies it, or as `reason` would if BiDi's table said so. */
  const rejection = (
    method: string,
    reply: { readonly code: string; readonly message: string; readonly stacktrace?: string },
    reason?: "InvalidArgument"
  ) =>
    new Protocol.ProtocolError({
      reason: ProtocolClient.classify(
        reason === undefined
          ? BidiWire.wire.errors
          : [{ match: { code: reply.code }, becomes: { _tag: "Rejected", reason }, evidence: "" }],
        method,
        reply
      )
    })
  const nullRealmError = (method: string) =>
    rejection(method, { code: "unknown error", message: realmIsNull, stacktrace: lookupStack })

  it.effect("retries Firefox's other wording of the lookup failure, as it arrives on the wire", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire)
      const { realm, state } = yield* withPage({}, {}, client.root)
      const running = yield* Evaluation.evaluate(state, realm.id, {
        functionDeclaration: "() => 'ran'",
        arguments: [],
        awaitPromise: false,
        result: "value",
        userActivation: false
      }).pipe(Effect.forkChild)
      const first = yield* browser.next
      // As Firefox 158.0 sent it, but for the id
      yield* browser.receive({
        type: "error",
        id: first.id,
        error: "unknown error",
        message: ofNull,
        stacktrace: lookupStack
      })
      const second = yield* Effect.raceFirst(
        browser.next,
        Effect.flatMap(Fiber.join(running), () => Effect.die("the call ended without sending again"))
      )
      assert.strictEqual(second.method, "script.callFunction")
      yield* browser.receive({
        type: "success",
        id: second.id,
        result: { type: "success", realm: "R1", result: { type: "string", value: "ran" } }
      })
      assert.deepStrictEqual(yield* Fiber.join(running), { _tag: "Value", value: { type: "string", value: "ran" } })
    }))

  it.effect("retries evaluate initial call and settle on exact null realm lookup and stops at 8 retries", () =>
    Effect.gen(function*() {
      // Initial call succeeds on retry 2; settle succeeds on retry 1
      let initialAttempts = 0
      let settleAttempts = 0
      const world = yield* withPage({
        "script.callFunction": Effect.suspend<unknown, Protocol.ProtocolError, never>(() => {
          if (initialAttempts < 3) {
            initialAttempts++
            if (initialAttempts < 3) return Effect.fail(nullRealmError("script.callFunction"))
            return Effect.succeed({
              type: "success",
              realm: "R1",
              result: { type: "object", handle: "H1" }
            })
          }
          settleAttempts++
          if (settleAttempts === 1) return Effect.fail(nullRealmError("script.callFunction"))
          return Effect.succeed({
            type: "success",
            realm: "R1",
            result: { type: "string", value: "settled" }
          })
        }),
        "script.disown": {}
      })
      const result = yield* Evaluation.evaluate(world.state, world.realm.id, {
        functionDeclaration: "() => ({ then: (resolve) => resolve('settled') })",
        arguments: [],
        awaitPromise: true,
        result: "value",
        userActivation: false
      })
      assert.strictEqual(initialAttempts, 3)
      assert.strictEqual(settleAttempts, 2)
      assert.deepStrictEqual(result, { _tag: "Value", value: { type: "string", value: "settled" } })

      // Persistent null realm lookup stops after 1 initial attempt + 8 retries (9 sends) and fails with ProtocolError
      let persistentAttempts = 0
      const persistent = yield* withPage({
        "script.callFunction": Effect.suspend(() => {
          persistentAttempts++
          return Effect.fail(nullRealmError("script.callFunction"))
        })
      })
      const persistentError = yield* Evaluation.evaluate(persistent.state, persistent.realm.id, {
        functionDeclaration: "() => 1",
        arguments: [],
        awaitPromise: false,
        result: "value",
        userActivation: false
      }).pipe(Effect.flip)
      assert.strictEqual(persistentAttempts, 9)
      assert.strictEqual(persistentError.reason._tag, "Protocol")
      assert.isUndefined(persistentError.unsent)
    }))

  it.effect("does not retry non-matching rejections on realm-addressed calls", () =>
    Effect.gen(function*() {
      const unknown = "unknown error"
      const elsewhere =
        "#getContextFromTarget@chrome://remote/content/webdriver-bidi/modules/root/script.sys.mjs:1010:11\n" +
        lookupStack
      const nonMatching: ReadonlyArray<Protocol.ProtocolError> = [
        ...[realmIsNull, ofNull].flatMap((message) => [
          // No stack, another stack, and the lookup only further down the stack
          rejection("script.callFunction", { code: unknown, message }),
          rejection("script.callFunction", { code: unknown, message, stacktrace: "" }),
          rejection("script.callFunction", { code: unknown, message, stacktrace: elsewhere })
        ]),
        rejection("script.callFunction", { code: "javascript error", message: ofNull, stacktrace: lookupStack }),
        rejection(
          "script.callFunction",
          { code: unknown, message: ofNull, stacktrace: lookupStack },
          "InvalidArgument"
        ),
        new Protocol.ProtocolError({
          reason: new Protocol.NoReply({
            method: "script.callFunction",
            timeout: Duration.seconds(1)
          })
        })
      ]
      for (const failure of nonMatching) {
        let attempts = 0
        const { realm, state } = yield* withPage({
          "script.callFunction": Effect.suspend(() => {
            attempts++
            return Effect.fail(failure)
          })
        })
        const exit = yield* Effect.exit(
          Evaluation.evaluate(state, realm.id, {
            functionDeclaration: "() => 1",
            arguments: [],
            awaitPromise: false,
            result: "value",
            userActivation: false
          })
        )
        assert.isTrue(Exit.isFailure(exit))
        assert.strictEqual(attempts, 1)
      }
    }))

  it.effect("retries evaluate disown, thrownOf, releaseHandles, geometry.read, hostBridge.prepare, and navigation.traverse", () =>
    Effect.gen(function*() {
      // 1. evaluation.ts thrownOf + disown (detached cleanup on thrown error with handle)
      let stackAttempts = 0
      let disownAttempts = 0
      const disownDone = yield* Deferred.make<void>()
      const evalWorld = yield* withPage({
        "script.callFunction": Effect.suspend<unknown, Protocol.ProtocolError, never>(() => {
          // First call is evaluate returning an Error exception with a handle; subsequent calls are thrownOf
          if (stackAttempts === 0) {
            stackAttempts = 1
            return Effect.succeed({
              type: "exception",
              realm: "R1",
              exceptionDetails: {
                columnNumber: 0,
                lineNumber: 0,
                text: "Error: boom",
                stackTrace: { callFrames: [] },
                exception: { type: "error", handle: "E1" }
              }
            })
          }
          stackAttempts++
          if (stackAttempts === 2) return Effect.fail(nullRealmError("script.callFunction"))
          return Effect.succeed({
            type: "success",
            realm: "R1",
            result: {
              type: "array",
              value: ["Error", "boom", "boom@https://example.test/app.js:3:5"].map((value) => ({
                type: "string",
                value
              }))
            }
          })
        }),
        "script.disown": Effect.suspend(() => {
          disownAttempts++
          if (disownAttempts === 1) return Effect.fail(nullRealmError("script.disown"))
          return Deferred.succeed(disownDone, undefined).pipe(Effect.as({}))
        })
      })
      const evalResult = yield* Evaluation.evaluate(evalWorld.state, evalWorld.realm.id, {
        functionDeclaration: "() => { throw new Error('boom') }",
        arguments: [],
        awaitPromise: false,
        result: "handle",
        userActivation: false
      })
      assert.strictEqual(stackAttempts, 3)
      yield* Deferred.await(disownDone)
      assert.strictEqual(disownAttempts, 2)
      assert.strictEqual(evalResult._tag, "Exception")
      if (evalResult._tag === "Exception") {
        assert.isTrue(Option.isSome(evalResult.stack))
      }

      // 2. evaluation.ts releaseHandles
      let releaseAttempts = 0
      const releaseWorld = yield* withPage({
        "script.disown": Effect.suspend(() => {
          releaseAttempts++
          return releaseAttempts < 3 ? Effect.fail(nullRealmError("script.disown")) : Effect.succeed({})
        })
      })
      const handleId = releaseWorld.state.ids.handle()
      releaseWorld.state.handles.set(handleId, {
        handle: "H1" as Script.Handle,
        realm: releaseWorld.realm.bidi
      })
      yield* Evaluation.releaseHandles(releaseWorld.state, [handleId])
      assert.strictEqual(releaseAttempts, 3)

      // 3. geometry.ts read
      let geometryAttempts = 0
      const geometryWorld = yield* withPage({
        "script.callFunction": Effect.suspend(() => {
          geometryAttempts++
          if (geometryAttempts < 3) return Effect.fail(nullRealmError("script.callFunction"))
          return Effect.succeed({
            type: "success",
            realm: "U1",
            result: {
              type: "object",
              value: [
                ["data", {
                  type: "string",
                  value: JSON.stringify({
                    quads: [],
                    matrix: null,
                    width: 10,
                    height: 20,
                    contentX: 0,
                    contentY: 0,
                    pixelRatio: 1,
                    hint: null
                  })
                }],
                ["ancestors", { type: "array", value: [] }]
              ]
            }
          })
        })
      })
      const utility: State.RealmEntry = {
        id: geometryWorld.state.ids.realm(),
        bidi: "U1" as Script.Realm,
        aliases: new Set(),
        aliasIds: new Set(),
        navigable: geometryWorld.page,
        world: { _tag: "Isolated", name: "__strider_utility__" },
        origin: "null",
        ended: false,
        pending: false,
        delivered: true,
        held: [],
        workers: new Set(),
        heldMessages: new Map()
      }
      geometryWorld.state.realms.set(utility.bidi, utility)
      geometryWorld.state.realmsById.set(utility.id, utility)
      Tree.addWindowRealm(geometryWorld.state, utility, geometryWorld.document)
      const measured = yield* Geometry.read(
        geometryWorld.state,
        { document: geometryWorld.document.id, binding: "N1" },
        "bounds"
      )
      assert.strictEqual(geometryAttempts, 3)
      assert.strictEqual(measured.data.width, 10)
      assert.strictEqual(measured.data.height, 20)

      // 4. hostBridge.ts prepare
      let bridgeAttempts = 0
      const bridgeRoot = {
        key: undefined,
        send: (command: Protocol.Command<string, unknown, unknown>) => {
          if (command.method !== "script.callFunction") return Effect.succeed({})
          bridgeAttempts++
          if (bridgeAttempts < 3) return Effect.fail(nullRealmError("script.callFunction"))
          return Effect.succeed({ type: "success", realm: "R1", result: { type: "undefined" } })
        },
        subscribe: () => Effect.succeed(Stream.empty),
        drainObserved: Effect.void
      } as unknown as ProtocolClient.Session
      const bridgeWorld = yield* withPage({}, {}, bridgeRoot)
      yield* HostBridge.prepare(bridgeWorld.state, { _tag: "Browser" }, {
        name: "retry-bridge",
        token: "token",
        scope: yield* Effect.scope,
        captured: () => Effect.void,
        receive: () => true,
        ended: () => {},
        failed: () => {}
      })
      assert.strictEqual(bridgeAttempts, 3)

      // 5. navigation.ts traverse complete
      let traverseHrefAttempts = 0
      const navWorld = yield* withPage({
        "browsingContext.traverseHistory": Effect.sync(() => {
          navHandlers.apply("script.realmCreated", {
            realm: "R-restored",
            context: navWorld.page.bidi,
            type: "window",
            origin: "https://example.test"
          }, { state: navWorld.state })
          return {}
        }),
        "script.evaluate": Effect.suspend(() => {
          traverseHrefAttempts++
          if (traverseHrefAttempts < 3) return Effect.fail(nullRealmError("script.evaluate"))
          return Effect.succeed({
            type: "success",
            realm: "R-restored",
            result: { type: "string", value: "https://example.test/back" }
          })
        })
      })
      const navHandlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
      const navId = yield* Navigation.traverse(navWorld.state, navWorld.page.id, -1)
      yield* navWorld.state.buffer.flush
      assert.isTrue(Option.isSome(navId))
      assert.strictEqual(traverseHrefAttempts, 3)
      assert.strictEqual(navWorld.page.document?.url, "https://example.test/back")
    }))

  it.effect("stops retrying immediately when target realm ends (RealmEntry and Script.Realm), bridge closes, or restoration becomes invalid", () =>
    Effect.gen(function*() {
      // (a) Script.Realm ended in state.realms
      let endedScriptRealmAttempts = 0
      const endedWorld = yield* withPage({
        "script.disown": Effect.suspend(() => {
          endedScriptRealmAttempts++
          endedWorld.realm.ended = true
          return Effect.fail(nullRealmError("script.disown"))
        })
      })
      const h1 = endedWorld.state.ids.handle()
      endedWorld.state.handles.set(h1, { handle: "H1" as Script.Handle, realm: endedWorld.realm.bidi })
      yield* Evaluation.releaseHandles(endedWorld.state, [h1])
      assert.strictEqual(endedScriptRealmAttempts, 1)

      // (b) Script.Realm missing from state.realms
      let missingScriptRealmAttempts = 0
      const missingWorld = yield* withPage({
        "script.disown": Effect.suspend(() => {
          missingScriptRealmAttempts++
          missingWorld.state.realms.delete(missingWorld.realm.bidi)
          return Effect.fail(nullRealmError("script.disown"))
        })
      })
      const h2 = missingWorld.state.ids.handle()
      missingWorld.state.handles.set(h2, { handle: "H2" as Script.Handle, realm: missingWorld.realm.bidi })
      yield* Evaluation.releaseHandles(missingWorld.state, [h2])
      assert.strictEqual(missingScriptRealmAttempts, 1)

      // (c) RealmEntry ended during hostBridge.prepare
      let bridgeAttempts = 0
      const bridgeRoot = {
        key: undefined,
        send: (command: Protocol.Command<string, unknown, unknown>) => {
          if (command.method !== "script.callFunction") return Effect.succeed({})
          bridgeAttempts++
          bridgeWorld.realm.ended = true
          return Effect.fail(nullRealmError("script.callFunction"))
        },
        subscribe: () => Effect.succeed(Stream.empty),
        drainObserved: Effect.void
      } as unknown as ProtocolClient.Session
      const bridgeWorld = yield* withPage({}, {}, bridgeRoot)
      const bridgeExit = yield* Effect.exit(
        HostBridge.prepare(bridgeWorld.state, { _tag: "Browser" }, {
          name: "stop-bridge",
          token: "token",
          scope: yield* Effect.scope,
          captured: () => Effect.void,
          receive: () => true,
          ended: () => {},
          failed: () => {}
        })
      )
      assert.isTrue(Exit.isFailure(bridgeExit))
      assert.strictEqual(bridgeAttempts, 1)

      // (d) bridge.scope closes during hostBridge.prepare while the target realm is still alive
      let closedBridgeAttempts = 0
      const bridgeScope = yield* Scope.make()
      const closedBridgeRoot = {
        key: undefined,
        send: (command: Protocol.Command<string, unknown, unknown>) => {
          if (command.method !== "script.callFunction") return Effect.succeed({})
          return Effect.gen(function*() {
            closedBridgeAttempts++
            yield* Scope.close(bridgeScope, Exit.void)
            return yield* Effect.fail(nullRealmError("script.callFunction"))
          })
        },
        subscribe: () => Effect.succeed(Stream.empty),
        drainObserved: Effect.void
      } as unknown as ProtocolClient.Session
      const closedBridgeWorld = yield* withPage({}, {}, closedBridgeRoot)
      const closedBridgeExit = yield* Effect.exit(
        HostBridge.prepare(closedBridgeWorld.state, { _tag: "Browser" }, {
          name: "closed-bridge",
          token: "token",
          scope: bridgeScope,
          captured: () => Effect.void,
          receive: () => true,
          ended: () => {},
          failed: () => {}
        })
      )
      assert.isTrue(Exit.isFailure(closedBridgeExit))
      assert.strictEqual(closedBridgeAttempts, 1)
      assert.isFalse(closedBridgeWorld.realm.ended)

      // (e) !valid(realm) in navigation.ts traverse complete while realm itself is still alive
      let navAttempts = 0
      const navWorld = yield* withPage({
        "browsingContext.traverseHistory": Effect.sync(() => {
          navHandlers.apply("script.realmCreated", {
            realm: "R-restored",
            context: navWorld.page.bidi,
            type: "window",
            origin: "https://example.test"
          }, { state: navWorld.state })
          return {}
        }),
        "script.evaluate": Effect.suspend(() => {
          navAttempts++
          // Invalidate restoration while the pending realm itself has not ended
          navWorld.page.restoring = undefined
          return Effect.fail(nullRealmError("script.evaluate"))
        })
      })
      const navHandlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
      yield* Navigation.traverse(navWorld.state, navWorld.page.id, -1)
      yield* navWorld.state.buffer.flush
      assert.strictEqual(navAttempts, 1)
      assert.isFalse(navWorld.state.realms.get("R-restored")!.ended)
    }))

  it.effect("maps null realm lookup after realm.ended for regainWindow (initial value and handle), settle, and PageClosed", () =>
    Effect.gen(function*() {
      const triggerRegain = (
        handlers: Kit.Handlers<State.Event>,
        state: State.State,
        page: State.NavigableEntry,
        navId: string
      ) => {
        const dl = { context: page.bidi, navigation: navId, url: "http://example.test/file", timestamp: 1 }
        handlers.apply("browsingContext.navigationStarted", dl, { state })
        handlers.apply("browsingContext.downloadWillBegin", {
          ...dl,
          download: `D-${navId}`,
          suggestedFilename: "file.txt"
        }, { state })
        handlers.apply("script.realmCreated", {
          realm: `R2-${navId}`,
          context: page.bidi,
          type: "window",
          origin: "null"
        }, { state })
      }

      // (a) Initial by-value call: regainWindow retires R1 -> R2 while call is in flight, then null realm lookup arrives
      const sentValue = yield* Deferred.make<void>()
      const replyValue = yield* Deferred.make<unknown, Protocol.ProtocolError>()
      let valueAttempts = 0
      const valueWorld = yield* withPage({
        "script.callFunction": Effect.suspend(() => {
          valueAttempts++
          return Deferred.succeed(sentValue, undefined).pipe(Effect.andThen(Deferred.await(replyValue)))
        })
      })
      const valueHandlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const valueFiber = yield* Effect.forkChild(
        Evaluation.evaluate(valueWorld.state, valueWorld.realm.id, {
          functionDeclaration: "() => 1",
          arguments: [],
          awaitPromise: true,
          result: "value",
          userActivation: false
        }),
        { startImmediately: true }
      )
      yield* Deferred.await(sentValue)
      triggerRegain(valueHandlers, valueWorld.state, valueWorld.page, "v1")
      yield* valueWorld.state.buffer.flush
      assert.isTrue(valueWorld.realm.ended)
      assert.isUndefined(valueFiber.pollUnsafe(), "by-value call stays alive across regainWindow")
      yield* Deferred.fail(replyValue, nullRealmError("script.callFunction"))
      const valueError = yield* Fiber.join(valueFiber).pipe(Effect.flip)
      assert.strictEqual(valueAttempts, 1, "must not retry once realm ended")
      assert.strictEqual(valueError.reason._tag, "Gone")
      if (valueError.reason._tag === "Gone") {
        assert.deepStrictEqual(valueError.reason.target, { _tag: "Realm", id: valueWorld.realm.id })
        assert.strictEqual(valueError.reason.reason._tag, "RealmDestroyed")
      }
      assert.strictEqual(valueError.unsent, true)

      // (b) Initial handle call: regainWindow retires R1 -> R2 before waitFor flushes, then null realm lookup arrives
      let handleAttempts = 0
      const handleWorld = yield* withPage({
        "script.callFunction": Effect.suspend(() => {
          handleAttempts++
          triggerRegain(handleHandlers, handleWorld.state, handleWorld.page, "h1")
          return Effect.fail(nullRealmError("script.callFunction"))
        })
      })
      const handleHandlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const handleError = yield* Evaluation.evaluate(handleWorld.state, handleWorld.realm.id, {
        functionDeclaration: "() => ({ a: 1 })",
        arguments: [],
        awaitPromise: true,
        result: "handle",
        userActivation: false
      }).pipe(Effect.flip)
      assert.strictEqual(handleAttempts, 1)
      assert.strictEqual(handleError.reason._tag, "Gone")
      if (handleError.reason._tag === "Gone") {
        assert.deepStrictEqual(handleError.reason.target, { _tag: "Realm", id: handleWorld.realm.id })
        assert.strictEqual(handleError.reason.reason._tag, "RealmDestroyed")
      }
      assert.strictEqual(handleError.unsent, true)

      // (c) settle (!initial): regainWindow retires R1 -> R2 before waitFor flushes -> plain Gone (never unsent)
      let settleCalls = 0
      const settleWorld = yield* withPage({
        "script.callFunction": Effect.suspend(() => {
          settleCalls++
          if (settleCalls === 1) {
            return Effect.succeed({
              type: "success",
              realm: "R1",
              result: { type: "object", handle: "H1" }
            })
          }
          triggerRegain(settleHandlers, settleWorld.state, settleWorld.page, "s1")
          return Effect.fail(nullRealmError("script.callFunction"))
        }),
        "script.disown": {}
      })
      const settleHandlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
      const settleError = yield* Evaluation.evaluate(settleWorld.state, settleWorld.realm.id, {
        functionDeclaration: "() => ({ a: 1 })",
        arguments: [],
        awaitPromise: true,
        result: "value",
        userActivation: false
      }).pipe(Effect.flip)
      assert.strictEqual(settleCalls, 2)
      assert.strictEqual(settleError.reason._tag, "Gone")
      assert.isUndefined(settleError.unsent, "settle failure must never be marked unsent")

      // (d) PageClosed during in-flight by-value call (waitFor holds open for late reply) -> plain Gone(PageClosed)
      const sentClosed = yield* Deferred.make<void>()
      const replyClosed = yield* Deferred.make<unknown, Protocol.ProtocolError>()
      let closedAttempts = 0
      const closedWorld = yield* withPage({
        "script.callFunction": Effect.suspend(() => {
          closedAttempts++
          return Deferred.succeed(sentClosed, undefined).pipe(Effect.andThen(Deferred.await(replyClosed)))
        })
      })
      const closedHandlers = Contexts.register(Evaluation.register(Kit.handlers<State.Event>()))
      const closedFiber = yield* Effect.forkChild(
        Evaluation.evaluate(closedWorld.state, closedWorld.realm.id, {
          functionDeclaration: "() => 1",
          arguments: [],
          awaitPromise: true,
          result: "value",
          userActivation: false
        }),
        { startImmediately: true }
      )
      yield* Deferred.await(sentClosed)
      closedWorld.page.closing = new Target.PageClosed({ by: "command" })
      closedHandlers.apply("script.realmDestroyed", { realm: closedWorld.realm.bidi }, { state: closedWorld.state })
      yield* closedWorld.state.buffer.flush
      assert.isUndefined(closedFiber.pollUnsafe(), "by-value call waits for late answer after PageClosed")
      yield* Deferred.fail(replyClosed, nullRealmError("script.callFunction"))
      const closedError = yield* Fiber.join(closedFiber).pipe(Effect.flip)
      assert.strictEqual(closedAttempts, 1)
      assert.strictEqual(closedError.reason._tag, "Gone")
      if (closedError.reason._tag === "Gone") {
        assert.deepStrictEqual(closedError.reason.target, { _tag: "Realm", id: closedWorld.realm.id })
        assert.strictEqual(closedError.reason.reason._tag, "PageClosed")
      }
      assert.isUndefined(closedError.unsent)

      // (e) Initial by-value call after regainWindow when recovered R2's page is closing -> plain Gone(PageClosed)
      const sentClosingRegain = yield* Deferred.make<void>()
      const replyClosingRegain = yield* Deferred.make<unknown, Protocol.ProtocolError>()
      let closingRegainAttempts = 0
      const closingRegainWorld = yield* withPage({
        "script.callFunction": Effect.suspend(() => {
          closingRegainAttempts++
          return Deferred.succeed(sentClosingRegain, undefined).pipe(
            Effect.andThen(Deferred.await(replyClosingRegain))
          )
        })
      })
      const closingRegainHandlers = Contexts.register(
        Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
      )
      const closingRegainFiber = yield* Effect.forkChild(
        Evaluation.evaluate(closingRegainWorld.state, closingRegainWorld.realm.id, {
          functionDeclaration: "() => 1",
          arguments: [],
          awaitPromise: true,
          result: "value",
          userActivation: false
        }),
        { startImmediately: true }
      )
      yield* Deferred.await(sentClosingRegain)
      triggerRegain(closingRegainHandlers, closingRegainWorld.state, closingRegainWorld.page, "c1")
      yield* closingRegainWorld.state.buffer.flush
      closingRegainWorld.page.closing = new Target.PageClosed({ by: "command" })
      yield* Deferred.fail(replyClosingRegain, nullRealmError("script.callFunction"))
      const closingRegainError = yield* Fiber.join(closingRegainFiber).pipe(Effect.flip)
      assert.strictEqual(closingRegainAttempts, 1)
      assert.strictEqual(closingRegainError.reason._tag, "Gone")
      if (closingRegainError.reason._tag === "Gone") {
        assert.deepStrictEqual(closingRegainError.reason.target, { _tag: "Realm", id: closingRegainWorld.realm.id })
        assert.strictEqual(closingRegainError.reason.reason._tag, "PageClosed")
      }
      assert.isUndefined(closingRegainError.unsent)
    }))
})

describe("BiDi sandbox realms across cross-process and aborted navigations", () => {
  const setupDocumentB = Effect.fnUntraced(function*(replies: Readonly<Record<string, unknown>> = {}) {
    const world = yield* withPage({
      "script.evaluate": { type: "success", realm: "util-b", result: { type: "number", value: 0 } },
      ...replies
    })
    const { page, state } = world
    const handlers = Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
    const utilitySandbox = WorldNames.wire(state.worlds, "__strider_utility__")
    const createRealm = (realm: string, origin: string, sandbox?: string) =>
      handlers.apply("script.realmCreated", {
        realm,
        context: page.bidi,
        type: "window",
        origin,
        sandbox
      }, { state })
    const destroyRealm = (realm: string) => handlers.apply("script.realmDestroyed", { realm }, { state })
    const navB = { context: page.bidi, navigation: "nav-b", url: "https://origin-b.test/", timestamp: 1 }
    handlers.apply("browsingContext.navigationStarted", navB, { state })
    createRealm("main-b", "https://origin-b.test")
    handlers.apply("browsingContext.navigationCommitted", navB, { state })
    destroyRealm(world.realm.bidi)
    yield* state.buffer.flush
    return { ...world, handlers, utilitySandbox, createRealm, destroyRealm, docB: page.document! }
  })

  it.effect("resolves the browser's current sandbox while another origin's same-name sandbox is still alive", () =>
    Effect.gen(function*() {
      const { createRealm, docB, state, utilitySandbox } = yield* setupDocumentB()
      createRealm("late-sandbox", "https://origin-a.test", utilitySandbox)
      createRealm("util-b", "https://origin-b.test", utilitySandbox)
      assert.strictEqual(
        yield* Evaluation.realm(state, docB.id, { _tag: "Isolated", name: "__strider_utility__" }),
        state.realms.get("util-b")!.id
      )
    }))

  it.effect("keeps a history traversal's reservation when a sandbox from before the command is destroyed", () =>
    Effect.gen(function*() {
      const { createRealm, destroyRealm, page, state, utilitySandbox } = yield* setupDocumentB({
        "browsingContext.traverseHistory": {}
      })
      createRealm("late-sandbox", "https://origin-a.test", utilitySandbox)
      const traversal = yield* Navigation.traverse(state, page.id, -1)
      assert(Option.isSome(traversal))
      destroyRealm("late-sandbox")
      assert.strictEqual(page.restoring?.navigation, traversal.value)
    }))

  it.effect("recovers a same-window main realm after an unrelated pending sandbox is destroyed", () =>
    Effect.gen(function*() {
      const { createRealm, destroyRealm, docB, handlers, page, state, utilitySandbox } = yield* setupDocumentB()
      createRealm("late-sandbox", "https://origin-a.test", utilitySandbox)
      const download = { context: page.bidi, navigation: "download", url: docB.url + "file", timestamp: 2 }
      handlers.apply("browsingContext.navigationStarted", download, { state })
      handlers.apply("browsingContext.downloadWillBegin", {
        ...download,
        download: "file",
        suggestedFilename: "file.txt"
      }, { state })
      createRealm("same-window", "https://origin-b.test")
      destroyRealm("late-sandbox")
      yield* state.buffer.flush
      assert.strictEqual(yield* Evaluation.realm(state, docB.id, { _tag: "Main" }), state.realms.get("same-window")!.id)
    }))

  it.effect("does not carry the previous origin's live main into a commit awaiting its first realm", () =>
    Effect.gen(function*() {
      const { createRealm, handlers, page, state, utilitySandbox } = yield* setupDocumentB()
      createRealm("late-sandbox", "https://origin-a.test", utilitySandbox)
      const navC = { context: page.bidi, navigation: "nav-c", url: "https://origin-c.test/", timestamp: 2 }
      handlers.apply("browsingContext.navigationStarted", navC, { state })
      handlers.apply("browsingContext.navigationCommitted", navC, { state })
      createRealm("main-c", "https://origin-c.test")
      yield* state.buffer.flush
      assert.strictEqual(
        yield* Evaluation.realm(state, page.document!.id, { _tag: "Main" }),
        state.realms.get("main-c")!.id
      )
    }))

  for (const command of ["navigate", "traverse"] as const) {
    it.effect(`keeps a destination sandbox pending after interrupting an unanswered ${command}`, () =>
      Effect.gen(function*() {
        const sent = yield* Deferred.make<void>()
        const method = command === "navigate" ? "browsingContext.navigate" : "browsingContext.traverseHistory"
        const { document, page, state } = yield* withPage({
          [method]: Deferred.succeed(sent, undefined).pipe(Effect.andThen(Effect.never))
        })
        const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
        const sandbox = WorldNames.wire(state.worlds, "__strider_utility__")
        const create = (realm: string) =>
          handlers.apply(
            "script.realmCreated",
            { realm, context: page.bidi, type: "window", origin: "null", sandbox },
            {
              state
            }
          )
        create("old-sandbox")
        const waiting = command === "navigate"
          ? yield* Navigation.navigate(state, page.id, "about:blank", {
            referrer: Option.none(),
            referrerPolicy: Option.none()
          }).pipe(Effect.asVoid, Effect.forkChild)
          : yield* Navigation.traverse(state, page.id, -1).pipe(Effect.asVoid, Effect.forkChild)
        yield* Deferred.await(sent)
        create("destination-sandbox")
        handlers.apply("script.realmDestroyed", { realm: "old-sandbox" }, { state })
        const destination = state.realms.get("destination-sandbox")!
        assert.isTrue(destination.pending)
        yield* Fiber.interrupt(waiting)
        assert.isFalse(document.realms.has(destination), "interrupting the caller cannot establish which document won")
      }))
  }

  it.effect("keeps a destination sandbox pending when its predecessor ends after navigate is interrupted", () =>
    Effect.gen(function*() {
      const sent = yield* Deferred.make<void>()
      const { createRealm, destroyRealm, docB, page, state, utilitySandbox } = yield* setupDocumentB({
        "browsingContext.navigate": Deferred.succeed(sent, undefined).pipe(Effect.andThen(Effect.never))
      })
      createRealm("old-sandbox", "https://origin-b.test", utilitySandbox)
      const waiting = yield* Navigation.navigate(state, page.id, "https://origin-b.test/next", {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      }).pipe(Effect.forkChild)
      yield* Deferred.await(sent)
      createRealm("destination-sandbox", "https://origin-b.test", utilitySandbox)
      const destination = state.realms.get("destination-sandbox")!
      assert.isTrue(destination.pending)
      yield* Fiber.interrupt(waiting)
      assert.isTrue(destination.pending)
      destroyRealm("old-sandbox")
      assert.isFalse(docB.realms.has(destination), "realm destruction does not settle the unanswered navigate")
    }))

  it.effect("reclaims a sandbox after a reply-bound navigation stays in the document despite caller interruption", () =>
    Effect.gen(function*() {
      const draining = yield* Deferred.make<void>()
      const url = "about:blank#fragment"
      const navigation = "fragment"
      const { root } = session({ "browsingContext.navigate": { url, navigation } })
      const { document, facts, page, state } = yield* withPage({}, {}, {
        ...root,
        drainObserved: Deferred.succeed(draining, undefined).pipe(Effect.andThen(Effect.never))
      })
      const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
      const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
      const sandbox = WorldNames.wire(state.worlds, "__strider_utility__")
      const create = (realm: string) =>
        event("script.realmCreated", { context: page.bidi, realm, type: "window", origin: "null", sandbox })

      create("old-sandbox")
      const command = yield* Navigation.navigate(state, page.id, url, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      }).pipe(Effect.forkChild)
      yield* Deferred.await(draining)
      const binding = page.commandNavigations.get(navigation)!
      yield* Fiber.interrupt(command)
      create("replacement-sandbox")
      event("script.realmDestroyed", { realm: "old-sandbox" })
      const replacement = state.realms.get("replacement-sandbox")!
      assert.isTrue(replacement.pending)

      event("browsingContext.fragmentNavigated", { context: page.bidi, navigation, url, timestamp: 2 })
      yield* state.buffer.flush
      assert.isTrue(
        facts.some((fact) =>
          fact._tag === "NavigationEnded" && fact.navigation === binding.id && fact.outcome._tag === "SameDocument"
        )
      )
      assert.isTrue(document.realms.has(replacement), "the bound navigation ended on the current document")
    }))

  it.effect(
    "preserves prior navigation ambiguity when a later reply-bound fragment navigation is interrupted and resolves",
    () =>
      Effect.gen(function*() {
        const unansweredSent = yield* Deferred.make<void>()
        const draining = yield* Deferred.make<void>()
        const fragmentUrl = "https://origin-b.test/#fragment"
        const fragmentNav = "fragment"
        let navigateCalls = 0
        const { root } = session({
          "browsingContext.navigate": Effect.suspend(() => {
            navigateCalls += 1
            return navigateCalls === 1
              ? Deferred.succeed(unansweredSent, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.succeed({ url: fragmentUrl, navigation: fragmentNav })
          })
        })
        const { facts, page, realm, state } = yield* withPage({}, {}, {
          ...root,
          drainObserved: Deferred.succeed(draining, undefined).pipe(Effect.andThen(Effect.never))
        })
        const handlers = Evaluation.register(Navigation.register(Kit.handlers<State.Event>()))
        const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
        const sandbox = WorldNames.wire(state.worlds, "__strider_utility__")
        const create = (id: string, origin: string, world?: string) =>
          event("script.realmCreated", { context: page.bidi, realm: id, type: "window", origin, sandbox: world })
        const destroy = (id: string) => event("script.realmDestroyed", { realm: id })

        const navB = { context: page.bidi, navigation: "nav-b", url: "https://origin-b.test/", timestamp: 1 }
        event("browsingContext.navigationStarted", navB)
        create("main-b", "https://origin-b.test")
        event("browsingContext.navigationCommitted", navB)
        destroy(realm.bidi)
        yield* state.buffer.flush
        const docB = page.document!

        create("old-sandbox", "https://origin-b.test", sandbox)
        const first = yield* Navigation.navigate(state, page.id, "https://origin-b.test/next", {
          referrer: Option.none(),
          referrerPolicy: Option.none()
        }).pipe(Effect.forkChild)
        yield* Deferred.await(unansweredSent)
        create("destination-sandbox", "https://origin-b.test", sandbox)
        const destination = state.realms.get("destination-sandbox")!
        assert.isTrue(destination.pending)
        yield* Fiber.interrupt(first)
        assert.isTrue(page.navigationAmbiguous)

        const second = yield* Navigation.navigate(state, page.id, fragmentUrl, {
          referrer: Option.none(),
          referrerPolicy: Option.none()
        }).pipe(Effect.forkChild)
        yield* Deferred.await(draining)
        const binding = page.commandNavigations.get(fragmentNav)!
        yield* Fiber.interrupt(second)
        assert.isTrue(page.navigationAmbiguous)

        destroy("old-sandbox")
        assert.isTrue(destination.pending)
        assert.isFalse(docB.realms.has(destination))

        event("browsingContext.fragmentNavigated", {
          context: page.bidi,
          navigation: fragmentNav,
          url: fragmentUrl,
          timestamp: 2
        })
        yield* state.buffer.flush
        assert.isTrue(
          facts.some((fact) =>
            fact._tag === "NavigationEnded" && fact.navigation === binding.id && fact.outcome._tag === "SameDocument"
          )
        )
        assert.isTrue(page.navigationAmbiguous)
        assert.isEmpty(page.commandNavigations)
        assert.isTrue(destination.pending)
        assert.isFalse(docB.realms.has(destination), "prior ambiguity must stay active until an observed commit")

        const navNext = { context: page.bidi, navigation: "nav-next", url: "https://origin-b.test/next", timestamp: 3 }
        event("browsingContext.navigationStarted", navNext)
        create("main-next", "https://origin-b.test")
        event("browsingContext.navigationCommitted", navNext)
        yield* state.buffer.flush
        const docNext = page.document!
        assert.isFalse(page.navigationAmbiguous)
        assert.isTrue(docNext.realms.has(destination))
        assert.isEmpty(page.pendingRealms)
      })
  )

  it.effect("clears navigation ambiguity on a subsequent commit and resumes normal sandbox reclamation", () =>
    Effect.gen(function*() {
      const sent = yield* Deferred.make<void>()
      const { createRealm, destroyRealm, docB, handlers, page, state, utilitySandbox } = yield* setupDocumentB({
        "browsingContext.navigate": Deferred.succeed(sent, undefined).pipe(Effect.andThen(Effect.never))
      })
      createRealm("old-sandbox", "https://origin-b.test", utilitySandbox)
      const waiting = yield* Navigation.navigate(state, page.id, "https://origin-b.test/next", {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      }).pipe(Effect.forkChild)
      yield* Deferred.await(sent)
      createRealm("destination-sandbox", "https://origin-b.test", utilitySandbox)
      const destination = state.realms.get("destination-sandbox")!
      yield* Fiber.interrupt(waiting)
      assert.isTrue(page.navigationAmbiguous)
      destroyRealm("old-sandbox")
      assert.isFalse(docB.realms.has(destination))

      const navNext = { context: page.bidi, navigation: "nav-next", url: "https://origin-b.test/next", timestamp: 2 }
      handlers.apply("browsingContext.navigationStarted", navNext, { state })
      createRealm("main-next", "https://origin-b.test")
      handlers.apply("browsingContext.navigationCommitted", navNext, { state })
      yield* state.buffer.flush
      const docNext = page.document!
      assert.isFalse(page.navigationAmbiguous)
      assert.strictEqual(docNext.url, "https://origin-b.test/next")
      assert.isTrue(docNext.realms.has(destination))
      assert.strictEqual(
        yield* Evaluation.realm(state, docNext.id, { _tag: "Isolated", name: "__strider_utility__" }),
        destination.id
      )
      assert.isEmpty(page.pendingRealms)

      // After the commit clears `navigationAmbiguous`, normal sandbox reclamation resumes on the new document
      createRealm("util-replacement", "https://origin-b.test", utilitySandbox)
      assert.deepStrictEqual(page.pendingRealms.map((realm) => realm.bidi), ["util-replacement"])
      destroyRealm("destination-sandbox")
      yield* state.buffer.flush
      const replacement = state.realms.get("util-replacement")!
      assert.strictEqual(
        yield* Evaluation.realm(state, docNext.id, { _tag: "Isolated", name: "__strider_utility__" }),
        replacement.id
      )
      assert.isEmpty(page.pendingRealms)
    }))

  it.effect("delivers a cached console message once when a waiting sandbox rejoins the same document", () =>
    Effect.gen(function*() {
      const { createRealm, destroyRealm, facts, handlers, page, state, utilitySandbox } = yield* setupDocumentB()
      const log = (realm: string) =>
        handlers.apply("log.entryAdded", {
          type: "console",
          level: "info",
          method: "log",
          args: [{ type: "string", value: "ready" }],
          text: "ready",
          timestamp: 3,
          source: { realm, context: page.bidi }
        }, { state })
      createRealm("util-old", "https://origin-b.test", utilitySandbox)
      log("util-old")
      createRealm("util-b", "https://origin-b.test", utilitySandbox)
      log("util-b")
      destroyRealm("util-old")
      yield* state.buffer.flush
      assert.lengthOf(facts.filter((fact) => fact._tag === "ConsoleMessage"), 1)
    }))

  it.effect("does not attach a late cross-origin sandbox to the committed document or strand its utility sandbox", () =>
    Effect.gen(function*() {
      const { createRealm, destroyRealm, docB, page, state, utilitySandbox } = yield* setupDocumentB()
      createRealm("util-old", "https://origin-a.test", utilitySandbox)
      const utilOldAttached = [...docB.realms].some((realm) => realm.bidi === "util-old")
      createRealm("util-b", "https://origin-b.test", utilitySandbox)
      destroyRealm("util-old")
      yield* state.buffer.flush
      const utilB = state.realms.get("util-b")!
      assert.strictEqual(
        yield* Evaluation.realm(state, docB.id, { _tag: "Isolated", name: "__strider_utility__" }),
        utilB.id
      )
      assert.isEmpty(page.pendingRealms)
      assert.isFalse(utilOldAttached)
    }))

  it.effect("reclaims a current-document utility sandbox after a late cross-origin main realm is destroyed", () =>
    Effect.gen(function*() {
      const { createRealm, destroyRealm, docB, page, state, utilitySandbox } = yield* setupDocumentB()
      createRealm("main-old", "https://origin-a.test")
      createRealm("util-b", "https://origin-b.test", utilitySandbox)
      destroyRealm("main-old")
      yield* state.buffer.flush
      const utilB = state.realms.get("util-b")!
      assert.strictEqual(
        yield* Evaluation.realm(state, docB.id, { _tag: "Isolated", name: "__strider_utility__" }),
        utilB.id
      )
      assert.isEmpty(page.pendingRealms)
    }))

  it.effect("reclaims a current-document utility sandbox after a same-origin prospective navigation aborts", () =>
    Effect.gen(function*() {
      const { createRealm, destroyRealm, docB, handlers, page, state, utilitySandbox } = yield* setupDocumentB()
      const aborted = { context: page.bidi, navigation: "nav-abort", url: "https://origin-b.test/next", timestamp: 2 }
      handlers.apply("browsingContext.navigationStarted", aborted, { state })
      createRealm("main-next", "https://origin-b.test")
      createRealm("util-b", "https://origin-b.test", utilitySandbox)
      destroyRealm("main-next")
      handlers.apply("browsingContext.navigationAborted", aborted, { state })
      yield* state.buffer.flush
      const utilB = state.realms.get("util-b")!
      assert.strictEqual(
        yield* Evaluation.realm(state, docB.id, { _tag: "Isolated", name: "__strider_utility__" }),
        utilB.id
      )
      assert.isEmpty(page.pendingRealms)
    }))

  it.effect("reclaims a waiting same-origin utility sandbox after a same-origin duplicate in the document is destroyed", () =>
    Effect.gen(function*() {
      const { createRealm, destroyRealm, docB, page, state, utilitySandbox } = yield* setupDocumentB()
      createRealm("util-old", "https://origin-b.test", utilitySandbox)
      assert.isTrue([...docB.realms].some((realm) => realm.bidi === "util-old"))
      createRealm("util-b", "https://origin-b.test", utilitySandbox)
      assert.strictEqual(page.pendingRealms.length, 1)
      assert.strictEqual(page.pendingRealms[0]?.bidi, "util-b")
      destroyRealm("util-old")
      yield* state.buffer.flush
      const utilB = state.realms.get("util-b")!
      assert.strictEqual(
        yield* Evaluation.realm(state, docB.id, { _tag: "Isolated", name: "__strider_utility__" }),
        utilB.id
      )
      assert.isEmpty(page.pendingRealms)
    }))

  it.effect("does not attach a stale mismatched-origin pending sandbox to a subsequent commit of a third origin", () =>
    Effect.gen(function*() {
      const { createRealm, destroyRealm, handlers, page, state, utilitySandbox } = yield* setupDocumentB()
      createRealm("util-old", "https://origin-a.test", utilitySandbox)
      assert.deepStrictEqual(page.pendingRealms.map((realm) => realm.bidi), ["util-old"])
      const navC = { context: page.bidi, navigation: "nav-c", url: "https://origin-c.test/", timestamp: 2 }
      handlers.apply("browsingContext.navigationStarted", navC, { state })
      createRealm("main-c", "https://origin-c.test")
      handlers.apply("browsingContext.navigationCommitted", navC, { state })
      yield* state.buffer.flush
      const docC = page.document!
      assert.strictEqual(docC.url, "https://origin-c.test/")
      assert.isTrue([...docC.realms].some((realm) => realm.bidi === "main-c"))
      assert.isFalse([...docC.realms].some((realm) => realm.bidi === "util-old"))
      assert.deepStrictEqual(page.pendingRealms.map((realm) => realm.bidi), ["util-old"])
      destroyRealm("util-old")
      yield* state.buffer.flush
      assert.isEmpty(page.pendingRealms)
    }))

  it.effect("evaluates synchronous by-value node results in one callFunction with no settle or disown", () =>
    Effect.gen(function*() {
      const nodeReply = {
        type: "success",
        realm: "R1",
        result: { type: "node", sharedId: "shared-node-1", value: { nodeType: 1, localName: "iframe" } }
      }
      const arrayReply = {
        type: "success",
        realm: "R1",
        result: {
          type: "array",
          value: [
            { type: "node", sharedId: "shared-node-2", value: { nodeType: 1, localName: "iframe" } },
            { type: "string", value: "frame-id-1" },
            { type: "string", value: "visible" }
          ]
        }
      }
      const replies = [nodeReply, arrayReply]
      const commands: Array<{ readonly method: string; readonly params: unknown }> = []
      const root = {
        key: undefined,
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          Effect.sync(() => {
            commands.push(command)
            return replies.shift() ?? {}
          }),
        drainObserved: Effect.void
      } as unknown as ProtocolClient.Session
      const { document, realm, state } = yield* withPage({}, {}, root)

      const first = yield* Evaluation.evaluate(state, realm.id, {
        functionDeclaration: "() => document.querySelector('iframe')",
        arguments: [],
        awaitPromise: false,
        result: "value",
        userActivation: false
      })
      assert(first._tag === "Value" && first.value.type === "node")
      assert.deepStrictEqual(first.value.node, { document: document.id, binding: "shared-node-1" })

      const second = yield* Evaluation.evaluate(state, realm.id, {
        functionDeclaration: "() => [document.querySelector('iframe'), 'frame-id-1', 'visible']",
        arguments: [],
        awaitPromise: false,
        result: "value",
        userActivation: false
      })
      assert(second._tag === "Value" && second.value.type === "array" && second.value.value !== undefined)
      assert.strictEqual(second.value.value.length, 3)
      const [secondNode, secondId, secondShown] = second.value.value
      assert(secondNode?.type === "node")
      assert.deepStrictEqual(secondNode.node, { document: document.id, binding: "shared-node-2" })
      assert.strictEqual(secondId?.type, "string")
      assert.strictEqual(secondShown?.type, "string")

      yield* state.buffer.flush
      assert.deepStrictEqual(commands.map((c) => c.method), ["script.callFunction", "script.callFunction"])
      for (const command of commands) {
        const params = command.params as {
          readonly awaitPromise: boolean
          readonly resultOwnership: string
          readonly serializationOptions: { readonly maxObjectDepth: number; readonly maxDomDepth: number }
        }
        assert.strictEqual(params.awaitPromise, false)
        assert.strictEqual(params.resultOwnership, "none")
        assert.deepStrictEqual(params.serializationOptions, { maxObjectDepth: 64, maxDomDepth: 0 })
      }
    }))
})

describe("BidiAdapter element commands on a closing page", () => {
  // Firefox 158.0 answers a command whose context closed with `no such frame`
  const commands = {
    contentFrame: { method: "script.callFunction", run: BidiInput.contentFrame },
    setInputFiles: {
      method: "input.setFiles",
      run: (state: State.State, node: Adapter.NodeBinding) => BidiInput.setInputFiles(state, node, [])
    },
    geometry: {
      method: "script.callFunction",
      run: (state: State.State, node: Adapter.NodeBinding) => Geometry.read(state, node, "frame")
    }
  }

  // The command's context goes under it: `arrange` says what else is known of the page by then
  const goneUnder = Effect.fnUntraced(function*(
    of: "page" | "frame",
    name: keyof typeof commands,
    arrange: (page: State.NavigableEntry) => void
  ) {
    const command = commands[name]
    let close = () => {}
    const world = yield* withPage({}, {
      [command.method]: () => {
        close()
        return new Protocol.ProtocolError({
          reason: new Protocol.Rejected({
            method: command.method,
            reason: "NoSuchFrame",
            code: "no such frame",
            description: "Browsing Context with id C1 not found"
          })
        })
      }
    })
    const { page, state } = world
    const navigable = of === "page" ? page : Tree.addNavigable(state, {
      context: "C2" as BrowsingContext.BrowsingContext,
      parent: "C1",
      userContext: "default",
      originalOpener: null,
      url: "about:blank"
    }, false)!
    yield* state.buffer.flush
    const document = navigable.document!
    const utility: State.RealmEntry = {
      ...world.realm,
      id: state.ids.realm(),
      bidi: "R2" as State.RealmEntry["bidi"],
      navigable,
      aliases: new Set(),
      aliasIds: new Set(),
      world: { _tag: "Isolated", name: "__strider_utility__" }
    }
    state.realms.set(utility.bidi, utility)
    state.realmsById.set(utility.id, utility)
    Tree.addWindowRealm(state, utility, document)
    close = () => arrange(page)
    const node = { document: document.id, binding: "node" } as Adapter.NodeBinding
    const run = command.run(state, node) as Effect.Effect<unknown, Adapter.AdapterError>
    const error = yield* Effect.flip(run)
    return { error, document: document.id }
  })

  for (const name of ["contentFrame", "setInputFiles", "geometry"] as const) {
    it.effect(`${name} fails as Gone with the page's reason when the page closes under it`, () =>
      Effect.gen(function*() {
        const { error } = yield* goneUnder("page", name, (page) => {
          page.closing = new Target.PageClosed({ by: "command" })
        })
        assert(error.reason._tag === "Gone", `${error.reason._tag}: ${JSON.stringify(error.reason)}`)
        assert.deepStrictEqual(error.reason.reason, new Target.PageClosed({ by: "command" }))
      }).pipe(Effect.scoped))
  }

  // A `beforeunload` prompt can still keep the page open, so a frame lost meanwhile says nothing of it
  it.effect("contentFrame fails as a replaced document when a child context goes on a page only asked to close", () =>
    Effect.gen(function*() {
      const { error, document } = yield* goneUnder("frame", "contentFrame", (page) => {
        page.closeRequested = new Target.PageClosed({ by: "command" })
      })
      assert(error.reason._tag === "Gone", `${error.reason._tag}: ${JSON.stringify(error.reason)}`)
      assert.deepStrictEqual(error.reason.target, { _tag: "Document", id: document })
      assert.deepStrictEqual(error.reason.reason, new Target.DocumentReplaced({}))
    }).pipe(Effect.scoped))
})

describe("BidiAdapter refusals overlapping a close that fails", () => {
  const refusal = new Protocol.Rejected({
    method: "browsingContext.activate",
    reason: "Unrecognized",
    code: "unknown error",
    description: "refused"
  })

  for (const removal of ["close", "context removal"] as const) {
    it.effect(`activatePage keeps its refusal when the overlapping ${removal} fails`, () =>
      Effect.gen(function*() {
        const activating = yield* Deferred.make<void>()
        const closing = yield* Deferred.make<void>()
        const refused = yield* Deferred.make<void>()
        const closeReply = yield* Deferred.make<never, Protocol.ProtocolError>()
        const method = removal === "close" ? "browsingContext.close" : "browser.removeUserContext"
        const { root } = session({})
        const wire = {
          ...root,
          send: (command: Protocol.Command<string, unknown, unknown>) => {
            if (command.method === "browsingContext.activate") {
              return Deferred.succeed(activating, undefined).pipe(
                Effect.andThen(Deferred.await(closing)),
                Effect.andThen(Effect.fail(new Protocol.ProtocolError({ reason: refusal }))),
                Effect.tapError(() => Deferred.succeed(refused, undefined))
              )
            }
            if (command.method === method) {
              return Deferred.succeed(closing, undefined).pipe(Effect.andThen(Deferred.await(closeReply)))
            }
            return root.send(command)
          }
        } as unknown as ProtocolClient.Session
        const { page, state } = yield* withPage({}, {}, wire)
        // No spare tab: what the close sends is beside this case
        Windows.of(state).ending = true
        const activation = yield* Contexts.activatePage(state, page.id).pipe(Effect.flip, Effect.forkChild)
        yield* Deferred.await(activating)
        if (removal === "context removal") Object.assign(page.context, { bidi: "user" })
        const close = yield* (removal === "close"
          ? Contexts.closePage(state, page.id, { runBeforeUnload: false })
          : Contexts.removeUserContext(state, page.context.id)).pipe(Effect.flip, Effect.forkChild)
        yield* Deferred.await(refused)
        yield* Deferred.fail(
          closeReply,
          new Protocol.ProtocolError({ reason: new Protocol.NoReply({ method, timeout: Duration.seconds(5) }) })
        )
        yield* Fiber.join(close)
        const error = yield* Fiber.join(activation)
        assert(error.reason._tag === "Protocol", JSON.stringify(error.reason))
        assert.deepStrictEqual(error.reason.error.reason, refusal)
      }).pipe(Effect.scoped))
  }

  it.effect("activatePage keeps its refusal when a page close starts during context removal and both fail", () =>
    Effect.gen(function*() {
      const removing = yield* Deferred.make<void>()
      const closing = yield* Deferred.make<void>()
      const refused = yield* Deferred.make<void>()
      const removalReply = yield* Deferred.make<never, Protocol.ProtocolError>()
      const closeReply = yield* Deferred.make<never, Protocol.ProtocolError>()
      const { root } = session({})
      const wire = {
        ...root,
        send: (command: Protocol.Command<string, unknown, unknown>) => {
          switch (command.method) {
            case "browsingContext.activate":
              return Deferred.await(removing).pipe(
                Effect.andThen(Effect.fail(new Protocol.ProtocolError({ reason: refusal }))),
                Effect.tapError(() => Deferred.succeed(refused, undefined))
              )
            case "browser.removeUserContext":
              return Deferred.succeed(removing, undefined).pipe(Effect.andThen(Deferred.await(removalReply)))
            case "browsingContext.close":
              return Deferred.succeed(closing, undefined).pipe(Effect.andThen(Deferred.await(closeReply)))
            default:
              return root.send(command)
          }
        }
      } as unknown as ProtocolClient.Session
      const { page, state } = yield* withPage({}, {}, wire)
      Windows.of(state).ending = true
      Object.assign(page.context, { bidi: "user" })
      const activation = yield* Contexts.activatePage(state, page.id).pipe(Effect.flip, Effect.forkChild)
      const removal = yield* Contexts.removeUserContext(state, page.context.id).pipe(Effect.flip, Effect.forkChild)
      yield* Deferred.await(refused)
      const close = yield* Contexts.closePage(state, page.id, { runBeforeUnload: false }).pipe(
        Effect.flip,
        Effect.forkChild
      )
      yield* Deferred.await(closing)
      const noReply = (method: string) =>
        new Protocol.ProtocolError({ reason: new Protocol.NoReply({ method, timeout: Duration.seconds(5) }) })
      yield* Deferred.fail(removalReply, noReply("browser.removeUserContext"))
      yield* Fiber.join(removal)
      yield* Deferred.fail(closeReply, noReply("browsingContext.close"))
      yield* Fiber.join(close)
      assert.isFalse(page.context.removing)
      assert.isUndefined(page.closing)
      assert.strictEqual(yield* State.navigableById(state, page.id), page)
      const error = yield* Fiber.join(activation)
      assert(error.reason._tag === "Protocol", JSON.stringify(error.reason))
      assert.deepStrictEqual(error.reason.error.reason, refusal)
    }).pipe(Effect.scoped))
})

// ── A paused request's collected body is given up only where Firefox kept one ─────────────────────────────

/** A page with an intercept declared at each of `intercepts`' scopes and phases, and its network events. */
const paused = Effect.fnUntraced(function*(
  replies: Readonly<Record<string, unknown>> = {}
) {
  let collectors = 0
  let intercepts = 0
  const fixture = yield* withPage({
    "network.addDataCollector": Effect.sync(() => ({ collector: `collector-${++collectors}` })),
    "network.addIntercept": Effect.sync(() => ({ intercept: `intercept-${++intercepts}` })),
    "script.evaluate": { type: "success", realm: "R2", result: { type: "string", value: "loading" } },
    ...replies
  })
  const { state, commands } = fixture
  const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
  const intercept = (scope: Adapter.DeclarationScope, ...phases: Array<"request" | "response" | "auth">) =>
    Declare.declare(state, scope, { _tag: "Intercept", patterns: [], phases })
  const event = (
    method: "network.beforeRequestSent" | "network.responseStarted" | "network.authRequired",
    bodySize: number | null,
    options: {
      readonly blockedBy?: ReadonlyArray<string>
      readonly context?: string
      readonly userContext?: string
      readonly id?: string
      readonly redirectCount?: number
      readonly status?: number
      readonly method?: string
    } = {}
  ) =>
    handlers.apply(method, {
      context: options.context ?? "C1",
      userContext: options.userContext ?? "default",
      navigation: null,
      timestamp: 1,
      redirectCount: options.redirectCount ?? 0,
      isBlocked: options.blockedBy !== undefined,
      intercepts: options.blockedBy,
      request: {
        request: options.id ?? "request",
        url: "http://site.test/send",
        method: options.method ?? (bodySize === 0 ? "GET" : "POST"),
        headers: [],
        destination: "",
        bodySize
      },
      response: {
        url: "http://site.test/send",
        protocol: "http/1.1",
        status: options.status ?? 200,
        statusText: "OK",
        fromCache: false,
        headers: options.status === 401
          ? [{ name: "www-authenticate", value: { type: "string", value: "Basic realm=\"strider\"" } }]
          : [],
        mimeType: "text/plain",
        bytesReceived: 0,
        headersSize: null,
        bodySize: null,
        content: { size: 0 }
      }
    }, { state })
  /** Answers the one request paused now. */
  const answer = Effect.fnUntraced(function*(decision?: Adapter.Decision) {
    yield* state.buffer.flush
    assert.strictEqual(state.obligations.size, 1, "one request is paused")
    const [obligation] = state.obligations.keys()
    yield* Obligations.resolve(state, obligation!, decision ?? { _tag: "Continue", overrides: Option.none() })
    yield* state.buffer.flush
  })
  const givenUp = () =>
    commands.filter((command) => command.method === "network.disownData").map((command) =>
      (command.params as { collector: string }).collector
    )
  return { ...fixture, intercept, event, answer, givenUp }
})

describe("BidiAdapter request bodies", () => {
  it.effect("gives up nothing for a request without a body", () =>
    Effect.gen(function*() {
      const { answer, event, givenUp, intercept } = yield* paused()
      yield* intercept({ _tag: "Browser" }, "request")
      event("network.beforeRequestSent", 0, { blockedBy: ["intercept-1"] })
      yield* answer()
      assert.deepStrictEqual(givenUp(), [])
    }))

  it.effect("gives a body up once, to the collectors that cover its request", () =>
    Effect.gen(function*() {
      const { answer, event, givenUp, intercept, page, state } = yield* paused()
      const other = Tree.addNavigable(state, {
        context: "C2" as BrowsingContext.BrowsingContext,
        userContext: "second",
        originalOpener: null,
        url: "about:blank"
      }, false)!
      yield* intercept({ _tag: "Page", page: page.id }, "request") // collector-1
      yield* intercept({ _tag: "UserContext", context: page.context.id }, "request") // collector-2
      yield* intercept({ _tag: "Browser" }, "request") // collector-3
      yield* intercept({ _tag: "UserContext", context: other.context.id }, "request") // collector-4
      yield* intercept({ _tag: "Page", page: other.id }, "request") // collector-5
      event("network.beforeRequestSent", 3, { blockedBy: ["intercept-1"] })
      yield* answer()
      assert.deepStrictEqual(givenUp(), ["collector-1", "collector-2", "collector-3"])
    }))

  it.effect("gives up a body whose size Firefox doesn't say", () =>
    Effect.gen(function*() {
      const { answer, event, givenUp, intercept } = yield* paused()
      yield* intercept({ _tag: "Browser" }, "request")
      event("network.beforeRequestSent", null, { blockedBy: ["intercept-1"] })
      yield* answer()
      assert.deepStrictEqual(givenUp(), ["collector-1"])
    }))

  it.effect("gives a body up once for a request paused at both phases", () =>
    Effect.gen(function*() {
      const { answer, event, givenUp, intercept } = yield* paused()
      yield* intercept({ _tag: "Browser" }, "request", "response")
      event("network.beforeRequestSent", 3, { blockedBy: ["intercept-1"] })
      yield* answer()
      event("network.responseStarted", 3, { blockedBy: ["intercept-1"] })
      yield* answer()
      assert.deepStrictEqual(givenUp(), ["collector-1"])
    }))

  it.effect("gives up the body of a request first paused at its response", () =>
    Effect.gen(function*() {
      const { answer, event, givenUp, intercept } = yield* paused()
      yield* intercept({ _tag: "Browser" }, "request")
      yield* intercept({ _tag: "Browser" }, "response")
      // The request-phase route's intercept doesn't pause this one, though its collector keeps the body
      event("network.beforeRequestSent", 3)
      event("network.responseStarted", 3, { blockedBy: ["intercept-2"] })
      yield* answer()
      assert.deepStrictEqual(givenUp(), ["collector-1"])
    }))

  it.effect("gives up nothing more for a redirect's hop without a body", () =>
    Effect.gen(function*() {
      const { answer, event, givenUp, intercept } = yield* paused()
      yield* intercept({ _tag: "Browser" }, "request")
      event("network.beforeRequestSent", 3, { blockedBy: ["intercept-1"] })
      yield* answer()
      event("network.beforeRequestSent", 0, { blockedBy: ["intercept-1"], redirectCount: 1 })
      yield* answer()
      assert.deepStrictEqual(givenUp(), ["collector-1"])
    }))

  it.effect("gives a body up again when a redirect sends it again", () =>
    Effect.gen(function*() {
      const { answer, event, givenUp, intercept } = yield* paused()
      yield* intercept({ _tag: "Browser" }, "request")
      event("network.beforeRequestSent", 3, { blockedBy: ["intercept-1"] })
      yield* answer()
      event("network.beforeRequestSent", 3, { blockedBy: ["intercept-1"], redirectCount: 1 })
      yield* answer()
      assert.deepStrictEqual(givenUp(), ["collector-1", "collector-1"])
    }))

  it.effect("gives a body up again when a retry with credentials arrives before the answer's reply", () =>
    Effect.gen(function*() {
      let retry = () => {}
      const { answer, event, givenUp, intercept } = yield* paused({
        "network.continueWithAuth": Effect.sync(() => retry())
      })
      yield* intercept({ _tag: "Browser" }, "request", "auth")
      event("network.beforeRequestSent", 3, { blockedBy: ["intercept-1"] })
      yield* answer()
      event("network.authRequired", 3, { blockedBy: ["intercept-1"], status: 401 })
      retry = () => event("network.beforeRequestSent", 3, { blockedBy: ["intercept-1"] })
      yield* answer({ _tag: "ProvideCredentials", username: "strider", password: "secret" })
      assert.deepStrictEqual(givenUp(), ["collector-1"])
      yield* answer()
      assert.deepStrictEqual(givenUp(), ["collector-1", "collector-1"])
    }))

  it.effect("reads the body added to a GET when Firefox pauses its retry with credentials", () =>
    Effect.gen(function*() {
      const { answer, event, intercept, state } = yield* paused({
        "network.getData": { bytes: { type: "string", value: "abc" } }
      })
      // A HAR's collector keeps the retry's body even if the auth answer gives it up for the route.
      yield* Declare.declare(state, { _tag: "Browser" }, {
        _tag: "BodyCollection",
        bodies: ["request"],
        maxBytes: 1024
      })
      yield* intercept({ _tag: "Browser" }, "request", "auth")
      const blockedBy = ["intercept-1"]
      const body = new TextEncoder().encode("abc")
      event("network.beforeRequestSent", 0, { blockedBy })
      yield* answer({ _tag: "Continue", overrides: Option.some({ body }) })
      event("network.responseStarted", 3, { method: "GET", status: 401 })
      event("network.authRequired", 3, { method: "GET", status: 401, blockedBy })
      yield* answer({ _tag: "ProvideCredentials", username: "strider", password: "secret" })
      // Firefox sends the same request id and redirect count again, this time with the three bytes.
      event("network.beforeRequestSent", 3, { method: "GET", blockedBy })
      yield* state.buffer.flush
      const [obligation] = state.obligations.keys()
      assert.deepStrictEqual(yield* Obligations.pausedRequestBody(state, obligation!), Option.some(body))
    }))

  it.effect("keeps a body to give up when its answer is refused", () =>
    Effect.gen(function*() {
      let refusals = 1
      const rejected = new Protocol.ProtocolError({
        reason: new Protocol.Rejected({
          method: "network.continueRequest",
          reason: "InvalidArgument",
          code: "invalid argument",
          description: "refused"
        })
      })
      const { answer, event, givenUp, intercept } = yield* paused({
        "network.continueRequest": Effect.suspend(() => refusals-- > 0 ? Effect.fail(rejected) : Effect.succeed({}))
      })
      yield* intercept({ _tag: "Browser" }, "request")
      event("network.beforeRequestSent", 3, { blockedBy: ["intercept-1"] })
      yield* Effect.flip(answer())
      assert.deepStrictEqual(givenUp(), [])
      yield* answer()
      assert.deepStrictEqual(givenUp(), ["collector-1"])
    }))

  it.effect("reads no body from Firefox for a paused request without one", () =>
    Effect.gen(function*() {
      // A redirect's hop without a body would get the first hop's
      const { commands, event, intercept, state } = yield* paused({
        "network.getData": { bytes: { type: "string", value: "abc" } }
      })
      yield* intercept({ _tag: "Browser" }, "request")
      event("network.beforeRequestSent", 3)
      event("network.beforeRequestSent", 0, { blockedBy: ["intercept-1"], redirectCount: 1 })
      yield* state.buffer.flush
      const [obligation] = state.obligations.keys()
      assert.deepStrictEqual(yield* Obligations.pausedRequestBody(state, obligation!), Option.none())
      assert.isFalse(commands.some((command) => command.method === "network.getData"))
    }))
})

it.live("waits for a new tab's scripts switch past the command timeout, until newPage's deadline", () =>
  Effect.gen(function*() {
    const browser = yield* makeBrowser
    // Answers the switch's read 80 ms late
    yield* browser.next.pipe(
      Effect.flatMap((sent) =>
        BrowserClock.live.sleep(80).pipe(
          Effect.andThen(browser.receive({
            type: "success",
            id: sent.id,
            result: { type: "success", realm: "chrome", result: { type: "boolean", value: true } }
          })),
          Effect.forkScoped
        )
      ),
      Effect.forever,
      Effect.forkScoped
    )
    const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire)
    let state!: State.State
    const root = {
      ...client.root,
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        command.method !== "browsingContext.create" ? client.root.send(command) : Effect.sync(() => {
          Tree.addNavigable(state, {
            context: "new" as BrowsingContext.BrowsingContext,
            userContext: "default",
            originalOpener: null,
            url: "about:blank"
          }, false)
          return { context: "new" }
        })
    } as unknown as ProtocolClient.Session
    const world = yield* withPage({}, {}, root)
    state = world.state
    state.systemAccess = { _tag: "Present", chrome: "chrome" as BrowsingContext.BrowsingContext }
    state.registry.add(
      { _tag: "UserContext", context: state.defaultContext },
      { _tag: "Override", override: { _tag: "JavaScriptEnabled", enabled: false } },
      state.ids.registration()
    )
    const exit = yield* BoundedAdapter.make(
      {
        createPage: (id: Parameters<typeof Contexts.createPage>[1]) => Contexts.createPage(state, id),
        closePage: () => Effect.void
      } as unknown as Adapter.AdapterConnection
    ).createPage(state.defaultContext).pipe(
      Operation.named("UserContext.newPage"),
      Deadline.within("5 seconds"),
      Effect.exit
    )
    assert(Exit.isSuccess(exit), inspect(exit, { depth: 8 }))
  }).pipe(Protocol.withCommandTimeout("20 millis"), Effect.scoped))

describe("a route's answer to a request Firefox no longer holds", () => {
  const refusal = (code: string) => () =>
    new Protocol.ProtocolError({
      reason: new Protocol.Rejected({
        method: "network",
        reason: "Unrecognized",
        code,
        description: "Blocked request with id request not found"
      })
    })

  const answers: ReadonlyArray<{
    readonly method: string
    readonly phase: "request" | "response" | "auth"
    readonly decision: Adapter.Decision
  }> = [
    { method: "network.continueRequest", phase: "request", decision: { _tag: "Continue", overrides: Option.none() } },
    {
      method: "network.provideResponse",
      phase: "request",
      decision: { _tag: "Fulfill", status: 200, statusText: "OK", headers: {}, body: new Uint8Array() }
    },
    { method: "network.failRequest", phase: "request", decision: { _tag: "Fail", error: "failed" } },
    {
      method: "network.continueResponse",
      phase: "response",
      decision: { _tag: "ContinueResponse", status: Option.none(), headers: Option.none() }
    },
    { method: "network.continueWithAuth", phase: "auth", decision: { _tag: "CancelAuth" } }
  ]

  /**
   * A request Firefox reports as blocked at a phase, decided by L1 with one route, which answers once `answer` is
   * completed. `decided` completes once L1 is done with the request.
   */
  const blocked = Effect.fnUntraced(function*(
    { decision, phase }: typeof answers[number],
    failures: Readonly<Record<string, () => Protocol.ProtocolError>>,
    bodySize = 0
  ) {
    const logged: Array<string> = []
    const logger = Logger.make((entry) => void logged.push(String(entry.message)))
    const world = yield* withPage({}, failures)
    const { facts, sent, state } = world
    state.intercepts.set(state.ids.registration(), {
      registration: state.ids.registration(),
      bidi: "I" as never,
      scope: { _tag: "Browser" },
      globs: [],
      phases: [phase]
    })
    const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
    const event = (method: string, params: object) =>
      Effect.suspend(() => {
        handlers.apply(method, params, { state })
        return state.buffer.flush
      })
    const url = "https://example.test/image.png"
    const hop = {
      context: "C1",
      navigation: null,
      redirectCount: 0,
      timestamp: 1,
      request: { request: "request", url, method: "GET", headers: [], destination: "image", bodySize }
    }
    const response = (status: number) => ({
      url,
      protocol: "http/1.1",
      status,
      statusText: "",
      fromCache: false,
      headers: status === 401
        ? [{ name: "www-authenticate", value: { type: "string", value: "Basic realm=\"r\"" } }]
        : [],
      bytesReceived: 0,
      headersSize: 0,
      bodySize: 0,
      content: { size: 0 }
    })
    const blocking = { isBlocked: true, intercepts: ["I"] }
    if (phase === "request") yield* event("network.beforeRequestSent", { ...hop, ...blocking })
    else {
      yield* event("network.beforeRequestSent", { ...hop, isBlocked: false })
      yield* phase === "response"
        ? event("network.responseStarted", { ...hop, ...blocking, response: response(200) })
        : event("network.authRequired", { ...hop, ...blocking, response: response(401) })
    }
    const opened = facts.find((fact) => fact._tag === "ObligationOpened")
    assert(opened?._tag === "ObligationOpened" && opened.subject._tag === "PausedRequest")

    const asked = yield* Deferred.make<void>()
    const answer = yield* Deferred.make<void>()
    const decided = yield* Deferred.make<void>()
    const queue = yield* Queue.unbounded<L1Obligations.Obligation>()
    const fold = {
      obligations: queue,
      requestDecided: () => Deferred.doneUnsafe(decided, Effect.void),
      routeAsked: () => {},
      pauseDecided: () => {},
      fulfilled: () => {},
      continued: () => Effect.void,
      autoResolved: () => Effect.void
    } as unknown as Fold.Fold
    const connected = yield* Deferred.make<Adapter.AdapterConnection>()
    yield* Deferred.succeed(
      connected,
      {
        resolve: (id: Adapter.ObligationId, made: Adapter.Decision) => Obligations.resolve(state, id, made),
        continueKeepsCookie: true
      } as unknown as Adapter.AdapterConnection
    )
    yield* L1Obligations.run({ fold, connected }).pipe(
      Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
      Effect.forkScoped
    )
    yield* Queue.offer(queue, {
      _tag: "PausedRequest",
      obligation: opened.obligation,
      paused: { phase, request: opened.subject.request } as never,
      owner: {} as never,
      routes: [{
        phase,
        preset: "local",
        pattern: "**" as never,
        matches: () => true,
        ask: () =>
          Deferred.succeed(asked, undefined).pipe(
            Effect.andThen(Deferred.await(answer)),
            Effect.as({ _tag: "Decided" as const, decision })
          )
      }]
    })
    yield* Deferred.await(asked)
    const fail = event("network.fetchError", { ...hop, isBlocked: false, errorText: "NS_BINDING_ABORTED" })
    return {
      state,
      facts,
      logged,
      fail,
      answer: Deferred.succeed(answer, undefined).pipe(Effect.andThen(Deferred.await(decided))),
      commands: () => sent.filter((method) => method.startsWith("network."))
    }
  })

  /** Holds `method`'s reply back, so the failure can arrive while it's in flight. */
  const holdReply = Effect.fnUntraced(function*(state: State.State, method: string) {
    const written = yield* Deferred.make<void>()
    const reply = yield* Deferred.make<object, Protocol.ProtocolError>()
    const sends: Array<string> = []
    const send = state.send
    Object.assign(state, {
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        command.method === method
          ? Effect.sync(() => void sends.push(command.method)).pipe(
            Effect.andThen(Deferred.succeed(written, undefined)),
            Effect.andThen(Deferred.await(reply))
          )
          : send(command)
    })
    return { written, reply, sends }
  })

  const replies = [
    { name: "accepted", code: undefined },
    { name: "refused \"no such request\"", code: "no such request" },
    { name: "refused otherwise", code: "unknown error" }
  ] as const

  for (const held of answers) {
    it.effect(`takes ${held.method}'s "no such request" as the pause having ended`, () =>
      Effect.gen(function*() {
        const request = yield* blocked(held, { [held.method]: refusal("no such request") })
        yield* request.answer
        assert.deepStrictEqual(request.logged, [])
        assert.deepStrictEqual(request.commands(), [held.method])
        assert.strictEqual(request.state.obligations.size, 0)
      }).pipe(Effect.scoped))

    it.effect(`sends ${held.method} once after the request's failure, and logs nothing for "no such request"`, () =>
      Effect.gen(function*() {
        const request = yield* blocked(held, { [held.method]: refusal("no such request") })
        yield* request.fail
        assert.strictEqual(request.state.obligations.size, 1)
        yield* request.answer
        assert.deepStrictEqual(request.logged, [])
        assert.deepStrictEqual(request.commands(), [held.method])
        assert.strictEqual(request.state.obligations.size, 0)
      }).pipe(Effect.scoped))
  }

  for (const bodySize of [0, 3]) {
    for (const when of ["before", "during"] as const) {
      for (const { code, name } of replies) {
        const body = bodySize === 0 ? "no body" : "its body once to each collector"
        it.effect(`sends the answer once, ${name}, and gives up ${body}, with the failure ${when} it`, () =>
          Effect.gen(function*() {
            const request = yield* blocked(answers[1]!, {}, bodySize)
            for (const collector of ["A", "B"]) {
              request.state.requestCollectors.set(collector as never, {
                collector: collector as never,
                scope: { _tag: "Browser" }
              } as never)
            }
            const held = yield* holdReply(request.state, "network.provideResponse")
            if (when === "before") yield* request.fail
            const answering = yield* Effect.forkChild(request.answer)
            yield* Deferred.await(held.written)
            if (when === "during") yield* request.fail
            yield* code === undefined
              ? Deferred.succeed(held.reply, {})
              : Deferred.fail(held.reply, refusal(code)())
            yield* Fiber.join(answering)
            yield* request.state.buffer.flush
            yield* Effect.yieldNow
            assert.deepStrictEqual(held.sends, ["network.provideResponse"])
            // A refusal that doesn't say the request is gone is logged and continued, whatever failed before it
            const refused = code === "unknown error"
            assert.strictEqual(request.logged.length, refused ? 1 : 0)
            const commands = request.commands()
            assert.deepStrictEqual(
              commands.filter((method) => method !== "network.disownData"),
              refused ? ["network.continueRequest"] : []
            )
            assert.strictEqual(
              commands.filter((method) => method === "network.disownData").length,
              bodySize === 0 ? 0 : 2
            )
            assert.strictEqual(request.state.obligations.size, 0)
          }).pipe(Effect.scoped))
      }
    }

    it.effect(`reads the body of a paused request with ${bodySize === 0 ? "none" : "one"} after its failure`, () =>
      Effect.gen(function*() {
        const request = yield* blocked(answers[1]!, {}, bodySize)
        const bytes = { type: "base64", value: "YWJj" }
        const send = request.state.send
        Object.assign(request.state, {
          send: (command: Protocol.Command<string, unknown, unknown>) =>
            command.method === "network.getData" ? Effect.succeed({ bytes }) : send(command)
        })
        yield* request.fail
        const [id] = [...request.state.obligations.keys()]
        const read = yield* Obligations.pausedRequestBody(request.state, id!)
        assert.deepStrictEqual(
          Option.map(read, (data) => new TextDecoder().decode(data)),
          bodySize === 0
            ? Option.none()
            : Option.some("abc")
        )
        yield* request.answer
      }).pipe(Effect.scoped))
  }

  it.effect("logs another refusal of a request still held once, then continues it", () =>
    Effect.gen(function*() {
      const request = yield* blocked(answers[1]!, { "network.provideResponse": refusal("unknown error") })
      yield* request.answer
      assert.strictEqual(request.logged.length, 1)
      assert.include(request.logged[0], "couldn't be applied, so it continues")
      assert.deepStrictEqual(request.commands(), ["network.provideResponse", "network.continueRequest"])
      assert.strictEqual(request.state.obligations.size, 0)
    }).pipe(Effect.scoped))
})

describe("a page's navigation to a scheme Firefox doesn't load itself", () => {
  // Where nothing opens the URL, Firefox sends a start and no end for a navigation the page starts to a scheme it
  // doesn't load itself
  const pageStarts = Effect.fnUntraced(function*(replies: Readonly<Record<string, unknown>> = {}) {
    const world = yield* withPage(replies)
    const handlers = Navigation.register(Kit.handlers<State.Event>())
    const start = (context: string, navigation: string, url?: string) =>
      handlers.apply("browsingContext.navigationStarted", {
        context,
        navigation,
        timestamp: 1,
        ...(url === undefined ? {} : { url })
      }, { state: world.state })
    const ends = Effect.map(
      world.state.buffer.flush,
      () => world.facts.flatMap((fact) => fact._tag === "NavigationEnded" ? [fact] : [])
    )
    const child = (info: { readonly parent?: string; readonly originalOpener: string | null }) =>
      Tree.addNavigable(world.state, {
        context: "C2" as BrowsingContext.BrowsingContext,
        userContext: "default",
        url: "about:blank",
        ...info
      }, false)!
    return { ...world, handlers, start, ends, child }
  })

  for (
    const [where, info] of [
      ["the top frame", undefined],
      ["an iframe", { parent: "C1", originalOpener: null }],
      ["a popup", { originalOpener: "C1" }]
    ] as const
  ) {
    it.effect(`fails at once a navigation of ${where} to a scheme Firefox doesn't load itself`, () =>
      Effect.gen(function*() {
        const { child, ends, start } = yield* pageStarts()
        const context = info === undefined ? "C1" : child(info).bidi
        for (const [index, url] of ["nosuchscheme:x", "tel:123", "mailto:a@example.com"].entries()) {
          start(context, `N${index}`, url)
          const ended = yield* ends
          assert.lengthOf(ended, index + 1)
          assert.strictEqual(ended[index]!.outcome._tag, "Failed")
        }
      }))
  }

  it.effect("waits for the end of a navigation to a scheme Firefox loads itself, or with no URL", () =>
    Effect.gen(function*() {
      const { ends, start } = yield* pageStarts()
      for (const [index, url] of ["http://example.test/", "data:text/plain,x", "about:blank", undefined].entries()) {
        start("C1", `N${index}`, url)
      }
      const ended = yield* ends
      assert.isEmpty(ended.filter((end) => end.outcome._tag === "Failed"))
    }))

  it.effect("leaves a goto waiting for its start when the page starts a navigation Firefox can't load", () =>
    Effect.gen(function*() {
      const { ends, facts, page, start, state } = yield* pageStarts()
      const goto = Kit.expect(state.ids, page.expected, "http://example.test/")
      start("C1", "page", "nosuchscheme:x")
      const [failed, ...others] = yield* ends
      assert.isEmpty(others)
      assert.strictEqual(failed!.outcome._tag, "Failed")
      assert.notStrictEqual(failed!.navigation, goto)
      start("C1", "command", "http://example.test/")
      assert.lengthOf(yield* ends, 1)
      const started = facts.flatMap((fact) => fact._tag === "NavigationStarted" ? [fact.navigation] : [])
      assert.strictEqual(started.at(-1), goto)
    }))

  it.effect("leaves a traversal waiting for its start when the page starts a navigation Firefox can't load", () =>
    Effect.gen(function*() {
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const { ends, facts, page, start, state } = yield* pageStarts({
        "browsingContext.traverseHistory": Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(release))
      })
      const traversal = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
      yield* Deferred.await(entered)
      const back = page.expected.list[0]!.id
      start("C1", "page", "nosuchscheme:x")
      const [failed, ...others] = yield* ends
      assert.isEmpty(others)
      assert.strictEqual(failed!.outcome._tag, "Failed")
      assert.notStrictEqual(failed!.navigation, back)
      start("C1", "command", "http://example.test/earlier")
      assert.lengthOf(yield* ends, 1)
      const started = facts.flatMap((fact) => fact._tag === "NavigationStarted" ? [fact.navigation] : [])
      yield* Deferred.succeed(release, undefined)
      assert.deepStrictEqual(yield* Fiber.join(traversal), Option.some(back))
      assert.strictEqual(started.at(-1), back)
    }))

  it.effect("gives a goto the start of its own URL whose scheme Firefox doesn't load", () =>
    Effect.gen(function*() {
      // Firefox refuses the command after this start, and shows an error page under its id for an unknown scheme
      const { ends, facts, page, start, state } = yield* pageStarts()
      const goto = Kit.expect(state.ids, page.expected, "nosuchscheme:x")
      start("C1", "command", "nosuchscheme:x")
      assert.isEmpty(yield* ends)
      assert.deepStrictEqual(
        facts.flatMap((fact) => fact._tag === "NavigationStarted" ? [fact.navigation] : []),
        [goto]
      )
    }))

  // With a site's handler for the scheme, Firefox can fail the first navigation before it starts the handler's
  it.effect("reports one outcome when Firefox fails a navigation to a scheme after its start", () =>
    Effect.gen(function*() {
      const { ends, handlers, start, state } = yield* pageStarts()
      start("C1", "scheme", "mailto:a@example.com")
      handlers.apply("browsingContext.navigationFailed", {
        context: "C1",
        navigation: "scheme",
        timestamp: 2,
        url: "mailto:a@example.com"
      }, { state })
      const [ended, ...others] = yield* ends
      assert.isEmpty(others)
      assert.strictEqual(ended!.outcome._tag, "Failed")
    }))

  it.effect("leaves a goto its own navigation when Firefox fails a navigation to a scheme after its start", () =>
    Effect.gen(function*() {
      const url = "http://example.test/"
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const { ends, facts, handlers, page, start, state } = yield* pageStarts({
        "browsingContext.navigate": Effect.andThen(
          Deferred.succeed(entered, undefined),
          Effect.as(Deferred.await(release), { navigation: "command", url })
        )
      })
      const goto = yield* Effect.forkChild(
        Navigation.navigate(state, page.id, url, { referrer: Option.none(), referrerPolicy: Option.none() })
      )
      yield* Deferred.await(entered)
      const id = page.expected.list[0]!.id
      start("C1", "scheme", "mailto:a@example.com")
      handlers.apply("browsingContext.navigationFailed", {
        context: "C1",
        navigation: "scheme",
        timestamp: 2,
        url: "mailto:a@example.com"
      }, { state })
      const command = { context: "C1", navigation: "command", timestamp: 3, url }
      handlers.apply("browsingContext.navigationStarted", command, { state })
      handlers.apply("browsingContext.navigationCommitted", command, { state })
      handlers.apply("browsingContext.load", command, { state })
      yield* Deferred.succeed(release, undefined)
      assert.strictEqual(yield* Fiber.join(goto), id)
      const [failed, committed, ...others] = yield* ends
      assert.isEmpty(others)
      assert.strictEqual(failed!.outcome._tag, "Failed")
      assert.notStrictEqual(failed!.navigation, id)
      assert.strictEqual(committed!.navigation, id)
      assert.strictEqual(committed!.outcome._tag, "Committed")
      assert.lengthOf(facts.filter((fact) => fact._tag === "NavigationStarted"), 2)
    }))

  it.effect("reports the page a site's handler for a scheme opens, under its own navigation", () =>
    Effect.gen(function*() {
      const { ends, handlers, start, state } = yield* pageStarts()
      start("C1", "scheme", "web+x:1")
      const handled = { context: "C1", navigation: "handler", timestamp: 2, url: "https://example.test/?u=web%2Bx%3A1" }
      handlers.apply("browsingContext.navigationStarted", handled, { state })
      handlers.apply("browsingContext.navigationCommitted", handled, { state })
      handlers.apply("browsingContext.load", handled, { state })
      const [scheme, opened, ...others] = yield* ends
      assert.isEmpty(others)
      assert.strictEqual(scheme!.outcome._tag, "Failed")
      assert.strictEqual(opened!.outcome._tag, "Committed")
      assert.notStrictEqual(opened!.navigation, scheme!.navigation)
    }))
})

describe("a page's navigation to a data: URL", () => {
  // Firefox sends nothing after the response of a `data:` document it blocks in a top frame: no commit and no
  // failure. The page's answer, held here until the case's events are applied, shows that none is coming.
  const pageLoads = Effect.fnUntraced(function*() {
    const answer = yield* Deferred.make<void>()
    const { facts, page, sent, state } = yield* withPage({
      "script.evaluate": Effect.as(Deferred.await(answer), {
        type: "success",
        realm: "R",
        result: { type: "number", value: 0 }
      })
    })
    const handlers = Contexts.register(Network.register(Navigation.register(Kit.handlers<State.Event>())))
    const event = (method: string, params: unknown) => handlers.apply(method, params, { state })
    const info = (navigation: string, url: string, context = "C1") => ({ context, navigation, url, timestamp: 1 })
    const start = (navigation: string, url: string, context?: string) =>
      event("browsingContext.navigationStarted", info(navigation, url, context))
    const respond = (navigation: string, url: string, mimeType: string, context = "C1") =>
      event("network.responseCompleted", {
        ...info(navigation, url, context),
        redirectCount: 0,
        isBlocked: false,
        request: { request: `request-${navigation}`, url, method: "GET", headers: [], destination: "document" },
        response: { url, mimeType, status: 200, statusText: "OK", protocol: "data", headers: [], fromCache: false }
      })
    const commit = (navigation: string, url: string) =>
      event("browsingContext.navigationCommitted", info(navigation, url))
    const settle = Effect.gen(function*() {
      for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow
      yield* state.buffer.flush
    })
    /** Answers the page's evaluation, then returns how each navigation ended. */
    const answered = Effect.gen(function*() {
      yield* Deferred.succeed(answer, undefined)
      yield* settle
      return facts.flatMap((fact) => fact._tag === "NavigationEnded" ? [fact] : [])
    })
    const asked = Effect.as(settle, Effect.sync(() => sent.filter((method) => method === "script.evaluate").length))
    return { answered, asked: Effect.flatten(asked), commit, event, info, page, respond, start, state }
  })

  const html = "data:text/html,x"

  it.effect("fails a navigation Firefox blocks once the page answers with nothing committed", () =>
    Effect.gen(function*() {
      const { answered, respond, start, state } = yield* pageLoads()
      start("A", html)
      const id = state.navigations.get("A")!.id
      respond("A", html, "text/html")
      const [ended, ...others] = yield* answered
      assert.isEmpty(others)
      assert.strictEqual(ended!.navigation, id)
      assert(ended!.outcome._tag === "Failed", ended!.outcome._tag)
      assert.match(ended!.outcome.error, /data: URL of type text\/html/)
    }))

  it.effect("asks nothing where Firefox is set to block no data: navigation", () =>
    Effect.gen(function*() {
      const { answered, asked, commit, respond, start, state } = yield* pageLoads()
      state.blocksDataNavigation = false
      start("A", html)
      respond("A", html, "text/html")
      assert.strictEqual(yield* asked, 0)
      assert.isEmpty(yield* answered)
      commit("A", html)
      assert.deepStrictEqual((yield* answered).map((end) => end.outcome._tag), ["Committed"])
    }))

  it.effect("ends a download as one, announced before the page answers", () =>
    Effect.gen(function*() {
      const { answered, event, info, respond, start } = yield* pageLoads()
      const url = "data:application/zip,x"
      start("A", url)
      respond("A", url, "application/zip")
      event("browsingContext.downloadWillBegin", { ...info("A", url), download: "D", suggestedFilename: "x.zip" })
      assert.deepStrictEqual((yield* answered).map((end) => end.outcome._tag), ["Download"])
    }))

  it.effect("asks nothing for a type Firefox opens, whose commit can follow the answer", () =>
    Effect.gen(function*() {
      const { answered, asked, commit, respond, start } = yield* pageLoads()
      const url = "data:application/json,{}"
      start("A", url)
      respond("A", url, "application/json")
      assert.strictEqual(yield* asked, 0)
      assert.isEmpty(yield* answered)
      commit("A", url)
      assert.deepStrictEqual((yield* answered).map((end) => end.outcome._tag), ["Committed"])
    }))

  it.effect("asks nothing for a type Firefox opens that names its charset", () =>
    Effect.gen(function*() {
      const { answered, asked, commit, respond, start } = yield* pageLoads()
      const url = "data:application/json;charset=utf-8,{}"
      start("A", url)
      // Firefox keeps the charset in the response's type
      respond("A", url, "application/json;charset=utf-8")
      assert.strictEqual(yield* asked, 0)
      assert.isEmpty(yield* answered)
      commit("A", url)
      assert.deepStrictEqual((yield* answered).map((end) => end.outcome._tag), ["Committed"])
    }))

  it.effect("waits for the commit of a reload of, and a step back to, a data: page the tab showed", () =>
    Effect.gen(function*() {
      const { answered, asked, commit, respond, start } = yield* pageLoads()
      const other = "http://example.test/"
      start("A", html)
      commit("A", html)
      // A reload, then a step back after another document
      start("B", html)
      respond("B", html, "text/html")
      assert.strictEqual(yield* asked, 0)
      commit("B", html)
      start("C", other)
      commit("C", other)
      start("D", html)
      respond("D", html, "text/html")
      assert.strictEqual(yield* asked, 0)
      commit("D", html)
      assert.deepStrictEqual(
        (yield* answered).map((end) => end.outcome._tag),
        ["Committed", "Committed", "Committed", "Committed"]
      )
    }))

  it.effect("supersedes a blocked navigation with one that starts before the page answers", () =>
    Effect.gen(function*() {
      const { answered, respond, start, state } = yield* pageLoads()
      start("A", html)
      const first = state.navigations.get("A")!.id
      respond("A", html, "text/html")
      start("B", "http://example.test/")
      const by = state.navigations.get("B")!.id
      const ended = yield* answered
      assert.deepStrictEqual(ended.map((end) => [end.navigation, end.outcome]), [[first, { _tag: "Superseded", by }]])
    }))

  it.effect("leaves a goto to a data: URL, which Firefox opens, to its commit", () =>
    Effect.gen(function*() {
      const { answered, asked, commit, page, respond, start, state } = yield* pageLoads()
      const goto = Kit.expect(state.ids, page.expected, html)
      start("A", html)
      respond("A", html, "text/html")
      assert.strictEqual(yield* asked, 0)
      commit("A", html)
      const [ended, ...others] = yield* answered
      assert.isEmpty(others)
      assert.strictEqual(ended!.navigation, goto)
      assert.strictEqual(ended!.outcome._tag, "Committed")
    }))

  it.effect("leaves an iframe's data: document to its commit", () =>
    Effect.gen(function*() {
      const { asked, respond, start, state } = yield* pageLoads()
      Tree.addNavigable(state, {
        context: "C2" as BrowsingContext.BrowsingContext,
        userContext: "default",
        parent: "C1",
        originalOpener: null,
        url: "about:blank"
      }, false)
      // The frame asks its own readiness as it's added
      const before = yield* asked
      start("A", html, "C2")
      respond("A", html, "text/html", "C2")
      assert.strictEqual(yield* asked, before)
    }))
})

describe("Firefox history traversal whose reply times out", () => {
  const url = "http://past.example/"
  // Firefox 158.0 starts the traversal, then waits up to 1 s to see the history index at the target
  const failure = (code: string, description: string) =>
    Effect.fail(
      new Protocol.ProtocolError({
        reason: new Protocol.Rejected({
          method: "browsingContext.traverseHistory",
          reason: "Unrecognized",
          code,
          description
        })
      })
    )
  const timedOut = failure("timeout", "History was not updated for index \"0\" after 1000 ms")

  const world = Effect.fnUntraced(function*(
    reply: (events: Events) => Effect.Effect<unknown, Protocol.ProtocolError>
  ) {
    const handlers = Kit.handlers<State.Event>()
    Navigation.register(handlers)
    Evaluation.register(handlers)
    Obligations.register(handlers)
    let events!: Events
    const built = yield* withPage({
      "browsingContext.traverseHistory": Effect.suspend(() => reply(events)),
      "script.evaluate": { type: "success", realm: "R2", result: { type: "string", value: url } }
    })
    const { facts, page, realm, state } = built
    page.past.set(url, { id: page.document!.id, urls: new Set([url]) })
    const apply = (method: string, params: object) =>
      handlers.apply(method, { context: page.bidi, ...params }, { state, received: 1 })
    const navigation = (method: string, id: string) =>
      apply(`browsingContext.${method}`, { navigation: id, url, timestamp: 1 })
    events = {
      navigation,
      apply,
      restore: () => {
        handlers.apply("script.realmDestroyed", { realm: realm.bidi }, { state, received: 1 })
        apply("script.realmCreated", { realm: "R2", type: "window", origin: "http://past.example" })
      },
      refuse: (first = "failure") => {
        const closed = () => apply("browsingContext.userPromptClosed", { type: "beforeunload", accepted: false })
        apply("browsingContext.userPromptOpened", { type: "beforeunload", message: "Leave?", handler: "ignore" })
        navigation("navigationStarted", "back")
        if (first === "answer") closed()
        navigation("navigationFailed", "back")
        if (first === "failure") closed()
      }
    }
    const ended = (id: PageNavigation.Id) =>
      facts.filter((fact) => fact._tag === "NavigationEnded" && fact.navigation === id)
    /** Waits for the navigation's end, and returns it. */
    const outcome = Effect.fnUntraced(function*(id: PageNavigation.Id) {
      yield* state.buffer.flush
      yield* state.buffer.waitFor(() => ended(id).length > 0 ? true : undefined)
      const [end] = ended(id)
      assert(end?._tag === "NavigationEnded")
      return end.outcome
    })
    const back = Effect.map(Navigation.traverse(state, page.id, -1), Option.getOrThrow)
    return { ...built, events, outcome, ended, back }
  })

  type Events = {
    readonly navigation: (method: string, id: string) => void
    readonly apply: (method: string, params: object) => void
    readonly restore: () => void
    readonly refuse: (first?: "failure" | "answer") => void
  }

  it.effect("waits for a navigation still loading", () =>
    Effect.gen(function*() {
      const { back, ended, events, outcome, state } = yield* world((events) => {
        events.navigation("navigationStarted", "back")
        return timedOut
      })
      const id = yield* back
      yield* state.buffer.flush
      assert.lengthOf(ended(id), 0)
      events.navigation("navigationCommitted", "back")
      assert.strictEqual((yield* outcome(id))._tag, "Committed")
    }))

  it.effect("returns a navigation already committed", () =>
    Effect.gen(function*() {
      const { back, outcome } = yield* world((events) => {
        events.navigation("navigationStarted", "back")
        events.navigation("navigationCommitted", "back")
        return timedOut
      })
      assert.strictEqual((yield* outcome(yield* back))._tag, "Committed")
    }))

  it.effect("claims the history update after a timeout when popstate pushes another entry", () =>
    Effect.gen(function*() {
      // A busy document processed the traversal only after Firefox stopped polling the index.
      const { back, ended, events, facts, state } = yield* world(() => timedOut)
      // The document has had the URL being gone back to
      events.apply("browsingContext.historyUpdated", { url, timestamp: 0 })
      events.apply("browsingContext.historyUpdated", { url: `${url}before`, timestamp: 1 })
      yield* state.buffer.flush
      facts.length = 0
      const id = yield* back
      events.apply("browsingContext.historyUpdated", { url, timestamp: 2 })
      events.apply("browsingContext.historyUpdated", { url: `${url}after`, timestamp: 3 })
      yield* state.buffer.flush
      const ends = facts.filter((fact) => fact._tag === "NavigationEnded")
      assert.lengthOf(ends, 2)
      assert.strictEqual(ends[0]!.navigation, id)
      assert.strictEqual(ends[0]!.outcome._tag, "SameDocument")
      assert.lengthOf(ended(id), 1)
    }))

  const replaced = (path: string) => `${url}${path}`
  /** The URL updates reported so far, each with the navigation it ended. */
  const updates = (facts: ReadonlyArray<Adapter.Fact>) =>
    facts.flatMap((fact) => fact._tag === "DocumentUrlChanged" ? [[fact.url, fact.navigation] as const] : [])

  for (const reply of ["a successful", "a timeout"] as const) {
    for (const next of ["before", "after"] as const) {
      // Uncached: Firefox starts and commits the traversal. `after` is possible only for a timeout reply
      if (reply === "a successful" && next === "after") continue
      it.effect(`leaves an update to the page when the traversal starts ${next} ${reply} reply`, () =>
        Effect.gen(function*() {
          const start = (events: Events) => {
            events.navigation("navigationStarted", "back")
            events.navigation("navigationCommitted", "back")
          }
          const { back, events, facts, document, outcome, state } = yield* world((events) => {
            events.apply("browsingContext.historyUpdated", { url: replaced("new"), timestamp: 1 })
            if (next === "before") start(events)
            return reply === "a timeout" ? timedOut : Effect.succeed({})
          })
          const id = yield* back
          if (next === "after") start(events)
          assert.strictEqual((yield* outcome(id))._tag, "Committed")
          const [update] = updates(facts)
          assert.strictEqual(update?.[0], replaced("new"))
          assert.notStrictEqual(update?.[1], id)
          assert(
            facts.findIndex((fact) => fact._tag === "DocumentUrlChanged" && fact.document === document.id) <
              facts.findIndex((fact) => fact._tag === "NavigationStarted" && fact.navigation === id),
            "applied to the document being left, before the start"
          )
          yield* state.buffer.flush
        }))
    }

    it.effect(`leaves an update to the page when its main realm is replaced before ${reply} reply`, () =>
      Effect.gen(function*() {
        const { back, facts, outcome, document } = yield* world((events) => {
          events.apply("browsingContext.historyUpdated", { url: replaced("new"), timestamp: 1 })
          events.restore()
          return reply === "a timeout" ? timedOut : Effect.succeed({})
        })
        const id = yield* back
        assert.strictEqual((yield* outcome(id))._tag, "Restored")
        const [update] = updates(facts)
        assert.strictEqual(update?.[0], replaced("new"))
        assert.notStrictEqual(update?.[1], id)
        assert(facts.some((fact) => fact._tag === "DocumentUrlChanged" && fact.document === document.id))
      }))
  }

  it.effect("gives a traversal the first update held before a successful reply, and the page the rest", () =>
    Effect.gen(function*() {
      const { back, facts, page, outcome } = yield* world((events) => {
        events.apply("browsingContext.historyUpdated", { url: replaced("first"), timestamp: 1 })
        events.apply("browsingContext.historyUpdated", { url: replaced("second"), timestamp: 2 })
        return Effect.succeed({})
      })
      const id = yield* back
      assert.strictEqual((yield* outcome(id))._tag, "SameDocument")
      const [first, second] = updates(facts)
      assert.strictEqual(first?.[1], id)
      assert.notStrictEqual(second?.[1], id)
      assert.strictEqual(page.document!.url, replaced("second"))
    }))

  for (const when of ["held before", "arriving after"] as const) {
    it.effect(`gives a traversal the update ${when} a timeout reply whose URL the document has had`, () =>
      Effect.gen(function*() {
        const send = (events: Events) => {
          // New to the document, showing now, then one it had
          events.apply("browsingContext.historyUpdated", { url: replaced("new"), timestamp: 2 })
          events.apply("browsingContext.historyUpdated", { url: replaced("new"), timestamp: 3 })
          events.apply("browsingContext.historyUpdated", { url: replaced("had"), timestamp: 4 })
        }
        const { back, events, facts, page, outcome, state } = yield* world((events) => {
          if (when === "held before") send(events)
          return timedOut
        })
        events.apply("browsingContext.historyUpdated", { url: replaced("had"), timestamp: 0 })
        events.apply("browsingContext.historyUpdated", { url, timestamp: 1 })
        yield* state.buffer.flush
        facts.length = 0
        const id = yield* back
        if (when === "arriving after") send(events)
        assert.strictEqual((yield* outcome(id))._tag, "SameDocument")
        assert.deepStrictEqual(updates(facts).map(([, navigation]) => navigation === id), [false, false, true])
        assert.strictEqual(page.document!.url, replaced("had"))
        assert.isUndefined(page.restoring)
      }))
  }

  it.effect("keeps one entry for the documents left at a URL, however often it is reloaded", () =>
    Effect.gen(function*() {
      const { events, page, state } = yield* world(() => timedOut)
      const reload = Effect.fnUntraced(function*(navigation: string) {
        events.navigation("navigationStarted", navigation)
        events.navigation("navigationCommitted", navigation)
        yield* state.buffer.flush
      })
      yield* reload("first")
      yield* reload("second")
      const entries = () => [page.past.size, page.started.size]
      const before = entries()
      for (let index = 0; index < 20; index++) yield* reload(`again${index}`)
      assert.deepStrictEqual(entries(), before)
    }))

  it.effect("keeps a restored document's earlier URLs for a traversal within it", () =>
    Effect.gen(function*() {
      let restoring = true
      const { back, events, ended, document, page, outcome, state } = yield* world((events) => {
        if (!restoring) return timedOut
        events.restore()
        return Effect.succeed({})
      })
      events.apply("browsingContext.historyUpdated", { url: replaced("first"), timestamp: 1 })
      events.apply("browsingContext.historyUpdated", { url, timestamp: 2 })
      events.apply("browsingContext.navigationStarted", { navigation: "away", url: replaced("away"), timestamp: 3 })
      events.apply("browsingContext.navigationCommitted", { navigation: "away", url: replaced("away"), timestamp: 4 })
      assert.strictEqual((yield* outcome(yield* back))._tag, "Restored")
      assert.notStrictEqual(page.document!.id, document.id)

      restoring = false
      const id = yield* back
      events.apply("browsingContext.historyUpdated", { url: replaced("first"), timestamp: 5 })
      yield* state.buffer.flush
      assert.lengthOf(ended(id), 1)
      assert.strictEqual((yield* outcome(id))._tag, "SameDocument")
    }))

  it.effect("reports a popup's last history update before it closes during back()", () =>
    Effect.gen(function*() {
      const sent = yield* Deferred.make<void>()
      const { facts, page, state } = yield* withPage({
        "browsingContext.traverseHistory": Effect.andThen(Deferred.succeed(sent, undefined), Effect.never)
      })
      const handlers = Kit.handlers<State.Event>()
      Contexts.register(handlers)
      Navigation.register(handlers)
      const fiber = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
      yield* Deferred.await(sent)
      // The popup calls replaceState and window.close() in the same task before Firefox answers.
      const params = { context: page.bidi, url: replaced("edited") }
      handlers.apply("browsingContext.historyUpdated", { ...params, timestamp: 1 }, { state, received: 1 })
      handlers.apply("browsingContext.contextDestroyed", { ...params, children: [] }, { state, received: 2 })
      yield* Fiber.interrupt(fiber)
      yield* state.buffer.flush
      const removed = facts.findIndex((fact) => fact._tag === "NavigableRemoved")
      assert.isAtLeast(removed, 0)
      assert.deepStrictEqual(updates(facts.slice(0, removed)).map(([url]) => url), [params.url])
    }))

  for (const ending of ["rejected", "interrupted"] as const) {
    it.effect(`leaves a held update to the page when the traversal is ${ending}`, () =>
      Effect.gen(function*() {
        const sent = yield* Deferred.make<void>()
        const { facts, page, state } = yield* world((events) => {
          events.apply("browsingContext.historyUpdated", { url: replaced("new"), timestamp: 1 })
          return ending === "rejected"
            ? failure("unknown error", "no")
            : Effect.andThen(Deferred.succeed(sent, undefined), Effect.never)
        })
        const fiber = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
        if (ending === "interrupted") {
          yield* Deferred.await(sent)
          assert.lengthOf(updates(facts), 0)
          yield* Fiber.interrupt(fiber)
        } else yield* Fiber.await(fiber)
        yield* state.buffer.flush
        assert.lengthOf(updates(facts), 1)
        assert.strictEqual(page.document!.url, replaced("new"))
      }))
  }

  it.effect("returns a navigation announced only after the reply", () =>
    Effect.gen(function*() {
      const { back, events, outcome } = yield* world(() => timedOut)
      const id = yield* back
      events.navigation("navigationStarted", "back")
      events.navigation("navigationCommitted", "back")
      assert.strictEqual((yield* outcome(id))._tag, "Committed")
    }))

  for (const realmArrives of ["before", "after"] as const) {
    it.effect(`restores a document whose realm arrives ${realmArrives} the reply`, () =>
      Effect.gen(function*() {
        const { back, events, outcome } = yield* world((events) => {
          events.navigation("navigationStarted", "back")
          if (realmArrives === "before") events.restore()
          return timedOut
        })
        const id = yield* back
        if (realmArrives === "after") events.restore()
        assert.strictEqual((yield* outcome(id))._tag, "Restored")
      }))
  }

  for (
    const [prompt, first] of [["before", "failure"], ["before", "answer"], ["after", "failure"], [
      "after",
      "answer"
    ]] as const
  ) {
    it.effect(`cancels a traversal whose prompt is dismissed ${prompt} the reply, ${first} first`, () =>
      Effect.gen(function*() {
        let calls = 0
        const { back, events, outcome, page, state } = yield* world((events) => {
          if (calls++ > 0) {
            events.navigation("navigationStarted", "again")
            events.restore()
          } else if (prompt === "before") events.refuse(first)
          return timedOut
        })
        const id = yield* back
        if (prompt === "after") events.refuse(first)
        const canceled = yield* outcome(id)
        assert(canceled._tag === "Canceled")
        assert.strictEqual(canceled.reason, "beforeunload")
        yield* state.buffer.flush
        assert.isFalse(page.restorationAmbiguous)
        // Nothing was traversed, so the next traversal is the only one that can own a restored realm
        assert.strictEqual((yield* outcome(yield* back))._tag, "Restored")
      }))
  }

  it.effect("keeps a traversal loading when a prompt opened after it started is dismissed", () =>
    Effect.gen(function*() {
      const { back, ended, events, outcome, state } = yield* world((events) => {
        events.navigation("navigationStarted", "back")
        return timedOut
      })
      const id = yield* back
      // As a close of the page that runs beforeunload asks
      events.apply("browsingContext.userPromptOpened", { type: "beforeunload", message: "Leave?", handler: "ignore" })
      events.apply("browsingContext.userPromptClosed", { type: "beforeunload", accepted: false })
      yield* state.buffer.flush
      assert.lengthOf(ended(id), 0)
      events.navigation("navigationCommitted", "back")
      assert.strictEqual((yield* outcome(id))._tag, "Committed")
    }))

  // With its prompt, a close that runs `beforeunload` announces a start with no URL, and so does a navigation held by
  // one (Firefox 158.0)
  const prompts = (events: Events) => {
    const open = () =>
      events.apply("browsingContext.userPromptOpened", { type: "beforeunload", message: "Leave?", handler: "ignore" })
    const answer = (accepted: boolean) =>
      events.apply("browsingContext.userPromptClosed", { type: "beforeunload", accepted })
    const start = (id: string) => events.apply("browsingContext.navigationStarted", { navigation: id, timestamp: 1 })
    return { open, answer, start }
  }
  const closing = (page: State.NavigableEntry) => State.addCloseRequest(page, {} as Target.PageClosed)

  for (const cached of [false, true]) {
    it.effect(`leaves a ${cached ? "cached " : ""}traversal its own start when a close's is announced first`, () =>
      Effect.gen(function*() {
        const { back, outcome, page } = yield* world((events) => {
          const { answer, open, start } = prompts(events)
          open()
          start("close")
          open()
          answer(false)
          events.navigation("navigationFailed", "close")
          answer(true)
          if (cached) events.restore()
          else {
            start("back")
            events.navigation("navigationCommitted", "back")
          }
          return timedOut
        })
        closing(page)
        assert.strictEqual((yield* outcome(yield* back))._tag, cached ? "Restored" : "Committed")
      }))
  }

  it.effect("leaves a goto its own start when a close's is announced first", () =>
    Effect.gen(function*() {
      const handlers = Kit.handlers<State.Event>()
      Navigation.register(handlers)
      Obligations.register(handlers)
      let announce = () => {}
      const { facts, page, state } = yield* withPage({
        "browsingContext.navigate": Effect.sync(() => {
          announce()
          return { navigation: "go", url }
        })
      })
      announce = () => {
        const { answer, open, start } = prompts({
          apply: (method: string, params: object) =>
            handlers.apply(method, { context: page.bidi, ...params }, { state, received: 1 })
        } as Events)
        open()
        start("close")
        answer(false)
        start("go")
        handlers.apply("browsingContext.navigationCommitted", {
          context: page.bidi,
          navigation: "go",
          url,
          timestamp: 1
        }, { state, received: 1 })
      }
      closing(page)
      const id = yield* Navigation.navigate(state, page.id, url, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      })
      yield* state.buffer.flush
      const end = facts.find((fact) => fact._tag === "NavigationEnded" && fact.navigation === id)
      assert(end?._tag === "NavigationEnded")
      assert.strictEqual(end.outcome._tag, "Committed")
    }))

  for (const refused of ["close", "back"] as const) {
    it.effect(`with a close's and a traversal's prompts open, cancels the traversal only if ${refused}'s is`, () =>
      Effect.gen(function*() {
        const { back, ended, events, outcome, page, state } = yield* world((events) => {
          const { open, start } = prompts(events)
          open()
          open()
          start("back")
          return timedOut
        })
        closing(page)
        const id = yield* back
        const { answer } = prompts(events)
        // Firefox answers the older prompt, the close's, first
        answer(refused !== "close")
        yield* state.buffer.flush
        assert.lengthOf(ended(id), 0)
        answer(refused !== "back")
        if (refused === "close") events.navigation("navigationCommitted", "back")
        assert.strictEqual((yield* outcome(id))._tag, refused === "close" ? "Committed" : "Canceled")
      }))
  }

  it.effect("fails when Firefox rejects the history entry's URL", () =>
    Effect.gen(function*() {
      const { page, state } = yield* world(() => failure("unsupported operation", "privileged URL"))
      const error = yield* Effect.flip(Navigation.traverse(state, page.id, -1))
      assert(error._tag === "AdapterError" && error.reason._tag === "Protocol")
      const { reason } = error.reason.error
      assert(reason._tag === "Rejected")
      assert.strictEqual(reason.code, "unsupported operation")
    }))
})

describe("BidiAdapter traversal that moves an iframe", () => {
  const first = "http://a.example/first"
  const second = "http://a.example/second"

  const rejected = (code: string, method = "browsingContext.traverseHistory") =>
    Effect.fail(
      new Protocol.ProtocolError({
        reason: new Protocol.Rejected({
          method,
          reason: "Unrecognized",
          code,
          description: code
        })
      })
    )

  /** A page with iframes, each of which has gone from `first` to `second`. */
  const framed = Effect.fnUntraced(function*(contexts: ReadonlyArray<string> = ["F1"]) {
    const replies: Array<Deferred.Deferred<void, Protocol.ProtocolError>> = []
    let reads: Effect.Effect<void, Protocol.ProtocolError> = Effect.void
    // Firefox resolves a context target against the document current when it runs the expression.
    const holdReads = (error?: string) => {
      const gate = Deferred.makeUnsafe<void>()
      reads = Effect.andThen(
        Deferred.await(gate),
        error === undefined ? Effect.void : rejected(error, "script.evaluate")
      )
      return Deferred.succeed(gate, undefined)
    }
    // What the context's current document answers with: its navigation type, from a realm of its own
    const types = new Map<string, { type: string; realm: string }>()
    const root = {
      key: undefined,
      send: (command: { method: string; params: { expression?: string; target?: { context?: string } } }) => {
        if (command.method === "browsingContext.traverseHistory") {
          const reply = Deferred.makeUnsafe<void, Protocol.ProtocolError>()
          replies.push(reply)
          return Deferred.await(reply)
        }
        if (command.method !== "script.evaluate") return Effect.succeed({})
        const reading = command.params.expression!.includes("getEntriesByType")
        return Effect.map(reading ? reads : Effect.void, () => {
          const document = reading ? types.get(command.params.target!.context!)! : { type: "loading", realm: "R" }
          return { type: "success", realm: document.realm, result: { type: "string", value: document.type } }
        })
      },
      drainObserved: Effect.void
    } as unknown as ProtocolClient.Session
    const world = yield* withPage({}, {}, root)
    const { facts, page, realm, state } = world
    const handlers = Kit.handlers<State.Event>()
    Contexts.register(handlers)
    Navigation.register(handlers)
    Evaluation.register(handlers)
    Network.register(handlers)
    Obligations.register(handlers)
    let time = 0
    const event = (method: string, params: unknown) =>
      Effect.suspend(() => {
        handlers.apply(method, params, { state, received: ++time })
        return state.buffer.flush
      })
    const info = (context: string, navigation: string | null, url: string) => ({
      context,
      navigation,
      url,
      timestamp: ++time
    })
    const start = (context: string, navigation: string, url: string) =>
      event("browsingContext.navigationStarted", info(context, navigation, url))
    const commit = (context: string, navigation: string, url: string, type = "back_forward") =>
      Effect.suspend(() => {
        const realm = `${context}-${navigation}`
        types.set(context, { type, realm })
        const committed = event("browsingContext.navigationCommitted", info(context, navigation, url))
        // Firefox announces a document's realm before its commit
        return context === page.bidi ? committed : Effect.andThen(
          event("script.realmCreated", { realm, context, type: "window", origin: new URL(url).origin }),
          committed
        )
      })
    const history = (context: string, url: string) =>
      event("browsingContext.historyUpdated", { context, url, timestamp: ++time })
    const failed = (context: string, navigation: string, url: string) =>
      event("browsingContext.navigationFailed", info(context, navigation, url))
    const request = (context: string, navigation: string, url: string) => ({
      context,
      navigation,
      timestamp: ++time,
      redirectCount: 0,
      isBlocked: false,
      request: {
        request: `request-${navigation}`,
        url,
        method: "GET",
        headers: [],
        destination: "iframe",
        bodySize: 0
      }
    })
    const frameInfo = (context: string) => ({
      context,
      parent: page.bidi,
      userContext: "default",
      originalOpener: null,
      clientWindow: "window",
      url: "about:blank",
      children: null
    })
    const addFrame = (context: string) => event("browsingContext.contextCreated", frameInfo(context))
    for (const context of contexts) {
      yield* addFrame(context)
      for (const [navigation, url] of [[`${context}-a`, first], [`${context}-b`, second]] as const) {
        yield* start(context, navigation, url)
        yield* commit(context, navigation, url, "navigate")
      }
    }
    const settle = Effect.gen(function*() {
      for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
      yield* state.buffer.flush
    })
    const traverse = Effect.gen(function*() {
      const fiber = yield* Effect.forkChild(Navigation.traverse(state, page.id, -1))
      yield* settle
      return fiber
    })
    const answer = (reply: "success" | "timeout") =>
      Effect.andThen(
        reply === "success"
          ? Deferred.succeed(replies.at(-1)!, undefined)
          : Deferred.completeWith(replies.at(-1)!, rejected("timeout")),
        settle
      )
    /** The navigation started in the context, the last one. */
    const startedIn = (context: string) => {
      const navigable = state.navigables.get(context as BrowsingContext.BrowsingContext)?.id
      const started = facts.filter((fact) => fact._tag === "NavigationStarted" && fact.navigable === navigable)
      const last = started.at(-1)
      assert(last?._tag === "NavigationStarted")
      return last.navigation
    }
    const result = Effect.fnUntraced(function*(fiber: Fiber.Fiber<Option.Option<PageNavigation.Id>, unknown>) {
      yield* settle
      assert.isDefined(fiber.pollUnsafe(), "the traversal is still waiting")
      return Option.getOrThrow(yield* Fiber.join(fiber))
    })
    const waits = (fiber: Fiber.Fiber<unknown, unknown>) =>
      Effect.map(settle, () => assert.isUndefined(fiber.pollUnsafe(), "the traversal didn't wait"))
    const outcome = (navigation: PageNavigation.Id) => {
      const ended = facts.find((fact) => fact._tag === "NavigationEnded" && fact.navigation === navigation)
      return ended?._tag === "NavigationEnded" ? ended.outcome._tag : undefined
    }
    /** A later traversal that moves the first iframe is still its iframe's. */
    const again = Effect.gen(function*() {
      const fiber = yield* traverse
      yield* start("F1", "again", first)
      yield* commit("F1", "again", first)
      yield* answer("success")
      assert.strictEqual(yield* result(fiber), startedIn("F1"))
    })
    return {
      facts,
      page,
      realm,
      state,
      event,
      start,
      commit,
      history,
      failed,
      request,
      addFrame,
      frameInfo,
      holdReads,
      traverse,
      answer,
      startedIn,
      result,
      waits,
      outcome,
      again
    }
  })

  it.effect("does not credit an iframe reload with the next document's history traversal", () =>
    Effect.gen(function*() {
      const world = yield* framed()
      const fiber = yield* world.traverse
      const resume = world.holdReads()
      yield* world.start("F1", "reload", second)
      yield* world.commit("F1", "reload", second, "reload")
      yield* world.start("F1", "back", first)
      yield* world.commit("F1", "back", first)
      yield* world.answer("success")
      yield* resume
      assert.strictEqual(yield* world.result(fiber), world.startedIn("F1"))
    }))

  it.effect("ignores an iframe traversal that started before the command and committed during it", () =>
    Effect.gen(function*() {
      const world = yield* framed(["F1", "F2"])
      yield* world.start("F1", "previous", first)
      const fiber = yield* world.traverse
      yield* world.commit("F1", "previous", first)
      yield* world.start("F2", "back", first)
      yield* world.commit("F2", "back", first)
      yield* world.answer("success")
      assert.strictEqual(yield* world.result(fiber), world.startedIn("F2"))
    }))

  it.effect("returns the traversal when its iframe immediately replaces the document before the type read", () =>
    Effect.gen(function*() {
      const world = yield* framed()
      const fiber = yield* world.traverse
      const resume = world.holdReads()
      yield* world.start("F1", "back", first)
      const back = world.startedIn("F1")
      yield* world.commit("F1", "back", first)
      yield* world.failed("F1", "back", first)
      const later = "http://a.example/later"
      yield* world.start("F1", "replace", later)
      yield* world.commit("F1", "replace", later, "navigate")
      yield* world.answer("success")
      yield* resume
      assert.strictEqual(yield* world.result(fiber), back)
    }))

  it.effect("returns the iframe traversal when its new document removes the iframe before the type read", () =>
    Effect.gen(function*() {
      const world = yield* framed()
      const fiber = yield* world.traverse
      const resume = world.holdReads("no such frame")
      yield* world.start("F1", "back", first)
      const back = world.startedIn("F1")
      yield* world.commit("F1", "back", first)
      yield* world.event("browsingContext.contextDestroyed", world.frameInfo("F1"))
      yield* world.failed("F1", "back", first)
      yield* world.answer("success")
      yield* resume
      assert.strictEqual(yield* world.result(fiber), back)
    }))

  it.effect("applies a held replaceState before the page's own history traversal with an iframe present", () =>
    Effect.gen(function*() {
      const world = yield* framed()
      yield* world.history("C1", first)
      yield* world.history("C1", second)
      const fiber = yield* world.traverse
      const reserved = world.page.expected.list[0]!.id
      yield* world.history("C1", second + "?scroll")
      yield* world.history("C1", first)
      yield* world.answer("success")
      assert.strictEqual(yield* world.result(fiber), reserved)
      assert.strictEqual(world.page.document!.url, first)
    }))

  for (const reply of ["success", "timeout"] as const) {
    it.effect(`returns the navigation of the iframe that went back, with a ${reply} reply`, () =>
      Effect.gen(function*() {
        const world = yield* framed()
        const fiber = yield* world.traverse
        yield* world.start("F1", "back", first)
        // A slow server's commit comes after the reply
        if (reply === "success") yield* world.commit("F1", "back", first)
        yield* world.answer(reply)
        if (reply === "timeout") {
          yield* world.waits(fiber)
          yield* world.commit("F1", "back", first)
        }
        assert.strictEqual(yield* world.result(fiber), world.startedIn("F1"))
        assert.isEmpty(world.page.expected.list)
        assert.isUndefined(world.page.restoring)
        assert.isFalse(world.page.restorationAmbiguous)
        yield* world.again
      }))
  }

  it.effect("waits after a timeout reply for an iframe that hasn't started yet", () =>
    Effect.gen(function*() {
      const world = yield* framed()
      const fiber = yield* world.traverse
      yield* world.answer("timeout")
      yield* world.waits(fiber)
      yield* world.start("F1", "back", first)
      yield* world.commit("F1", "back", first)
      assert.strictEqual(yield* world.result(fiber), world.startedIn("F1"))
    }))

  for (const type of ["navigate", "reload"] as const) {
    for (const when of ["before", "between", "after"] as const) {
      it.effect(`passes over another iframe's ${type} committed ${when} the traversal's messages`, () =>
        Effect.gen(function*() {
          const world = yield* framed(["F1", "F2"])
          const fiber = yield* world.traverse
          const other = Effect.andThen(
            world.start("F2", "other", second),
            world.commit("F2", "other", second, type)
          )
          if (when === "before") yield* other
          yield* world.start("F1", "back", first)
          if (when === "between") yield* other
          yield* world.commit("F1", "back", first)
          if (when === "after") yield* other
          yield* world.answer("success")
          assert.strictEqual(yield* world.result(fiber), world.startedIn("F1"))
        }))
    }
  }

  it.effect("returns the first to start of the iframes that went back", () =>
    Effect.gen(function*() {
      const world = yield* framed(["F1", "F2"])
      const fiber = yield* world.traverse
      yield* world.start("F1", "one", first)
      yield* world.start("F2", "two", first)
      yield* world.commit("F2", "two", first)
      yield* world.answer("timeout")
      yield* world.waits(fiber)
      yield* world.commit("F1", "one", first)
      assert.strictEqual(yield* world.result(fiber), world.startedIn("F1"))
    }))

  it.effect("passes over an iframe created during the traversal", () =>
    Effect.gen(function*() {
      const world = yield* framed()
      const fiber = yield* world.traverse
      yield* world.addFrame("F3")
      yield* world.start("F3", "new", first)
      yield* world.commit("F3", "new", first)
      yield* world.answer("timeout")
      yield* world.waits(fiber)
      yield* world.start("F1", "back", first)
      yield* world.commit("F1", "back", first)
      assert.strictEqual(yield* world.result(fiber), world.startedIn("F1"))
    }))

  for (const reply of ["success", "timeout"] as const) {
    it.effect(`returns the iframe's same-document traversal, with a ${reply} reply`, () =>
      Effect.gen(function*() {
        const world = yield* framed()
        yield* world.history("F1", `${second}&pushed`)
        const fiber = yield* world.traverse
        yield* world.history("F1", second)
        yield* world.answer(reply)
        assert.strictEqual(yield* world.result(fiber), world.startedIn("F1"))
        assert.strictEqual(world.outcome(world.startedIn("F1")), "SameDocument")
      }))
  }

  it.effect("returns an iframe that went back over the page's own replaceState", () =>
    Effect.gen(function*() {
      const world = yield* framed()
      const fiber = yield* world.traverse
      yield* world.history("C1", "http://p.example/replaced")
      yield* world.start("F1", "back", first)
      yield* world.commit("F1", "back", first)
      yield* world.answer("success")
      assert.strictEqual(yield* world.result(fiber), world.startedIn("F1"))
      assert.strictEqual(world.page.document!.url, "http://p.example/replaced")
      assert.isEmpty(world.page.expected.list)
    }))

  it.effect("keeps the traversal the page's when its start comes after an iframe's", () =>
    Effect.gen(function*() {
      const world = yield* framed()
      const fiber = yield* world.traverse
      const reserved = world.page.expected.list[0]!.id
      yield* world.start("F1", "back", first)
      yield* world.answer("timeout")
      yield* world.waits(fiber)
      yield* world.start("C1", "page", "http://p.example/")
      assert.strictEqual(yield* world.result(fiber), reserved)
      yield* world.commit("C1", "page", "http://p.example/")
      assert.strictEqual(world.outcome(reserved), "Committed")
    }))

  it.effect("returns an iframe whose dismissed prompt canceled its traversal", () =>
    Effect.gen(function*() {
      const world = yield* framed()
      const fiber = yield* world.traverse
      const prompt = { context: "F1", type: "beforeunload" }
      yield* world.event("browsingContext.userPromptOpened", {
        ...prompt,
        userContext: "default",
        handler: "ignore",
        message: ""
      })
      yield* world.start("F1", "back", "")
      yield* world.event("browsingContext.userPromptClosed", { ...prompt, userContext: "default", accepted: false })
      yield* world.failed("F1", "back", "")
      yield* world.answer("timeout")
      const navigation = yield* world.result(fiber)
      assert.strictEqual(navigation, world.startedIn("F1"))
      assert.strictEqual(world.outcome(navigation), "Canceled")
      yield* world.again
    }))

  it.effect("returns an iframe whose accepted prompt let it go back", () =>
    Effect.gen(function*() {
      const world = yield* framed()
      const fiber = yield* world.traverse
      const prompt = { context: "F1", type: "beforeunload" }
      yield* world.event("browsingContext.userPromptOpened", {
        ...prompt,
        userContext: "default",
        handler: "ignore",
        message: ""
      })
      yield* world.start("F1", "back", "")
      yield* world.event("browsingContext.userPromptClosed", { ...prompt, userContext: "default", accepted: true })
      yield* world.commit("F1", "back", first)
      yield* world.answer("success")
      assert.strictEqual(yield* world.result(fiber), world.startedIn("F1"))
    }))

  for (const ending of ["aborted", "204"] as const) {
    it.effect(`returns an iframe whose traversal's request was ${ending}`, () =>
      Effect.gen(function*() {
        const world = yield* framed()
        const fiber = yield* world.traverse
        yield* world.start("F1", "back", first)
        const request = world.request("F1", "back", first)
        yield* world.event("network.beforeRequestSent", request)
        yield* world.answer("timeout")
        yield* world.waits(fiber)
        if (ending === "204") {
          const response = {
            url: first,
            status: 204,
            statusText: "",
            protocol: "HTTP/1.1",
            headers: [],
            fromCache: false
          }
          yield* world.event("network.responseStarted", { ...request, response })
        }
        yield* world.event("network.fetchError", { ...request, errorText: "NS_ERROR_ABORT" })
        if (ending === "aborted") yield* world.failed("F1", "back", first)
        const navigation = yield* world.result(fiber)
        assert.strictEqual(navigation, world.startedIn("F1"))
        assert.strictEqual(world.outcome(navigation), ending === "204" ? "NoContent" : "Failed")
        yield* world.again
      }))
  }

  it.effect("returns an iframe removed while its request is held", () =>
    Effect.gen(function*() {
      const world = yield* framed()
      const fiber = yield* world.traverse
      yield* world.start("F1", "back", first)
      const navigation = world.startedIn("F1")
      yield* world.event("browsingContext.contextDestroyed", world.frameInfo("F1"))
      yield* world.failed("F1", "back", first)
      yield* world.answer("success")
      assert.strictEqual(yield* world.result(fiber), navigation)
    }))

  it.effect("returns no iframe where two end with no document", () =>
    Effect.gen(function*() {
      const world = yield* framed(["F1", "F2"])
      const fiber = yield* world.traverse
      const reserved = world.page.expected.list[0]!.id
      for (const context of ["F1", "F2"]) {
        yield* world.start(context, `${context}-back`, first)
        yield* world.event("browsingContext.contextDestroyed", world.frameInfo(context))
      }
      yield* world.answer("success")
      assert.strictEqual(yield* world.result(fiber), reserved)
    }))

  for (const ending of ["a goto", "a second back()", "the page closing", "the caller's deadline"] as const) {
    it.effect(`stops waiting for an iframe at ${ending}`, () =>
      Effect.gen(function*() {
        const world = yield* framed()
        const fiber = yield* world.traverse
        const reserved = world.page.expected.list[0]!.id
        yield* world.answer("timeout")
        yield* world.waits(fiber)
        if (ending === "the caller's deadline") {
          yield* Fiber.interrupt(fiber)
        } else {
          if (ending === "a goto") {
            yield* Effect.forkChild(Navigation.navigate(world.state, world.page.id, "http://p.example/next", {
              referrer: Option.none(),
              referrerPolicy: Option.none()
            }))
          } else if (ending === "a second back()") {
            const next = yield* world.traverse
            yield* Fiber.interrupt(next)
          } else {
            yield* world.event("browsingContext.contextDestroyed", { ...world.frameInfo("C1"), parent: null })
          }
          assert.strictEqual(yield* world.result(fiber), reserved)
        }
        assert.isUndefined(world.page.restoring)
        assert.isEmpty(world.page.traversalCommands)
        if (ending !== "the page closing") yield* world.again
      }))
  }
})

it.effect("delivers a WebSocket message whose realm arrives while the root session is resyncing", () =>
  Effect.gen(function*() {
    const browser = yield* makeBrowser
    const snapshot = yield* Deferred.make<ProtocolClient.Synced>()
    const handlers = Evaluation.register(Kit.handlers<State.Event>())
    let state!: State.State
    const resyncing = yield* Deferred.make<void>()
    const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire, {
      fold: (control) => {
        return {
          events: handlers.events,
          apply: (_session, method, params) =>
            Effect.sync(() => handlers.apply(method, params, { state })).pipe(
              Effect.andThen(Effect.suspend(() => state.buffer.flush))
            ),
          lost: (session) =>
            Effect.sync(() => {
              control.sync(session, Deferred.await(snapshot))
              Deferred.doneUnsafe(resyncing, Effect.void)
            }),
          ended: () => Effect.void
        }
      }
    })
    const fixture = yield* withPage({}, {}, client.root)
    state = fixture.state
    const received: Array<string> = []
    const bridge: Adapter.HostBridge = {
      name: "test-channel",
      token: "token",
      scope: yield* Effect.scope,
      captured: () => Effect.void,
      receive: (_realm, _payload, _origin, _ownership) => {
        received.push("message")
        return true
      },
      ended: () => {},
      failed: () => {}
    }
    const preparing = yield* HostBridge.prepare(
      state,
      { _tag: "UserContext", context: state.defaultContext },
      bridge
    ).pipe(Effect.forkChild)
    const command = yield* browser.next
    yield* browser.receive({
      type: "success",
      id: command.id,
      result: { type: "success", realm: "R1", result: { type: "undefined" } }
    })
    yield* Fiber.join(preparing)
    // The adapter's integrity-loss hook holds this same root session until its snapshot completes.
    yield* browser.receive({ type: "event", method: "script.realmCreated", params: { realm: 42 } })
    yield* Deferred.await(resyncing)
    const observed = yield* client.root.subscribe(Script.message)
    yield* browser.receive({
      type: "event",
      method: "script.realmCreated",
      params: { realm: "R2", context: fixture.page.bidi, type: "window", origin: "null" }
    })
    yield* browser.receive({
      type: "event",
      method: "script.message",
      params: { channel: bridge.name, data: { type: "string", value: "{}" }, source: { realm: "R2" } }
    })
    yield* observed.pipe(Stream.take(1), Stream.runDrain)
    yield* Effect.yieldNow
    yield* Deferred.succeed(snapshot, { through: 0, apply: Effect.void })
    yield* client.root.drainObserved
    assert.isTrue(state.realms.has("R2" as Script.Realm))
    assert.deepStrictEqual(received, ["message"])
  }).pipe(Effect.scoped))

/**
 * A host bridge on a root session fed by a fake browser, for realms whose messages come before they're announced, with
 * a null context, as a `window.open()` popup's do on Firefox 158.
 */
const unannouncedBridge = Effect.fnUntraced(function*(resyncFromTree = false) {
  const browser = yield* makeBrowser
  const handlers = Evaluation.register(Contexts.register(Kit.handlers<State.Event>()))
  let state!: State.State
  const client = yield* ProtocolClient.make(browser.transport, BidiWire.wire, {
    fold: (control) => ({
      events: handlers.events,
      apply: (_session, method, params, received) =>
        Effect.sync(() => handlers.apply(method, params, { state, received })).pipe(
          Effect.andThen(Effect.suspend(() => state.buffer.flush))
        ),
      lost: (session) =>
        Effect.sync(() => {
          if (!resyncFromTree) return control.sync(session, Effect.succeed({ through: 0, apply: Effect.void }))
          // As in the adapter, the tree covers events through its reply's receive sequence.
          control.sync(
            session,
            Effect.map(session.sendSequenced(BrowsingContext.getTree({})), ({ received, result }) => ({
              through: received,
              apply: Effect.suspend(() => {
                Tree.reconcile(state, result)
                return state.buffer.flush
              })
            }))
          )
        }),
      ended: () => Effect.void
    })
  })
  const fixture = yield* withPage({}, {}, client.root)
  state = fixture.state
  const received: Array<string> = []
  const failures: Array<Target.RealmId> = []
  const disowned: Array<unknown> = []
  const gate = yield* Deferred.make<void>()
  const barriers = new Map<string, Deferred.Deferred<void>>()
  const scope = yield* Scope.make()
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
  const bridge: Adapter.HostBridge = {
    name: "test-channel",
    token: "test-token",
    scope,
    captured: (realm, _handle, isAlive) =>
      // The known realm's capture holds the bridge until the gate opens; an unannounced one's is recorded
      realm === fixture.realm.id
        ? Deferred.await(gate)
        : Effect.sync(() => void received.push(isAlive?.() === false ? "captured-dead" : "captured")),
    receive: (_realm, payload) => {
      state.buffer.start(Effect.flatMap(payload, (value) =>
        Effect.sync(() => {
          const barrier = barriers.get(value)
          if (barrier === undefined) received.push(value)
          else Deferred.doneUnsafe(barrier, Effect.void)
        })))
      return true
    },
    ended: () => {},
    failed: (realm) => void failures.push(realm)
  }
  const preparing = yield* HostBridge.prepare(state, { _tag: "Browser" }, bridge).pipe(Effect.forkChild)
  const command = yield* browser.next
  yield* browser.receive({
    type: "success",
    id: command.id,
    result: { type: "success", realm: fixture.realm.bidi, result: { type: "undefined" } }
  })
  yield* Fiber.join(preparing)
  const queries = yield* Queue.unbounded<{ readonly method: string; readonly id: number }>()
  yield* Effect.gen(function*() {
    while (true) {
      const command = yield* browser.next
      if (command.method === "browsingContext.getTree" || command.method === "script.getRealms") {
        yield* Queue.offer(queries, command)
        continue
      }
      if (command.method === "script.evaluate") {
        // The adopted tab's readiness query must not stop the fake browser from accepting later disowns.
        yield* browser.receive({
          type: "success",
          id: command.id,
          result: { type: "success", realm: "early", result: { type: "string", value: "loading" } }
        })
        continue
      }
      assert.strictEqual(command.method, "script.disown")
      disowned.push(command.params)
      yield* browser.receive({ type: "success", id: command.id, result: {} })
    }
  }).pipe(Effect.forkScoped)
  const message = (data: unknown, realm = "early", context: string | null = null) =>
    browser.receive({
      type: "event",
      method: "script.message",
      params: { channel: bridge.name, data, source: { realm, context } }
    })
  const string = (value: string) => ({ type: "string", value })
  const object = (handle: string) => ({ type: "object", handle })
  /** Waits until the bridge has read every message sent before. */
  const drain = Effect.fnUntraced(function*(name: string) {
    const barrier = yield* Deferred.make<void>()
    barriers.set(name, barrier)
    yield* message(string(name), fixture.realm.bidi, fixture.page.bidi)
    yield* Deferred.await(barrier)
  })
  const announce = browser.receive({
    type: "event",
    method: "script.realmCreated",
    params: { realm: "early", type: "dedicated-worker", origin: "null", owners: [fixture.realm.bidi] }
  })
  const destroy = browser.receive({ type: "event", method: "script.realmDestroyed", params: { realm: "early" } })
  const settle = Effect.gen(function*() {
    for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow
  })
  return {
    browser,
    answer: Effect.fnUntraced(function*(method: string, result: unknown) {
      const command = yield* Queue.take(queries)
      assert.strictEqual(command.method, method)
      yield* browser.receive({ type: "success", id: command.id, result })
    }),
    state,
    fixture,
    scope,
    gate,
    received,
    failures,
    disowned,
    message,
    string,
    object,
    drain,
    announce,
    destroy,
    settle
  }
})

it.effect("delivers a reference and a string sent before their realm is announced once each, in order", () =>
  Effect.gen(function*() {
    const bridge = yield* unannouncedBridge()
    yield* bridge.message(bridge.object("reference"))
    yield* bridge.message(bridge.string("ready"))
    yield* bridge.drain("read")
    assert.deepStrictEqual(bridge.received, [])
    yield* bridge.announce
    yield* bridge.drain("delivered")
    yield* bridge.settle
    assert.deepStrictEqual(bridge.received, ["captured", "ready"])
    assert.deepStrictEqual(bridge.failures, [])
  }).pipe(Effect.scoped))

for (const reads of ["before", "after"] as const) {
  it.effect(`keeps nothing of a realm destroyed unannounced, read ${reads} the fold took its destruction`, () =>
    Effect.gen(function*() {
      const bridge = yield* unannouncedBridge()
      if (reads === "after") {
        yield* bridge.message(bridge.object("gate"), bridge.fixture.realm.bidi, bridge.fixture.page.bidi)
      }
      yield* bridge.message(bridge.object("reference"))
      yield* bridge.message(bridge.string("ready"))
      if (reads === "before") yield* bridge.drain("read")
      yield* bridge.destroy
      yield* bridge.settle
      yield* Deferred.succeed(bridge.gate, undefined)
      yield* bridge.drain("destroyed")
      // No browser announces a destroyed realm: it would deliver whatever was still kept
      yield* bridge.announce
      yield* bridge.drain("announced")
      yield* Scope.close(bridge.scope, Exit.void)
      yield* bridge.settle
      assert.deepStrictEqual(bridge.received, [])
      assert.deepStrictEqual(bridge.disowned, [])
    }).pipe(Effect.scoped))
}

it.effect("fails a realm that loses a message to one realm's bound, and delivers nothing of it", () =>
  Effect.gen(function*() {
    const bridge = yield* unannouncedBridge()
    // 4096 messages fill the bound, so the announced realm loses its last
    for (let i = 0; i < 4095; i++) yield* bridge.message(bridge.string("kept"))
    yield* bridge.message(bridge.object("reference"))
    yield* bridge.message(bridge.string("lost"))
    yield* bridge.drain("read")
    yield* bridge.announce
    yield* bridge.drain("delivered")
    yield* bridge.settle
    assert.deepStrictEqual(bridge.received, [])
    assert.deepStrictEqual(bridge.failures, [bridge.state.realms.get("early" as Script.Realm)!.id])
    assert.deepStrictEqual(bridge.disowned, [{ handles: ["reference"], target: { realm: "early" } }])
  }).pipe(Effect.scoped))

it.effect("gives up the realm parked longest when all unannounced realms' bound is full", () =>
  Effect.gen(function*() {
    const bridge = yield* unannouncedBridge()
    yield* bridge.message(bridge.object("oldest"), "other")
    for (let i = 0; i < 4095; i++) yield* bridge.message(bridge.string("kept"), "other")
    yield* bridge.message(bridge.object("reference"))
    yield* bridge.message(bridge.string("ready"))
    yield* bridge.drain("read")
    yield* bridge.announce
    yield* bridge.browser.receive({
      type: "event",
      method: "script.realmCreated",
      params: { realm: "other", type: "dedicated-worker", origin: "null", owners: [bridge.fixture.realm.bidi] }
    })
    yield* bridge.drain("delivered")
    yield* bridge.settle
    assert.deepStrictEqual(bridge.received, ["captured", "ready"])
    assert.deepStrictEqual(bridge.failures, [bridge.state.realms.get("other" as Script.Realm)!.id])
    assert.deepStrictEqual(bridge.disowned, [{ handles: ["oldest"], target: { realm: "other" } }])
  }).pipe(Effect.scoped))

it.effect("disowns what it keeps for an unannounced realm when the bridge closes", () =>
  Effect.gen(function*() {
    const bridge = yield* unannouncedBridge()
    yield* bridge.message(bridge.object("reference"))
    yield* bridge.drain("read")
    yield* Scope.close(bridge.scope, Exit.void)
    yield* bridge.settle
    assert.deepStrictEqual(bridge.disowned, [{ handles: ["reference"], target: { realm: "early" } }])
  }).pipe(Effect.scoped))

it.effect("frees the shared bridge limit when a resync snapshot covers an unannounced realm's destruction", () =>
  Effect.gen(function*() {
    const bridge = yield* unannouncedBridge(true)
    // Fill the shared limit without overflowing it. The realm ends before Firefox announces it.
    for (let i = 0; i < 4096; i++) yield* bridge.message(bridge.string("kept"), "temporary")
    yield* bridge.drain("parked")
    yield* bridge.browser.receive({ type: "event", method: "script.realmCreated", params: { realm: 42 } })
    yield* bridge.browser.receive({ type: "event", method: "script.realmDestroyed", params: { realm: "temporary" } })
    yield* bridge.answer("browsingContext.getTree", {
      contexts: [{
        context: bridge.fixture.page.bidi,
        userContext: "default",
        originalOpener: null,
        parent: null,
        children: [],
        clientWindow: "window",
        url: "about:blank"
      }]
    })
    yield* bridge.state.root().drainObserved
    yield* bridge.message(bridge.object("reference"))
    yield* bridge.message(bridge.string("ready"))
    yield* bridge.drain("read")
    yield* bridge.announce
    yield* bridge.drain("delivered")
    yield* bridge.settle
    assert.deepStrictEqual(bridge.failures, [])
    assert.deepStrictEqual(bridge.received, ["captured", "ready"])
  }).pipe(Effect.scoped))

it.effect("keeps known bridge realms working when script.realmDestroyed fails to decode", () =>
  Effect.gen(function*() {
    const bridge = yield* unannouncedBridge()
    yield* bridge.drain("known")
    yield* bridge.browser.receive({ type: "event", method: "script.realmDestroyed", params: { realm: 42 } })
    yield* bridge.drain("still receiving")
    yield* bridge.settle
    assert.deepStrictEqual(bridge.failures, [])
  }).pipe(Effect.scoped))

for (
  const outcome of [
    "survives",
    "ends",
    "ends while the shared limit fills",
    "overflows before its announcement",
    "is hidden then adopted"
  ] as const
) {
  it.effect(`keeps early and deferred messages together when a held tab's realm ${outcome}`, () =>
    Effect.gen(function*() {
      const bridge = yield* unannouncedBridge()
      const info = {
        context: "held-tab",
        userContext: "default",
        originalOpener: null,
        parent: null,
        children: null,
        clientWindow: "window",
        url: "about:blank"
      }
      yield* bridge.message(bridge.object("reference"))
      const overflow = outcome === "overflows before its announcement"
      if (overflow) {
        // With the reference already parked, the last string exceeds the limit.
        for (let i = 0; i < 4096; i++) yield* bridge.message(bridge.string("early"))
      }
      yield* bridge.drain("parked")
      yield* bridge.browser.receive({ type: "event", method: "browsingContext.contextCreated", params: info })
      yield* bridge.browser.receive({
        type: "event",
        method: "script.realmCreated",
        params: { realm: "early", type: "window", context: info.context, origin: "null" }
      })
      yield* bridge.message(bridge.string("ready"), "early", info.context)
      yield* bridge.drain("deferred")
      const full = outcome === "ends while the shared limit fills"
      if (outcome === "ends" || full) yield* bridge.destroy
      yield* bridge.drain("before tree")
      yield* bridge.settle
      assert.deepStrictEqual(bridge.received, [])
      const existing = { ...info, context: bridge.fixture.page.bidi }
      if (outcome === "is hidden then adopted") {
        // A tree that omits the context drops its whole recording. A later tree adopts it from a snapshot.
        yield* bridge.answer("browsingContext.getTree", { contexts: [existing] })
        yield* bridge.settle
        yield* bridge.browser.receive({
          type: "event",
          method: "browsingContext.contextCreated",
          params: { ...info, context: "next-preload" }
        })
        yield* bridge.answer("browsingContext.getTree", { contexts: [existing, info] })
        yield* bridge.answer("browsingContext.getTree", { contexts: [info] })
        yield* bridge.answer("script.getRealms", {
          realms: [{ realm: "early", type: "window", context: info.context, origin: "null" }]
        })
        yield* bridge.settle
        assert.isTrue(bridge.state.realms.has("early" as Script.Realm))
        assert.deepStrictEqual(bridge.received, [])
        return
      }
      if (full) {
        // Hold delivery of RealmAdded through the replay. The bridge can read queued messages while the
        // sink is still delivering the facts of the tab whose realm has already ended.
        yield* bridge.message(bridge.object("gate"), bridge.fixture.realm.bidi, bridge.fixture.page.bidi)
        yield* bridge.message(bridge.object("oldest"), "other")
        for (let i = 0; i < 4095; i++) yield* bridge.message(bridge.string("kept"), "new")
        yield* bridge.browser.delivered
        yield* bridge.state.root().drainObserved
        const release = bridge.state.buffer.hold()
        const ended = yield* Deferred.make<void>()
        bridge.state.realmEnds.add(() => void Deferred.doneUnsafe(ended, Effect.void))
        yield* bridge.answer("browsingContext.getTree", { contexts: [existing, info] })
        yield* Deferred.await(ended)
        assert.isFalse(bridge.state.realms.has("early" as Script.Realm))
        yield* Deferred.succeed(bridge.gate, undefined)
        yield* bridge.drain("full")
        yield* bridge.settle
        assert.deepStrictEqual(bridge.disowned, [])
        yield* bridge.message(bridge.string("last"), "new")
        yield* bridge.drain("evicted")
        assert.deepStrictEqual(bridge.received, [])
        release(() => {})
        yield* bridge.state.buffer.flush
        yield* bridge.settle
        assert.deepStrictEqual(bridge.disowned, [{ handles: ["oldest"], target: { realm: "other" } }])
        assert.deepStrictEqual(bridge.failures, [])
      } else {
        yield* bridge.answer("browsingContext.getTree", { contexts: [existing, info] })
        yield* bridge.settle
      }
      if (overflow) {
        yield* bridge.message(bridge.string("live"), "early", info.context)
        yield* bridge.drain("after replay")
        assert.deepStrictEqual(bridge.failures, [bridge.state.realms.get("early" as Script.Realm)!.id])
        assert.deepStrictEqual(bridge.received, [])
        assert.deepStrictEqual(bridge.disowned, [{ handles: ["reference"], target: { realm: "early" } }])
        return
      }
      assert.deepStrictEqual(bridge.received, ["captured", "ready"])
    }).pipe(Effect.scoped))
}

describe("BiDi requests of a removed navigable", () => {
  it.effect("forgets one Firefox reports no end for once enough newer ones have ended", () =>
    Effect.gen(function*() {
      const { page, state } = yield* withPage()
      const url = "http://example.test/held"
      Network.register(Kit.handlers<State.Event>()).apply("network.beforeRequestSent", {
        context: "C1",
        navigation: null,
        url,
        timestamp: 1,
        redirectCount: 0,
        isBlocked: false,
        request: { request: "held", url, method: "GET", headers: [], destination: "", bodySize: 0 }
      }, { state })
      const hop = state.requests.get("held")!.hop
      Tree.removeNavigable(state, page, new Target.PageClosed({ by: "script" }), "test")
      for (let i = 0; i < Retired.finishedRequests; i++) state.retire(`later ${i}`)
      assert.isFalse(state.requests.has("held"))
      assert.isFalse(state.hops.has(hop))
    }).pipe(Effect.scoped))
})

/**
 * A page whose navigations the page starts itself. Firefox restores one from its back/forward cache with a new main
 * realm and no commit; `answer` is what that realm says of its document once `release` lets it.
 */
const navigatedByPage = Effect.fnUntraced(function*(
  answer: readonly [href: string, state: string],
  /** When the window's document was made, as Strider's world reads it; the navigations start at 1000. */
  origin = 10
) {
  const answered = yield* Deferred.make<void>()
  const asked: Array<string> = []
  const root = {
    key: undefined,
    send: (command: { method: string; params: { target?: { sandbox?: string } } }) => {
      if (command.method !== "script.evaluate") return Effect.never
      asked.push(command.method)
      if (command.params.target?.sandbox !== undefined) {
        return Effect.succeed({ type: "success", realm: "S2", result: { type: "number", value: origin } })
      }
      return Effect.as(Deferred.await(answered), {
        type: "success",
        realm: "R2",
        result: {
          type: "array",
          value: [
            { type: "string", value: answer[0] },
            { type: "string", value: answer[1] }
          ]
        }
      })
    },
    sendSequenced: (command: { method: string }) =>
      Effect.succeed({
        result: command.method === "browsingContext.getTree" ? { contexts: [] } : { realms: [] },
        received: 100
      }),
    drainObserved: Effect.void
  } as unknown as ProtocolClient.Session
  const world = yield* withPage({}, {}, root)
  const { facts, page, state } = world
  const handlers = Network.register(
    Contexts.register(Evaluation.register(Navigation.register(Kit.handlers<State.Event>())))
  )
  const settle = Effect.gen(function*() {
    for (let turn = 0; turn < 50; turn++) {
      yield* state.buffer.flush
      yield* Effect.yieldNow
    }
  })
  const event = (method: string, params: unknown) =>
    Effect.suspend(() => {
      handlers.apply(method, params, { state })
      return settle
    })
  const navigation = (id: string, url: string) => ({ context: page.bidi, navigation: id, url, timestamp: 1000 })
  const documentRequest = (id: string, url: string) => ({
    ...navigation(id, url),
    redirectCount: 0,
    isBlocked: false,
    request: { request: id, url, method: "GET", headers: [], destination: "document", bodySize: 0 }
  })
  return {
    ...world,
    asked,
    event,
    settle,
    start: (id: string, url: string) => event("browsingContext.navigationStarted", navigation(id, url)),
    commit: (id: string, url: string) => event("browsingContext.navigationCommitted", navigation(id, url)),
    request: (id: string, url: string) => event("network.beforeRequestSent", documentRequest(id, url)),
    drop: (id: string, url: string) =>
      event("network.fetchError", { ...documentRequest(id, url), errorText: "NS_BINDING_ABORTED" }),
    realmCreated: (realm: string) =>
      event("script.realmCreated", { realm, context: page.bidi, type: "window", origin: "null" }),
    realmDestroyed: (realm: string) => event("script.realmDestroyed", { realm }),
    release: Effect.andThen(Deferred.succeed(answered, undefined), settle),
    outcomes: () => facts.flatMap((fact) => fact._tag === "NavigationEnded" ? [fact.outcome._tag] : [])
  }
})

describe("BidiAdapter state: a restore the page starts itself", () => {
  it.effect("commits the restored document once its realm answers with no commit", () =>
    Effect.gen(function*() {
      const world = yield* navigatedByPage(["http://past.example/", "complete"])
      yield* world.start("N1", "http://past.example/")
      yield* world.realmDestroyed("R1")
      yield* world.realmCreated("R2")
      yield* world.release
      assert.deepStrictEqual(world.outcomes(), ["Restored"])
      assert.strictEqual(world.page.document!.url, "http://past.example/")
      assert.isFalse(world.page.restorationAmbiguous)
    }))

  const blank = Effect.fnUntraced(function*(announced: string, origin: number, left: boolean) {
    const world = yield* navigatedByPage(["about:blank", "complete"], origin)
    if (left) world.page.past.set("http://past.example/", { id: world.document.id, urls: new Set() })
    yield* world.start("N1", announced)
    yield* world.realmDestroyed("R1")
    yield* world.realmCreated("R2")
    yield* world.release
    return world
  })

  it.effect("restores an about:blank announced at it, older than the navigation", () =>
    Effect.gen(function*() {
      const world = yield* blank("about:blank", 600, true)
      assert.deepStrictEqual(world.outcomes(), ["Restored"])
    }))

  for (
    const [name, announced, origin, left] of [
      ["the temporary one shown before another page", "http://next.example/", 600, true],
      ["a new one the navigation goes to", "about:blank", 999, true],
      ["one a page that has left no document shows", "about:blank", 600, false]
    ] as const
  ) {
    it.effect(`waits for the commit past an about:blank: ${name}`, () =>
      Effect.gen(function*() {
        const world = yield* blank(announced, origin, left)
        assert.deepStrictEqual(world.outcomes(), [])
        yield* world.commit("N1", announced)
        assert.deepStrictEqual(world.outcomes(), ["Committed"])
      }))
  }

  it.effect("restores a document whose old realm ends after the new one has answered", () =>
    Effect.gen(function*() {
      const world = yield* navigatedByPage(["http://past.example/", "complete"])
      yield* world.start("N1", "http://past.example/")
      yield* world.realmCreated("R2")
      yield* world.release
      assert.deepStrictEqual(world.outcomes(), [])
      yield* world.realmDestroyed("R1")
      assert.deepStrictEqual(world.outcomes(), ["Restored"])
    }))

  it.effect("takes a document committed before its realm answers for a new one", () =>
    Effect.gen(function*() {
      const world = yield* navigatedByPage(["http://next.example/", "complete"])
      yield* world.start("N1", "http://next.example/")
      yield* world.realmDestroyed("R1")
      yield* world.realmCreated("R2")
      yield* world.commit("N1", "http://next.example/")
      yield* world.release
      assert.deepStrictEqual(world.outcomes(), ["Committed"])
    }))

  it.effect("ends the navigation a restore overtook as superseded", () =>
    Effect.gen(function*() {
      const world = yield* navigatedByPage(["http://past.example/", "complete"])
      const url = "http://next.example/"
      const navigate = yield* Navigation.navigate(world.state, world.page.id, url, {
        referrer: Option.none(),
        referrerPolicy: Option.none()
      }).pipe(Effect.forkChild)
      yield* world.settle
      yield* world.start("N1", url)
      yield* world.realmDestroyed("R1")
      yield* world.realmCreated("R2")
      yield* world.release
      assert.deepStrictEqual(world.outcomes(), ["Superseded", "Restored"])
      assert.strictEqual(world.page.document!.url, "http://past.example/")
      yield* Fiber.interrupt(navigate)
    }))

  // The page, dropping its request, is asked whether anything replaced the navigation, and answers before the
  // restored realm says what it is
  const dropped = Effect.fnUntraced(function*(realms: "replaced" | "kept" | "added") {
    const world = yield* navigatedByPage(["http://past.example/", "complete"])
    const url = "http://next.example/"
    yield* world.start("N1", url)
    yield* world.request("N1", url)
    if (realms === "replaced") yield* world.realmDestroyed("R1")
    if (realms !== "kept") yield* world.realmCreated("R2")
    yield* world.drop("N1", url)
    return world
  })

  it.effect("waits for the restored realm before failing a navigation whose request was dropped", () =>
    Effect.gen(function*() {
      const world = yield* dropped("replaced")
      assert.deepStrictEqual(world.outcomes(), [])
      yield* world.release
      assert.deepStrictEqual(world.outcomes(), ["Superseded", "Restored"])
      assert.strictEqual(world.page.document!.url, "http://past.example/")
    }))

  for (
    const [name, realms] of [
      ["with no new realm", "kept"],
      ["without waiting for a new realm given to a window that keeps its old one", "added"]
    ] as const
  ) {
    it.effect(`fails a navigation whose request was dropped ${name}`, () =>
      Effect.gen(function*() {
        const world = yield* dropped(realms)
        assert.deepStrictEqual(world.outcomes(), ["Failed"])
      }))
  }

  it.effect("does not take a window's new realm after a download for a restore", () =>
    Effect.gen(function*() {
      const world = yield* navigatedByPage(["about:blank", "complete"])
      yield* world.start("N1", "http://past.example/file")
      yield* world.realmCreated("R2")
      yield* world.release
      assert.deepStrictEqual(world.outcomes(), [])
      yield* world.event("browsingContext.downloadWillBegin", {
        context: world.page.bidi,
        navigation: "N1",
        url: "http://past.example/file",
        timestamp: 1001,
        download: "D1",
        suggestedFilename: "file.txt"
      })
      assert.deepStrictEqual(world.outcomes(), ["Download"])
      assert.isFalse(world.page.restorationAmbiguous)
      assert.isUndefined(world.page.restoring)
    }))

  it.effect("gives way to a traversal command sent while a page's own navigation is in flight", () =>
    Effect.gen(function*() {
      const world = yield* navigatedByPage(["http://past.example/", "complete"])
      yield* world.start("N1", "http://next.example/")
      yield* Navigation.traverse(world.state, world.page.id, -1).pipe(Effect.forkChild)
      yield* world.settle
      assert.isFalse(world.page.restorationAmbiguous)
      assert.strictEqual(world.page.traversalCommands.size, 1)
    }))
})

for (
  const { pattern, paused, scheme } of [
    { pattern: "ws://strider.test/**", paused: true, scheme: "" },
    { pattern: "wss://strider.test/**", paused: true, scheme: "s" },
    { pattern: "**/ws", paused: true, scheme: "" },
    { pattern: "http://strider.test/**", paused: false, scheme: "" },
    { pattern: "https://strider.test/**", paused: false, scheme: "s" }
  ]
) {
  it.effect(`reports a WebSocket's handshake by its ws${scheme}: URL, which ${pattern} ${paused ? "pauses" : "doesn't pause"}`, () =>
    Effect.gen(function*() {
      const { state, commands, facts } = yield* withPage()
      const registration = state.ids.registration()
      state.intercepts.set(registration, {
        registration,
        bidi: "handshakes" as State.InterceptEntry["bidi"],
        scope: { _tag: "Browser" },
        globs: [Declarations.glob(pattern)],
        phases: ["request", "response"]
      })
      const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
      const params = {
        context: "C1",
        userContext: "default",
        navigation: null,
        timestamp: 1,
        redirectCount: 0,
        isBlocked: true,
        intercepts: ["handshakes"],
        request: {
          request: "handshake",
          url: `http${scheme}://strider.test/ws`,
          method: "GET",
          headers: [{ name: "Sec-WebSocket-Key", value: { type: "string", value: "key" } }],
          headersSize: 0,
          bodySize: 0,
          destination: "",
          initiatorType: null,
          timings: {}
        }
      }
      handlers.apply("network.beforeRequestSent", params, { state })
      handlers.apply("network.responseStarted", {
        ...params,
        response: {
          url: `http${scheme}://strider.test/ws`,
          status: 101,
          statusText: "Switching Protocols",
          protocol: "http/1.1",
          fromCache: false,
          headers: [],
          headersSize: 0,
          bytesReceived: 0,
          content: { size: 0 }
        }
      }, { state })
      yield* state.buffer.flush
      const url = `ws${scheme}://strider.test/ws`
      const sent = facts.flatMap((fact) => fact._tag === "RequestSent" ? [fact.request] : [])
      assert.deepStrictEqual(sent.map((request) => [request.resourceType, String(request.url)]), [["webSocket", url]])
      const opened = facts.flatMap((fact) =>
        fact._tag === "ObligationOpened" && fact.subject._tag === "PausedRequest" ? [fact.subject] : []
      )
      assert.deepStrictEqual(
        opened.map((subject) => [subject.phase, String(subject.request.url)]),
        paused ? [["request", url], ["response", url]] : []
      )
      const responses = [
        ...facts.flatMap((fact) => fact._tag === "ResponseReceived" ? [fact.response] : []),
        ...opened.flatMap((subject) => Option.toArray(subject.response))
      ]
      assert.deepStrictEqual(responses.map((response) => String(response.url)), [url])
      // One that no pattern pauses goes on at both phases
      assert.strictEqual(
        commands.filter((command) => command.method.startsWith("network.continue")).length,
        paused ? 0 : 2
      )
    }))
}
