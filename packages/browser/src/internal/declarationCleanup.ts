/** What a declaration's release shares across adapters: how long its caller waits for it, and whether it confirmed. */
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as Operation from "./operation.ts"

/** Borrowed-context rollback confirms cleanup before restoring the previous model settings. */
export const Confirm = Context.Reference<boolean>("@usestrider/browser/internal/declarationCleanup/Confirm", {
  defaultValue: () => false
})

/** Each handoff declaration release has a separate confirmation budget. @default 1000 milliseconds */
export const Handoff = Context.Reference<boolean>("@usestrider/browser/internal/declarationCleanup/Handoff", {
  defaultValue: () => false
})

export const Unconfirmed = Context.Reference<() => void>(
  "@usestrider/browser/internal/declarationCleanup/Unconfirmed",
  {
    defaultValue: () => () => {}
  }
)

/** Owns recovery on the connection while bounding only the caller's wait by its operation. */
export const owned = Effect.fnUntraced(function*<A>(effect: Effect.Effect<A>, scope: Scope.Scope) {
  const caller = yield* Operation.current
  const confirm = yield* Confirm
  const unconfirmed = yield* Unconfirmed
  if (scope.state._tag === "Closed") return yield* effect
  const fiber = yield* effect.pipe(Effect.interruptible, Effect.forkIn(scope))
  const joined = Fiber.join(fiber)
  if (confirm || Option.isNone(caller)) return yield* joined
  return yield* caller.value.bound(joined.pipe(Effect.interruptible)).pipe(
    Effect.catchTag("Timeout", () => Effect.sync(unconfirmed))
  )
})

/**
 * A removal that runs `cleanup` once, in `scope`, however many call it, and returns to each once it has run. Where
 * the scope closes before `cleanup` finishes, or before it starts, `release` lets go of what is held instead.
 */
export const once = (
  cleanup: Effect.Effect<void>,
  release: Effect.Effect<void>,
  scope: Scope.Scope
): Effect.Effect<void> => {
  let result: Deferred.Deferred<void> | undefined
  // Uninterruptible from publishing the result until something is bound to complete it
  return Effect.uninterruptibleMask((restore) => {
    if (result !== undefined) return restore(Deferred.await(result))
    const done = result = Deferred.makeUnsafe<void>()
    return cleanup.pipe(
      Effect.forkIn(scope),
      // Completed apart from the callers, so that it is even where all of them are interrupted
      Effect.flatMap((fiber) =>
        Fiber.await(fiber).pipe(
          Effect.flatMap((exit) => Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? release : exit),
          Effect.onExit((exit) => Deferred.done(done, exit)),
          Effect.forkDetach
        )
      ),
      Effect.andThen(restore(Deferred.await(done)))
    )
  })
}
