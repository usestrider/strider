/** A `strider` session closes what it holds, then its browser, within a limit of its own. */
import { assert, describe, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Scope from "effect/Scope"
import * as TestClock from "effect/testing/TestClock"
import * as BrowserClock from "../src/internal/browserClock.ts"
import { closeSession, type Overrun, stopOutcome } from "../src/internal/cli/closeSession.ts"

/** A session and a browser whose closes are logged; the session's waits, if `silent`, for the browser to close. */
const scopes = Effect.fnUntraced(function*(silent: boolean) {
  const log: Array<string> = []
  const gone = yield* Deferred.make<void>()
  const session = yield* Scope.make()
  const browser = yield* Scope.make()
  yield* Scope.addFinalizer(
    session,
    Effect.andThen(silent ? Deferred.await(gone) : Effect.void, Effect.sync(() => log.push("session closed")))
  )
  yield* Scope.addFinalizer(
    browser,
    Effect.andThen(Effect.sync(() => log.push("browser closed")), Deferred.succeed(gone, undefined))
  )
  return { log, session, browser }
})

const onTestClock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(
    Clock.clockWith(Effect.succeed),
    (clock) => Effect.provideService(effect, BrowserClock.CurrentClock, BrowserClock.fromClock(clock))
  )

describe("closing a session", () => {
  it.effect("closes the session, then the browser, at once when the browser answers", () =>
    Effect.gen(function*() {
      const { browser, log, session } = yield* scopes(false)
      assert.isUndefined(yield* closeSession(session, browser, "launched"))
      assert.deepStrictEqual(log, ["session closed", "browser closed"])
    }).pipe(onTestClock))

  it.effect("says of the overrun alone when what was waiting is interrupted by the browser closing", () =>
    Effect.gen(function*() {
      const session = yield* Scope.make()
      const browser = yield* Scope.make()
      const waiting = yield* Deferred.make<void>()
      yield* Scope.addFinalizer(session, Deferred.await(waiting))
      yield* Scope.addFinalizer(browser, Deferred.interrupt(waiting))
      const closing = yield* Effect.forkChild(closeSession(session, browser, "launched"), { startImmediately: true })
      yield* TestClock.adjust("10 seconds")
      assert.strictEqual((yield* Fiber.join(closing))?.owned, "launched")
    }).pipe(onTestClock))

  for (
    const [owned, says] of [
      ["launched", /within 10 s and was ended$/],
      ["attached", /within 10 s; disconnected from it, and the session's context and tabs may still be open there$/]
    ] as const
  ) {
    it.effect(`closes a ${owned} browser under a session still closing after 10 s`, () =>
      Effect.gen(function*() {
        const { browser, log, session } = yield* scopes(true)
        const closing = yield* Effect.forkChild(closeSession(session, browser, owned), { startImmediately: true })
        yield* TestClock.adjust("9999 millis")
        assert.deepStrictEqual(log, [])
        yield* TestClock.adjust("1 milli")
        const overrun = yield* Fiber.join(closing)
        assert.strictEqual(overrun?.owned, owned)
        assert.match(overrun!.message, says)
        assert.deepStrictEqual(log, ["browser closed", "session closed"])
        assert.strictEqual(session.state._tag, "Closed")
        yield* Scope.close(browser, Exit.void)
      }).pipe(onTestClock))
  }
})

describe("what stop answers past the limit", () => {
  const attached: Overrun = { owned: "attached", message: "left open" }
  const launched: Overrun = { owned: "launched", message: "ended" }
  const video = "the video of main failed: no reply"
  for (
    const [name, overrun, videos, warning, failure] of [
      ["fails for an attached browser", attached, [], undefined, { error: "SessionFailed", message: "left open" }],
      ["succeeds, saying so, for a launched one", launched, [], "ended", undefined],
      [
        "says both of an attached browser and a failed video",
        attached,
        [video],
        undefined,
        { error: "SessionFailed", message: `left open\n${video}` }
      ],
      [
        "says both of a launched browser and a failed video",
        launched,
        [video],
        "ended",
        { error: "VideoFailed", message: video }
      ]
    ] as const
  ) {
    it(name, () => assert.deepStrictEqual(stopOutcome(undefined, overrun, videos), { warning, failure }))
  }
})
