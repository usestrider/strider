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

type Ast = Schema.Top["ast"]

/**
 * Whether a message is expected to show a field's value as it is: a string, a literal, or a number, or an optional
 * one when it's set.
 */
const shownAsIs = (ast: Ast): "string" | "number" | "literal" | undefined => {
  if (ast._tag === "String") return "string"
  if (ast._tag === "Number") return "number"
  if (ast._tag === "Literal") return "literal"
  if (ast._tag !== "Union") return undefined
  if (ast.types.every((type) => type._tag === "Literal")) return "literal"
  const defined = ast.types.filter((type) => type._tag !== "Undefined")
  return defined.length === 1 && defined.length < ast.types.length ? shownAsIs(defined[0]!) : undefined
}

/** Whether a declaration is `Schema.Option`'s, by the id it declares: a set or a chunk has one type parameter too. */
const isOption = (ast: Ast): ast is Extract<Ast, { readonly _tag: "Declaration" }> =>
  ast._tag === "Declaration" &&
  (ast.annotations?.["representation"] as { readonly id?: unknown } | undefined)?.id === "effect/schema/Option"

/**
 * How a message is expected to show a field: as it is; each element of an array of those; or an `Option` of one
 * when it's `Some`. Any other kind of field, such as a set, has no shape, so it must be listed in `summarized`.
 */
const shapeOf = (
  ast: Ast
): { readonly kind: "string" | "number" | "literal"; readonly in: "value" | "array" | "option" } | undefined => {
  const scalar = shownAsIs(ast)
  if (scalar !== undefined) return { kind: scalar, in: "value" }
  if (ast._tag === "Arrays" && ast.elements.length === 0 && ast.rest.length === 1) {
    const element = shownAsIs(ast.rest[0]!)
    return element === undefined ? undefined : { kind: element, in: "array" }
  }
  if (isOption(ast)) {
    const inner = shownAsIs(ast.typeParameters[0]!)
    return inner === undefined ? undefined : { kind: inner, in: "option" }
  }
  return undefined
}

/** The texts a message is expected to contain for a field's value, by its shape. */
const textsOf = (shape: NonNullable<ReturnType<typeof shapeOf>>, field: unknown): ReadonlyArray<string> => {
  const values = shape.in === "array"
    ? field as ReadonlyArray<unknown>
    : shape.in === "option"
    ? (Option.isOption(field) ? Option.toArray(field) : [])
    : [field]
  return values.filter((value) => value !== undefined && value !== "").map(String)
}

const cause = "the underlying error, which the module error lifts as its cause; the hint says what failed"

/**
 * The fields of other kinds, such as arrays, structs, options, and unknown values, that a reason's message
 * summarizes or leaves out, each with why. Any other such field fails the test until it's listed here.
 */
const summarized: Readonly<Record<string, string>> = {
  "BackendFailure.cause": cause,
  "ConnectionFailed.cause": cause,
  "FileUnreadable.cause": cause,
  "ProfileUnavailable.cause": cause,
  "ReadFailed.cause": cause,
  "WriteFailed.cause": cause,
  "EvaluationThrown.exception": "summarized as the exception's name and message; its stack stays out",
  "ViewportMismatch.requested": "rendered as <width>x<height>",
  "ViewportMismatch.actual": "rendered as <width>x<height>",
  "Incompatible.partitions": "summarized as how many partitions it can't apply",
  "StrictViolation.candidates": "summarized as the match count; each description is page text",
  "StrictViolation.suggestions": "the hint carries the suggestion when there is one",
  "DocumentsDiffer.documents": "two internal document ids, which mean nothing to a reader",
  "LocatorHandlerFailed.error": "the handler's own error, from the caller's code, kept as data"
}

/**
 * One value of a reason, its string and number fields, and those in an array or an `Option`, set to markers, so a
 * message that drops one shows which; what its message is expected to contain; and its fields of other kinds that
 * aren't listed in `summarized`. A string's marker names the field and where it is.
 */
const reasonOf = Effect.fnUntraced(function*(error: string, reason: ReasonClass) {
  const sampled = (yield* sample(reason)) as Record<string, unknown>
  const tag = tagOf(reason)
  const where = `${error}.${tag}`
  const fields: Record<string, unknown> = { ...sampled }
  let number = 515_001
  for (const [name, schema] of Object.entries(reason.fields)) {
    const shape = name === "_tag" ? undefined : shapeOf(schema.ast)
    if (shape === undefined || shape.kind === "literal") continue
    const held = (marker: string | number) =>
      shape.in === "array" ? [marker] : shape.in === "option" ? Option.some(marker) : marker
    const marker = held(shape.kind === "string" ? `<${name} of ${where}>` : number++)
    // A URL field refuses that marker, so its marker is a URL
    fields[name] = shape.kind === "string" && !Schema.is(schema)(marker)
      ? held(`https://marker.example/${name}/${where}`)
      : marker
  }
  const value = new reason(fields)
  const expected: Array<{ readonly name: string; readonly text: string }> = []
  const unlisted: Array<string> = []
  for (const [name, schema] of Object.entries(reason.fields)) {
    if (name === "_tag") continue
    const shape = shapeOf(schema.ast)
    if (shape === undefined || `${tag}.${name}` in summarized) {
      if (!(`${tag}.${name}` in summarized)) unlisted.push(`${tag}.${name}`)
      continue
    }
    for (const text of textsOf(shape, (value as unknown as Record<string, unknown>)[name])) {
      expected.push({ name, text })
    }
  }
  return { value, expected, unlisted }
})

const surfaces = (error: unknown) => {
  const failure = ToolkitImpl.toFailure(error)
  const printed = Daemon.exitOf(Exit.fail(Daemon.failedWith(error))).message ?? ""
  return { failure, printed }
}

describe("the error-surface assertions cover identifying fields", () => {
  it.effect("requires an explicit policy for a set instead of treating it as an Option", () =>
    Effect.gen(function*() {
      class WithSet extends Schema.Error<WithSet>("WithSet")({
        _tag: Schema.tag("WithSet"),
        seen: Schema.ReadonlySet(Schema.String),
        hint: Schema.String
      }) {
        override get message(): string {
          return this.hint
        }
      }
      const { unlisted } = yield* reasonOf("TestError", WithSet as ReasonClass)
      assert.deepStrictEqual(unlisted, ["WithSet.seen"])
    }))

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
        assert(Deadline.isTimeout(error), String(error))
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
            const { value, expected, unlisted } = yield* reasonOf(errorTag, reason)
            assert.deepStrictEqual(unlisted, [], "fields of these kinds must be listed in summarized, with why")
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

  /** A real kind of Strider's own observation for each phase, which the message names by its tag. */
  const observedIn: Readonly<Record<Deadline.Timeout["phase"], { readonly _tag: string; readonly by?: string }>> = {
    resolving: { _tag: "NoMatch" },
    waitingForCondition: { _tag: "Inert", by: "<page text>" },
    dispatchedUnconfirmed: { _tag: "InputBusy" },
    postcondition: { _tag: "NotStable" },
    waitingForEvent: { _tag: "NotVisible" }
  }
  const tagged = (phase: Deadline.Timeout["phase"]) => observedIn[phase]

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
      assert.strictEqual(
        error.message,
        `Toolkit.click timed out while ${phase}: last observed ${observedIn[phase]._tag}`
      )
      assert.notInclude(error.message, "<page text>")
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
