/** What a declaration's release shares across adapters: how long its caller waits for it, and whether it confirmed. */
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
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
