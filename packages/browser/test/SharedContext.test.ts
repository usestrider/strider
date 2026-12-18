/** Shared-context isolation across interrupted cases and bounded storage reads. */
import { assert, describe, it, type Vitest } from "@effect/vitest"
import { Browser, type Target, type UserContext } from "@usestrider/browser"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import { TestClock } from "effect/testing"
import type { TestContext } from "vitest"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BoundedAdapter from "../src/internal/boundedAdapter.ts"
import * as Handles from "../src/internal/handles.ts"
import * as Operation from "../src/internal/operation.ts"
import * as SharedContext from "./integration/slice/sharedContext.ts"

const guarded = <A, E>(
  name: string,
  self: (context: TestContext) => Effect.Effect<A, E, SharedContext.Shared | Scope.Scope>
) => {
  let run!: Effect.Effect<A, E, SharedContext.Shared | Scope.Scope>
  SharedContext.guard({
    effect: ((
      _name: string,
      fn: (context: TestContext) => Effect.Effect<A, E, SharedContext.Shared | Scope.Scope>
    ) => {
      run = fn({} as TestContext)
    }) as unknown as Vitest.Tester<SharedContext.Shared | Scope.Scope>
  }).effect(name, self)
  return run
}

const modelOf = (context: UserContext.UserContext) => {
  const target = Handles.target(context)
  if (target._tag !== "UserContext") throw new Error("Expected a UserContext handle")
  return target.behind.runtime.model
}

describe("SharedContext", () => {
  it.effect(
    "replaces the shared context and clears notes and committed origins when a case is interrupted during finalization",
    () =>
      Effect.gen(function*() {
        const shared = yield* SharedContext.Shared
        const firstContext = yield* shared.current
        const { adapter } = modelOf(firstContext)
        const originalRealm = adapter.realm
        const originalNavigate = adapter.navigate

        const exportStarted = yield* Deferred.make<void>()
        const inFinalizer = yield* Deferred.make<void>()
        const releaseFinalizer = yield* Deferred.make<void>()
        let interceptCase1 = true
        const case2Navigations: Array<string> = []

        const bounded = BoundedAdapter.make({
          ...adapter,
          realm: (document: Target.DocumentId, world: Adapter.World) =>
            Effect.flatMap(Operation.current, (current) => {
              if (!interceptCase1 || Option.isNone(current)) return originalRealm(document, world)
              if (current.value.name === "UserContext.exportStorageState") {
                return Deferred.succeed(exportStarted, undefined).pipe(Effect.andThen(Effect.never))
              }
              if (current.value.name === "Test.sharedContextStorage") {
                return Deferred.succeed(inFinalizer, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseFinalizer)),
                  Effect.andThen(originalRealm(document, world))
                )
              }
              return originalRealm(document, world)
            })
        } as unknown as Adapter.AdapterConnection)
        ;(adapter as { realm: typeof bounded.realm }).realm = bounded.realm
        ;(adapter as { navigate: typeof originalNavigate }).navigate = (navigable, url, options) => {
          if (!interceptCase1) case2Navigations.push(url)
          return originalNavigate(navigable, url, options)
        }

        const first = yield* Effect.forkChild(
          guarded("interrupted during finalization", () =>
            Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto("https://example.test/")
            }))
        )

        yield* Deferred.await(exportStarted)
        // Let readStorage's 5-second UserContext.exportStorageState budget expire so it records its note
        yield* TestClock.adjust("5 seconds")
        // Wait until readStorage has recorded the note and newPage's finalizer has entered shared.read(page)
        yield* Deferred.await(inFinalizer)

        const interrupting = yield* Effect.forkChild(Fiber.interrupt(first), { startImmediately: true })
        yield* Deferred.succeed(releaseFinalizer, undefined)
        yield* Fiber.join(interrupting)
        const firstExit = yield* Fiber.await(first)
        assert.isTrue(Exit.isFailure(firstExit) && Cause.hasInterrupts(firstExit.cause))

        interceptCase1 = false

        let secondContext: UserContext.UserContext | undefined
        yield* guarded("next passing case", () =>
          Effect.gen(function*() {
            secondContext = yield* SharedContext.current
            yield* SharedContext.newPage
          }))

        assert.notStrictEqual(secondContext, firstContext)
        assert.deepStrictEqual(case2Navigations, [])
      }).pipe(Effect.scoped, Effect.provide(SharedContext.layer(Browser.layerTest(""))))
  )

  it.effect("enforces the 5-second deadline on shared.read(page) when evaluate stalls", () =>
    Effect.gen(function*() {
      const shared = yield* SharedContext.Shared
      const context = yield* shared.current
      const page = yield* context.newPage
      yield* page.goto("https://example.test/")

      const { adapter } = modelOf(context)
      const entered = yield* Deferred.make<void>()
      const bounded = BoundedAdapter.make({
        ...adapter,
        realm: () => Effect.succeed("realm-1" as Target.RealmId),
        evaluate: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
      } as unknown as Adapter.AdapterConnection)
      ;(adapter as { realm: typeof bounded.realm; evaluate: typeof bounded.evaluate }).realm = bounded.realm
      ;(adapter as { realm: typeof bounded.realm; evaluate: typeof bounded.evaluate }).evaluate = bounded.evaluate

      const reading = yield* Effect.forkChild(shared.read(page))
      yield* Deferred.await(entered)
      yield* TestClock.adjust("5 seconds")
      yield* Effect.yieldNow

      const atFiveSeconds = reading.pollUnsafe()
      if (atFiveSeconds === undefined) yield* Fiber.interrupt(reading)
      assert.isDefined(atFiveSeconds, "shared.read(page) stayed pending past its 5-second deadline")
      assert.isTrue(Exit.isSuccess(atFiveSeconds))
    }).pipe(Effect.scoped, Effect.provide(SharedContext.layer(Browser.layerTest("")))))
})
