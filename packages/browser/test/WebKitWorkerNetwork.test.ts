/** Dedicated-worker request attribution, interception, target scoping, and collector cleanup on stock WebKit. */
import { assert, describe, it } from "@effect/vitest"
import * as Cache from "effect/Cache"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Semaphore from "effect/Semaphore"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as Browser from "../src/Browser.ts"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Fold from "../src/internal/fold.ts"
import * as Network from "../src/internal/webkitAdapter/network.ts"
import * as Obligations from "../src/internal/webkitAdapter/obligations.ts"
import * as State from "../src/internal/webkitAdapter/state.ts"
import * as Tree from "../src/internal/webkitAdapter/tree.ts"
import * as L1Target from "../src/Target.ts"
import type * as Url from "../src/Url.ts"

const fixture = Effect.fnUntraced(function*() {
  const ids = Kit.makeIds()
  const fold = yield* Fold.make({ release: () => Effect.void })
  const facts: Array<Adapter.Fact> = []
  const buffer = yield* Kit.makeFactBuffer((fact) => {
    facts.push(fact)
    return fold.sink(fact)
  })
  buffer.connect({ run: (effect: Effect.Effect<void>) => effect } as never)

  const helpers = yield* Cache.make({
    capacity: 16,
    lookup: (_key: L1Target.RealmId): Effect.Effect<string, Adapter.AdapterError> => Effect.succeed("")
  })
  const anchors = yield* Cache.make({
    capacity: 16,
    lookup: (_key: string): Effect.Effect<string, Adapter.AdapterError> => Effect.succeed("")
  })
  const capabilities = yield* SubscriptionRef.make(new Browser.CapabilitySet({ entries: [] }))
  const handlers = Obligations.register(Network.register(Kit.handlers<State.Event>()))
  const state = State.make({
    connect: {} as Adapter.ConnectOptions,
    handlers,
    ids,
    buffer,
    cleanupScope: yield* Effect.scope,
    control: {} as never,
    root: () => ({ key: "root", ended: Effect.void }) as never,
    capabilities,
    helpers,
    anchors,
    pairing: Semaphore.makeUnsafe(1),
    automation: undefined
  })

  const context: State.ContextEntry = {
    id: ids.userContext(),
    browserContextId: "context-1",
    isDefault: false,
    removing: false,
    requestTiming: new Map(),
    requestSizes: new Map()
  }
  state.contexts.set(context.id, context)
  yield* fold.sink({
    _tag: "UserContextAdded",
    context: context.id,
    isDefault: false,
    requestTiming: true,
    requestSizes: true
  })

  const addPage = Effect.fnUntraced(function*(name: string) {
    const session = { key: `target-${name}`, ended: Effect.void } as State.TargetEntry["session"]
    const proxy = { key: `proxy-${name}`, ended: Effect.void } as State.PageEntry["session"]
    const page: State.PageEntry = {
      event: undefined as unknown as State.Event,
      id: ids.navigable(),
      pageProxyId: `proxy-${name}`,
      session: proxy,
      context,
      retaining: new Set(),
      popup: false,
      ready: Deferred.makeUnsafe(),
      target: undefined,
      provisional: undefined,
      main: undefined as unknown as State.FrameEntry,
      dialog: undefined,
      closing: undefined,
      ended: false
    }
    const target: State.TargetEntry = {
      event: undefined as unknown as State.Event,
      targetId: `page-${name}`,
      session,
      page,
      mainFrameId: undefined,
      provisional: false,
      first: true,
      discoveryGeneration: 0,
      intercepts: new Map(),
      interceptionEnabled: false,
      lastConsole: undefined,
      ended: false
    }
    const main: State.FrameEntry = {
      id: page.id,
      frameId: State.frameKey(target, "0.1"),
      page,
      parent: undefined,
      children: new Set(),
      document: undefined,
      expected: Kit.makeExpectations(),
      navigations: new Map(),
      removed: false
    }
    target.mainFrameId = main.frameId
    Object.assign(page, { main, target })
    const event = State.eventContext(state, session, page, target, undefined)
    target.event = event
    page.event = State.eventContext(state, proxy, page, undefined, undefined)

    state.pages.set(page.id, page)
    state.pagesByProxy.set(page.pageProxyId, page)
    state.targets.set(session, target)
    state.frames.set(main.frameId, main)
    state.navigables.set(main.id, main)

    yield* fold.sink({
      _tag: "PageAdded",
      page: page.id,
      context: context.id,
      kind: "tab",
      origin: { _tag: "Created" },
      url: "http://localhost/" as Url.Url
    })

    const send = (method: string, params: unknown) => buffer.run(() => handlers.apply(method, params, event))
    return { page, target, main, session, event, send }
  })

  const addIframe = Effect.fnUntraced(function*(
    parent: { readonly target: State.TargetEntry; readonly main: State.FrameEntry },
    rawFrameId: string
  ) {
    let frame!: State.FrameEntry
    yield* buffer.run(() => {
      frame = Tree.addFrame(state, State.frameKey(parent.target, rawFrameId), parent.main)
    })
    return frame
  })

  const addWorker = Effect.fnUntraced(function*(
    owner: { readonly page: State.PageEntry; readonly target: State.TargetEntry },
    workerId: string,
    url = "http://localhost/worker.js"
  ) {
    const workerSession = {
      key: `${owner.target.session.key}|${workerId}`,
      ended: Effect.void
    } as State.WorkerEntry["session"]
    const realm: State.RealmEntry = {
      id: ids.realm(),
      session: workerSession,
      contextId: undefined,
      target: owner.target,
      document: undefined,
      world: { _tag: "Main" },
      ended: false,
      pending: false,
      held: []
    }
    const worker: State.WorkerEntry = {
      event: undefined as unknown as State.Event,
      workerId,
      session: workerSession,
      target: owner.target,
      starter: undefined,
      url,
      realm,
      lastConsole: undefined
    }
    worker.event = State.eventContext(state, workerSession, owner.page, owner.target, worker)
    state.workers.set(workerSession, worker)
    state.realms.set(realm.id, realm)
    yield* fold.sink({
      _tag: "RealmAdded",
      realm: realm.id,
      origin: "http://localhost",
      kind: {
        _tag: "Worker",
        worker: { _tag: "Dedicated", owner: Option.none() },
        url: url as Url.Url,
        page: Option.some(owner.page.id),
        context: Option.some(context.id)
      }
    })
    return { worker, realm }
  })

  const pageA = yield* addPage("A")
  const pageB = yield* addPage("B")
  return { state, context, fold, facts, buffer, pageA, pageB, addIframe, addWorker }
})

const requestSentFacts = (facts: ReadonlyArray<Adapter.Fact>) =>
  facts.filter((fact): fact is Extract<Adapter.Fact, { readonly _tag: "RequestSent" }> => fact._tag === "RequestSent")

const pausedRequestFacts = (facts: ReadonlyArray<Adapter.Fact>) =>
  facts.filter(
    (
      fact
    ): fact is Extract<Adapter.Fact, { readonly _tag: "ObligationOpened" }> & {
      readonly subject: Extract<
        Extract<Adapter.Fact, { readonly _tag: "ObligationOpened" }>["subject"],
        { readonly _tag: "PausedRequest" }
      >
    } => fact._tag === "ObligationOpened" && fact.subject._tag === "PausedRequest"
  )

describe("WebKit dedicated-worker request attribution", () => {
  it.effect("attributes main-frame, iframe, and frameless worker requests to their worker realm", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      const iframe = yield* f.addIframe(f.pageA, "0.4")
      const mainWorker = yield* f.addWorker(f.pageA, "worker:0.4", "http://localhost/main-worker.js")
      const iframeWorker = yield* f.addWorker(f.pageA, "worker:0.6", "http://localhost/iframe-worker.js")

      yield* f.pageA.send("Network.requestWillBeSent", {
        requestId: "r-main",
        frameId: "0.1",
        loaderId: "l-1",
        type: "Fetch",
        timestamp: 1,
        walltime: 100,
        initiator: { type: "script" },
        targetId: "worker:0.4",
        request: { url: "http://localhost/api/main", method: "GET", headers: {} }
      })
      yield* f.pageA.send("Network.requestWillBeSent", {
        requestId: "r-iframe",
        frameId: "0.4",
        loaderId: "l-2",
        type: "XHR",
        timestamp: 2,
        walltime: 101,
        initiator: { type: "script" },
        targetId: "worker:0.6",
        request: { url: "http://localhost/api/iframe", method: "GET", headers: {} }
      })
      yield* f.pageA.send("Network.requestWillBeSent", {
        requestId: "r-frameless",
        frameId: "0.99",
        loaderId: "l-3",
        type: "Fetch",
        timestamp: 3,
        walltime: 102,
        initiator: { type: "script" },
        targetId: "worker:0.4",
        request: { url: "http://localhost/api/frameless", method: "GET", headers: {} }
      })

      const sent = requestSentFacts(f.facts)
      assert.strictEqual(sent.length, 3)

      assert.deepStrictEqual(sent[0]!.request.initiator, {
        _tag: "Worker",
        realm: mainWorker.realm.id,
        navigable: Option.some(f.pageA.page.id)
      })
      assert.isUndefined(sent[0]!.context)

      assert.deepStrictEqual(sent[1]!.request.initiator, {
        _tag: "Worker",
        realm: iframeWorker.realm.id,
        navigable: Option.some(iframe.id)
      })
      assert.isUndefined(sent[1]!.context)

      assert.deepStrictEqual(sent[2]!.request.initiator, {
        _tag: "Worker",
        realm: mainWorker.realm.id,
        navigable: Option.none()
      })
      assert.isUndefined(sent[2]!.context)
      const framelessEntry = f.state.requests.get(State.requestKey(f.pageA.session, "r-frameless"))!
      assert.strictEqual(framelessEntry.context, f.context)

      const mainHop = Option.getOrThrow(f.fold.hop(sent[0]!.request.hop))
      const iframeHop = Option.getOrThrow(f.fold.hop(sent[1]!.request.hop))
      assert.strictEqual(Option.getOrThrow(mainHop.page).id, f.pageA.page.id)
      assert.strictEqual(Option.getOrThrow(mainHop.context).id, f.context.id)
      assert.strictEqual(Option.getOrThrow(iframeHop.page).id, f.pageA.page.id)
    }).pipe(Effect.scoped))

  it.effect("preserves Worker initiator and navigable across redirect hop 1 omitting targetId", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      const iframe = yield* f.addIframe(f.pageA, "0.4")
      const worker = yield* f.addWorker(f.pageA, "worker:0.6")

      yield* f.pageA.send("Network.requestWillBeSent", {
        requestId: "r-redir",
        frameId: "0.4",
        loaderId: "l-1",
        type: "Fetch",
        timestamp: 1,
        walltime: 100,
        initiator: { type: "script" },
        targetId: "worker:0.6",
        request: { url: "http://localhost/from", method: "GET", headers: {} }
      })
      yield* f.pageA.send("Network.requestWillBeSent", {
        requestId: "r-redir",
        frameId: "0.4",
        loaderId: "l-1",
        type: "Fetch",
        timestamp: 2,
        walltime: 101,
        initiator: { type: "script" },
        redirectResponse: {
          url: "http://localhost/from",
          status: 302,
          statusText: "Found",
          headers: { Location: "http://localhost/to" },
          source: "network"
        },
        request: { url: "http://localhost/to", method: "GET", headers: {} }
      })

      const sent = requestSentFacts(f.facts)
      assert.strictEqual(sent.length, 2)
      const expected = { _tag: "Worker", realm: worker.realm.id, navigable: Option.some(iframe.id) } as const
      assert.deepStrictEqual(sent[0]!.request.initiator, expected)
      assert.deepStrictEqual(sent[1]!.request.initiator, expected)
      assert.isUndefined(sent[1]!.context)
      assert.strictEqual(f.context.requestTiming!.size, 1)
      assert.strictEqual(f.context.requestTiming!.get(sent[1]!.request.hop)!.owner, worker.realm.id)
      assert.strictEqual(f.context.requestSizes!.size, 1)
      assert.strictEqual(f.context.requestSizes!.get(sent[1]!.request.hop)!.owner, worker.realm.id)
    }).pipe(Effect.scoped))

  it.effect("attributes requestIntercepted and responseIntercepted pauses to the worker with navigable", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      const iframe = yield* f.addIframe(f.pageA, "0.4")
      const worker = yield* f.addWorker(f.pageA, "worker:0.6")

      yield* f.pageA.send("Network.requestWillBeSent", {
        requestId: "r-route",
        frameId: "0.4",
        loaderId: "l-1",
        type: "Fetch",
        timestamp: 1,
        walltime: 100,
        initiator: { type: "script" },
        targetId: "worker:0.6",
        request: { url: "http://localhost/routed", method: "GET", headers: {} }
      })
      yield* f.pageA.send("Network.requestIntercepted", {
        requestId: "r-route",
        request: { url: "http://localhost/routed", method: "GET", headers: {} }
      })
      yield* f.pageA.send("Network.responseIntercepted", {
        requestId: "r-route",
        response: {
          url: "http://localhost/routed",
          status: 200,
          statusText: "OK",
          headers: {},
          source: "network"
        }
      })

      const paused = pausedRequestFacts(f.facts)
      assert.strictEqual(paused.length, 2)
      const expected = { _tag: "Worker", realm: worker.realm.id, navigable: Option.some(iframe.id) } as const
      assert.strictEqual(paused[0]!.subject.phase, "request")
      assert.deepStrictEqual(paused[0]!.subject.request.initiator, expected)
      assert.strictEqual(paused[1]!.subject.phase, "response")
      assert.deepStrictEqual(paused[1]!.subject.request.initiator, expected)
    }).pipe(Effect.scoped))

  it.effect("scopes worker lookup by target so colliding worker:0.4 ids and pre-workerCreated script loads stay isolated", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      const workerA = yield* f.addWorker(f.pageA, "worker:0.4", "http://localhost/a.js")

      // Page B loads its worker script before Worker.workerCreated arrives on target B, carrying targetId "worker:0.4"
      yield* f.pageB.send("Network.requestWillBeSent", {
        requestId: "r-b-script",
        frameId: "0.1",
        loaderId: "l-b-1",
        type: "XHR",
        timestamp: 1,
        walltime: 100,
        initiator: { type: "script" },
        targetId: "worker:0.4",
        request: { url: "http://localhost/b.js", method: "GET", headers: { "Sec-Fetch-Dest": "worker" } }
      })

      // Service worker script download carrying a matching targetId still stays unattributed in the context
      yield* f.pageA.send("Network.requestWillBeSent", {
        requestId: "r-sw-script",
        frameId: "0.1",
        loaderId: "l-a-sw",
        type: "XHR",
        timestamp: 2,
        walltime: 101,
        initiator: { type: "other" },
        targetId: "worker:0.4",
        request: { url: "http://localhost/sw.js", method: "GET", headers: { "Sec-Fetch-Dest": "serviceworker" } }
      })

      // Now page B creates its own worker:0.4
      const workerB = yield* f.addWorker(f.pageB, "worker:0.4", "http://localhost/b.js")

      yield* f.pageA.send("Network.requestWillBeSent", {
        requestId: "r-a-fetch",
        frameId: "0.1",
        loaderId: "l-a-2",
        type: "Fetch",
        timestamp: 3,
        walltime: 102,
        initiator: { type: "script" },
        targetId: "worker:0.4",
        request: { url: "http://localhost/api/a", method: "GET", headers: {} }
      })
      yield* f.pageB.send("Network.requestWillBeSent", {
        requestId: "r-b-fetch",
        frameId: "0.1",
        loaderId: "l-b-2",
        type: "Fetch",
        timestamp: 4,
        walltime: 103,
        initiator: { type: "script" },
        targetId: "worker:0.4",
        request: { url: "http://localhost/api/b", method: "GET", headers: {} }
      })

      const sent = requestSentFacts(f.facts)
      assert.strictEqual(sent.length, 4)

      assert.deepStrictEqual(sent[0]!.request.initiator, {
        _tag: "Document",
        navigable: f.pageB.page.id,
        navigation: Option.none()
      })
      assert.deepStrictEqual(sent[1]!.request.initiator, { _tag: "Unattributed" })
      assert.strictEqual(sent[1]!.context, f.context.id)
      assert.deepStrictEqual(sent[2]!.request.initiator, {
        _tag: "Worker",
        realm: workerA.realm.id,
        navigable: Option.some(f.pageA.page.id)
      })
      assert.deepStrictEqual(sent[3]!.request.initiator, {
        _tag: "Worker",
        realm: workerB.realm.id,
        navigable: Option.some(f.pageB.page.id)
      })
    }).pipe(Effect.scoped))

  it.effect("drops a worker's in-flight timing and size collectors on removeRealm without touching document collectors", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      const worker = yield* f.addWorker(f.pageA, "worker:0.4")

      yield* f.pageA.send("Network.requestWillBeSent", {
        requestId: "r-worker",
        frameId: "0.1",
        loaderId: "l-1",
        type: "Fetch",
        timestamp: 1,
        walltime: 100,
        initiator: { type: "script" },
        targetId: "worker:0.4",
        request: { url: "http://localhost/api/slow", method: "GET", headers: {} }
      })
      yield* f.pageA.send("Network.requestWillBeSent", {
        requestId: "r-doc",
        frameId: "0.1",
        loaderId: "l-1",
        type: "Fetch",
        timestamp: 2,
        walltime: 101,
        initiator: { type: "script" },
        request: { url: "http://localhost/api/page", method: "GET", headers: {} }
      })

      const workerHop = f.state.requests.get(State.requestKey(f.pageA.session, "r-worker"))!.hop
      const docHop = f.state.requests.get(State.requestKey(f.pageA.session, "r-doc"))!.hop
      assert.strictEqual(f.context.requestTiming!.get(workerHop)!.owner, worker.realm.id)
      assert.strictEqual(f.context.requestSizes!.get(workerHop)!.owner, worker.realm.id)
      assert.strictEqual(f.context.requestTiming!.get(docHop)!.owner, f.pageA.page.id)
      assert.strictEqual(f.context.requestSizes!.get(docHop)!.owner, f.pageA.page.id)

      yield* f.buffer.run(() => Tree.removeRealm(f.state, worker.realm, new L1Target.RealmDestroyed({})))

      assert.isFalse(f.context.requestTiming!.has(workerHop))
      assert.isFalse(f.context.requestSizes!.has(workerHop))
      assert.isTrue(f.context.requestTiming!.has(docHop))
      assert.isTrue(f.context.requestSizes!.has(docHop))
    }).pipe(Effect.scoped))

  it.effect("does not start a navigation for a worker request typed as Document", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      const worker = yield* f.addWorker(f.pageA, "worker:0.4")

      yield* f.pageA.send("Network.requestWillBeSent", {
        requestId: "r-worker-doc",
        frameId: "0.1",
        loaderId: "l-worker-doc",
        type: "Document",
        timestamp: 1,
        walltime: 100,
        initiator: { type: "script" },
        targetId: "worker:0.4",
        request: { url: "http://localhost/fragment.html", method: "GET", headers: {} }
      })

      assert.strictEqual(f.state.navigations.size, 0)
      assert.isFalse(f.facts.some((fact) => fact._tag === "NavigationStarted"))
      const entry = f.state.requests.get(State.requestKey(f.pageA.session, "r-worker-doc"))!
      assert.isUndefined(entry.navigation)
      const sent = requestSentFacts(f.facts)
      assert.strictEqual(sent.length, 1)
      assert.deepStrictEqual(sent[0]!.request.initiator, {
        _tag: "Worker",
        realm: worker.realm.id,
        navigable: Option.some(f.pageA.page.id)
      })
    }).pipe(Effect.scoped))
})
