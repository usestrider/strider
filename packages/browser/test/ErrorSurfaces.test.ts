/**
 * What every library error observed reaches the two surfaces that print it: the toolkit's failure, which a model
 * reads, and the CLI's printed error. Both carry the error's message, so each error's message must hold what it
 * observed, and each surface must keep it. The errors are found from the package's exports, so a new error or
 * reason is covered as soon as it's exported.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Strider from "@usestrider/browser"
import * as Deadline from "@usestrider/browser/Deadline"
import * as Diagnostics from "@usestrider/browser/Diagnostics"
import * as Experimental from "@usestrider/browser/experimental"
import * as MonotonicInstant from "@usestrider/browser/MonotonicInstant"
import * as Arbitrary from "effect/Arbitrary"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Daemon from "../src/internal/cli/daemon.ts"
import * as ToolkitImpl from "../src/internal/toolkit.ts"

interface Fielded {
  readonly fields: Readonly<Record<string, Schema.Top>>
}

type ErrorClass = (new(fields: object) => { readonly _tag: string; readonly message: string }) & Fielded & Schema.Top

type ReasonClass = (new(fields: object) => { readonly _tag: string; readonly message: string }) & Fielded & Schema.Top

const isFielded = (u: unknown): u is Fielded =>
  typeof u === "function" && typeof (u as Partial<Fielded>).fields === "object"

const tagOf = (schema: Fielded): string | undefined => {
  const tag = schema.fields["_tag"]?.ast
  return tag?._tag === "Literal" && typeof tag.literal === "string" ? tag.literal : undefined
}

/** A reason union's members, when every member is a tagged class: a `reason` that is a literal isn't one. */
const reasonsOf = (error: Fielded): ReadonlyArray<ReasonClass> | undefined => {
  const reason = error.fields["reason"] as (Schema.Top & { readonly members?: ReadonlyArray<unknown> }) | undefined
  if (reason === undefined) return undefined
  const members = reason.members ?? [reason]
  return members.every((member) => isFielded(member) && tagOf(member) !== undefined)
    ? members as ReadonlyArray<ReasonClass>
    : undefined
}

/** Every exported error whose `reason` is a union of reasons, once each. */
const errors: ReadonlyArray<{ readonly error: ErrorClass; readonly reasons: ReadonlyArray<ReasonClass> }> = (() => {
  const seen = new Set<unknown>()
  const found: Array<{ readonly error: ErrorClass; readonly reasons: ReadonlyArray<ReasonClass> }> = []
  for (const module of [...Object.values(Strider), ...Object.values(Experimental)]) {
    for (const value of Object.values(module as object)) {
      if (seen.has(value) || !isFielded(value) || tagOf(value) === undefined) continue
      seen.add(value)
      const reasons = reasonsOf(value)
      if (reasons !== undefined) found.push({ error: value as ErrorClass, reasons })
    }
  }
  return found
})()

const sample = <S extends Schema.Top>(schema: S) =>
  Arbitrary.sampleEffect(Arbitrary.schema(schema), { count: 1, seed: 515 }).pipe(
    Effect.map((values) => values[0] as S["Type"])
  )

/** A field's value, as a message that shows it would render it, for the fields a message can show as they are. */
const shown = (schema: Schema.Top, value: unknown): string | undefined => {
  const ast = schema.ast
  if (ast._tag === "String" && typeof value === "string") return value
  if (ast._tag === "Literal" || (ast._tag === "Union" && ast.types.every((type) => type._tag === "Literal"))) {
    return String(value)
  }
  return undefined
}

/**
 * One value of a reason, its string fields set to markers naming the field and where it is, so a message that
 * drops one shows which; and what its message is expected to contain.
 */
const reasonOf = Effect.fnUntraced(function*(error: string, reason: ReasonClass) {
  const sampled = (yield* sample(reason)) as Record<string, unknown>
  const where = `${error}.${tagOf(reason)}`
  const fields: Record<string, unknown> = { ...sampled }
  for (const [name, schema] of Object.entries(reason.fields)) {
    if (name !== "_tag" && schema.ast._tag === "String") fields[name] = `<${name} of ${where}>`
  }
  const value = (() => {
    try {
      return new reason(fields)
    } catch {
      // A string field with a format of its own keeps the sampled value
      return new reason({ ...sampled, ...("hint" in reason.fields ? { hint: `<hint of ${where}>` } : {}) })
    }
  })()
  const expected = Object.entries(reason.fields).flatMap(([name, schema]) => {
    if (name === "_tag") return []
    const text = shown(schema, (value as unknown as Record<string, unknown>)[name])
    return text === undefined || text === "" ? [] : [{ name, text }]
  })
  return { value, expected }
})

const surfaces = (error: unknown) => {
  const failure = ToolkitImpl.toFailure(error)
  const printed = Daemon.exitOf(Exit.fail(Daemon.failedWith(error))).message ?? ""
  return { failure, printed }
}

describe("the error-surface assertions cover identifying fields", () => {
  it.effect("checks StrictViolation's numeric match count", () =>
    Effect.gen(function*() {
      const { expected } = yield* reasonOf("LocatorError", Strider.Locator.StrictViolation as ReasonClass)
      assert.isTrue(expected.some(({ name }) => name === "count"), "a message dropping count must fail")
    }))
})

describe("a public operation's watched data stays out of printed timeouts", () => {
  for (const observed of [{ _tag: "private customer status" }, Option.some("private customer status")]) {
    it.effect(`leaves the user value tagged ${observed._tag} in last only`, () =>
      Effect.gen(function*() {
        const error = yield* Effect.flip(
          Strider.Operation.fn("Test.watch")(function*() {
            yield* Strider.Operation.observe(observed)
            return yield* Strider.Operation.bound(Effect.never)
          }, Deadline.within("10 millis"))()
        )
        assert.deepStrictEqual(Option.map(error.last, ({ value }) => value), Option.some(observed))
        const { failure, printed } = surfaces(error)
        assert.strictEqual(failure.message, "Test.watch timed out while waitingForCondition")
        assert.strictEqual(printed, "Timeout: Test.watch timed out while waitingForCondition")
      }))
  }
})

describe("every module error's reason reaches the toolkit and the CLI", () => {
  it("finds the errors from the exports", () => {
    assert.isAtLeast(errors.length, 20)
    assert.isTrue(errors.some(({ error }) => tagOf(error) === "TargetGone"))
    assert.isTrue(errors.some(({ error }) => tagOf(error) === "LocatorError"))
  })

  for (const { error, reasons } of errors) {
    const errorTag = tagOf(error)!
    describe(errorTag, () => {
      for (const reason of reasons) {
        const reasonTag = tagOf(reason)!
        it.effect(reasonTag, () =>
          Effect.gen(function*() {
            const { value, expected } = yield* reasonOf(errorTag, reason)
            const sampled = (yield* sample(error)) as Record<string, unknown>
            const built = new error({ ...sampled, reason: value })
            const { failure, printed } = surfaces(built)
            assert.strictEqual(failure.error, errorTag)
            assert.strictEqual(failure.reason, reasonTag)
            assert.strictEqual(failure.message, built.message)
            for (const { name, text } of expected) {
              assert.include(built.message, text, `${errorTag}'s message drops ${reasonTag}'s ${name}`)
              assert.include(printed, text, `the CLI drops ${reasonTag}'s ${name}`)
            }
            assert.strictEqual(printed, `${errorTag}: ${built.message}`)
            // Every reason says how to fix what it observed
            assert.property(reason.fields, "hint", `${reasonTag} has no hint`)
          }))
      }
    })
  }
})

const diagnostics = new Diagnostics.Diagnostics({
  operationId: Diagnostics.OperationId.make("op-1"),
  dispatch: { _tag: "NotSent" },
  progress: [],
  lastObserved: Option.none(),
  cleanup: { _tag: "NotNeeded" }
})

const phases =
  (Deadline.Timeout.fields.phase as unknown as { readonly literals: ReadonlyArray<Deadline.Timeout["phase"]> })
    .literals

describe("a Timeout's observation reaches the toolkit and the CLI", () => {
  it("has five phases", () => {
    assert.strictEqual(phases.length, 5)
  })

  const timeout = (phase: Deadline.Timeout["phase"], hint: Option.Option<string>, observed: unknown) => {
    const last = { at: MonotonicInstant.MonotonicInstant.make(1), value: observed }
    return new Deadline.Timeout({
      operation: "Toolkit.click",
      phase,
      budget: Duration.seconds(5),
      last: Option.some(last),
      history: [last],
      hint,
      diagnostics
    })
  }

  /** One of Strider's own observations, named by its tag. */
  const tagged = (phase: string) => ({ _tag: `Observed-${phase}` })

  for (const phase of phases) {
    it(`${phase}, with a hint`, () => {
      const error = timeout(phase, Option.some(`<hint of ${phase}>`), tagged(phase))
      const { failure, printed } = surfaces(error)
      assert.strictEqual(failure.error, "Timeout")
      assert.isUndefined(failure.reason)
      assert.strictEqual(failure.message, error.message)
      assert.include(error.message, phase)
      assert.include(error.message, `<hint of ${phase}>`)
      assert.strictEqual(printed, `Timeout: ${error.message}`)
    })

    it(`${phase}, with what it last observed and no hint`, () => {
      const error = timeout(phase, Option.none(), tagged(phase))
      const { failure, printed } = surfaces(error)
      assert.strictEqual(failure.message, error.message)
      assert.strictEqual(error.message, `Toolkit.click timed out while ${phase}: last observed Observed-${phase}`)
      assert.strictEqual(printed, `Timeout: ${error.message}`)
    })

    it(`${phase}, with a watched value and no hint, leaves the value out`, () => {
      const error = timeout(phase, Option.none(), `<watched in ${phase}>`)
      const { failure, printed } = surfaces(error)
      assert.strictEqual(failure.message, `Toolkit.click timed out while ${phase}`)
      assert.notInclude(printed, `<watched in ${phase}>`)
    })
  }
})
