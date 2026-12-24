/** How a session's daemon closes what the session holds, then its browser, in a bounded time. */
import * as Cause from "effect/Cause"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as BrowserClock from "../browserClock.ts"

/**
 * How long closing the session's pages, context and registrations may take in all, however many pages there are,
 * before its browser is ended or disconnected from.
 */
export const limit = Duration.seconds(10)

/**
 * Closes `session`, then `browser`. A session that hasn't closed within `limit` on the browser's clock has its
 * browser closed under it, which ends what it was waiting on, and this waits for the rest of it. Says which limit it
 * passed: a launched browser was ended, and an attached one was disconnected from, keeping whatever wasn't closed.
 */
export const closeSession = Effect.fnUntraced(function*(
  session: Scope.Closeable,
  browser: Scope.Closeable,
  owned: "launched" | "attached"
) {
  const clock = yield* BrowserClock.CurrentClock
  const closing = yield* Effect.forkChild(Scope.close(session, Exit.void), { startImmediately: true })
  const closed = yield* Fiber.await(closing).pipe(BrowserClock.timeoutOn(clock, Duration.toMillis(limit)))
  yield* Scope.close(browser, Exit.void)
  if (Option.isSome(closed)) {
    yield* closed.value
    return undefined
  }
  // What waited on the browser ends with it, commonly interrupted: that is the overrun, already said
  const rest = yield* Fiber.await(closing)
  if (Exit.isFailure(rest) && !Cause.hasInterruptsOnly(rest.cause)) {
    yield* Effect.logWarning("The session didn't close cleanly after its browser closed", rest.cause)
  }
  return overrun(owned)
})

/** What `strider stop` says of a session that didn't close within `limit`. */
const overrun = (owned: "launched" | "attached") => {
  const within = `the browser didn't finish closing the session within ${Duration.toSeconds(limit)} s`
  return {
    owned,
    message: owned === "launched"
      ? `${within} and was ended`
      : `${within}; disconnected from it, and the session's context and tabs may still be open there`
  } as const
}

export type Overrun = ReturnType<typeof overrun>

/**
 * What `strider stop` answers with: a line for standard error, and the error it exits with, or none where it
 * succeeds. `failed` is a cleanup that failed, and `videos` says which recordings did. An ended browser leaves nothing
 * behind, so passing the limit alone fails only a stop that disconnected from its browser.
 */
export const stopOutcome = (
  failed: { readonly error: string; readonly message: string } | undefined,
  overrun: Overrun | undefined,
  videos: ReadonlyArray<string>
) => {
  const open = overrun?.owned === "attached" ? overrun.message : undefined
  const failures = [failed?.message, open, ...videos].filter((message) => message !== undefined)
  return {
    warning: overrun?.owned === "launched" ? overrun.message : undefined,
    failure: failures.length === 0 ? undefined : {
      error: failed?.error ?? (open === undefined ? "VideoFailed" : "SessionFailed"),
      message: failures.join("\n")
    }
  }
}
