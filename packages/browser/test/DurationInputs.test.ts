import { assert, describe, it } from "@effect/vitest"
import { Browser, Condition, Deadline, Expect, Operation, Reason, type Target } from "@usestrider/browser"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Result from "effect/Result"
import { inspect } from "node:util"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as Engine from "../src/internal/engine.ts"
import * as Fake from "../src/internal/fake.ts"

const invalidDurations = [
  ["scalar NaN", Number.NaN],
  ["NaN in an object with a positive field", { milliseconds: Number.NaN, seconds: 1 }],
  ["NaN in a tuple", [0, Number.NaN]],
  ["opposing infinities in an object", { seconds: Number.POSITIVE_INFINITY, minutes: Number.NEGATIVE_INFINITY }],
  ["a negative duration", -5],
  ["negative infinity", Number.NEGATIVE_INFINITY]
] as const satisfies ReadonlyArray<readonly [string, Duration.Input]>

const invalidFiniteDurations = [
  ...invalidDurations,
  ["positive infinity", Number.POSITIVE_INFINITY],
  ["nanoseconds that overflow milliseconds", 10n ** 400n]
] as const satisfies ReadonlyArray<readonly [string, Duration.Input]>

const assertInvalidInput = (result: Result.Result<unknown, unknown>, observed: unknown) => {
  assert(Result.isFailure(result), inspect(observed))
  const error = result.failure
  const reason = Predicate.hasProperty(error, "reason") ? error.reason : error
  assert.instanceOf(reason, Reason.InvalidInput, inspect({ error: String(error), observed }))
}

const testBrowser = (overrides: Partial<Adapter.AdapterConnection>) =>
  BrowserImpl.layer((sink) =>
    Fake.connect([], {
      info: new Browser.Info(Fake.info),
      capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
    })(sink).pipe(Effect.map((adapter) => ({ ...adapter, ...overrides })))
  )

for (
  const [name, wrap] of [
    ["Deadline.within", (duration: Duration.Input) => Deadline.remaining.pipe(Deadline.within(duration))],
    [
      "Deadline.withDefaultBudget",
      (duration: Duration.Input) =>
        Deadline.remaining.pipe(Operation.named("Test.readBudget"), Deadline.withDefaultBudget(duration))
    ]
  ] as const
) {
  describe(name, () => {
    for (const [label, duration] of invalidDurations) {
      it.effect(`rejects ${label} as a budget`, () =>
        Effect.gen(function*() {
          const result = yield* Effect.suspend(() => wrap(duration)).pipe(Effect.result)
          assertInvalidInput(result, Result.isSuccess(result) ? Option.map(result.success, Duration.toMillis) : result)
        }))
    }
  })
}

for (const target of ["Keyboard", "Locator"] as const) {
  describe(`${target}.pressSequentially`, () => {
    for (const [label, delay] of invalidFiniteDurations) {
      it.live(`rejects ${label} as a typing delay`, () => {
        let dispatches = 0
        const layer = testBrowser({
          dispatchInput: () =>
            Effect.sync(() => {
              dispatches++
            }),
          realm: () => Effect.succeed("typing-realm" as Target.RealmId),
          evaluate: (_realm, call) =>
            Effect.succeed({
              _tag: "Value",
              value: {
                type: "string",
                value: call.functionDeclaration === Engine.install ? "installed" : JSON.stringify({
                  _tag: "Ready",
                  element: "input#target",
                  scrolled: false,
                  point: null,
                  draggable: false,
                  checked: null,
                  fill: null,
                  selected: null
                })
              }
            })
        })
        return Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const result = yield* Effect.suspend((): Effect.Effect<void, unknown> =>
            target === "Keyboard"
              ? page.keyboard.pressSequentially("ab", { delay })
              : page.locator("#target").pressSequentially("ab", { delay })
          ).pipe(Effect.timeout("100 millis"), Effect.result)
          assertInvalidInput(result, { outcome: result._tag, dispatches })
          assert.strictEqual(dispatches, 0)
        }).pipe(Effect.scoped, Effect.provide(layer))
      })
    }
  })
}

describe("Expect.withChecks", () => {
  it.effect("rejects NaN in a check interval object with a positive field", () =>
    Effect.gen(function*() {
      let reads = 0
      const result = yield* Expect.that(Effect.sync(() => ++reads), Condition.make("positive", (n) => n > 0)).pipe(
        Expect.withChecks(Expect.Checks.interval({ milliseconds: Number.NaN, seconds: 1 })),
        Effect.result
      )
      assertInvalidInput(result, { outcome: result._tag, reads })
      assert.strictEqual(reads, 0)
    }))
})

describe("Page.emulate", () => {
  for (const [label, latency] of invalidFiniteDurations) {
    it.effect(`rejects ${label} as network latency`, () => {
      const declared: Array<number> = []
      const layer = testBrowser({
        declare: (_scope, declaration) =>
          Effect.sync(() => {
            if (declaration._tag === "Override" && declaration.override._tag === "NetworkConditions") {
              declared.push(declaration.override.latency)
            }
            return "network-override" as Adapter.RegistrationId
          })
      })
      return Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const result = yield* page.emulate({ network: { download: 1000, upload: 1000, latency } }).pipe(Effect.result)
        assertInvalidInput(result, { outcome: result._tag, declared })
        assert.deepStrictEqual(declared, [])
      }).pipe(Effect.scoped, Effect.provide(layer))
    })
  }
})
