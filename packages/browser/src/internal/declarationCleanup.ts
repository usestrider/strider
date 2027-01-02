/** What a declaration's release shares across adapters: how long its caller waits for it, and whether it confirmed. */
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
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

/** The registrations whose handlers this fiber runs in, inherited by the fibers it forks. */
const Running = Context.Reference<ReadonlySet<symbol>>(
  "@usestrider/browser/internal/declarationCleanup/Running",
  { defaultValue: () => new Set<symbol>() }
)

/**
 * The removal of a registration that runs handlers. It runs once, in `scope`, however many ask for it, and passes
 * two points: the registration is gone, and its handlers have ended.
 *
 * `cleanup` takes the registration away, and `release` lets go of it instead where `scope` closes before `cleanup`
 * finishes, or before it starts. Neither may wait for a handler. The handlers are then interrupted, all at once, and
 * the registration is gone. Once they have ended, `end` releases what they were using.
 *
 * A handler can't wait for a removal that waits for it, as where its finalizer asks for one. So `remove`, called in
 * any registration's handler, returns once this one is gone, as does the finalizer of the scope the registration was
 * made in, where one of its own handlers closes it. Elsewhere both return once `end` has run.
 */
export const registration = (
  cleanup: Effect.Effect<void>,
  release: Effect.Effect<void>,
  end: Effect.Effect<void>,
  scope: Scope.Scope
) => {
  const id = Symbol()
  // Parallel, so that closing it interrupts every handler at once, one that doesn't end holding up no other
  const handlers = Scope.makeUnsafe("parallel")
  const handler = Effect.updateService(Running, (running: ReadonlySet<symbol>) => new Set([...running, id]))
  let results: { readonly gone: Deferred.Deferred<void>; readonly ended: Deferred.Deferred<void> } | undefined
  const run = (returnsOnceGone: (running: ReadonlySet<symbol>) => boolean): Effect.Effect<void> =>
    // Uninterruptible from publishing the results until something is bound to complete them
    Effect.uninterruptibleMask((restore) =>
      Effect.flatMap(Running, (running) => {
        const started = results !== undefined
        const { ended, gone } = results ??= { gone: Deferred.makeUnsafe<void>(), ended: Deferred.makeUnsafe<void>() }
        const wait = restore(Deferred.await(returnsOnceGone(running) ? gone : ended))
        if (started) return wait
        return cleanup.pipe(
          Effect.forkIn(scope),
          // Completed apart from the callers, so that it is even where all of them are interrupted
          Effect.flatMap((fiber) =>
            Fiber.await(fiber).pipe(
              Effect.flatMap((exit) => Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? release : exit),
              Effect.exit,
              Effect.flatMap((exit) =>
                // Started at once, so that every handler is interrupted before anyone hears it is gone
                Scope.close(handlers, Exit.void).pipe(
                  Effect.forkDetach({ startImmediately: true }),
                  Effect.tap(() => Deferred.done(gone, exit)),
                  Effect.flatMap(Fiber.join),
                  // Marked, as it may close a scope that handlers added finalizers to
                  Effect.andThen(handler(end)),
                  Effect.andThen(exit),
                  Effect.onExit((exit) => Deferred.done(ended, exit))
                )
              ),
              Effect.forkDetach
            )
          ),
          Effect.andThen(wait)
        )
      })
    )
  const finalizer = run((running) => running.has(id))
  return {
    /** Where each handler's fiber is forked, or added: the removal interrupts them. */
    handlers,
    /** Marks what a handler runs as this registration's. Apply it inside the services the handler is given. */
    handler,
    remove: run((running) => running.size > 0),
    /**
     * Removes the registration as the scope this runs in closes, returning as `finalizer` does above. The removal runs
     * with the services here, as under `Effect.addFinalizer`, but for the handlers the closing fiber runs in.
     */
    addFinalizer: Effect.contextWith((services: Context.Context<never>) =>
      Effect.flatMap(Effect.scope, (closing) =>
        Scope.addFinalizer(
          closing,
          Effect.flatMap(
            Running,
            (running) => finalizer.pipe(Effect.provideService(Running, running), Effect.provideContext(services))
          )
        ))
    )
  }
}

/**
 * A removal that runs `cleanup` once, in `scope`, however many call it, and returns to each once it has run. Where
 * the scope closes before `cleanup` finishes, or before it starts, `release` lets go of what is held instead.
 */
export const once = (
  cleanup: Effect.Effect<void>,
  release: Effect.Effect<void>,
  scope: Scope.Scope
): Effect.Effect<void> => registration(cleanup, release, Effect.void, scope).remove
