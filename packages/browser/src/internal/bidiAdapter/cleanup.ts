/** BiDi teardown: bounded independently of the failed operation, preserving its primary outcome. */
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import type * as MonotonicInstant from "../../MonotonicInstant.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as Adapter from "../adapter.ts"
import * as BrowserClock from "../browserClock.ts"
import * as DeclarationCleanup from "../declarationCleanup.ts"
import * as Operation from "../operation.ts"
import * as ProtocolClient from "../protocolClient.ts"

/** Each target's teardown has its own five-second budget on the browser's clock. */
export const millis = 5000

/** When the teardown a step runs inside ends: a loop it runs gets no more time than is left of it. */
const Until = Context.Reference<Option.Option<MonotonicInstant.MonotonicInstant>>(
  "@usestrider/browser/internal/bidiAdapter/cleanup/Until",
  { defaultValue: () => Option.none() }
)

export const bounded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Operation.detached(Effect.uninterruptible(Effect.gen(function*() {
    const at = yield* BrowserClock.after(millis)
    const result = yield* effect.pipe(
      Effect.interruptible,
      Effect.provideService(ProtocolClient.CommandDeadline, Option.some(at)),
      Effect.provideService(Until, Option.some(at)),
      BrowserClock.until(at)
    )
    return Option.isSome(result) ? result.value : yield* Effect.fail(
      new Protocol.ProtocolError({
        reason: new Protocol.NoReply({ method: "BiDi cleanup", timeout: Duration.millis(millis) })
      })
    )
  })))

/**
 * Runs `each` over the items in their order, under one shared five-second budget, so a stalled browser holds teardown
 * for that budget in total, not once per item. Each item starts once the one before it has settled, for
 * {@link Adapter.turnsMillis} in all; then all that are left start at once, so an unanswered item doesn't keep the
 * next from being sent. Inside `bounded`, it gets only what is left of that budget. An item unfinished when it ends
 * fails with the same no-reply error.
 */
export const boundedEach = <T, A, E, R>(items: ReadonlyArray<T>, each: (item: T) => Effect.Effect<A, E, R>) =>
  Operation.detached(Effect.uninterruptible(Effect.gen(function*() {
    const own = yield* BrowserClock.after(millis)
    const at = Option.match(yield* Until, { onNone: () => own, onSome: (outer) => outer < own ? outer : own })
    const together = yield* BrowserClock.after(Adapter.turnsMillis)
    const run = (item: T) =>
      each(item).pipe(
        Effect.interruptible,
        Effect.provideService(ProtocolClient.CommandDeadline, Option.some(at)),
        BrowserClock.until(at),
        Effect.exit,
        Effect.map((result): Exit.Exit<A, E | Protocol.ProtocolError> =>
          Exit.isFailure(result) ?
            Exit.failCause(result.cause) :
            Option.isSome(result.value) ?
            Exit.succeed(result.value.value) :
            Exit.fail(
              new Protocol.ProtocolError({
                reason: new Protocol.NoReply({ method: "BiDi cleanup", timeout: Duration.millis(millis) })
              })
            )
        )
      )
    const started: Array<Fiber.Fiber<Exit.Exit<A, E | Protocol.ProtocolError>>> = []
    for (const item of items) {
      const fiber = yield* Effect.forkChild(run(item), { startImmediately: true })
      started.push(fiber)
      if ((yield* BrowserClock.left(together)) > 0) yield* Fiber.await(fiber).pipe(BrowserClock.until(together))
    }
    return yield* Effect.forEach(started, Fiber.join)
  })))

/** An ended transport cannot accept restoration, and is already the caller's failure. */
export const sessionEnded = (error: unknown): boolean => {
  const protocol = error instanceof Adapter.AdapterError && error.reason._tag === "Protocol"
    ? error.reason.error
    : error
  return protocol instanceof Protocol.ProtocolError && protocol.reason._tag === "SessionEnded"
}

/** Whether a command failed with no reply from the browser in time. */
export const noReply = (error: unknown): boolean => {
  const protocol = error instanceof Adapter.AdapterError && error.reason._tag === "Protocol"
    ? error.reason.error
    : error
  return protocol instanceof Protocol.ProtocolError && protocol.reason._tag === "NoReply"
}

/** A failed teardown is diagnostic, never a replacement for the failure that triggered it. */
export const report = <A, E, R>(effect: Effect.Effect<A, E, R>, message: string) =>
  effect.pipe(Effect.catch((error) => {
    if (sessionEnded(error)) return Effect.void
    return Effect.gen(function*() {
      ;(yield* DeclarationCleanup.Unconfirmed)()
      yield* Effect.logWarning(message, error)
    })
  }))
