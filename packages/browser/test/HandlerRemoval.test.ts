/** Removing a WebSocket route or a binding from, and around, the handlers it runs. */
import { assert, it } from "@effect/vitest"
import { Browser, Target } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import type * as Adapter from "../src/internal/adapter.ts"
import { harness } from "./utils/WebSocketHostHarness.ts"

const realm = Target.RealmId.make("realm")

/** What the page's side sends through a route's bridge. */
const fromRoute = (bridge: Adapter.HostBridge, envelope: Record<string, unknown>) =>
  assert.isTrue(bridge.receive(
    realm,
    Effect.succeed(JSON.stringify({ token: bridge.token, id: "1", ...envelope })),
    { _tag: "Worker", realm },
    { isAlive: () => true }
  ))

const connect = (bridge: Adapter.HostBridge) =>
  fromRoute(bridge, { type: "create", url: "ws://example.com/", protocols: [] })

const call = (bridge: Adapter.HostBridge) => {
  const page = Target.NavigableId.make("page")
  assert.isTrue(bridge.receive(
    realm,
    Effect.succeed(JSON.stringify(["document", 1, { type: "array", value: [] }])),
    { _tag: "Frame", page, frame: page },
    { isAlive: () => true }
  ))
}

/** A page that runs what the route's host side asks of it. */
const answers = () => Effect.succeed({ _tag: "Value" as const, value: { type: "undefined" as const } })

const schemas = { arguments: Schema.Tuple([]), result: Schema.Int }

/** A finalizer that records when it starts, and ends once `release` is completed. */
const held = Effect.gen(function*() {
  const started = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  let ended = false
  return {
    started,
    release,
    ended: () => ended,
    finalizer: Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
      Effect.andThen(Effect.sync(() => void (ended = true)))
    )
  }
})

/** Lets every fiber that can run do so. */
const settle = Effect.gen(function*() {
  for (let i = 0; i < 100; i++) yield* Effect.yieldNow
})

it.effect("returns to a caller outside a route's handlers only once their finalizers have ended", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const running = yield* Deferred.make<void>()
      const finalizer = yield* held
      const route = yield* context.routeWebSocket("**", (socket) =>
        socket.open({}).pipe(
          Effect.tap(() => Deferred.succeed(running, undefined)),
          Effect.tap(() => Effect.never),
          Effect.ensuring(finalizer.finalizer)
        ), { implementation: "script" })
      connect(getBridge())
      yield* Deferred.await(running)
      const removal = yield* Effect.forkChild(route.remove)
      yield* Deferred.await(finalizer.started)
      yield* settle
      assert.isUndefined(removal.pollUnsafe())
      yield* Deferred.succeed(finalizer.release, undefined)
      yield* Fiber.join(removal)
      assert.isTrue(finalizer.ended())
    }), answers))

it.effect("closes a route's scope from outside only once its handlers' finalizers have ended", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const running = yield* Deferred.make<void>()
      const finalizer = yield* held
      const scope = yield* Scope.make()
      yield* context.routeWebSocket("**", (socket) =>
        socket.open({}).pipe(
          Effect.tap(() => Deferred.succeed(running, undefined)),
          Effect.tap(() => Effect.never),
          Effect.ensuring(finalizer.finalizer)
        ), { implementation: "script" }).pipe(Scope.provide(scope))
      connect(getBridge())
      yield* Deferred.await(running)
      const removal = yield* Effect.forkChild(Scope.close(scope, Exit.void))
      yield* Deferred.await(finalizer.started)
      yield* settle
      assert.isUndefined(removal.pollUnsafe())
      yield* Deferred.succeed(finalizer.release, undefined)
      yield* Fiber.join(removal)
      assert.isTrue(finalizer.ended())
    }), answers))

it.effect("returns to a caller outside a binding's handlers only once their finalizers have ended", () =>
  harness(
    (getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const running = yield* Deferred.make<void>()
        const finalizer = yield* held
        const binding = yield* context.exposeBinding("answer", schemas, () =>
          Deferred.succeed(running, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(finalizer.finalizer)
          ))
        call(getBridge())
        yield* Deferred.await(running)
        const removal = yield* Effect.forkChild(binding.remove)
        yield* Deferred.await(finalizer.started)
        yield* settle
        assert.isUndefined(removal.pollUnsafe())
        yield* Deferred.succeed(finalizer.release, undefined)
        yield* Fiber.join(removal)
        assert.isTrue(finalizer.ended())
      }),
    undefined,
    { capture: false }
  ))

it.effect("finishes two route removals each called by the other route's handler", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const removals = [yield* Deferred.make<Effect.Effect<void>>(), yield* Deferred.make<Effect.Effect<void>>()]
      const running = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
      const done = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
      const go = yield* Deferred.make<void>()
      const register = (own: number) =>
        context.routeWebSocket("**", (socket) =>
          socket.open({}).pipe(
            Effect.tap(() => Deferred.succeed(running[own]!, undefined)),
            Effect.tap(() => Effect.never),
            Effect.ensuring(
              Deferred.await(go).pipe(
                Effect.andThen(Effect.flatten(Deferred.await(removals[1 - own]!))),
                Effect.andThen(Deferred.succeed(done[own]!, undefined))
              )
            )
          ), { implementation: "script" })
      const first = yield* register(0)
      const firstBridge = getBridge()
      const second = yield* register(1)
      const secondBridge = getBridge()
      yield* Deferred.succeed(removals[0]!, first.remove)
      yield* Deferred.succeed(removals[1]!, second.remove)
      connect(firstBridge)
      yield* Deferred.await(running[0]!)
      fromRoute(secondBridge, { type: "create", id: "2", url: "ws://example.com/", protocols: [] })
      yield* Deferred.await(running[1]!)
      // Both handlers are in their finalizers before either removes the other's route
      const outside = yield* Effect.forkChild(Effect.all([first.remove, second.remove], { concurrency: 2 }))
      yield* settle
      yield* Deferred.succeed(go, undefined)
      yield* Deferred.await(done[0]!)
      yield* Deferred.await(done[1]!)
      yield* Fiber.join(outside)
    }), answers))

it.effect("finishes a route handler's finalizer closing the scope its route was made in", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const scope = yield* Scope.make()
      const running = yield* Deferred.make<void>()
      const done = yield* Deferred.make<void>()
      const route = yield* context.routeWebSocket("**", (socket) =>
        socket.open({}).pipe(
          Effect.tap(() => Deferred.succeed(running, undefined)),
          Effect.tap(() => Effect.never),
          Effect.ensuring(Scope.close(scope, Exit.void).pipe(Effect.andThen(Deferred.succeed(done, undefined))))
        ), { implementation: "script" }).pipe(Scope.provide(scope))
      connect(getBridge())
      yield* Deferred.await(running)
      yield* route.remove
      yield* Deferred.await(done)
    }), answers))

it.effect("finishes a binding handler closing the scope its binding was made in", () =>
  harness(
    (getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const scope = yield* Scope.make()
        const done = yield* Deferred.make<void>()
        const binding = yield* context.exposeBinding("answer", schemas, () =>
          Effect.succeed(42).pipe(
            Effect.ensuring(Scope.close(scope, Exit.void).pipe(Effect.andThen(Deferred.succeed(done, undefined))))
          )).pipe(Scope.provide(scope))
        call(getBridge())
        yield* Deferred.await(done)
        yield* binding.remove
      }),
    undefined,
    { capture: false }
  ))

it.effect("finishes a route handler waiting in its finalizer for a removal as the browser closes", () =>
  Effect.gen(function*() {
    const done = yield* Deferred.make<void>()
    const asked = yield* Deferred.make<void>()
    let answering = true
    yield* harness(
      (getBridge) =>
        Effect.gen(function*() {
          const context = yield* Browser.newContext()
          const registration = yield* Deferred.make<Effect.Effect<void>>()
          const route = yield* context.routeWebSocket("**", (socket) =>
            socket.open({}).pipe(
              Effect.ensuring(
                Effect.flatten(Deferred.await(registration)).pipe(Effect.andThen(Deferred.succeed(done, undefined)))
              )
            ), { implementation: "script" })
          yield* Deferred.succeed(registration, route.remove)
          answering = false
          connect(getBridge())
          // The removal is taking the script out of the realm, which doesn't answer
          yield* Deferred.await(asked)
        }),
      () =>
        answering || Deferred.isDoneUnsafe(asked)
          ? Effect.succeed({ _tag: "Value" as const, value: { type: "undefined" as const } })
          : Effect.void.pipe(Effect.andThen(Deferred.succeed(asked, undefined)), Effect.andThen(Effect.never))
    ).pipe(Effect.scoped)
    yield* Deferred.await(done)
  }))

it.effect("ends a route handler that removes its route, and runs its finalizers", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const registration = yield* Deferred.make<Effect.Effect<void>>()
      const done = yield* Deferred.make<void>()
      let returned = false
      const route = yield* context.routeWebSocket("**", (socket) =>
        socket.open({}).pipe(
          Effect.tap(() => Effect.flatten(Deferred.await(registration))),
          Effect.tap(() => Effect.sync(() => void (returned = true))),
          Effect.ensuring(Deferred.succeed(done, undefined))
        ), { implementation: "script" })
      yield* Deferred.succeed(registration, route.remove)
      connect(getBridge())
      yield* Deferred.await(done)
      yield* route.remove
      assert.isFalse(returned)
    }), answers))

it.effect("ends a binding handler that removes its binding, and runs its finalizers", () =>
  harness(
    (getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const registration = yield* Deferred.make<Effect.Effect<void>>()
        const done = yield* Deferred.make<void>()
        let returned = false
        const binding = yield* context.exposeBinding("answer", schemas, () =>
          Effect.flatten(Deferred.await(registration)).pipe(
            Effect.andThen(Effect.sync(() => {
              returned = true
              return 42
            })),
            Effect.ensuring(Deferred.succeed(done, undefined))
          ))
        yield* Deferred.succeed(registration, binding.remove)
        call(getBridge())
        yield* Deferred.await(done)
        yield* binding.remove
        assert.isFalse(returned)
      }),
    undefined,
    { capture: false }
  ))

it.effect("finishes route removal called by a fromPage handler's finalizer", () =>
  harness((getBridge) =>
    Effect.gen(function*() {
      const context = yield* Browser.newContext()
      const registration = yield* Deferred.make<Effect.Effect<void>>()
      const opened = yield* Deferred.make<void>()
      const done = yield* Deferred.make<void>()
      const route = yield* context.routeWebSocket("**", (socket) =>
        socket.open({
          fromPage: () =>
            Effect.void.pipe(
              Effect.ensuring(
                Effect.flatten(Deferred.await(registration)).pipe(Effect.andThen(Deferred.succeed(done, undefined)))
              )
            )
        }).pipe(Effect.tap(() => Deferred.succeed(opened, undefined))), { implementation: "script" })
      yield* Deferred.succeed(registration, route.remove)
      const bridge = getBridge()
      connect(bridge)
      yield* Deferred.await(opened)
      fromRoute(bridge, {
        type: "message",
        direction: "page",
        sequence: 1,
        bytes: 4,
        message: { _tag: "Text", data: "ping" }
      })
      yield* Deferred.await(done)
      yield* route.remove
    }), answers))
