import { assert, describe, it } from "@effect/vitest"
import { Browser, Condition, Deadline, Expect, type MonotonicInstant, Reason, type Target } from "@usestrider/browser"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import * as Result from "effect/Result"
import { inspect } from "node:util"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Engine from "../src/internal/engine.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Operation from "../src/internal/operation.ts"

const invalidDurations = [
  ["scalar NaN", Number.NaN],
  ["NaN in an object with a positive field", { milliseconds: Number.NaN, seconds: 1 }],
  ["NaN in a tuple", [0, Number.NaN]],
  ["opposing infinities in an object", { seconds: Number.POSITIVE_INFINITY, minutes: Number.NEGATIVE_INFINITY }],
  ["opposing numeric overflows in an object", { seconds: Number.MAX_VALUE, minutes: -Number.MAX_VALUE }],
  ["a negative duration", -5],
  ["negative infinity", Number.NEGATIVE_INFINITY]
] as const satisfies ReadonlyArray<readonly [string, Duration.Input]>

const invalidFiniteDurations = [
  ...invalidDurations,
  ["positive infinity", Number.POSITIVE_INFINITY],
  ["nanoseconds that overflow milliseconds", 10n ** 400n]
] as const satisfies ReadonlyArray<readonly [string, Duration.Input]>

const assertInvalidInput = (result: Result.Result<unknown, unknown>, observed: unknown) => {
  assert(Result.isFailure(result), inspect(observed, { depth: 3 }))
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

const readDeadline = Effect.map(Operation.budget, ({ at }) => at)
const fixedClock = Effect.provideService(BrowserClock.CurrentClock, {
  now: () => 0 as MonotonicInstant.MonotonicInstant,
  sleep: () => Effect.never
})

for (
  const [name, wrap] of [["Deadline.within", Deadline.within], [
    "Deadline.withDefaultBudget",
    Deadline.withDefaultBudget
  ]] as const
) {
  describe(name, () => {
    for (
      const [label, duration] of [
        ...invalidDurations,
        ["a finite bigint larger than the nanosecond clock can represent", 10n ** 309n],
        ["a finite number that overflows nanoseconds", Number.MAX_VALUE],
        ["an object that overflows during conversion", { weeks: Number.MAX_VALUE }],
        ["a string that overflows during conversion", `1${"0".repeat(310)} millis` as `${number} millis`]
      ] as const satisfies ReadonlyArray<readonly [string, Duration.Input]>
    ) {
      it.effect(`rejects ${label} as a budget`, () =>
        Effect.gen(function*() {
          let ran = false
          const body = Effect.sync(() => {
            ran = true
          })
          const result = yield* Effect.suspend(() => wrap(body, duration)).pipe(Effect.result)
          assertInvalidInput(result, { outcome: result._tag, ran })
          assert.isFalse(ran)
        }))
    }
    for (
      const [label, input, nanos] of [
        ["zero", 0, 0],
        ["a precise compound duration", { nanoseconds: 123 }, 123],
        ["numeric infinity", Infinity, Infinity],
        ["string infinity", "Infinity", Infinity],
        ["the infinite Duration", Duration.infinity, Infinity]
      ] as const satisfies ReadonlyArray<readonly [string, Duration.Input, number]>
    ) {
      it.effect(`accepts ${label} as a budget`, () =>
        Effect.gen(function*() {
          const deadline = yield* wrap(readDeadline, input).pipe(fixedClock)
          assert.strictEqual(deadline, nanos)
        }))
    }
    it.effect("keeps a shorter enclosing deadline under an unlimited budget", () =>
      Effect.gen(function*() {
        const deadline = yield* wrap(readDeadline, Infinity).pipe(Deadline.within(123n), fixedClock)
        assert.strictEqual(deadline, 123)
      }))
  })
}

for (const target of ["Keyboard", "Locator"] as const) {
  describe(`${target}.pressSequentially`, () => {
    for (const [label, delay] of invalidFiniteDurations) {
      it.live(`rejects ${label} as a typing delay`, () => {
        let dispatches = 0
        let evaluations = 0
        const layer = testBrowser({
          dispatchInput: () =>
            Effect.sync(() => {
              dispatches++
            }),
          realm: () => Effect.succeed("typing-realm" as Target.RealmId),
          evaluate: (_realm, call) =>
            Effect.sync(() => {
              evaluations++
              return {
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
              } as const
            })
        })
        return Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const result = yield* Effect.suspend((): Effect.Effect<void, unknown> =>
            target === "Keyboard"
              ? page.keyboard.pressSequentially("ab", { delay })
              : page.locator("#target").pressSequentially("ab", { delay })
          ).pipe(Effect.timeout("100 millis"), Effect.result)
          assertInvalidInput(result, { outcome: result._tag, dispatches, evaluations })
          assert.strictEqual(dispatches, 0)
          assert.strictEqual(evaluations, 0)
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
  const validNetwork = { download: 1000, upload: 1000, latency: 10 }
  const recordDeclarations = (declared: Array<Adapter.Declaration>) =>
    testBrowser({
      declare: (_scope, declaration) =>
        Effect.sync(() => {
          declared.push(declaration)
          return "emulation-override" as Adapter.RegistrationId
        })
    })

  const invalidNetwork = [
    ...invalidFiniteDurations.map(([label, latency]) =>
      [
        `${label} as network latency`,
        { ...validNetwork, latency }
      ] as const
    ),
    ["NaN as network download throughput", { ...validNetwork, download: Number.NaN }],
    ["NaN as network upload throughput", { ...validNetwork, upload: Number.NaN }],
    // JSON has no infinite number: CDP's encoder would send the rate as null
    ["Infinity as network download throughput", { ...validNetwork, download: Number.POSITIVE_INFINITY }],
    ["Infinity as network upload throughput", { ...validNetwork, upload: Number.POSITIVE_INFINITY }]
  ] as const

  for (const [label, network] of invalidNetwork) {
    it.effect(`rejects ${label}`, () => {
      const declared: Array<Adapter.Declaration> = []
      return Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const result = yield* page.emulate({ network }).pipe(Effect.result)
        assertInvalidInput(result, { outcome: result._tag, declared })
        assert.deepStrictEqual(declared, [])
      }).pipe(Effect.scoped, Effect.provide(recordDeclarations(declared)))
    })
  }

  for (const field of ["download", "upload"] as const) {
    it.effect(`passes through network throughput with zero ${field}`, () => {
      const declared: Array<Adapter.Declaration> = []
      const network = { ...validNetwork, [field]: 0 }
      return Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* page.emulate({ network })
        assert.deepStrictEqual(declared, [{
          _tag: "Override",
          override: { _tag: "NetworkConditions", ...network },
          retiring: undefined
        }])
      }).pipe(Effect.scoped, Effect.provide(recordDeclarations(declared)))
    })
  }

  it.effect("rejects Infinity as a CPU slowdown factor before declaring an override", () => {
    const declared: Array<Adapter.Declaration> = []
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const result = yield* page.emulate({ cpuSlowdown: Infinity }).pipe(Effect.result)
      assert(Result.isFailure(result), inspect({ result, declared }, { depth: 3 }))
      assert(result.failure._tag === "DeclarationError", inspect(result.failure))
      assert.deepInclude(result.failure.reason, {
        _tag: "InvalidInput",
        input: "cpuSlowdown",
        expected: "a finite factor of at least 1"
      })
      assert.deepStrictEqual(declared, [])
    }).pipe(Effect.scoped, Effect.provide(recordDeclarations(declared)))
  })

  for (const cpuSlowdown of [1, 1.5]) {
    it.effect(`passes through a CPU slowdown factor of ${cpuSlowdown}`, () => {
      const declared: Array<Adapter.Declaration> = []
      return Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* page.emulate({ cpuSlowdown })
        assert.deepStrictEqual(declared, [{
          _tag: "Override",
          override: { _tag: "CpuThrottling", rate: cpuSlowdown },
          retiring: undefined
        }])
      }).pipe(Effect.scoped, Effect.provide(recordDeclarations(declared)))
    })
  }
})
