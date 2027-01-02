import { assert, it } from "@effect/vitest"
import {
  Browser,
  Deadline,
  NetworkConnection,
  Subscription,
  Target,
  type WebSocketObservation
} from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as Adapter from "../src/internal/adapter.ts"
import * as Events from "../src/internal/events.ts"
import * as Handles from "../src/internal/handles.ts"
import type * as Model from "../src/internal/model.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import { harness } from "./utils/WebSocketHostHarness.ts"

it.effect("releases queued observation payloads when removal interrupts the consumer", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const registration = yield* context.observeWebSockets({ implementation: "script" })
      const bridge = getBridge()
      const realm = Target.RealmId.make("observation-realm")
      const started = yield* Deferred.make<void>()
      const released: Array<number> = []
      for (const id of [0, 1, 2]) {
        assert.isTrue(bridge.receive(
          realm,
          id === 0
            ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.succeed(JSON.stringify({ type: "ready", id: "" })),
          { _tag: "Worker", realm },
          {
            isAlive: () => true,
            release: Effect.sync(() => {
              released.push(id)
            })
          }
        ))
      }
      yield* Deferred.await(started)
      yield* registration.remove
      assert.deepStrictEqual(released.sort(), [0, 1, 2])
    })
  ))

it.effect("makes refused socket creation observable to connection subscribers", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      yield* context.observeWebSockets({ implementation: "script" })
      const entry = Handles.target(context).behind.entry as Model.ContextEntry
      const connections = yield* Events.collect(entry.events.connection, () => true)
      const bridge = getBridge()
      const realm = Target.RealmId.make("observation-realm")
      const started = yield* Deferred.make<void>()
      const unblock = yield* Deferred.make<void>()
      const drained = yield* Deferred.make<void>()
      const ready = JSON.stringify({ type: "ready", id: "" })
      assert.isTrue(
        bridge.receive(
          realm,
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(unblock)), Effect.as(ready)),
          { _tag: "Worker", realm },
          { isAlive: () => true }
        )
      )
      yield* Deferred.await(started)
      for (let index = 1; index < 4096; index++) {
        assert.isTrue(bridge.receive(realm, Effect.succeed(ready), { _tag: "Worker", realm }, { isAlive: () => true }))
      }
      assert.isFalse(
        bridge.receive(
          realm,
          Effect.succeed(JSON.stringify({ type: "socketCreated", id: "lost", url: "ws://example.com/" })),
          { _tag: "Worker", realm },
          { isAlive: () => true }
        )
      )
      yield* Deferred.succeed(unblock, undefined)
      // Wait until the bounded backlog has drained, then append a FIFO sentinel after the failure.
      yield* Effect.yieldNow
      while (
        !bridge.receive(
          realm,
          Effect.succeed(ready),
          { _tag: "Worker", realm },
          { isAlive: () => true, release: Deferred.succeed(drained, undefined).pipe(Effect.asVoid) }
        )
      ) yield* Effect.yieldNow
      yield* Deferred.await(drained)
      assert.isTrue(Exit.isFailure(yield* Effect.exit(connections)))
    })
  ))

it.effect("does not silently accept a new subscription after lifecycle observation is lost", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      yield* context.observeWebSockets({ implementation: "script" })
      const entry = Handles.target(context).behind.entry as Model.ContextEntry
      const bridge = getBridge()
      const realm = Target.RealmId.make("observation-realm")
      const drained = yield* Deferred.make<void>()
      assert.isTrue(bridge.receive(
        realm,
        Effect.succeed(JSON.stringify({ type: "observerOverflow", id: "observed-1025" })),
        { _tag: "Worker", realm },
        { isAlive: () => true, release: Deferred.succeed(drained, undefined).pipe(Effect.asVoid) }
      ))
      yield* Deferred.await(drained)
      // The script permanently stops this observer's reports after its lifecycle credit runs out.
      const later = yield* Events.collect(
        entry.events.connection,
        (connection) => connection.value.observedBy === "script"
      )
      assert.isTrue(Exit.isFailure(yield* Effect.exit(later)))
    })
  ))

it.effect("keeps browser-only subscribers alive when a script lifecycle report is lost", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      yield* context.observeWebSockets({ implementation: "script" })
      const entry = Handles.target(context).behind.entry as Model.ContextEntry
      const browser = yield* Events.collect(
        entry.events.connection,
        (connection) => connection.value.observedBy === "browser"
      )
      const drained = yield* Deferred.make<void>()
      const realm = Target.RealmId.make("observation-realm")
      assert.isTrue(
        getBridge().receive(
          realm,
          Effect.succeed(JSON.stringify({ type: "observerOverflow", id: "observed-1025" })),
          { _tag: "Worker", realm },
          { isAlive: () => true, release: Deferred.succeed(drained, undefined).pipe(Effect.asVoid) }
        )
      )
      yield* Deferred.await(drained)
      assert.isTrue(Exit.isSuccess(yield* Effect.exit(browser)))
    })
  ))

it.effect("keeps lifecycle loss visible to later subscribers when the host refuses its report", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      yield* context.observeWebSockets({ implementation: "script" })
      const entry = Handles.target(context).behind.entry as Model.ContextEntry
      const connections = yield* Events.collect(entry.events.connection, () => true)
      const bridge = getBridge()
      const realm = Target.RealmId.make("observation-realm")
      const started = yield* Deferred.make<void>()
      const unblock = yield* Deferred.make<void>()
      const drained = yield* Deferred.make<void>()
      const ready = JSON.stringify({ type: "ready", id: "" })
      assert.isTrue(
        bridge.receive(
          realm,
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(unblock)), Effect.as(ready)),
          { _tag: "Worker", realm },
          { isAlive: () => true }
        )
      )
      yield* Deferred.await(started)
      for (let index = 1; index < 4096; index++) {
        assert.isTrue(bridge.receive(realm, Effect.succeed(ready), { _tag: "Worker", realm }, { isAlive: () => true }))
      }
      assert.isFalse(
        bridge.receive(
          realm,
          Effect.succeed(JSON.stringify({ type: "observerOverflow", id: "observed-1025" })),
          { _tag: "Worker", realm },
          { isAlive: () => true }
        )
      )
      yield* Deferred.succeed(unblock, undefined)
      // Wait until the bounded backlog has drained, then append a FIFO sentinel after the failure.
      yield* Effect.yieldNow
      while (
        !bridge.receive(
          realm,
          Effect.succeed(ready),
          { _tag: "Worker", realm },
          { isAlive: () => true, release: Deferred.succeed(drained, undefined).pipe(Effect.asVoid) }
        )
      ) yield* Effect.yieldNow
      yield* Deferred.await(drained)
      assert.isTrue(Exit.isFailure(yield* Effect.exit(connections)))
      // This is the script's only notice that it has stopped this observer permanently.
      // Refusing that notice must not let a later subscription silently wait for reports.
      const later = yield* Events.collect(
        entry.events.connection,
        (connection) => connection.value.observedBy === "script"
      )
      const result = yield* Effect.exit(later)
      assert.isTrue(Exit.isFailure(result))
      assert.strictEqual(Option.getOrThrow(Exit.findErrorOption(result))._tag, "EventOverflow")
    })
  ))

it.effect("keeps lifecycle loss visible to later subscribers when a report fails to read", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      yield* context.observeWebSockets({ implementation: "script" })
      const entry = Handles.target(context).behind.entry as Model.ContextEntry
      const realm = Target.RealmId.make("observation-realm")
      const drained = yield* Deferred.make<void>()
      assert.isTrue(
        getBridge().receive(
          realm,
          Effect.fail(
            new Adapter.AdapterError({
              reason: { _tag: "Unsupported", capability: "report", hint: "the report could not be read" }
            })
          ),
          { _tag: "Worker", realm },
          { isAlive: () => true, release: Deferred.succeed(drained, undefined).pipe(Effect.asVoid) }
        )
      )
      yield* Deferred.await(drained)
      const later = yield* Events.collect(
        entry.events.connection,
        (connection) => connection.value.observedBy === "script"
      )
      const result = yield* Effect.exit(later)
      assert.isTrue(Exit.isFailure(result))
      assert.strictEqual(Option.getOrThrow(Exit.findErrorOption(result))._tag, "EventOverflow")
    })
  ))

it.effect("fails a connection wait, waiting or made later, when its script stops reporting", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      yield* context.observeWebSockets({ implementation: "script" })
      const live = yield* NetworkConnection.next(context).pipe(Deadline.within("5 seconds"))
      const realm = Target.RealmId.make("observation-realm")
      assert.isTrue(
        getBridge().receive(
          realm,
          Effect.succeed(JSON.stringify({ type: "observerOverflow", id: "observed-1025" })),
          { _tag: "Worker", realm },
          { isAlive: () => true }
        )
      )
      const lost = (error: unknown) => {
        assert(Subscription.isEventOverflow(error), `expected EventOverflow, got ${String(error)}`)
        assert.strictEqual(error.lostBy, "source")
      }
      lost(yield* Effect.flip(live))
      const later = yield* NetworkConnection.next(context).pipe(Deadline.within("5 seconds"))
      lost(yield* Effect.flip(later))
    })
  ))

it.effect("a second observation removal waits for the first to restore the constructor", () =>
  Effect.gen(function*() {
    const started = yield* Deferred.make<void>()
    const resume = yield* Deferred.make<void>()
    let restored = false
    yield* harness(
      (bridge) =>
        Effect.gen(function*() {
          const context = yield* Browser.newContext()
          const registration = yield* context.observeWebSockets({ implementation: "script" })
          yield* bridge().captured(Target.RealmId.make("document"), "shim" as Adapter.HandleId)
          const first = yield* registration.remove.pipe(Effect.forkScoped)
          yield* Deferred.await(started)
          const second = yield* registration.remove.pipe(
            Effect.map(() => restored),
            Effect.forkScoped({ startImmediately: true })
          )
          yield* Deferred.succeed(resume, undefined)
          yield* Fiber.join(first)
          assert.isTrue(yield* Fiber.join(second))
        }),
      () =>
        Effect.gen(function*() {
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(resume)
          restored = true
          return { _tag: "Value" as const, value: { type: "undefined" as const } }
        })
    )
  }))

it.effect("interrupting the caller still removes the observation from a document opened during removal", () =>
  Effect.gen(function*() {
    const started = yield* Deferred.make<void>()
    const resume = yield* Deferred.make<void>()
    const page = Target.RealmId.make("page")
    const frame = Target.RealmId.make("iframe")
    const restored: Array<Target.RealmId> = []
    yield* harness(
      (bridge) =>
        Effect.gen(function*() {
          const context = yield* Browser.newContext()
          const registration = yield* context.observeWebSockets({ implementation: "script" })
          yield* bridge().captured(page, "page-shim" as Adapter.HandleId)
          const removing = yield* registration.remove.pipe(Effect.forkScoped)
          yield* Deferred.await(started)
          yield* bridge().captured(frame, "iframe-shim" as Adapter.HandleId)
          const interrupted = yield* Fiber.interrupt(removing).pipe(Effect.forkScoped({ startImmediately: true }))
          yield* Deferred.succeed(resume, undefined)
          yield* Fiber.join(interrupted)
          yield* registration.remove
          assert.include(restored, frame)
        }),
      (realm) =>
        Effect.gen(function*() {
          if (realm === page) {
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(resume)
          }
          restored.push(realm)
          return { _tag: "Value" as const, value: { type: "undefined" as const } }
        })
    )
  }))

it.effect("goes on to the next document when the browser rejects an observation's removal from one", () => {
  const first = Target.RealmId.make("first")
  const second = Target.RealmId.make("second")
  const visited: Array<Target.RealmId> = []
  return harness(
    (getBridge, emit) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const registration = yield* context.observeWebSockets({ implementation: "script" })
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

for (const when of ["before", "during"] as const) {
  it.effect(`releases observation resources once when the browser shuts down ${when} removal`, () =>
    Effect.gen(function*() {
      const outer = yield* Effect.scope
      const retained = yield* Deferred.make<WebSocketObservation.Registration>()
      const started = yield* Deferred.make<void>()
      const walking = yield* Deferred.make<void>()
      const removed = yield* Deferred.make<void>()
      const released: Array<string> = []
      const record = (name: string) =>
        Effect.sync(() => {
          released.push(name)
        })
      yield* harness(
        (getBridge) =>
          Effect.gen(function*() {
            const context = yield* Browser.newContext()
            const registration = yield* context.observeWebSockets({ implementation: "script" })
            yield* Deferred.succeed(retained, registration)
            const bridge = getBridge()
            yield* Scope.addFinalizer(bridge.scope, record("bridge"))
            for (const id of ["first", "second"]) {
              const realm = Target.RealmId.make(id)
              yield* bridge.captured(realm, `handle-${id}` as Adapter.HandleId)
              assert.isTrue(bridge.receive(
                realm,
                Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
                { _tag: "Worker", realm },
                { isAlive: () => true, release: record(`payload-${id}`) }
              ))
            }
            // One payload is in use, the other still queued when the browser layer closes.
            yield* Deferred.await(started)
            if (when === "during") {
              yield* registration.remove.pipe(Deferred.into(removed), Effect.forkIn(outer))
              yield* Deferred.await(walking)
            }
          }),
        () => Deferred.succeed(walking, undefined).pipe(Effect.andThen(Effect.never)),
        {
          capture: false,
          onUnregister: record("registration"),
          releaseHandles: (handles) =>
            Effect.sync(() => {
              released.push(...handles)
            })
        }
      )
      if (when === "during") yield* Deferred.await(removed)
      else assert.deepStrictEqual(released, [])
      const registration = yield* Deferred.await(retained)
      yield* registration.remove
      yield* registration.remove
      assert.strictEqual(yield* Deferred.isDone(walking), when === "during")
      assert.deepStrictEqual(released.sort(), [
        "bridge",
        "handle-first",
        "handle-second",
        "payload-first",
        "payload-second",
        "registration"
      ])
    }))
}
