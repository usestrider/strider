/** Service-worker script downloads have a context owner even though WebKit reports a page frame. */
import { assert, describe, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Fold from "../src/internal/fold.ts"
import * as Automation from "../src/internal/webkitAdapter/automation.ts"
import * as Network from "../src/internal/webkitAdapter/network.ts"
import * as State from "../src/internal/webkitAdapter/state.ts"
import * as Targets from "../src/internal/webkitAdapter/targets.ts"
import * as Tree from "../src/internal/webkitAdapter/tree.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import * as L1Target from "../src/Target.ts"
import type * as Url from "../src/Url.ts"

const fixture = Effect.fnUntraced(function*() {
  const ids = Kit.makeIds()
  const fold = yield* Fold.make({ release: () => Effect.void })
  const removed = yield* Deferred.make<void>()
  const buffer = yield* Kit.makeFactBuffer((fact) =>
    fold.sink(fact).pipe(
      Effect.andThen(fact._tag === "UserContextRemoved" ? Deferred.succeed(removed, undefined) : Effect.void)
    )
  )
  buffer.connect({ run: (effect: Effect.Effect<void>) => effect } as never)
  const context: State.ContextEntry = {
    id: ids.userContext(),
    browserContextId: "context",
    isDefault: false,
    removing: false,
    requestTiming: new Map(),
    requestSizes: new Map()
  }
  const session = { key: "target", ended: Effect.void } as State.TargetEntry["session"]
  const proxy = { key: "proxy", ended: Effect.void } as State.PageEntry["session"]
  const page = {
    id: ids.navigable(),
    context,
    session: proxy,
    pageProxyId: "proxy",
    ready: Deferred.makeUnsafe(),
    ended: false
  } as State.PageEntry
  const frame = {
    id: page.id,
    frameId: "target|frame",
    page,
    children: new Set(),
    navigations: new Map(),
    removed: false
  } as unknown as State.FrameEntry
  const target = { page, session, ended: false } as State.TargetEntry
  Object.assign(page, { main: frame, target })
  const state = {
    ids,
    buffer,
    contexts: new Map([[context.id, context]]),
    contextsByWk: new Map(),
    pages: new Map([[page.id, page]]),
    endedPages: new Map(),
    pagesByProxy: new Map([["proxy", page]]),
    frames: new Map([[State.frameKey(target, "frame"), frame]]),
    navigables: new Map([[frame.id, frame]]),
    requests: new Map(),
    webSocketUrls: new Map(),
    connections: new Map(),
    hops: new Map(),
    workers: new Map(),
    targets: new Map([[session, target]]),
    pausedRequests: new Map(),
    realms: new Map(),
    obligations: new Map(),
    errorPageFor: new Map(),
    retire: () => {}
  } as unknown as State.State
  const event = State.eventContext(state, session, page, target, undefined)
  target.event = event
  page.event = State.eventContext(state, proxy, page, undefined, undefined)
  Object.assign(state, {
    automation: {
      process: () => ({
        close: buffer.run(() => {
          Targets.endedEvent(event, { why: "targetClosed" } as never)
          Targets.endedEvent(page.event, { why: "targetClosed" } as never)
        })
      })
    }
  })
  yield* fold.sink({
    _tag: "UserContextAdded",
    context: context.id,
    isDefault: false,
    requestTiming: true,
    requestSizes: true
  })
  yield* fold.sink({
    _tag: "PageAdded",
    page: page.id,
    context: context.id,
    kind: "tab",
    origin: { _tag: "Created" },
    url: "http://localhost/" as Url.Url
  })
  const handlers = Network.register(Kit.handlers<State.Event>())
  const send = (method: string, params: unknown) => buffer.run(() => handlers.apply(method, params, event))
  const headers = { "Sec-Fetch-Dest": "serviceworker", "Service-Worker": "script" }
  const response = {
    url: "http://localhost/sw.js",
    status: 200,
    statusText: "OK",
    headers: {},
    requestHeaders: headers,
    source: "network"
  }
  const start = (extra = {}) =>
    send("Network.requestWillBeSent", {
      requestId: "1",
      frameId: "frame",
      loaderId: "loader",
      type: "XHR",
      timestamp: 1,
      walltime: 100,
      initiator: { type: "other" },
      request: { url: response.url, method: "GET", headers },
      ...extra
    })
  const request = () => state.requests.get(State.requestKey(session, "1"))!
  const owner = () => Option.getOrThrow(fold.hop(request().hop))
  return { state, context, fold, send, start, request, owner, response, removed, event }
})

describe("WebKit service-worker script ownership", () => {
  it.effect("keeps a failed script hop in the context and releases its collectors", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      yield* f.start()
      assert.isTrue(Option.isNone(f.owner().page))
      assert.strictEqual(Option.getOrThrow(f.owner().context).id, f.context.id)
      yield* f.send("Network.loadingFailed", { requestId: "1", errorText: "Canceled", canceled: true })
      assert.strictEqual((yield* Deferred.await(f.owner().end))._tag, "Failed")
      assert.strictEqual(f.context.requestTiming!.size, 0)
      assert.strictEqual(f.context.requestSizes!.size, 0)
    }).pipe(Effect.scoped))

  it.effect("keeps redirect hops in the same context", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      yield* f.start()
      const first = f.owner()
      yield* f.start({ redirectResponse: { ...f.response, status: 302 }, timestamp: 2 })
      assert.strictEqual((yield* Deferred.await(first.end))._tag, "Finished")
      assert.strictEqual(Option.getOrThrow(f.owner().context), Option.getOrThrow(first.context))
      assert.isTrue(Option.isNone(f.owner().page))
      yield* f.send("Network.responseReceived", { requestId: "1", response: f.response })
      yield* f.send("Network.loadingFinished", { requestId: "1", timestamp: 3, metrics: {} })
      assert.strictEqual((yield* Deferred.await(f.owner().end))._tag, "Finished")
      assert.isTrue(Option.getOrThrow(f.owner().context).timings!.has(f.request().hop))
      assert.isTrue(Option.getOrThrow(f.owner().context).sizes!.has(f.request().hop))
    }).pipe(Effect.scoped))

  it.effect("attributes a memory-cache script download to its context", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      yield* f.send("Network.requestServedFromMemoryCache", {
        requestId: "1",
        frameId: "frame",
        initiator: { type: "other" },
        resource: { url: f.response.url, type: "XHR", bodySize: 0, response: f.response }
      })
      assert.isTrue(Option.isNone(f.owner().page))
      assert.strictEqual(Option.getOrThrow(f.owner().context).id, f.context.id)
      assert.strictEqual((yield* Deferred.await(f.owner().end))._tag, "Finished")
    }).pipe(Effect.scoped))

  it.effect("releases an unfinished script download when its target ends and its context lives on", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      yield* f.start()
      yield* f.state.buffer.run(() => Targets.endedEvent(f.event, { why: "targetClosed" } as never))
      assert.isTrue(f.state.contexts.has(f.context.id))
      assert.deepStrictEqual(
        { timing: f.context.requestTiming!.size, sizes: f.context.requestSizes!.size, requests: f.state.requests.size },
        { timing: 0, sizes: 0, requests: 0 }
      )
    }).pipe(Effect.scoped))

  it.effect("releases unfinished script collectors when the context closes first", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      yield* f.start()
      assert.strictEqual(f.context.requestTiming!.size, 1)
      assert.strictEqual(f.context.requestSizes!.size, 1)
      yield* Automation.removeUserContextLaunched(f.state, f.context.id)
      yield* Deferred.await(f.removed)
      assert.isFalse(f.state.contexts.has(f.context.id))
      assert.deepStrictEqual(
        { timing: f.context.requestTiming!.size, sizes: f.context.requestSizes!.size },
        { timing: 0, sizes: 0 }
      )
    }).pipe(Effect.scoped))
})

describe("WebKit requests a target's end leaves", () => {
  it.effect("retires the request it marks finished, so its record can be forgotten", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      const retired: Array<string> = []
      Object.assign(f.state, { retire: (key: string) => void retired.push(key) })
      yield* f.send("Network.requestWillBeSent", {
        requestId: "2",
        frameId: "frame",
        loaderId: "loader",
        type: "Fetch",
        timestamp: 1,
        walltime: 100,
        initiator: { type: "other" },
        request: { url: "http://localhost/held", method: "GET", headers: {} }
      })
      const key = [...f.state.requests.keys()][0]!
      yield* f.state.buffer.run(() => Targets.endedEvent(f.event, { why: "targetClosed" } as never))
      assert.include(retired, key)
    }).pipe(Effect.scoped))
  it.effect("retires a WebSocket's handshake as its page's document is replaced", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      const retired: Array<string> = []
      Object.assign(f.state, {
        retire: (key: string) => void retired.push(key),
        documents: new Map(),
        documentsByLoader: new Map(),
        connections: new Map()
      })
      yield* f.send("Network.webSocketCreated", { requestId: "3", url: "ws://localhost/held" })
      yield* f.send("Network.webSocketWillSendHandshakeRequest", {
        requestId: "3",
        timestamp: 1,
        walltime: 100,
        request: { headers: {} }
      })
      const key = [...f.state.requests.keys()][0]!
      const frame = [...f.state.navigables.values()][0]!
      Object.assign(frame, { document: { id: f.state.ids.document(), loaderId: "old", realms: new Set() } })
      yield* f.state.buffer.run(() =>
        Tree.commit(
          f.state,
          frame,
          { loaderId: "new", url: "http://localhost/next", origin: "http://localhost" },
          { _tag: "InitialBlank" },
          "test"
        )
      )
      assert.include(retired, key)
    }).pipe(Effect.scoped))
  it.effect("ends a WebSocket its page's replaced document leaves open", () =>
    Effect.gen(function*() {
      const f = yield* fixture()
      const connections = new Map()
      Object.assign(f.state, { documents: new Map(), documentsByLoader: new Map(), connections })
      const frame = [...f.state.navigables.values()][0]!
      Object.assign(frame, { document: { id: f.state.ids.document(), loaderId: "old", realms: new Set() } })
      yield* f.send("Network.webSocketCreated", { requestId: "3", url: "ws://localhost/held" })
      yield* f.send("Network.webSocketWillSendHandshakeRequest", {
        requestId: "3",
        timestamp: 1,
        walltime: 100,
        request: { headers: {} }
      })
      yield* f.send("Network.webSocketHandshakeResponseReceived", {
        requestId: "3",
        timestamp: 2,
        response: { status: 101, statusText: "Switching Protocols", headers: {} }
      })
      assert.strictEqual(connections.size, 1)
      // Stock WebKit sends no webSocketClosed for it: the next thing it says of this page is the new document's commit
      yield* f.state.buffer.run(() =>
        Tree.commit(
          f.state,
          frame,
          { loaderId: "new", url: "http://localhost/next", origin: "http://localhost" },
          { _tag: "InitialBlank" },
          "test"
        )
      )
      assert.strictEqual(connections.size, 0)
    }).pipe(Effect.scoped))

  /** A fixture whose page has a main document, a socket on any session, and the connection ends it reports. */
  const connected = Effect.fnUntraced(function*() {
    const f = yield* fixture()
    const facts: Array<Adapter.Fact> = []
    const emit = f.state.buffer.emit
    Object.assign(f.state.buffer, {
      emit: (fact: Adapter.Fact) => {
        facts.push(fact)
        emit(fact)
      }
    })
    Object.assign(f.state, { documents: new Map(), documentsByLoader: new Map() })
    const page = [...f.state.pages.values()][0]!
    const frame = page.main
    const target = page.target!
    const document = () => {
      Object.assign(frame, { document: { id: f.state.ids.document(), loaderId: "old", realms: new Set() } })
    }
    document()
    const socket = (requestId = "3") => f.send("Network.webSocketCreated", { requestId, url: "ws://localhost/held" })
    const commit = (into: State.FrameEntry = frame, loaderId = "new") =>
      f.state.buffer.run(() => {
        Tree.commit(
          f.state,
          into,
          { loaderId, url: "http://localhost/next", origin: "http://localhost" },
          { _tag: "InitialBlank" },
          "test"
        )
      })
    const end = (why: Protocol.SessionEnded["why"]) =>
      f.state.buffer.run(() => Targets.ended(f.state, target.session, new Protocol.SessionEnded({ why })))
    const closed = () => facts.flatMap((fact) => fact._tag === "ConnectionClosed" ? [fact.reason] : [])
    const ends = () => closed().length
    const kept = () => f.state.connections.size + f.state.webSocketUrls.size
    return { ...f, closed, commit, end, ends, frame, kept, page, socket, target }
  })

  it.effect("keeps a provisional target's socket through that target's commit", () =>
    Effect.gen(function*() {
      const { commit, ends, kept, socket, target } = yield* connected()
      target.provisional = true
      yield* socket()
      target.provisional = false
      yield* commit()
      assert.strictEqual(ends(), 0)
      yield* commit(undefined, "next")
      assert.strictEqual(ends(), 1)
      assert.strictEqual(kept(), 0)
    }).pipe(Effect.scoped))

  it.effect("keeps a page's socket through an iframe's commit", () =>
    Effect.gen(function*() {
      const { commit, ends, frame, page, socket } = yield* connected()
      yield* socket()
      yield* commit({ ...frame, parent: frame, page, children: new Set() } as State.FrameEntry)
      assert.strictEqual(ends(), 0)
    }).pipe(Effect.scoped))

  it.effect("ends the socket of a target its page has moved on from", () =>
    Effect.gen(function*() {
      const { end, ends, kept, page, socket, target } = yield* connected()
      yield* socket()
      page.target = { ...target }
      yield* end("targetDestroyed")
      assert.strictEqual(ends(), 1)
      assert.strictEqual(kept(), 0)
    }).pipe(Effect.scoped))

  it.effect("ends the socket of a target a closing page has moved on from for the page's reason", () =>
    Effect.gen(function*() {
      const { closed, end, page, socket, target } = yield* connected()
      yield* socket()
      page.target = { ...target }
      page.closing = new L1Target.PageClosed({ by: "script" })
      yield* end("targetDestroyed")
      assert.deepStrictEqual(closed(), [new L1Target.PageClosed({ by: "script" })])
    }).pipe(Effect.scoped))

  it.effect("ends a socket a commit leaves as closed, though the page is closing", () =>
    Effect.gen(function*() {
      const { closed, commit, page, socket } = yield* connected()
      yield* socket()
      page.closing = new L1Target.PageClosed({ by: "script" })
      yield* commit()
      assert.deepStrictEqual(closed(), [undefined])
    }).pipe(Effect.scoped))

  it.effect("reports the socket end when only the page target loses its model", () =>
    Effect.gen(function*() {
      const { closed, end, kept, page, socket } = yield* connected()
      Deferred.doneUnsafe(page.ready, Effect.void)
      yield* socket()
      // A failed resource tree resync ends the target session while its page proxy stays open.
      yield* end("modelUnavailable")
      assert.isFalse(page.ended)
      assert.deepStrictEqual(closed(), [new L1Target.ModelUnavailable({})])
      assert.strictEqual(kept(), 0)
    }).pipe(Effect.scoped))

  for (const why of ["closing", "connectionLost"] as const) {
    it.effect(`leaves a socket to its page's own end, ${why}`, () =>
      Effect.gen(function*() {
        const { end, ends, kept, page, socket, state } = yield* connected()
        yield* socket()
        if (why === "closing") page.closing = new L1Target.PageClosed({ by: "script" })
        yield* end(why === "closing" ? "targetDestroyed" : "connectionLost")
        yield* state.buffer.run(() => Tree.endPage(state, page, new L1Target.PageClosed({ by: "script" }), "test"))
        assert.strictEqual(ends(), 0)
        assert.strictEqual(kept(), 0)
      }).pipe(Effect.scoped))
  }
})
