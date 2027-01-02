import { assert, it } from "@effect/vitest"
import { Browser, Deadline, Target, WebSocketRoute } from "@usestrider/browser"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Scheduler from "effect/Scheduler"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Handles from "../src/internal/handles.ts"
import * as Operation from "../src/internal/operation.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import { harness } from "./utils/WebSocketHostHarness.ts"

it.effect("releases every accepted payload in a pulled batch when removal interrupts its first fetch", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const registration = yield* context.routeWebSocket("**", (socket) => socket.fail, { implementation: "script" })
      const bridge = getBridge()
      const realm = Target.RealmId.make("R-batch")
      const origin = { _tag: "Worker" as const, realm }
      const firstStarted = yield* Deferred.make<void>()
      const firstRelease = yield* Deferred.make<void>()
      const batchStarted = yield* Deferred.make<void>()
      const released: Array<number> = []
      // This first pull holds the consumer while the next three items accumulate.
      assert.isTrue(bridge.receive(
        realm,
        Deferred.succeed(firstStarted, undefined).pipe(
          Effect.andThen(Deferred.await(firstRelease)),
          Effect.as(JSON.stringify({ token: "ignored", type: "ready", id: "" }))
        ),
        origin,
        { isAlive: () => true }
      ))
      yield* Deferred.await(firstStarted)
      for (const id of [1, 2, 3]) {
        // Fetch and discard are separate: an accepted but unstarted fetch must
        // still release its WebKit object when the registration is removed.
        const fetch = id === 1
          ? Deferred.succeed(batchStarted, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.succeed(JSON.stringify({ token: "ignored", type: "ready", id: "" }))
        assert.isTrue(bridge.receive(
          realm,
          fetch,
          origin,
          {
            isAlive: () => true,
            release: Effect.sync(() => {
              released.push(id)
            })
          }
        ))
      }
      yield* Deferred.succeed(firstRelease, undefined)
      yield* Deferred.await(batchStarted)
      yield* registration.remove
      assert.deepStrictEqual(released.sort(), [1, 2, 3])
    })
  ))

it.effect("rejects a queued constructor after its realm destruction has completed", () =>
  Effect.gen(function*() {
    const faultsFinished = yield* Deferred.make<void>()
    const faultSentinel = Target.RealmId.make("R-fault-sentinel")
    yield* harness((getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const admitted: Array<WebSocketRoute.Connection> = []
        const registration = yield* context.routeWebSocket("**", (socket) =>
          Effect.sync(() => {
            admitted.push(socket)
          }).pipe(Effect.andThen(socket.fail)), { implementation: "script" })
        const bridge = getBridge()
        const realm = Target.RealmId.make("R-ended")
        const origin = { _tag: "Worker" as const, realm }
        const fetchStarted = yield* Deferred.make<void>()
        const fetchRelease = yield* Deferred.make<void>()
        const tailReached = yield* Deferred.make<void>()
        assert.isTrue(bridge.receive(
          realm,
          Deferred.succeed(fetchStarted, undefined).pipe(
            Effect.andThen(Deferred.await(fetchRelease)),
            Effect.as(JSON.stringify({ token: "ignored", type: "ready", id: "" }))
          ),
          origin,
          { isAlive: () => true }
        ))
        yield* Deferred.await(fetchStarted)
        assert.isTrue(
          bridge.receive(
            realm,
            Effect.succeed(
              JSON.stringify({
                token: bridge.token,
                type: "create",
                id: "dead",
                url: "ws://example.com/",
                protocols: []
              })
            ),
            origin,
            { isAlive: () => true }
          )
        )
        assert.isTrue(
          bridge.receive(
            realm,
            Effect.yieldNow.pipe(
              Effect.andThen(Deferred.succeed(tailReached, undefined)),
              Effect.as(JSON.stringify({ token: "ignored", type: "ready", id: "" }))
            ),
            origin,
            { isAlive: () => true }
          )
        )
        bridge.ended(realm)
        // The fault consumer is serial: reaching the following faultRealm
        // command proves the preceding destroyed event has finished.
        yield* bridge.captured(faultSentinel, "sentinel" as Adapter.HandleId)
        bridge.failed(faultSentinel)
        yield* Deferred.await(faultsFinished)
        yield* Deferred.succeed(fetchRelease, undefined)
        yield* Deferred.await(tailReached)
        const statuses = yield* Effect.forEach(admitted, (socket) => socket.status)
        yield* registration.remove
        assert.deepStrictEqual(statuses, [], "a dead realm must not retain a connecting handle and its admitted lease")
      }), (realm) =>
      Effect.gen(function*() {
        if (realm === faultSentinel) yield* Deferred.succeed(faultsFinished, undefined)
        return { _tag: "Value" as const, value: { type: "undefined" as const } }
      }))
  }))

for (const failure of ["defect", "interrupt"] as const) {
  it.effect(`continues releasing accepted payloads after a release ${failure}`, () =>
    harness((getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const registration = yield* context.routeWebSocket("**", (socket) => socket.fail, { implementation: "script" })
        const bridge = getBridge()
        const realm = Target.RealmId.make("R-release")
        const started = yield* Deferred.make<void>()
        const released: Array<number> = []
        for (const id of [1, 2, 3]) {
          assert.isTrue(
            bridge.receive(realm, Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)), {
              _tag: "Worker",
              realm
            }, {
              isAlive: () => true,
              release: Effect.sync(() => {
                released.push(id)
              }).pipe(Effect.andThen(
                id !== 1 ? Effect.void : failure === "defect" ? Effect.die("release failed") : Effect.interrupt
              ))
            })
          )
        }
        yield* Deferred.await(started)
        yield* registration.remove
        yield* registration.remove
        assert.deepStrictEqual(released.sort(), [1, 2, 3])
      })
    ))
}

it.effect("rejects late dead-realm payloads and duplicate destruction without rejecting a replacement", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const captured = yield* Deferred.make<WebSocketRoute.Connection>()
      const replacement = yield* Deferred.make<WebSocketRoute.Connection>()
      const registration = yield* context.routeWebSocket(
        "**",
        (socket) =>
          Deferred.succeed(socket.id.endsWith(":replacement") ? replacement : captured, socket).pipe(
            Effect.andThen(socket.fail)
          ),
        {
          implementation: "script"
        }
      )
      const bridge = getBridge()
      const old = Target.RealmId.make("R-old")
      const next = Target.RealmId.make("R-next")
      let alive = true
      const payload = (id: string) =>
        Effect.succeed(
          JSON.stringify({ token: bridge.token, type: "create", id, url: "ws://example.com/", protocols: [] })
        )
      assert.isTrue(bridge.receive(old, payload("1"), { _tag: "Worker", realm: old }, { isAlive: () => alive }))
      const previous = yield* Deferred.await(captured)
      alive = false
      bridge.ended(old)
      bridge.ended(old)
      assert.isFalse(bridge.receive(old, payload("late"), { _tag: "Worker", realm: old }, { isAlive: () => alive }))
      assert.isTrue(
        bridge.receive(next, payload("replacement"), { _tag: "Worker", realm: next }, { isAlive: () => true })
      )
      const current = yield* Deferred.await(replacement)
      bridge.ended(old)
      assert.strictEqual(yield* current.status, "connecting")
      yield* registration.remove
      assert.strictEqual(yield* previous.status, "closed")
      assert.strictEqual(yield* current.status, "closed")
    })
  ))

it.effect("bounds removal when an accepted fetch and its release never complete", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const registration = yield* context.routeWebSocket("**", (socket) => socket.fail, { implementation: "script" })
      const bridge = getBridge()
      const realm = Target.RealmId.make("R-stuck-release")
      const fetching = yield* Deferred.make<void>()
      const releasing = yield* Deferred.make<void>()
      let releases = 0
      assert.isTrue(
        bridge.receive(realm, Deferred.succeed(fetching, undefined).pipe(Effect.andThen(Effect.never)), {
          _tag: "Worker",
          realm
        }, {
          isAlive: () => true,
          release: Effect.sync(() => {
            releases++
          }).pipe(
            Effect.andThen(Deferred.succeed(releasing, undefined)),
            Effect.andThen(Effect.never)
          )
        })
      )
      yield* Deferred.await(fetching)
      const removal = yield* registration.remove.pipe(Effect.forkChild)
      yield* Deferred.await(releasing)
      yield* TestClock.adjust("100 millis")
      yield* Fiber.join(removal)
      yield* registration.remove
      assert.strictEqual(releases, 1)
    })
  ).pipe(Effect.provideService(Deadline.DefaultBudget, Duration.millis(100))))

it.effect("discards every accepted payload when bridge teardown fails", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const registration = yield* context.routeWebSocket("**", (socket) => socket.fail, { implementation: "script" })
      const bridge = getBridge()
      yield* Scope.addFinalizer(bridge.scope, Effect.die("bridge teardown failed"))
      const realm = Target.RealmId.make("R-teardown-failure")
      const started = yield* Deferred.make<void>()
      let releases = 0
      assert.isTrue(
        bridge.receive(realm, Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)), {
          _tag: "Worker",
          realm
        }, {
          isAlive: () => true,
          release: Effect.sync(() => {
            releases++
          })
        })
      )
      yield* Deferred.await(started)
      yield* registration.remove.pipe(Effect.exit)
      assert.strictEqual(releases, 1)
    })
  ))

it.effect("releases a stalled payload at the route budget and proceeds to another realm", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const received = yield* Deferred.make<WebSocketRoute.Connection>()
      const registration = yield* context.routeWebSocket(
        "**",
        (socket) => Deferred.succeed(received, socket).pipe(Effect.andThen(socket.fail)),
        { implementation: "script" }
      )
      const bridge = getBridge()
      const stuck = Target.RealmId.make("R-stalled")
      const next = Target.RealmId.make("R-progress")
      const started = yield* Deferred.make<void>()
      let released = 0
      assert.isTrue(
        bridge.receive(stuck, Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)), {
          _tag: "Worker",
          realm: stuck
        }, {
          isAlive: () => true,
          release: Effect.sync(() => {
            released++
          })
        })
      )
      yield* Deferred.await(started)
      assert.isTrue(
        bridge.receive(
          next,
          Effect.succeed(
            JSON.stringify({ token: bridge.token, type: "create", id: "next", url: "ws://example.com/", protocols: [] })
          ),
          { _tag: "Worker", realm: next },
          {
            isAlive: () => true
          }
        )
      )
      yield* TestClock.adjust("100 millis")
      const socket = yield* Deferred.await(received)
      assert.strictEqual(socket.realm, next)
      assert.strictEqual(released, 1)
      yield* registration.remove
      assert.strictEqual(released, 1)
    }), () => Effect.succeed({ _tag: "Value", value: { type: "undefined" } })).pipe(
      Effect.provideService(Deadline.DefaultBudget, Duration.millis(100))
    ))

it.effect("retires a missing WebKit payload context before its realm-end notification without logging a bridge failure", () => {
  const errors: Array<unknown> = []
  const holderReleased = Deferred.makeUnsafe<void>()
  const handlesReleased: Array<Adapter.HandleId> = []
  return harness(
    (getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const registration = yield* context.routeWebSocket("**", (socket) => socket.fail, { implementation: "script" })
        const realm = Target.RealmId.make("R-missing-payload-context")
        const released = yield* Deferred.make<void>()
        // The console object belongs to the old document; its fetch can lose the context before the commit event.
        const payload = Effect.fail(
          new Protocol.ProtocolError({
            reason: new Protocol.Rejected({
              method: "Runtime.callFunctionOn",
              reason: "NoSuchObject",
              code: -32000,
              description: "Missing injected script for given objectId"
            })
          })
        ).pipe(Effect.mapError(Kit.realmFailure({ id: realm, ended: false, pending: false, held: [] })))
        assert.isTrue(
          getBridge().receive(
            realm,
            payload,
            { _tag: "Worker", realm },
            { isAlive: () => true, release: Deferred.succeed(released, undefined).pipe(Effect.asVoid) }
          )
        )
        yield* Deferred.await(released)
        assert.deepStrictEqual(errors, [], "a discarded context is not a failed WebSocket bridge")
        // A confirmed discarded context must also retire its retained installation, without waiting for an event.
        yield* Deferred.await(holderReleased)
        getBridge().ended(realm)
        getBridge().ended(realm)
        const next = Target.RealmId.make("R-replacement-payload-context")
        const replacement = yield* context.routeWebSocket("**", (socket) => socket.fail, { implementation: "script" })
        yield* getBridge().captured(next, "replacement" as Adapter.HandleId)
        yield* registration.remove
        assert.deepStrictEqual(handlesReleased, ["shim"], "the late event must not release the old holder twice")
        yield* replacement.remove
        assert.deepStrictEqual(handlesReleased, ["shim", "replacement"])
      }),
    undefined,
    {
      releaseHandles: (handles) =>
        Effect.sync(() => {
          handlesReleased.push(...handles)
          if (handles.includes("shim" as Adapter.HandleId)) Deferred.doneUnsafe(holderReleased, Effect.void)
        })
    }
  ).pipe(Effect.provideService(
    Logger.CurrentLoggers,
    new Set([Logger.make((entry) => {
      if (entry.logLevel === "Error") errors.push(entry.message)
    })])
  ))
})

for (const kind of ["other error", "other realm", "other target"] as const) {
  it.effect(`reports a payload failure from ${kind} instead of treating it as its own realm retirement`, () => {
    const errors: Array<unknown> = []
    return harness((getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const registration = yield* context.routeWebSocket("**", (socket) => socket.fail, { implementation: "script" })
        const realm = Target.RealmId.make("R-payload-guard")
        const released = yield* Deferred.make<void>()
        const gone = Kit.gone(
          kind === "other target"
            ? { _tag: "Document", id: Target.DocumentId.make("D-other") }
            : { _tag: "Realm", id: kind === "other realm" ? Target.RealmId.make("R-other") : realm },
          new Target.RealmDestroyed({})
        )
        // Exercise the unknown-cause boundary with a non-adapter error carrying a coincidentally matching reason.
        const error = kind === "other error"
          ? Object.assign(new Error("payload failed"), { reason: gone.reason })
          : gone
        assert.isTrue(
          getBridge().receive(
            realm,
            Effect.fail(error as Adapter.AdapterError),
            { _tag: "Worker", realm },
            { isAlive: () => true, release: Deferred.succeed(released, undefined).pipe(Effect.asVoid) }
          )
        )
        yield* Deferred.await(released)
        assert.deepStrictEqual(errors, [["WebSocket bridge failed"]])
        yield* registration.remove
      }), () => Effect.succeed({ _tag: "Value", value: { type: "undefined" } })).pipe(
        Effect.provideService(
          Logger.CurrentLoggers,
          new Set([Logger.make((entry) => {
            if (entry.logLevel === "Error") errors.push(entry.message)
          })])
        )
      )
  })
}

it.effect("retires an in-flight fromPage handler transitioning to ack after realm retirement without logging a handler failure", () => {
  const errors: Array<{ readonly message: unknown; readonly cause: string }> = []
  const opened = Deferred.makeUnsafe<void>()
  const sendStarted = Deferred.makeUnsafe<void>()
  const finishSend = Deferred.makeUnsafe<void>()
  const holderReleased = Deferred.makeUnsafe<void>()
  return harness(
    (getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const registration = yield* context.routeWebSocket("**", (socket) =>
          socket.open({
            fromPage: (_message, page) => page.send({ _tag: "Text", data: "pong" })
          }).pipe(Effect.tap(() => Deferred.succeed(opened, undefined))), { implementation: "script" })
        const bridge = getBridge()
        const realm = Target.RealmId.make("R-retire-ack")
        const origin = { _tag: "Worker" as const, realm }
        assert.isTrue(
          bridge.receive(
            realm,
            Effect.succeed(
              JSON.stringify({ token: bridge.token, type: "create", id: "1", url: "ws://example.com/", protocols: [] })
            ),
            origin,
            { isAlive: () => true }
          )
        )
        yield* Deferred.await(opened)
        assert.isTrue(
          bridge.receive(
            realm,
            Effect.succeed(
              JSON.stringify({
                token: bridge.token,
                type: "message",
                id: "1",
                direction: "page",
                sequence: 1,
                bytes: 4,
                message: { _tag: "Text", data: "ping" }
              })
            ),
            origin,
            { isAlive: () => true }
          )
        )
        yield* Deferred.await(sendStarted)
        bridge.ended(realm, new Target.DocumentReplaced({}))
        yield* Deferred.await(holderReleased)
        yield* registration.remove
        assert.deepStrictEqual(
          errors,
          [],
          "retiring a realm while a fromPage fiber advances to ack must not log a handler failure"
        )
      }),
    (_realm, request) =>
      Effect.gen(function*() {
        if (request.functionDeclaration.includes("\"type\":\"send\"")) {
          Deferred.doneUnsafe(sendStarted, Effect.void)
          yield* Deferred.await(finishSend)
        }
        return { _tag: "Value" as const, value: { type: "undefined" as const } }
      }),
    {
      releaseHandles: () =>
        Effect.sync(() => {
          // The installation holder is already removed from shared while the forked Scope.close has not run yet.
          Deferred.doneUnsafe(finishSend, Effect.void)
          Deferred.doneUnsafe(holderReleased, Effect.void)
        })
    }
  ).pipe(
    Effect.provideService(
      Logger.CurrentLoggers,
      new Set([Logger.make((entry) => {
        if (entry.logLevel === "Error") {
          errors.push({ message: entry.message, cause: Cause.pretty(entry.cause) })
        }
      })])
    )
  )
})

it.effect("retires a queued close waiter on connection.lock after realm retirement without logging a handler failure", () => {
  const errors: Array<{ readonly message: unknown; readonly cause: string }> = []
  const opened = Deferred.makeUnsafe<void>()
  const ackStarted = Deferred.makeUnsafe<void>()
  const finishAck = Deferred.makeUnsafe<void>()
  const closeQueued = Deferred.makeUnsafe<void>()
  const faultPaused = Deferred.makeUnsafe<void>()
  const resumeFaults = Deferred.makeUnsafe<void>()
  const holderReleased = Deferred.makeUnsafe<void>()
  const closeDispatchedAfterRetire: Array<string> = []
  const faultSentinel = Target.RealmId.make("R-retire-lock-sentinel")
  let retired = false
  return harness(
    (getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const registration = yield* context.routeWebSocket("**", (socket) =>
          socket.open({
            fromPage: (_message, page) => page.send({ _tag: "Text", data: "pong" })
          }).pipe(Effect.tap(() => Deferred.succeed(opened, undefined))), { implementation: "script" })
        const bridge = getBridge()
        const realm = Target.RealmId.make("R-retire-lock-waiter")
        const origin = { _tag: "Worker" as const, realm }
        assert.isTrue(
          bridge.receive(
            realm,
            Effect.succeed(
              JSON.stringify({ token: bridge.token, type: "create", id: "1", url: "ws://example.com/", protocols: [] })
            ),
            origin,
            { isAlive: () => true }
          )
        )
        yield* Deferred.await(opened)
        assert.isTrue(
          bridge.receive(
            realm,
            Effect.succeed(
              JSON.stringify({
                token: bridge.token,
                type: "message",
                id: "1",
                direction: "page",
                sequence: 1,
                bytes: 4,
                message: { _tag: "Text", data: "ping" }
              })
            ),
            origin,
            { isAlive: () => true }
          )
        )
        yield* Deferred.await(ackStarted)
        assert.isTrue(
          bridge.receive(
            realm,
            Effect.succeed(
              JSON.stringify({ token: bridge.token, type: "close", id: "1", code: 1000, reason: "" })
            ),
            origin,
            { isAlive: () => true }
          )
        )
        // A following envelope proves the close envelope has been processed and its fiber forked.
        assert.isTrue(
          bridge.receive(
            realm,
            Deferred.succeed(closeQueued, undefined).pipe(
              Effect.as(JSON.stringify({ token: "ignored", type: "ready", id: "" }))
            ),
            origin,
            { isAlive: () => true }
          )
        )
        yield* Deferred.await(closeQueued)
        // Let the forked close fiber park on connection.lock.
        yield* Effect.yieldNow
        // Hold the serial faults consumer so retirement runs synchronously after the lock waiter is scheduled
        // and before Scope.close runs: the woken close fiber then executes after the holder has been released.
        yield* bridge.captured(faultSentinel, "sentinel" as Adapter.HandleId)
        bridge.failed(faultSentinel)
        yield* Deferred.await(faultPaused)
        retired = true
        bridge.ended(realm, new Target.DocumentReplaced({}))
        Deferred.doneUnsafe(finishAck, Effect.void)
        Deferred.doneUnsafe(resumeFaults, Effect.void)
        yield* Deferred.await(holderReleased)
        yield* registration.remove
        assert.deepStrictEqual(closeDispatchedAfterRetire, [])
        assert.deepStrictEqual(
          errors,
          [],
          "waking a queued close waiter after realm retirement must not log a handler failure"
        )
      }),
    (realm, request) =>
      Effect.gen(function*() {
        if (realm === faultSentinel && request.functionDeclaration.includes("\"type\":\"faultRealm\"")) {
          Deferred.doneUnsafe(faultPaused, Effect.void)
          yield* Deferred.await(resumeFaults)
        }
        if (request.functionDeclaration.includes("\"type\":\"ack\"")) {
          Deferred.doneUnsafe(ackStarted, Effect.void)
          yield* Deferred.await(finishAck)
        }
        if (retired && request.functionDeclaration.includes("\"type\":\"close\"")) {
          closeDispatchedAfterRetire.push(request.functionDeclaration)
        }
        return { _tag: "Value" as const, value: { type: "undefined" as const } }
      }),
    {
      releaseHandles: (handles) =>
        Effect.sync(() => {
          if (handles.includes("shim" as Adapter.HandleId)) {
            Deferred.doneUnsafe(holderReleased, Effect.void)
          }
        })
    }
  ).pipe(
    Effect.provideService(
      Logger.CurrentLoggers,
      new Set([Logger.make((entry) => {
        if (entry.logLevel === "Error") {
          errors.push({ message: entry.message, cause: Cause.pretty(entry.cause) })
        }
      })])
    )
  )
})

it.effect("closes handler fibers before releasing installation handles during registration.remove on a live realm", () => {
  const errors: Array<{ readonly message: unknown; readonly cause: string }> = []
  const opened = Deferred.makeUnsafe<void>()
  const sendStarted = Deferred.makeUnsafe<void>()
  const finishSend = Deferred.makeUnsafe<void>()
  return harness(
    (getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const registration = yield* context.routeWebSocket("**", (socket) =>
          socket.open({
            fromPage: (_message, page) => page.send({ _tag: "Text", data: "pong" })
          }).pipe(Effect.tap(() => Deferred.succeed(opened, undefined))), { implementation: "script" })
        const bridge = getBridge()
        const realm = Target.RealmId.make("R-remove-live")
        const origin = { _tag: "Worker" as const, realm }
        assert.isTrue(
          bridge.receive(
            realm,
            Effect.succeed(
              JSON.stringify({ token: bridge.token, type: "create", id: "1", url: "ws://example.com/", protocols: [] })
            ),
            origin,
            { isAlive: () => true }
          )
        )
        yield* Deferred.await(opened)
        assert.isTrue(
          bridge.receive(
            realm,
            Effect.succeed(
              JSON.stringify({
                token: bridge.token,
                type: "message",
                id: "1",
                direction: "page",
                sequence: 1,
                bytes: 4,
                message: { _tag: "Text", data: "ping" }
              })
            ),
            origin,
            { isAlive: () => true }
          )
        )
        yield* Deferred.await(sendStarted)
        yield* registration.remove
        assert.deepStrictEqual(
          errors,
          [],
          "removing a registration on a live realm must not release the installation handle before stopping handler fibers"
        )
      }),
    (_realm, request) =>
      Effect.gen(function*() {
        if (request.functionDeclaration.includes("\"type\":\"send\"")) {
          Deferred.doneUnsafe(sendStarted, Effect.void)
          yield* Deferred.await(finishSend)
        }
        return { _tag: "Value" as const, value: { type: "undefined" as const } }
      }),
    {
      releaseHandles: () =>
        Effect.sync(() => {
          Deferred.doneUnsafe(finishSend, Effect.void)
        })
    }
  ).pipe(
    Effect.provideService(
      Logger.CurrentLoggers,
      new Set([Logger.make((entry) => {
        if (entry.logLevel === "Error") {
          errors.push({ message: entry.message, cause: Cause.pretty(entry.cause) })
        }
      })])
    )
  )
})

it.effect("returns TargetGone with CloseReason on retired realms while keeping InvalidState and BackendFailure on live realms", () => {
  const retiredRealm = Target.RealmId.make("R-external-retired")
  const liveClosedRealm = Target.RealmId.make("R-external-live-closed")
  const liveUncapturedRealm = Target.RealmId.make("R-external-live-uncaptured")
  const retiredOpened = Deferred.makeUnsafe<WebSocketRoute.Connection>()
  const retiredConnecting = Deferred.makeUnsafe<WebSocketRoute.Connection>()
  const liveOpened = Deferred.makeUnsafe<WebSocketRoute.Connection>()
  const liveConnecting = Deferred.makeUnsafe<WebSocketRoute.Connection>()
  const uncapturedConnecting = Deferred.makeUnsafe<WebSocketRoute.Connection>()
  const retiredReleased = Deferred.makeUnsafe<void>()
  const liveDrained = Deferred.makeUnsafe<void>()
  const grantPaused = Deferred.makeUnsafe<void>()
  const finishGrant = Deferred.makeUnsafe<void>()
  let pauseNextGrant = false
  return harness(
    (getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const registration = yield* context.routeWebSocket("**", (socket) => {
          if (socket.id.endsWith(":retired-open")) {
            return socket.open({}).pipe(Effect.tap(() => Deferred.succeed(retiredOpened, socket)))
          }
          if (socket.id.endsWith(":retired-connecting")) {
            return Deferred.succeed(retiredConnecting, socket).pipe(Effect.andThen(Effect.never))
          }
          if (socket.id.endsWith(":live-open")) {
            return socket.open({}).pipe(Effect.tap(() => Deferred.succeed(liveOpened, socket)))
          }
          if (socket.id.endsWith(":live-connecting")) {
            return Deferred.succeed(liveConnecting, socket).pipe(Effect.andThen(Effect.never))
          }
          return Deferred.succeed(uncapturedConnecting, socket).pipe(Effect.andThen(Effect.never))
        }, { implementation: "script" })
        const bridge = getBridge()
        const createEnvelope = (realm: Target.RealmId, id: string) =>
          assert.isTrue(
            bridge.receive(
              realm,
              Effect.succeed(
                JSON.stringify({ token: bridge.token, type: "create", id, url: "ws://example.com/", protocols: [] })
              ),
              { _tag: "Worker", realm },
              { isAlive: () => true }
            )
          )

        createEnvelope(retiredRealm, "retired-open")
        createEnvelope(retiredRealm, "retired-connecting")
        const retiredOpenSocket = yield* Deferred.await(retiredOpened)
        const retiredConnectingSocket = yield* Deferred.await(retiredConnecting)
        const retiredEvents = yield* retiredOpenSocket.events
        const retiredEventsDrain = yield* Stream.runDrain(retiredEvents).pipe(Effect.flip, Effect.forkChild)

        // Retire the realm with a specific CloseReason and wait until faults releases the holder and clears realmStates.
        bridge.ended(retiredRealm, new Target.DocumentReplaced({}))
        yield* Deferred.await(retiredReleased)

        const retiredEventError = yield* Fiber.join(retiredEventsDrain)
        assert.isTrue(Target.isTargetGone(retiredEventError))
        if (Target.isTargetGone(retiredEventError)) {
          assert.strictEqual(retiredEventError.reason._tag, "DocumentReplaced")
        }

        for (
          const error of [
            yield* retiredOpenSocket.page.send({ _tag: "Text", data: "after-retire" }).pipe(Effect.flip),
            yield* retiredConnectingSocket.open({}).pipe(Effect.flip),
            yield* retiredConnectingSocket.connectToServer({}).pipe(Effect.flip),
            yield* retiredConnectingSocket.fail.pipe(Effect.flip)
          ]
        ) {
          assert.isTrue(Target.isTargetGone(error))
          if (Target.isTargetGone(error)) {
            assert.deepStrictEqual(error.target, { _tag: "Realm", id: retiredRealm })
            assert.strictEqual(error.reason._tag, "DocumentReplaced")
          }
        }

        const close = yield* retiredOpenSocket.page.close().pipe(Effect.result)
        assert.strictEqual(close._tag, "Failure", "closing a retired endpoint must report its realm's end")
        if (close._tag === "Failure") {
          assert.isTrue(Target.isTargetGone(close.failure))
          if (Target.isTargetGone(close.failure)) {
            assert.deepStrictEqual(close.failure.target, { _tag: "Realm", id: retiredRealm })
            assert.strictEqual(close.failure.reason._tag, "DocumentReplaced")
          }
        }

        // On a live realm, a normally closed connection still reports InvalidState("closed").
        createEnvelope(liveClosedRealm, "live-open")
        createEnvelope(liveClosedRealm, "live-connecting")
        const liveOpenSocket = yield* Deferred.await(liveOpened)
        const liveConnectingSocket = yield* Deferred.await(liveConnecting)
        assert.isTrue(
          bridge.receive(
            liveClosedRealm,
            Effect.succeed(
              JSON.stringify({
                token: bridge.token,
                type: "closed",
                id: "live-open",
                direction: "page",
                code: 1000,
                reason: "",
                wasClean: true,
                provenance: "synthetic"
              })
            ),
            { _tag: "Worker", realm: liveClosedRealm },
            { isAlive: () => true }
          )
        )
        yield* Deferred.await(liveDrained)
        const closedSendError = yield* liveOpenSocket.page.send({ _tag: "Text", data: "after-close" }).pipe(Effect.flip)
        assert.isTrue(WebSocketRoute.isWebSocketRouteError(closedSendError))
        if (WebSocketRoute.isWebSocketRouteError(closedSendError)) {
          assert.strictEqual(closedSendError.reason._tag, "InvalidState")
          if (closedSendError.reason._tag === "InvalidState") {
            assert.strictEqual(closedSendError.reason.state, "closed")
          }
        }

        yield* liveOpenSocket.page.close()

        // Pause an external connectToServer on a live realm between page and server grants while removal releases
        // the installation handle, proving evaluate on a live realm without a handle still fails with BackendFailure.
        createEnvelope(liveUncapturedRealm, "live-uncaptured")
        const uncapturedSocket = yield* Deferred.await(uncapturedConnecting)
        pauseNextGrant = true
        const uncapturedConnect = yield* uncapturedSocket.connectToServer({}).pipe(Effect.flip, Effect.forkChild)
        yield* Deferred.await(grantPaused)
        yield* registration.remove

        // Ordinary removal on a live realm keeps an already-drained socket's close idempotent.
        yield* liveOpenSocket.page.close()

        for (
          const error of [
            yield* liveConnectingSocket.open({}).pipe(Effect.flip),
            yield* liveConnectingSocket.connectToServer({}).pipe(Effect.flip),
            yield* liveConnectingSocket.fail.pipe(Effect.flip)
          ]
        ) {
          assert.isTrue(WebSocketRoute.isWebSocketRouteError(error))
          if (WebSocketRoute.isWebSocketRouteError(error)) {
            assert.strictEqual(error.reason._tag, "InvalidState")
            if (error.reason._tag === "InvalidState") {
              assert.strictEqual(error.reason.state, "closed")
            }
          }
        }

        Deferred.doneUnsafe(finishGrant, Effect.void)
        const uncapturedError = yield* Fiber.join(uncapturedConnect)
        assert.isTrue(WebSocketRoute.isWebSocketRouteError(uncapturedError))
        if (WebSocketRoute.isWebSocketRouteError(uncapturedError)) {
          assert.strictEqual(uncapturedError.reason._tag, "BackendFailure")
          if (uncapturedError.reason._tag === "BackendFailure") {
            assert.strictEqual(uncapturedError.reason.method, "WebSocketRoute.dispatch")
            assert.strictEqual(uncapturedError.reason.hint, "Installation reference is unavailable")
            assert.deepStrictEqual(uncapturedError.diagnostics.dispatch, { _tag: "NotSent" }, "only the page grant ran")
          }
        }
      }),
    (realm, request) =>
      Effect.gen(function*() {
        if (realm === liveClosedRealm && request.functionDeclaration.includes("\"type\":\"drain\"")) {
          Deferred.doneUnsafe(liveDrained, Effect.void)
        }
        if (
          pauseNextGrant && realm === liveUncapturedRealm &&
          request.functionDeclaration.includes("\"type\":\"grant\"")
        ) {
          pauseNextGrant = false
          Deferred.doneUnsafe(grantPaused, Effect.void)
          yield* Deferred.await(finishGrant)
        }
        return { _tag: "Value" as const, value: { type: "undefined" as const } }
      }),
    {
      releaseHandles: (handles) =>
        Effect.sync(() => {
          if (handles.includes("shim" as Adapter.HandleId)) {
            Deferred.doneUnsafe(retiredReleased, Effect.void)
          }
        })
    }
  )
})

it.effect("does not invoke fromPage for a queued message waiter after realm retirement", () => {
  const errors: Array<{ readonly message: unknown; readonly cause: string }> = []
  const opened = Deferred.makeUnsafe<void>()
  const sendStarted = Deferred.makeUnsafe<void>()
  const finishSend = Deferred.makeUnsafe<void>()
  const secondQueued = Deferred.makeUnsafe<void>()
  const faultPaused = Deferred.makeUnsafe<void>()
  const resumeFaults = Deferred.makeUnsafe<void>()
  const holderReleased = Deferred.makeUnsafe<void>()
  const faultSentinel = Target.RealmId.make("R-queued-msg-sentinel")
  const receivedByHandler: Array<string> = []
  return harness(
    (getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const registration = yield* context.routeWebSocket("**", (socket) =>
          socket.open({
            fromPage: (message, page) => {
              if (message._tag === "Text") receivedByHandler.push(message.data)
              return page.send({ _tag: "Text", data: "pong" })
            }
          }).pipe(Effect.tap(() => Deferred.succeed(opened, undefined))), { implementation: "script" })
        const bridge = getBridge()
        const realm = Target.RealmId.make("R-queued-msg")
        const origin = { _tag: "Worker" as const, realm }
        assert.isTrue(
          bridge.receive(
            realm,
            Effect.succeed(
              JSON.stringify({ token: bridge.token, type: "create", id: "1", url: "ws://example.com/", protocols: [] })
            ),
            origin,
            { isAlive: () => true }
          )
        )
        yield* Deferred.await(opened)
        assert.isTrue(
          bridge.receive(
            realm,
            Effect.succeed(
              JSON.stringify({
                token: bridge.token,
                type: "message",
                id: "1",
                direction: "page",
                sequence: 1,
                bytes: 5,
                message: { _tag: "Text", data: "first" }
              })
            ),
            origin,
            { isAlive: () => true }
          )
        )
        yield* Deferred.await(sendStarted)
        assert.isTrue(
          bridge.receive(
            realm,
            Effect.succeed(
              JSON.stringify({
                token: bridge.token,
                type: "message",
                id: "1",
                direction: "page",
                sequence: 2,
                bytes: 6,
                message: { _tag: "Text", data: "second" }
              })
            ),
            origin,
            { isAlive: () => true }
          )
        )
        assert.isTrue(
          bridge.receive(
            realm,
            Deferred.succeed(secondQueued, undefined).pipe(
              Effect.as(JSON.stringify({ token: "ignored", type: "ready", id: "" }))
            ),
            origin,
            { isAlive: () => true }
          )
        )
        yield* Deferred.await(secondQueued)
        // Let the second message fiber park on connection.lock behind the first message.
        yield* Effect.yieldNow
        yield* bridge.captured(faultSentinel, "sentinel" as Adapter.HandleId)
        bridge.failed(faultSentinel)
        yield* Deferred.await(faultPaused)
        bridge.ended(realm, new Target.DocumentReplaced({}))
        Deferred.doneUnsafe(finishSend, Effect.void)
        Deferred.doneUnsafe(resumeFaults, Effect.void)
        yield* Deferred.await(holderReleased)
        yield* registration.remove
        assert.deepStrictEqual(receivedByHandler, ["first"])
        assert.deepStrictEqual(errors, [])
      }),
    (realm, request) =>
      Effect.gen(function*() {
        if (realm === faultSentinel && request.functionDeclaration.includes("\"type\":\"faultRealm\"")) {
          Deferred.doneUnsafe(faultPaused, Effect.void)
          yield* Deferred.await(resumeFaults)
        }
        if (request.functionDeclaration.includes("\"type\":\"send\"")) {
          Deferred.doneUnsafe(sendStarted, Effect.void)
          yield* Deferred.await(finishSend)
        }
        return { _tag: "Value" as const, value: { type: "undefined" as const } }
      }),
    {
      releaseHandles: (handles) =>
        Effect.sync(() => {
          if (handles.includes("shim" as Adapter.HandleId)) {
            Deferred.doneUnsafe(holderReleased, Effect.void)
          }
        })
    }
  ).pipe(
    Effect.provideService(
      Logger.CurrentLoggers,
      new Set([Logger.make((entry) => {
        if (entry.logLevel === "Error") {
          errors.push({ message: entry.message, cause: Cause.pretty(entry.cause) })
        }
      })])
    )
  )
})

for (const kind of ["url mismatch", "admission limit"] as const) {
  it.effect(`retires quietly without logging a bridge failure when constructor ${kind} hits a gone realm`, () => {
    const errors: Array<{ readonly message: unknown; readonly cause: string }> = []
    const realm = Target.RealmId.make(`R-constructor-gone-${kind === "url mismatch" ? "url" : "admission"}`)
    const holderReleased = Deferred.makeUnsafe<void>()
    const rejectedReleased = Deferred.makeUnsafe<void>()
    const openedCount = { count: 0 }
    const existingOpened = Deferred.makeUnsafe<WebSocketRoute.Connection>()
    const allAdmitted = Deferred.makeUnsafe<void>()
    const closeReason = kind === "url mismatch"
      ? new Target.DocumentReplaced({})
      : new Target.PageClosed({ by: "command" })
    return harness(
      (getBridge) =>
        Effect.gen(function*() {
          const context = yield* Browser.newContext()
          const registration = yield* context.routeWebSocket(
            "ws://example.com/allowed",
            (socket) =>
              socket.open({}).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    openedCount.count++
                    if (openedCount.count === 1) Deferred.doneUnsafe(existingOpened, Exit.succeed(socket))
                    if (openedCount.count === 14) Deferred.doneUnsafe(allAdmitted, Effect.void)
                  })
                )
              ),
            { implementation: "script" }
          )
          const bridge = getBridge()
          const origin = { _tag: "Worker" as const, realm }
          const slots = kind === "admission limit" ? 14 : 1
          for (let i = 1; i <= slots; i++) {
            assert.isTrue(
              bridge.receive(
                realm,
                Effect.succeed(
                  JSON.stringify({
                    token: bridge.token,
                    type: "create",
                    id: `existing-${i}`,
                    url: "ws://example.com/allowed",
                    protocols: []
                  })
                ),
                origin,
                { isAlive: () => true }
              )
            )
          }
          const existing = yield* Deferred.await(existingOpened)
          if (kind === "admission limit") yield* Deferred.await(allAdmitted)
          const events = yield* existing.events
          const eventsDrain = yield* Stream.runDrain(events).pipe(Effect.flip, Effect.forkChild)

          assert.isTrue(
            bridge.receive(
              realm,
              Effect.succeed(
                JSON.stringify({
                  token: bridge.token,
                  type: "create",
                  id: "rejected",
                  url: kind === "url mismatch" ? "ws://example.com/other" : "ws://example.com/allowed",
                  protocols: []
                })
              ),
              origin,
              {
                isAlive: () => true,
                release: Deferred.succeed(rejectedReleased, undefined).pipe(Effect.asVoid)
              }
            )
          )

          yield* Deferred.await(rejectedReleased)
          yield* Deferred.await(holderReleased)
          const eventError = yield* Fiber.join(eventsDrain)
          assert.isTrue(Target.isTargetGone(eventError))
          if (Target.isTargetGone(eventError)) {
            assert.strictEqual(eventError.reason._tag, closeReason._tag)
          }
          yield* registration.remove
          assert.deepStrictEqual(errors, [])
        }),
      (_realm, request) => {
        const marker = kind === "url mismatch"
          ? "\"reason\":\"constructor url\""
          : "\"reason\":\"constructor admission\""
        if (request.functionDeclaration.includes(marker)) {
          return Effect.fail(Kit.gone({ _tag: "Realm", id: realm }, closeReason))
        }
        return Effect.succeed({ _tag: "Value" as const, value: { type: "undefined" as const } })
      },
      {
        releaseHandles: (handles) =>
          Effect.sync(() => {
            if (handles.includes("shim" as Adapter.HandleId)) {
              Deferred.doneUnsafe(holderReleased, Effect.void)
            }
          })
      }
    ).pipe(
      Effect.provideService(
        Logger.CurrentLoggers,
        new Set([Logger.make((entry) => {
          if (entry.logLevel === "Error") {
            errors.push({ message: entry.message, cause: Cause.pretty(entry.cause) })
          }
        })])
      )
    )
  })
}

it.effect("preserves the realm end reported by the adapter during registration removal", () => {
  const realm = Target.RealmId.make("R-remove-gone")
  const opened = Deferred.makeUnsafe<WebSocketRoute.Connection>()
  const reason = new Target.PageClosed({ by: "command" })
  return harness(
    (getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const registration = yield* context.routeWebSocket(
          "**",
          (socket) => socket.open({}).pipe(Effect.tap(() => Deferred.succeed(opened, socket))),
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
        const socket = yield* Deferred.await(opened)
        const events = yield* socket.events
        yield* registration.remove
        const end = yield* Stream.runDrain(events).pipe(Effect.result)
        assert.strictEqual(end._tag, "Failure", "the adapter confirmed the realm had ended")
        if (end._tag === "Failure") {
          assert.isTrue(Target.isTargetGone(end.failure))
          if (Target.isTargetGone(end.failure)) {
            assert.deepStrictEqual(end.failure.target, { _tag: "Realm", id: realm })
            assert.deepStrictEqual(end.failure.reason, reason)
          }
        }
      }),
    (_realm, request) =>
      request.functionDeclaration.includes("\"type\":\"remove\"")
        ? Effect.fail(Kit.gone({ _tag: "Realm", id: realm }, reason))
        : Effect.succeed({ _tag: "Value", value: { type: "undefined" } })
  )
})

it.effect("keeps the announced close reason when an in-flight send gets a later missing-realm reply", () => {
  const realm = Target.RealmId.make("R-in-flight-send")
  const opened = Deferred.makeUnsafe<WebSocketRoute.Connection>()
  const sending = Deferred.makeUnsafe<void>()
  const reply = Deferred.makeUnsafe<void>()
  return harness(
    (getBridge) =>
      Effect.gen(function*() {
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
          {
            isAlive: () => true
          }
        ))
        const socket = yield* Deferred.await(opened)
        const send = yield* socket.page.send({ _tag: "Text", data: "ping" }).pipe(Effect.flip, Effect.forkChild)
        yield* Deferred.await(sending)
        bridge.ended(realm, new Target.DocumentReplaced({}))
        yield* Deferred.succeed(reply, undefined)
        const error = yield* Fiber.join(send)
        assert.isTrue(Target.isTargetGone(error))
        if (Target.isTargetGone(error)) {
          assert.deepStrictEqual(error.target, { _tag: "Realm", id: realm })
          assert.strictEqual(error.reason._tag, "DocumentReplaced")
        }
      }),
    (_realm, request) =>
      request.functionDeclaration.includes("\"type\":\"send\"")
        ? Deferred.succeed(sending, undefined).pipe(
          Effect.andThen(Deferred.await(reply)),
          Effect.andThen(Effect.fail(Kit.gone({ _tag: "Realm", id: realm }, new Target.RealmDestroyed({}))))
        )
        : Effect.succeed({ _tag: "Value", value: { type: "undefined" } })
  )
})

const openSocketForShutdown = Effect.fnUntraced(function*(getBridge: () => Adapter.HostBridge) {
  const opened = yield* Deferred.make<WebSocketRoute.Connection>()
  const context = yield* Browser.newContext()
  const registration = yield* context.routeWebSocket(
    "**",
    (socket) => socket.open({}).pipe(Effect.tap(() => Deferred.succeed(opened, socket))),
    { implementation: "script" }
  )
  const bridge = getBridge()
  const realm = Target.RealmId.make("R-browser-shutdown")
  assert.isTrue(bridge.receive(
    realm,
    Effect.succeed(JSON.stringify({ token: bridge.token, type: "create", id: "1", url: "ws://example.com/" })),
    { _tag: "Worker", realm },
    { isAlive: () => true }
  ))
  return { socket: yield* Deferred.await(opened), registration, context }
})

it.effect("closes open sockets when the browser scope ends during registration removal", () =>
  Effect.gen(function*() {
    const outer = yield* Effect.scope
    const opened = yield* Deferred.make<WebSocketRoute.Connection>()
    const removing = yield* Deferred.make<void>()
    const removed = yield* Deferred.make<void>()
    yield* harness(
      (getBridge) =>
        Effect.gen(function*() {
          const { registration, socket } = yield* openSocketForShutdown(getBridge)
          yield* Deferred.succeed(opened, socket)
          yield* registration.remove.pipe(Deferred.into(removed), Effect.forkIn(outer))
          // Leaving the browser layer interrupts the pending remove command.
          yield* Deferred.await(removing)
        }),
      (_realm, request) =>
        request.functionDeclaration.includes("\"type\":\"remove\"")
          ? Deferred.succeed(removing, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.succeed({ _tag: "Value", value: { type: "undefined" } })
    )
    yield* Deferred.await(removed)
    const socket = yield* Deferred.await(opened)
    assert.strictEqual(yield* socket.status, "closed")
  }))

it.effect("reports realm loss to a retained endpoint when removal starts after browser shutdown", () =>
  Effect.gen(function*() {
    const retained = yield* Deferred.make<{
      socket: WebSocketRoute.Connection
      registration: WebSocketRoute.Registration
    }>()
    yield* harness(
      (getBridge) =>
        openSocketForShutdown(getBridge).pipe(
          Effect.flatMap((pair) => Deferred.succeed(retained, pair)),
          Effect.asVoid
        ),
      () => Effect.succeed({ _tag: "Value", value: { type: "undefined" } })
    )
    const { registration, socket } = yield* Deferred.await(retained)
    yield* registration.remove
    assert.strictEqual(yield* socket.status, "closed")
    const close = yield* socket.page.close().pipe(Effect.result)
    assert.strictEqual(close._tag, "Failure")
    if (close._tag === "Failure") assert.isTrue(Target.isTargetGone(close.failure))
  }))

it.effect("reports realm loss after browser shutdown for a socket that had already drained", () =>
  Effect.gen(function*() {
    const retained = yield* Deferred.make<{
      socket: WebSocketRoute.Connection
      registration: WebSocketRoute.Registration
    }>()
    yield* harness(
      (getBridge) =>
        Effect.gen(function*() {
          const { registration, socket } = yield* openSocketForShutdown(getBridge)
          const events = yield* socket.events
          const bridge = getBridge()
          assert.isTrue(bridge.receive(
            socket.realm,
            Effect.succeed(JSON.stringify({ token: bridge.token, type: "closed", id: "1", code: 1000 })),
            socket.initiator,
            { isAlive: () => true }
          ))
          yield* Stream.runDrain(events)
          yield* socket.page.close()
          yield* Deferred.succeed(retained, { registration, socket })
        }),
      () => Effect.succeed({ _tag: "Value", value: { type: "undefined" } })
    )
    const { registration, socket } = yield* Deferred.await(retained)
    yield* registration.remove
    const close = yield* socket.page.close().pipe(Effect.result)
    assert.strictEqual(close._tag, "Failure", "the socket's realm ended after the socket drained")
    if (close._tag === "Failure") assert.isTrue(Target.isTargetGone(close.failure))
  }))

it.effect("retires retained sockets when the browser closes during bridge teardown", () =>
  Effect.gen(function*() {
    const outer = yield* Effect.scope
    const retained = yield* Deferred.make<WebSocketRoute.Connection>()
    const closingBridge = yield* Deferred.make<void>()
    const closingBrowser = yield* Deferred.make<void>()
    const removed = yield* Deferred.make<void>()
    yield* harness(
      (getBridge) =>
        Effect.gen(function*() {
          const { context, registration, socket } = yield* openSocketForShutdown(getBridge)
          yield* Deferred.succeed(retained, socket)
          yield* Scope.addFinalizer(
            getBridge().scope,
            Deferred.succeed(closingBridge, undefined).pipe(Effect.andThen(Deferred.await(closingBrowser)))
          )
          yield* registration.remove.pipe(Deferred.into(removed), Effect.forkIn(outer))
          yield* Deferred.await(closingBridge)
          // The browser starts shutting down after the remove command succeeded, before its bridge finishes closing.
          yield* Scope.addFinalizer(
            Handles.context(context).runtime.model.scope,
            Deferred.succeed(closingBrowser, undefined)
          )
        }),
      () => Effect.succeed({ _tag: "Value", value: { type: "undefined" } })
    )
    yield* Deferred.await(removed)
    const socket = yield* Deferred.await(retained)
    const close = yield* socket.page.close().pipe(Effect.result)
    assert.strictEqual(close._tag, "Failure")
    if (close._tag === "Failure") assert.isTrue(Target.isTargetGone(close.failure))
  }))

it.effect("keeps the page close reason on a context-routed retained socket after its context closes", () =>
  harness((getBridge, emit) =>
    Effect.gen(function*() {
      const { reason, socket } = yield* Effect.scoped(Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const opened = yield* Deferred.make<WebSocketRoute.Connection>()
        const registration = yield* context.routeWebSocket(
          "**",
          (socket) => socket.open({}).pipe(Effect.tap(() => Deferred.succeed(opened, socket))),
          { implementation: "script" }
        )
        const page = yield* context.newPage
        const pageState = yield* Handles.page(page).entry.state.get
        assert.strictEqual(pageState.status._tag, "Open")
        if (pageState.status._tag !== "Open") return yield* Effect.die("expected open page")
        const realm = Target.RealmId.make("R-context-page-close")
        yield* emit({
          _tag: "RealmAdded",
          realm,
          origin: "null",
          kind: {
            _tag: "Window",
            navigable: page.id,
            document: pageState.status.document.id,
            world: { _tag: "Main" }
          }
        })
        const bridge = getBridge()
        assert.isTrue(bridge.receive(
          realm,
          Effect.succeed(JSON.stringify({ token: bridge.token, type: "create", id: "1", url: "ws://example.com/" })),
          { _tag: "Frame", page: page.id, frame: page.id },
          { isAlive: () => true }
        ))
        const socket = yield* Deferred.await(opened)
        yield* registration.remove
        yield* socket.page.close()
        yield* page.close({ reason: "finished routing" })
        const reason = yield* page.closed
        yield* emit({ _tag: "RealmRemoved", realm, reason })
        const afterPageClose = yield* socket.page.close().pipe(Effect.result)
        assert.strictEqual(afterPageClose._tag, "Failure", "closing a retained socket after its page closes must fail")
        if (afterPageClose._tag === "Failure") {
          assert.isTrue(Target.isTargetGone(afterPageClose.failure))
          if (Target.isTargetGone(afterPageClose.failure)) assert.deepStrictEqual(afterPageClose.failure.reason, reason)
        }
        return { reason, socket }
      }))
      const afterContextClose = yield* socket.page.close().pipe(Effect.result)
      assert.strictEqual(afterContextClose._tag, "Failure")
      if (afterContextClose._tag === "Failure") {
        assert.isTrue(Target.isTargetGone(afterContextClose.failure))
        if (Target.isTargetGone(afterContextClose.failure)) {
          assert.deepStrictEqual(afterContextClose.failure.reason, reason)
        }
      }
    }), () => Effect.succeed({ _tag: "Value", value: { type: "undefined" } })))

/** A connection opened on a realm of its own, and the envelopes its shim would send. */
const routedRealm = (bridge: Adapter.HostBridge, name: string) => {
  const realm = Target.RealmId.make(name)
  return {
    realm,
    send: (envelope: Record<string, unknown>) =>
      bridge.receive(
        realm,
        Effect.succeed(JSON.stringify({ token: bridge.token, id: "1", ...envelope })),
        { _tag: "Worker", realm },
        { isAlive: () => true }
      )
  }
}

// The command's failure arrives before the browser reports that the realm ended
for (const command of ["ack", "drain"] as const) {
  it.effect(`ends a connection's events with TargetGone when its ${command} finds its realm gone`, () => {
    const reason = new Target.PageClosed({ by: "userContextRemoved" })
    const realmName = `R-gone-${command}`
    return harness(
      (getBridge) =>
        Effect.gen(function*() {
          const context = yield* Browser.newContext()
          const opened = yield* Deferred.make<WebSocketRoute.Connection>()
          yield* context.routeWebSocket("**", (socket) =>
            socket.open({ fromPage: () => Effect.void }).pipe(
              Effect.tap(() => Deferred.succeed(opened, socket))
            ), { implementation: "script" })
          const page = routedRealm(getBridge(), realmName)
          assert.isTrue(page.send({ type: "create", url: "ws://example.com/", protocols: [] }))
          const events = yield* (yield* Deferred.await(opened)).events
          assert.isTrue(page.send(
            command === "ack"
              ? {
                type: "message",
                direction: "page",
                sequence: 1,
                bytes: 4,
                message: { _tag: "Text", data: "ping" }
              }
              : { type: "fault", reason: "routing failed" }
          ))
          const exit = yield* events.pipe(Stream.runDrain, Effect.exit)
          assert(Exit.isFailure(exit), "the events ended normally")
          const error = Option.getOrUndefined(Exit.findErrorOption(exit))
          assert(Target.isTargetGone(error), String(exit))
          assert.deepStrictEqual(error.reason, reason)
        }),
      (realm, request) =>
        request.functionDeclaration.includes(`"type":"${command}"`)
          ? Effect.fail(Kit.gone({ _tag: "Realm", id: realm }, reason))
          : Effect.succeed({ _tag: "Value" as const, value: { type: "undefined" as const } })
    )
  })
}

it.effect("closes a connection whose handler fails because another page is gone", () => {
  const errors: Array<unknown> = []
  const commands: Array<string> = []
  return harness(
    (getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const opened = yield* Deferred.make<WebSocketRoute.Connection>()
        const gone = new Target.TargetGone({
          target: { _tag: "Page", id: Target.NavigableId.make("P-other") },
          reason: new Target.PageClosed({ by: "command" }),
          diagnostics: Operation.diagnosticsNow()
        })
        yield* context.routeWebSocket("**", (socket) =>
          socket.open({ fromPage: () => Effect.fail(gone) }).pipe(
            Effect.tap(() => Deferred.succeed(opened, socket))
          ), { implementation: "script" })
        const page = routedRealm(getBridge(), "R-live")
        assert.isTrue(page.send({ type: "create", url: "ws://example.com/", protocols: [] }))
        const events = yield* (yield* Deferred.await(opened)).events
        assert.isTrue(page.send({
          type: "message",
          direction: "page",
          sequence: 1,
          bytes: 4,
          message: { _tag: "Text", data: "ping" }
        }))
        yield* events.pipe(Stream.runDrain)
        assert.isTrue(commands.some((command) => command.includes("\"type\":\"fail\"")), "the page was not told")
        assert.deepStrictEqual(errors, ["WebSocket routing handler failed; closing the connection"])
      }),
    (_realm, request) =>
      Effect.sync(() => {
        commands.push(request.functionDeclaration)
        return { _tag: "Value" as const, value: { type: "undefined" as const } }
      })
  ).pipe(
    Effect.provideService(
      Logger.CurrentLoggers,
      new Set([Logger.make((entry) => {
        if (entry.logLevel === "Error") errors.push([entry.message].flat()[0])
      })])
    )
  )
})

const openPageSocket = Effect.fnUntraced(function*<E>(
  getBridge: () => Adapter.HostBridge,
  emit: Adapter.Sink,
  realm: Target.RealmId,
  fromPage: (id: Target.NavigableId) => Effect.Effect<void, E>
) {
  const opened = Deferred.makeUnsafe<WebSocketRoute.Connection>()
  const context = yield* Browser.newContext()
  yield* context.routeWebSocket(
    "**",
    (socket) =>
      socket.open({ fromPage: () => fromPage(page.id) }).pipe(Effect.tap(() => Deferred.succeed(opened, socket))),
    { implementation: "script" }
  )
  const page = yield* context.newPage
  const pageState = yield* Handles.page(page).entry.state.get
  assert.strictEqual(pageState.status._tag, "Open")
  if (pageState.status._tag !== "Open") {
    return yield* Effect.die("expected open page")
  }
  yield* emit({
    _tag: "RealmAdded",
    realm,
    origin: "null",
    kind: {
      _tag: "Window",
      navigable: page.id,
      document: pageState.status.document.id,
      world: { _tag: "Main" }
    }
  })
  const bridge = getBridge()
  assert.isTrue(bridge.receive(
    realm,
    Effect.succeed(JSON.stringify({ token: bridge.token, type: "create", id: "1", url: "ws://example.com/" })),
    { _tag: "Frame", page: page.id, frame: page.id },
    { isAlive: () => true }
  ))
  const socket = yield* Deferred.await(opened)
  const events = yield* socket.events
  return { bridge, page, socket, events }
})

it.effect("keeps the closed page's reason when an in-flight send gets a later missing-realm reply", () => {
  const realm = Target.RealmId.make("R-closed-page-send")
  const sending = Deferred.makeUnsafe<void>()
  const reply = Deferred.makeUnsafe<void>()
  return harness(
    (getBridge, emit) =>
      Effect.gen(function*() {
        const { page, socket, events } = yield* openPageSocket(getBridge, emit, realm, () => Effect.void)
        const send = yield* socket.page.send({ _tag: "Text", data: "ping" }).pipe(Effect.flip, Effect.forkChild)
        yield* Deferred.await(sending)
        yield* page.close({ reason: "finished routing" })
        const reason = yield* page.closed
        // The page has closed, but the bridge has yet to announce the end of its realm.
        yield* Deferred.succeed(reply, undefined)
        const error = yield* Fiber.join(send)
        const end = yield* events.pipe(Stream.runDrain, Effect.flip)
        assert(Target.isTargetGone(end))
        assert.deepStrictEqual(end.reason, reason)
        assert(Target.isTargetGone(error))
        assert.deepStrictEqual(error.reason, reason)
      }),
    (_realm, request) =>
      request.functionDeclaration.includes("\"type\":\"send\"")
        ? Deferred.succeed(sending, undefined).pipe(
          Effect.andThen(Deferred.await(reply)),
          Effect.andThen(Effect.fail(Kit.gone({ _tag: "Realm", id: realm }, new Target.RealmDestroyed({}))))
        )
        : Effect.succeed({ _tag: "Value", value: { type: "undefined" } })
  )
})

it.effect("ends a socket quietly when its handler finds the originating page closed before the realm ends", () => {
  const realm = Target.RealmId.make("R-handler-page-close")
  const reason = new Target.PageClosed({ by: "userContextRemoved" })
  const errors: Array<unknown> = []
  return harness(
    (getBridge, emit) =>
      Effect.gen(function*() {
        // A screenshot in the message handler can see the page close before the bridge hears about it.
        const { bridge, events, page } = yield* openPageSocket(getBridge, emit, realm, (id) =>
          Effect.fail(
            new Target.TargetGone({
              target: { _tag: "Page", id },
              reason,
              diagnostics: Operation.diagnosticsNow()
            })
          ))
        assert.isTrue(bridge.receive(
          realm,
          Effect.succeed(JSON.stringify({
            token: bridge.token,
            type: "message",
            id: "1",
            direction: "page",
            sequence: 1,
            bytes: 4,
            message: { _tag: "Text", data: "ping" }
          })),
          { _tag: "Frame", page: page.id, frame: page.id },
          {
            isAlive: () => true
          }
        ))
        const end = yield* events.pipe(Stream.runDrain, Effect.flip)
        assert(Target.isTargetGone(end))
        assert.deepStrictEqual(end.reason, reason)
        assert.deepStrictEqual(errors, [])
      }),
    (_realm, request) =>
      request.functionDeclaration.includes("\"type\":\"fail\"")
        ? Effect.fail(Kit.gone({ _tag: "Realm", id: realm }, reason))
        : Effect.succeed({ _tag: "Value", value: { type: "undefined" } })
  ).pipe(
    Effect.provideService(
      Logger.CurrentLoggers,
      new Set([Logger.make((entry) => {
        if (entry.logLevel === "Error") errors.push([entry.message].flat()[0])
      })])
    )
  )
})

it.effect("closes a connection whose handler finds its own access to the open page released", () => {
  const realm = Target.RealmId.make("R-handler-released-page")
  const errors: Array<unknown> = []
  return harness(
    (getBridge, emit) =>
      Effect.gen(function*() {
        const { bridge, events } = yield* openPageSocket(getBridge, emit, realm, (id) =>
          Effect.fail(
            new Target.TargetGone({
              target: { _tag: "Page", id },
              reason: new Target.AccessReleased({}),
              diagnostics: Operation.diagnosticsNow()
            })
          ))
        assert.isTrue(bridge.receive(
          realm,
          Effect.succeed(JSON.stringify({
            token: bridge.token,
            type: "message",
            id: "1",
            direction: "page",
            sequence: 1,
            bytes: 4,
            message: { _tag: "Text", data: "ping" }
          })),
          { _tag: "Worker", realm },
          { isAlive: () => true }
        ))
        yield* events.pipe(Stream.runDrain)
        assert.deepStrictEqual(errors, ["WebSocket routing handler failed; closing the connection"])
      }),
    () => Effect.succeed({ _tag: "Value" as const, value: { type: "undefined" as const } })
  ).pipe(
    Effect.provideService(
      Logger.CurrentLoggers,
      new Set([Logger.make((entry) => {
        if (entry.logLevel === "Error") errors.push([entry.message].flat()[0])
      })])
    )
  )
})

it.effect("keeps the page's close reason when a message handler loses another context", () =>
  harness(
    (getBridge, emit) =>
      Effect.gen(function*() {
        const realm = Target.RealmId.make("R-handler-context")
        const otherScope = yield* Scope.fork(yield* Effect.scope)
        const other = yield* Browser.newContext().pipe(Scope.provide(otherScope))
        const started = yield* Deferred.make<void>()
        const { bridge, events, page } = yield* openPageSocket(
          getBridge,
          emit,
          realm,
          () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(other.pages.waitFor((pages) => pages.length > 0)),
              Effect.asVoid
            )
        )
        assert.isTrue(bridge.receive(
          realm,
          Effect.succeed(JSON.stringify({
            token: bridge.token,
            type: "message",
            id: "1",
            direction: "page",
            sequence: 1,
            bytes: 4,
            message: { _tag: "Text", data: "ping" }
          })),
          { _tag: "Frame", page: page.id, frame: page.id },
          {
            isAlive: () => true
          }
        ))
        yield* Deferred.await(started)
        yield* page.close({ reason: "finished routing" })
        const reason = yield* page.closed
        // The bridge has yet to announce the realm's end when the handler's wait fails.
        yield* Scope.close(otherScope, Exit.void)
        const end = yield* events.pipe(Stream.runDrain, Effect.flip)
        assert(Target.isTargetGone(end))
        assert.deepStrictEqual(end.reason, reason)
      }),
    () => Effect.succeed({ _tag: "Value", value: { type: "undefined" } })
  ))

it.effect("keeps the closed browser's reason when a message handler fails about the browser", () =>
  harness(
    (getBridge, emit) =>
      Effect.gen(function*() {
        const realm = Target.RealmId.make("R-handler-browser")
        const browser = yield* Browser.Browser
        const started = yield* Deferred.make<void>()
        const closed = yield* Deferred.make<void>()
        const { bridge, events, page } = yield* openPageSocket(
          getBridge,
          emit,
          realm,
          () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(closed)),
              Effect.andThen(Effect.fail(
                new Target.TargetGone({
                  target: { _tag: "Browser" },
                  // Unlike the owner's, so the events show which was kept
                  reason: new Target.ConnectionLost({}),
                  diagnostics: Operation.diagnosticsNow()
                })
              ))
            )
        )
        assert.isTrue(bridge.receive(
          realm,
          Effect.succeed(JSON.stringify({
            token: bridge.token,
            type: "message",
            id: "1",
            direction: "page",
            sequence: 1,
            bytes: 4,
            message: { _tag: "Text", data: "ping" }
          })),
          { _tag: "Frame", page: page.id, frame: page.id },
          { isAlive: () => true }
        ))
        yield* Deferred.await(started)
        yield* browser.close
        const reason = yield* page.closed
        assert.strictEqual(reason._tag, "BrowserClosed")
        yield* Deferred.succeed(closed, undefined)
        const end = yield* events.pipe(Stream.runDrain, Effect.flip)
        assert(Target.isTargetGone(end))
        assert.deepStrictEqual(end.reason, reason)
      }),
    () => Effect.succeed({ _tag: "Value", value: { type: "undefined" } })
  ))

it.effect("goes on to the next document when the browser rejects a route's removal from one", () => {
  const first = Target.RealmId.make("first")
  const second = Target.RealmId.make("second")
  const visited: Array<Target.RealmId> = []
  return harness(
    (getBridge, emit) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const registration = yield* context.routeWebSocket("**", (socket) => socket.fail, { implementation: "script" })
        const page = yield* context.newPage
        const pageState = yield* Handles.page(page).entry.state.get
        if (pageState.status._tag !== "Open") return yield* Effect.die("expected open page")
        for (const realm of [first, second]) {
          yield* emit({
            _tag: "RealmAdded",
            realm,
            origin: "null",
            kind: {
              _tag: "Window",
              navigable: page.id,
              document: pageState.status.document.id,
              world: { _tag: "Main" }
            }
          })
          yield* getBridge().captured(realm, `${realm}-shim` as Adapter.HandleId)
        }
        yield* registration.remove
        assert.deepStrictEqual(visited, [first, second])
      }),
    (realm) =>
      Effect.suspend(() => {
        visited.push(realm)
        return realm === first
          ? Effect.fail(
            new Adapter.AdapterError({
              reason: {
                _tag: "Protocol",
                error: new Protocol.ProtocolError({
                  reason: new Protocol.Rejected({
                    method: "Runtime.callFunctionOn",
                    reason: "Unrecognized",
                    code: -32000,
                    description: "rejected"
                  })
                })
              }
            })
          )
          : Effect.succeed({ _tag: "Value" as const, value: { type: "undefined" as const } })
      })
  )
})

for (const kind of ["observation", "route"] as const) {
  it.effect(`a second remove joins WebSocket ${kind} cleanup if the caller is interrupted as it forks`, () =>
    Effect.gen(function*() {
      const started = yield* Deferred.make<void>()
      const resume = yield* Deferred.make<void>()
      let visits = 0
      let restored = false
      yield* harness(
        (getBridge) =>
          Effect.gen(function*() {
            const context = yield* Browser.newContext()
            const registration = kind === "observation"
              ? yield* context.observeWebSockets({ implementation: "script" })
              : yield* context.routeWebSocket("**", (socket) => socket.open({}), { implementation: "script" })
            yield* getBridge().captured(Target.RealmId.make("page"), "shim" as Adapter.HandleId)
            // Give the caller an operation budget that expires just as it schedules cleanup.
            const base = yield* Scheduler.Scheduler
            let scheduled = false
            let yielded = false
            const scheduler: Scheduler.Scheduler = {
              executionMode: base.executionMode,
              shouldYield: () => {
                if (!scheduled || yielded) return false
                yielded = true
                return true
              },
              makeDispatcher: () => {
                const dispatcher = base.makeDispatcher()
                return {
                  scheduleTask(task, priority) {
                    scheduled = true
                    dispatcher.scheduleTask(task, priority)
                  },
                  flush: () => dispatcher.flush()
                }
              }
            }
            const caller = yield* registration.remove.pipe(
              Effect.provideService(Scheduler.Scheduler, scheduler),
              Effect.forkScoped({ startImmediately: true })
            )
            yield* Fiber.interrupt(caller)
            yield* Deferred.await(started)
            const second = yield* registration.remove.pipe(
              Effect.map(() => restored),
              Effect.forkScoped({ startImmediately: true })
            )
            yield* Effect.yieldNow
            yield* Deferred.succeed(resume, undefined)
            assert.isTrue(yield* Fiber.join(second), "the second removal returned before the first command finished")
            assert.strictEqual(visits, 1)
          }),
        () =>
          Effect.gen(function*() {
            visits++
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(resume)
            restored = true
            return { _tag: "Value" as const, value: { type: "undefined" as const } }
          })
      )
    }))
}

it.effect("ends a routed socket whose send finds its realm gone, closing its handler's scope", () => {
  const closed = Deferred.makeUnsafe<void>()
  const opened = Deferred.makeUnsafe<void>()
  const sending = Deferred.makeUnsafe<void>()
  const commit = Deferred.makeUnsafe<void>()
  const realm = Target.RealmId.make("R-left")
  const origin = { _tag: "Worker" as const, realm }
  return harness(
    (getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        yield* context.routeWebSocket(
          "**",
          (socket) =>
            Effect.addFinalizer(() => Deferred.succeed(closed, undefined)).pipe(
              Effect.andThen(socket.open({ fromPage: (_message, page) => page.send({ _tag: "Text", data: "pong" }) })),
              Effect.tap(() => Deferred.succeed(opened, undefined))
            ),
          { implementation: "script" }
        )
        const bridge = getBridge()
        const receive = (payload: object) =>
          bridge.receive(
            realm,
            Effect.succeed(JSON.stringify({ token: bridge.token, id: "1", ...payload })),
            origin,
            { isAlive: () => true }
          )
        receive({ type: "create", url: "ws://example.com/", protocols: [] })
        yield* Deferred.await(opened)
        receive({ type: "message", direction: "page", sequence: 1, bytes: 4, message: { _tag: "Text", data: "ping" } })
        yield* Deferred.await(sending)
        bridge.ended(realm, new Target.DocumentReplaced({}))
        yield* Deferred.succeed(commit, undefined)
        yield* Deferred.await(closed)
      }),
    (_realm, request) =>
      Effect.gen(function*() {
        if (request.functionDeclaration.includes("\"type\":\"send\"")) {
          yield* Deferred.succeed(sending, undefined)
          yield* Deferred.await(commit)
          return yield* Effect.fail(Kit.gone({ _tag: "Realm", id: realm }, new Target.DocumentReplaced({})))
        }
        return { _tag: "Value" as const, value: { type: "undefined" as const } }
      })
  )
})
