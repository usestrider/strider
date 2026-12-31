import { assert, describe, it } from "@effect/vitest"
import { type NetworkConnection, Target, type Url, type UserContext } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Events from "../src/internal/events.ts"
import * as Fold from "../src/internal/fold.ts"
import type * as Model from "../src/internal/model.ts"
import * as Observations from "../src/internal/webSocketObservations.ts"

const realm = "realm-1" as Target.RealmId
const fact = (report: Observations.Report) => Option.getOrThrow(Observations.toFact("watch", realm, report))
const frameOf = (report: Observations.Report) => {
  const mapped = fact(report)
  assert.strictEqual(mapped._tag, "ConnectionFrame")
  return (mapped as Extract<Model.ScriptConnectionFact, { _tag: "ConnectionFrame" }>).frame
}

describe("WebSocket observation", () => {
  it("maps the script's reports to connection facts", () => {
    const connection = Observations.connectionId("watch", realm, "observed-1")
    assert.deepStrictEqual(fact({ type: "socketCreated", id: "observed-1", url: "ws://example.com/" }), {
      _tag: "ConnectionOpened",
      connection,
      kind: "webSocket",
      url: "ws://example.com/" as Url.Url
    })
    const sent = frameOf({
      type: "socketMessage",
      id: "observed-1",
      direction: "page",
      message: { _tag: "Text", data: "hi" }
    })
    assert.strictEqual(sent.direction, "sent")
    assert.deepStrictEqual(sent.payload, { _tag: "Text", text: "hi" })
    const received = frameOf({
      type: "socketMessage",
      id: "observed-1",
      direction: "server",
      message: { _tag: "Binary", data: "AQID" }
    })
    assert.strictEqual(received.direction, "received")
    assert.deepStrictEqual(received.payload, { _tag: "Binary", bytes: new Uint8Array([1, 2, 3]) })
    const omitted = frameOf({
      type: "socketMessage",
      id: "observed-1",
      direction: "server",
      message: { _tag: "Omitted", size: 2_000_000 }
    })
    assert.deepStrictEqual(omitted.payload, { _tag: "Omitted", size: 2_000_000 })
    assert.deepStrictEqual(fact({ type: "socketError", id: "observed-1" }), {
      _tag: "ConnectionFailed",
      connection,
      error: Observations.errorMessage
    })
    assert.deepStrictEqual(fact({ type: "socketOverflow", id: "observed-1" }), {
      _tag: "ConnectionOverflowed",
      connection
    })
    assert.deepStrictEqual(fact({ type: "socketClosed", id: "observed-1" }), { _tag: "ConnectionClosed", connection })
    // An open folds nothing: the connection is reported as it is created
    assert.isTrue(Option.isNone(Observations.toFact("watch", realm, { type: "socketOpened", id: "observed-1" })))
  })

  it.effect("folds a script's connection into its realm's page and context", () =>
    Effect.scoped(Effect.gen(function*() {
      const fold = yield* Fold.make({ release: () => Effect.void })
      const pageId = "page" as Target.NavigableId
      yield* fold.sink({
        _tag: "PageAdded",
        page: pageId,
        context: "context" as UserContext.Id,
        kind: "tab",
        origin: { _tag: "Created" },
        url: "about:blank" as Url.Url
      })
      yield* fold.sink({
        _tag: "RealmAdded",
        realm,
        origin: "http://example.com",
        kind: { _tag: "Window", navigable: pageId, document: "document" as Target.DocumentId, world: { _tag: "Main" } }
      })
      const page = Option.getOrThrow(fold.page(pageId))
      const context = yield* fold.context("context" as UserContext.Id, false)
      const onPage = yield* Events.collect(page.events.connection, () => true)
      const onContext = yield* Events.collect(context.events.connection, () => true)
      const report = (value: Observations.Report) => fold.reportConnection(realm, fact(value))

      // A handshake the server refuses: an error, then a close
      yield* report({ type: "socketCreated", id: "refused", url: "ws://example.com/refused" })
      const [refused] = (yield* onPage).map((entry) => entry.value)
      assert.strictEqual(refused!.observedBy, "script")
      assert.deepStrictEqual((yield* onContext).map((entry) => entry.value), [refused])
      yield* report({ type: "socketError", id: "refused" })
      yield* report({ type: "socketClosed", id: "refused" })
      const reason = yield* Deferred.await(refused!.closed)
      assert.deepStrictEqual(reason, new Target.NetworkConnectionFailed({ error: Observations.errorMessage }))

      // One that overflows: its frames fail, and its close still comes
      yield* report({ type: "socketCreated", id: "chat", url: "ws://example.com/chat" })
      const [chat] = (yield* onPage).map((entry) => entry.value)
      const frames = yield* Events.collect(chat!.frames, () => true)
      yield* report({ type: "socketMessage", id: "chat", direction: "page", message: { _tag: "Text", data: "hi" } })
      assert.deepStrictEqual((yield* frames).map((entry) => entry.value.payload), [{ _tag: "Text", text: "hi" }])
      yield* report({ type: "socketOverflow", id: "chat" })
      const overflowed = yield* Effect.exit(frames)
      assert.isTrue(Exit.isFailure(overflowed))
      assert.strictEqual(Option.getOrThrow(Exit.findErrorOption(overflowed))._tag, "EventOverflow")
      const later = yield* Events.collect(chat!.frames, () => true)
      assert.isTrue(Exit.isFailure(yield* Effect.exit(later)))
      yield* report({ type: "socketClosed", id: "chat" })
      assert.deepStrictEqual(yield* Deferred.await(chat!.closed), new Target.NetworkConnectionClosed({}))
    })))

  it.effect("ends a connection for the reason its end gives, over an error it reported", () =>
    Effect.scoped(Effect.gen(function*() {
      const fold = yield* Fold.make({ release: () => Effect.void })
      const pageId = "page" as Target.NavigableId
      yield* fold.sink({
        _tag: "PageAdded",
        page: pageId,
        context: "context" as UserContext.Id,
        kind: "tab",
        origin: { _tag: "Created" },
        url: "about:blank" as Url.Url
      })
      const onPage = yield* Events.collect(Option.getOrThrow(fold.page(pageId)).events.connection, () => true)
      const connection = "connection" as NetworkConnection.Id
      yield* fold.sink({
        _tag: "ConnectionOpened",
        connection,
        kind: "webSocket",
        url: "ws://example.com/" as Url.Url,
        navigable: Option.some(pageId)
      })
      const [opened] = (yield* onPage).map((entry) => entry.value)
      yield* fold.sink({ _tag: "ConnectionFailed", connection, error: "broken" })
      const reason = new Target.PageClosed({ by: "script" })
      yield* fold.sink({ _tag: "ConnectionClosed", connection, reason })
      assert.deepStrictEqual(yield* Deferred.await(opened!.closed), reason)
    })))
})
