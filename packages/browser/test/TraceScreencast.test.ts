import { assert, describe, it } from "@effect/vitest"
import { Browser, Trace } from "@usestrider/browser"
import * as Clock from "effect/Clock"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as TestClock from "effect/testing/TestClock"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Fake from "../src/internal/fake.ts"
import type * as Page from "../src/Page.ts"
import type * as UserContext from "../src/UserContext.ts"

const withCapture = Effect.fnUntraced(function*<E, R>(
  run: (
    targets: { readonly page: Page.Page; readonly context: UserContext.UserContext },
    activity: { readonly screenshotAttempts: ReadonlyArray<number>; readonly bodyCollections: ReadonlyArray<string> }
  ) => Effect.Effect<void, E, R>
) {
  const clock = yield* Clock.Clock
  const screenshotAttempts: Array<number> = []
  const bodyCollections: Array<string> = []
  const layer = BrowserImpl.layer((sink) =>
    Fake.connect([], {
      info: new Browser.Info(Fake.info),
      capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
    })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
      ...adapter,
      declare: Effect.fnUntraced(function*(scope, declaration) {
        if (declaration._tag === "BodyCollection") bodyCollections.push(scope._tag)
        return yield* adapter.declare(scope, declaration)
      }),
      screenshot: Effect.fnUntraced(function*() {
        screenshotAttempts.push(clock.currentTimeMillisUnsafe())
        // Park a runaway poll after two captures so advancing the test clock always terminates.
        if (screenshotAttempts.length === 3) return yield* Effect.never
        return new Uint8Array()
      })
    })))
  )
  yield* Effect.gen(function*() {
    const context = yield* Browser.newContext()
    const page = yield* context.newPage
    yield* run({ page, context }, { screenshotAttempts, bodyCollections })
  }).pipe(
    Effect.scoped,
    Effect.provide(layer),
    Effect.provideService(BrowserClock.CurrentClock, BrowserClock.fromClock(clock))
  )
})

describe("Trace.record polled screencast", () => {
  const invalid = [
    { name: "scalar NaN", interval: NaN, target: "page" },
    { name: "a NaN field beside a positive field", interval: { seconds: NaN, milliseconds: 10 }, target: "page" },
    { name: "zero", interval: 0, target: "page" },
    { name: "a negative interval", interval: -10, target: "page" },
    { name: "an infinite interval", interval: Infinity, target: "page" },
    { name: "a NaN field in a context recording", interval: { seconds: NaN, milliseconds: 10 }, target: "context" }
  ] as const satisfies ReadonlyArray<{
    readonly name: string
    readonly interval: Duration.Input
    readonly target: "page" | "context"
  }>

  it.effect.each(invalid)(
    "rejects $name before collecting or capturing",
    ({ interval, target }) =>
      withCapture((targets, activity) =>
        Effect.gen(function*() {
          const result = yield* Effect.result(
            Trace.record(targets[target], { screencast: { polled: interval }, network: true })
          )
          yield* TestClock.adjust(30)
          const outcome = result._tag === "Success"
            ? "Recording"
            : result.failure._tag === "TraceError"
            ? `TraceError/${result.failure.reason._tag}`
            : result.failure._tag
          assert.deepStrictEqual({ outcome, ...activity }, {
            outcome: "TraceError/InvalidInput",
            screenshotAttempts: [],
            bodyCollections: []
          })
        })
      )
  )

  it.effect.each(["page", "context"] as const)(
    "paces successive screenshots for a %s recording",
    (target) =>
      withCapture((targets, { screenshotAttempts }) =>
        Effect.gen(function*() {
          yield* Trace.record(targets[target], { screencast: { polled: "10 millis" } })
          yield* TestClock.adjust(9)
          assert.deepStrictEqual(screenshotAttempts, [])
          yield* TestClock.adjust(1)
          assert.deepStrictEqual(screenshotAttempts, [10])
          yield* TestClock.adjust(9)
          assert.deepStrictEqual(screenshotAttempts, [10])
          yield* TestClock.adjust(1)
          assert.deepStrictEqual(screenshotAttempts, [10, 20])
        })
      )
  )
})
