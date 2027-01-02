import { assert, it } from "@effect/vitest"
import { Browser, Subscription, Target, type WebSocketRoute } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import { TestClock } from "effect/testing"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Operation from "../src/internal/operation.ts"
import { harness } from "./utils/WebSocketHostHarness.ts"

const isSend = (request: Parameters<Adapter.AdapterConnection["evaluate"]>[1]) =>
  request.functionDeclaration.includes("\"type\":\"send\"")

const ok = Effect.succeed({ _tag: "Value", value: { type: "undefined" } } as const)

/** Opens a routed socket in `realm` and returns its connection. */
const openSocket = Effect.fnUntraced(function*(getBridge: () => Adapter.HostBridge, realm: Target.RealmId) {
  const opened = yield* Deferred.make<WebSocketRoute.Connection>()
  const context = yield* Browser.newContext()
  yield* context.routeWebSocket(
    "**",
    (socket) => socket.open({}).pipe(Effect.tap(() => Deferred.succeed(opened, socket))),
    { implementation: "script" }
  )
  const bridge = getBridge()
  assert.isTrue(bridge.receive(
    realm,
    Effect.succeed(JSON.stringify({ token: bridge.token, type: "create", id: "1", url: "ws://example.com/" })),
    { _tag: "Worker", realm },
    { isAlive: () => true }
  ))
  return { socket: yield* Deferred.await(opened), bridge }
})

const expectGone = (error: unknown) => {
  assert.isTrue(Target.isTargetGone(error), `expected TargetGone, got ${JSON.stringify(error)}`)
  return error as Target.TargetGone
}

it.effect("reports a send whose call reached the browser and then found its realm gone as possibly sent", () => {
  const realm = Target.RealmId.make("R-send-gone-reply")
  return harness(
    (getBridge) =>
      Effect.gen(function*() {
        const { socket } = yield* openSocket(getBridge, realm)
        const error = expectGone(yield* socket.page.send({ _tag: "Text", data: "ping" }).pipe(Effect.flip))
        assert.deepStrictEqual(error.diagnostics.dispatch, { _tag: "MayHaveBeenSent" })
      }),
    (_realm, request) =>
      isSend(request) ? Effect.fail(Kit.gone({ _tag: "Realm", id: realm }, new Target.RealmDestroyed({}))) : ok
  )
})

it.effect("reports a send left unanswered while its realm ends as possibly sent", () => {
  const realm = Target.RealmId.make("R-send-unanswered")
  const sending = Deferred.makeUnsafe<void>()
  const ended = Deferred.makeUnsafe<void>()
  const reason = new Target.PageClosed({ by: "command" })
  return harness(
    (getBridge) =>
      Effect.gen(function*() {
        const { socket, bridge } = yield* openSocket(getBridge, realm)
        const send = yield* socket.page.send({ _tag: "Text", data: "ping" }).pipe(Effect.flip, Effect.forkChild)
        yield* Deferred.await(sending)
        // The realm ends while the call is pending, and the adapter fails the pending call
        bridge.ended(realm, reason)
        yield* Deferred.succeed(ended, undefined)
        const error = expectGone(yield* Fiber.join(send))
        assert.strictEqual(error.reason._tag, "PageClosed")
        assert.deepStrictEqual(error.diagnostics.dispatch, { _tag: "MayHaveBeenSent" })
      }),
    (_realm, request) =>
      isSend(request)
        ? Deferred.succeed(sending, undefined).pipe(
          Effect.andThen(Deferred.await(ended)),
          Effect.andThen(Effect.fail(Kit.gone({ _tag: "Realm", id: realm }, reason)))
        )
        : ok
  )
})

it.effect("gives each failed send its own operation's id", () => {
  const realm = Target.RealmId.make("R-send-operation-ids")
  return harness(
    (getBridge) =>
      Effect.gen(function*() {
        const { socket } = yield* openSocket(getBridge, realm)
        const first = expectGone(yield* socket.page.send({ _tag: "Text", data: "one" }).pipe(Effect.flip))
        const second = expectGone(yield* socket.page.send({ _tag: "Text", data: "two" }).pipe(Effect.flip))
        assert.notStrictEqual(
          first.diagnostics.operationId,
          second.diagnostics.operationId,
          "two sends are two operations"
        )
      }),
    (_realm, request) =>
      isSend(request) ? Effect.fail(Kit.gone({ _tag: "Realm", id: realm }, new Target.RealmDestroyed({}))) : ok
  )
})

it.effect("reports a send to a realm already retired as not sent", () => {
  const realm = Target.RealmId.make("R-send-retired")
  let sends = 0
  return harness(
    (getBridge) =>
      Effect.gen(function*() {
        const { socket, bridge } = yield* openSocket(getBridge, realm)
        bridge.ended(realm, new Target.DocumentReplaced({}))
        const error = expectGone(yield* socket.page.send({ _tag: "Text", data: "late" }).pipe(Effect.flip))
        assert.strictEqual(sends, 0, "a send to a retired realm never reaches the adapter")
        assert.deepStrictEqual(error.diagnostics.dispatch, { _tag: "NotSent" })
      }),
    (_realm, request) => {
      if (isSend(request)) sends++
      return ok
    }
  )
})

it.effect("keeps the acknowledged connect and its operation id when the realm ends before the socket opens", () => {
  const realm = Target.RealmId.make("R-connect-awaiting-open")
  const connected = Deferred.makeUnsafe<ReturnType<typeof Operation.idNow>>()
  return harness(
    (getBridge) =>
      Effect.gen(function*() {
        const incoming = yield* Deferred.make<WebSocketRoute.Connection>()
        const context = yield* Browser.newContext()
        yield* context.routeWebSocket(
          "**",
          (socket) => Deferred.succeed(incoming, socket).pipe(Effect.andThen(Effect.never)),
          { implementation: "script" }
        )
        const bridge = getBridge()
        assert.isTrue(bridge.receive(
          realm,
          Effect.succeed(JSON.stringify({ token: bridge.token, type: "create", id: "1", url: "ws://example.com/" })),
          { _tag: "Worker", realm },
          {
            isAlive: () => true
          }
        ))
        const socket = yield* Deferred.await(incoming)
        const connect = yield* socket.connectToServer({}).pipe(Effect.flip, Effect.forkChild)
        const operationId = yield* Deferred.await(connected)
        bridge.ended(realm, new Target.DocumentReplaced({}))
        const error = expectGone(yield* Fiber.join(connect))
        assert.strictEqual(error.reason._tag, "DocumentReplaced")
        assert.deepStrictEqual(
          { operationId: error.diagnostics.operationId, dispatch: error.diagnostics.dispatch },
          { operationId, dispatch: { _tag: "Acknowledged", result: "ok" } }
        )
      }),
    (_realm, request) =>
      request.functionDeclaration.includes("\"type\":\"connect\"")
        ? Effect.sync(() => Deferred.doneUnsafe(connected, Effect.succeed(Operation.idNow()))).pipe(Effect.andThen(ok))
        : ok
  )
})

it.effect("reports a routed socket event stream's realm loss in the operation reading it", () => {
  const realm = Target.RealmId.make("R-event-stream-retired")
  return harness((getBridge) =>
    Effect.gen(function*() {
      const { socket, bridge } = yield* openSocket(getBridge, realm)
      yield* Effect.gen(function*() {
        const operationId = Operation.idNow()
        const events = yield* socket.events
        bridge.ended(realm, new Target.DocumentReplaced({}))
        const error = expectGone(yield* Stream.runDrain(events).pipe(Effect.flip))
        assert.deepStrictEqual(error.target, { _tag: "Realm", id: realm })
        assert.strictEqual(error.reason._tag, "DocumentReplaced")
        assert.strictEqual(error.diagnostics.operationId, operationId)
      }).pipe(Operation.named("Observe routed socket"))
    }), () => ok)
})

it.effect("reports a routed socket event overflow in the operation reading the stream", () => {
  const realm = Target.RealmId.make("R-event-stream-overflow")
  return harness((getBridge) =>
    Effect.gen(function*() {
      const { socket, bridge } = yield* openSocket(getBridge, realm)
      yield* Effect.gen(function*() {
        const operationId = Operation.idNow()
        const events = yield* socket.events.pipe(Effect.provideService(Subscription.Capacity, 1))
        // Deliver two events before draining the single-entry subscription.
        for (let i = 0; i < 2; i++) {
          const processed = yield* Deferred.make<void>()
          assert.isTrue(bridge.receive(
            realm,
            Effect.succeed(JSON.stringify({ token: bridge.token, type: "error", id: "1" })),
            { _tag: "Worker", realm },
            { isAlive: () => true, release: Deferred.succeed(processed, undefined).pipe(Effect.asVoid) }
          ))
          yield* Deferred.await(processed)
        }
        const error = yield* Stream.runDrain(events).pipe(Effect.flip)
        assert.isTrue(Subscription.isEventOverflow(error))
        assert.strictEqual(error.diagnostics.operationId, operationId)
      }).pipe(Operation.named("Observe routed socket"))
    }), () => ok)
})

it.effect("stops waiting on a queued payload's release once its closing page has gone 2 s unanswered", () => {
  const realm = Target.RealmId.make("R-closing-payload")
  return harness(
    (getBridge) =>
      Effect.gen(function*() {
        const closing = yield* Scope.fork(yield* Effect.scope)
        const page = yield* Browser.newPage().pipe(Scope.provide(closing))
        yield* page.routeWebSocket("**", () => Effect.never, { implementation: "script" }).pipe(Scope.provide(closing))
        assert.isTrue(
          getBridge().receive(
            realm,
            Effect.never,
            { _tag: "Worker", realm },
            { isAlive: () => true, release: Effect.never }
          )
        )
        const closed = yield* Scope.close(closing, Exit.void).pipe(Effect.forkChild({ startImmediately: true }))
        for (let i = 0; i < 50; i++) yield* Effect.yieldNow
        yield* TestClock.adjust("2 seconds")
        for (let i = 0; i < 50; i++) yield* Effect.yieldNow
        assert.isDefined(closed.pollUnsafe(), "the close still waits for the payload's release")
      }),
    () => Effect.succeed({ _tag: "Value", value: { type: "object", handle: "shim" as Adapter.HandleId } } as const),
    { capture: false, realm: () => Effect.succeed(realm) }
  )
})
