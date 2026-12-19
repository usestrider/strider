/**
 * The expectations behind `Expect`: the round that waits in the page, the wait on a `Watchable`, the poll of any
 * other effect, and what a failed expectation says.
 */
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import type * as AriaPattern from "../AriaPattern.ts"
import type * as Condition from "../Condition.ts"
import * as Deadline from "../Deadline.ts"
import type * as Diagnostics from "../Diagnostics.ts"
import * as Expect from "../Expect.ts"
import * as Locator from "../Locator.ts"
import type * as Page from "../Page.ts"
import type * as PageNavigation from "../PageNavigation.ts"
import * as Reason from "../Reason.ts"
import * as Target from "../Target.ts"
import type * as Watchable from "../Watchable.ts"
import * as Access from "./access.ts"
import { now } from "./adapter.ts"
import * as AriaPatterns from "./ariaPattern.ts"
import * as BrowserClock from "./browserClock.ts"
import * as ConditionImpl from "./condition.ts"
import { deepEqual } from "./deepEqual.ts"
import type * as Engine from "./engine.ts"
import type * as Execution from "./execution.ts"
import * as Sources from "./expectSource.ts"
import * as Handles from "./handles.ts"
import type { LocatorImpl } from "./locator.ts"
import type * as Model from "./model.ts"
import * as NavigationOptions from "./navigationOptions.ts"
import * as Operation from "./operation.ts"
import * as Redaction from "./redaction.ts"
import * as Runtime from "./runtime.ts"
import { describeSteps } from "./steps.ts"
import * as Watchables from "./watchable.ts"

export const show = (expected: string | RegExp) =>
  typeof expected === "string" ? JSON.stringify(expected) : String(expected)

/** An expected value as a failure's condition names it. */
const showValue = (value: unknown): string => {
  if (typeof value === "string" || value instanceof RegExp) return show(value)
  if (value instanceof Date) return `Date(${Number.isNaN(value.getTime()) ? "Invalid" : value.toISOString()})`
  if (value === undefined || typeof value === "bigint" || typeof value === "number") return String(value)
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/** A string compared whole (`exact`) or contained, or a `RegExp` tested as given. */
export const matcher = (expected: string | RegExp, exact: boolean): Engine.TextMatcher =>
  typeof expected === "string"
    ? { _tag: "String", value: expected, exact }
    : { _tag: "RegExp", source: expected.source, flags: expected.flags }

/**
 * A matcher whose case `ignoreCase` decides when given: a string compares without case, and a regular
 * expression's `i` flag is set or cleared. Left out, a string matches case and a regular expression keeps its flags.
 */
export const casedMatcher = (
  expected: string | RegExp,
  exact: boolean,
  ignoreCase: boolean | undefined
): Engine.TextMatcher =>
  typeof expected === "string"
    ? { _tag: "String", value: expected, exact, ...(ignoreCase === true ? { ignoreCase } : {}) }
    : {
      _tag: "RegExp",
      source: expected.source,
      flags: ignoreCase === undefined ? expected.flags : expected.flags.replace(/i/g, "") + (ignoreCase ? "i" : "")
    }

/** What a condition adds for `ignoreCase` when it is given. */
const caseShown = (ignoreCase: boolean | undefined) =>
  ignoreCase === undefined ? "" : ignoreCase ? " ignoring case" : " matching case"

/** The options of the text expectations. */
export interface TextOptions {
  readonly ignoreCase?: boolean | undefined
  readonly useInnerText?: boolean | undefined
}

/** Export classification follows the failure's identity, including catches and rethrows outside its operation. */
export type EvidenceKind = "URL" | "Title" | "Value" | "Other" | "SourceURL" | "SourceTitle"

const evidenceKinds = new WeakMap<Expect.ExpectationFailed, EvidenceKind>()

/** First classification wins; recording an enclosing operation can never reclassify its failure. */
export const classifyFailure = (
  error: Expect.ExpectationFailed,
  matcherName: string,
  source?: object
): Expect.ExpectationFailed => {
  if (!evidenceKinds.has(error)) {
    evidenceKinds.set(
      error,
      matcherName === "toHaveURL"
        ? "URL"
        : matcherName === "toHaveTitle"
        ? "Title"
        : (matcherName === "toHaveValue" || matcherName === "toHaveValues")
        ? "Value"
        : Sources.kind(source) ?? "Other"
    )
  }
  return error
}

/** Metadata lives as long as its failure; it does not keep the failure alive or change the public error. */
export const evidenceKind = (error: Expect.ExpectationFailed): EvidenceKind | undefined => evidenceKinds.get(error)

const alternateFailures = new WeakMap<
  Expect.ExpectationFailed,
  { readonly active: Diagnostics.Preset; readonly alternate: Expect.ExpectationFailed }
>()

/** The same failure's locator diagnostics under the preset used for export. */
export const failureForPreset = (error: Expect.ExpectationFailed, preset: Diagnostics.Preset) => {
  const pair = alternateFailures.get(error)
  return pair === undefined || pair.active === preset ? error : pair.alternate
}

const strictObservations = new WeakMap<object, { readonly error: string }>()

/** Keeps both forms of diagnostic evidence without classifying arbitrary values observed from the page. */
const errorObservation = (format: (preset: Diagnostics.Preset) => string) => {
  const local = { error: format("local") }
  const strict = format("strict")
  if (strict !== local.error) strictObservations.set(local, { error: strict })
  return local
}

const reasonObservation = (reason: { readonly message: string }) =>
  errorObservation((preset) => Redaction.errorMessage(reason, reason.message, preset))

const invalidSelectorObservation = (response: Extract<Engine.Response, { _tag: "InvalidSelector" }>) =>
  errorObservation((preset) =>
    `invalid selector ${Redaction.selectorError(response.selector, response.message, preset)}`
  )

/** What a failed expectation says, from what it saw. */
const failure = (
  id: Diagnostics.OperationId,
  subject: string | Redaction.LocatorDescription,
  condition: string,
  started: number,
  history: ReadonlyArray<Diagnostics.ObservedValue>,
  checks: number,
  triggers: ReadonlySet<"initial" | "change" | "interval">,
  explained: Explained = { nearest: Option.none(), suggestions: [] },
  matcherName: string = "that",
  source?: object,
  handlerFailure?: Reason.LocatorHandlerFailed,
  handlerTrigger?: Redaction.LocatorDescription
) => {
  const active = Redaction.presetNow()
  const elapsed = Duration.millis((now() - started) / 1e6)
  const checked = { count: checks, triggeredBy: Array.from(triggers) }
  const make = (preset: Diagnostics.Preset) => {
    const observations = history.map((entry) => {
      const value = entry.value
      const strict = preset === "strict" && typeof value === "object" && value !== null
        ? strictObservations.get(value)
        : undefined
      return strict === undefined ? entry : { ...entry, value: strict }
    })
    const last = Option.fromNullishOr(observations.at(-1))
    return new Expect.ExpectationFailed({
      subject: typeof subject === "string" ? subject : subject[preset],
      condition,
      ...(handlerFailure === undefined ? {} : { handlerFailure }),
      ...(handlerTrigger === undefined ? {} : { handlerTrigger: handlerTrigger[preset] }),
      last,
      history: observations,
      elapsed,
      checks: checked,
      nearest: explained.nearest,
      suggestions: explained.suggestions.map((suggestion) => suggestion[preset]),
      diagnostics: Operation.diagnostics(id, { last })
    })
  }
  const error = make(active)
  if (typeof subject !== "string" || handlerTrigger !== undefined) {
    const alternate = make(active === "local" ? "strict" : "local")
    alternateFailures.set(error, { active, alternate })
  }
  return classifyFailure(error, matcherName, source)
}

/** What a failed expectation says when nothing matched its locator. */
interface Explained {
  readonly nearest: Option.Option<string>
  readonly suggestions: ReadonlyArray<Redaction.LocatorDescription>
}

/** How long explaining a failure may take, past the expectation's deadline. */
const explainBudget = 1000

/**
 * Why a locator matched nothing: the accessibility text of what the longest matching prefix of its steps found,
 * and locators for elements near it with the role it asked for and a close name. Nothing when it matches now.
 */
const explain = (subject: InPage, id: Diagnostics.OperationId): Effect.Effect<Explained> => {
  const none: Explained = { nearest: Option.none(), suggestions: [] }
  if (
    subject.steps.length === 0 ||
    Runtime.pendingNavigation(subject.page.state.getUnsafe(), subject.page.id, subject.page.id) !== undefined
  ) return Effect.succeed(none)
  // After the expectation's deadline, under a budget of its own
  return Effect.flatMap(
    Operation.record,
    (record) =>
      Runtime.send(subject.runtime, subject.page, { op: "explain", steps: subject.steps }, id, record.budget.at)
  ).pipe(
    Operation.apart("Expect.explain", Duration.millis(explainBudget)),
    Effect.map((response): Explained => {
      if (response._tag !== "Explained" || response.matched) return none
      const boundary = subject.steps.findLastIndex((step) => step._tag === "Frame" || step._tag === "AnyFrame")
      const frames = subject.steps.slice(0, boundary + 1)
      const last = subject.steps.slice(boundary + 1)
      return {
        nearest: Option.fromNullishOr(response.nearest),
        suggestions: response.suggestions.map((suggestion) => {
          const steps: ReadonlyArray<Engine.Step> = [...frames, ...last.slice(0, response.prefix), {
            _tag: "Role",
            role: suggestion.role,
            name: { _tag: "String", value: suggestion.name, exact: true },
            description: null,
            includeHidden: false
          }]
          return Redaction.makeLocatorDescription(
            `page.${describeSteps(steps)}`,
            `page.${describeSteps(steps, "strict")}`
          )
        })
      }
    }),
    Effect.orElseSucceed(() => none)
  )
}

interface InPage {
  readonly runtime: Runtime.Runtime
  readonly page: Model.PageEntry
  /** The grant the subject's handle was made under. */
  readonly grant: Option.Option<Access.Grant>
  readonly steps: ReadonlyArray<Engine.Step>
  readonly description: string | Redaction.LocatorDescription
}

/** An expectation on a locator, in its page. */
export const expectLocator = (
  subject: Locator.ReadonlyLocator,
  expectation: Engine.Expectation,
  matcherName: string,
  condition: string
) =>
  Effect.suspend(() => {
    if (!Locator.isLocator(subject)) return Effect.die(new Error("Expect: not a locator of this library"))
    const { diagnosticDescription: description, owner, steps } = subject as LocatorImpl
    return expectIn(
      { runtime: owner.runtime, page: owner.page, grant: owner.grant, steps, description },
      expectation,
      matcherName,
      condition
    )
  })

/**
 * An expectation that waits in the page: rounds of up to a second, each checking once
 * and then again on each change the page makes, until it holds or the deadline ends.
 */
export const expectIn = (subject: InPage, expectation: Engine.Expectation, matcherName: string, condition: string) =>
  expectUsing(subject, expectation, matcherName, condition, (cap, record, provisional) =>
    subject.page.execution.expect(
      subject.runtime,
      subject.page,
      { op: "expect", steps: subject.steps, expectation, cap, ...(provisional ? { provisional } : {}) },
      record.id,
      record.budget.at
    ))

const expectUsing = (
  subject: InPage,
  expectation: Engine.Expectation | Engine.CooperativeURLRequest["expectation"],
  matcherName: string,
  condition: string,
  execute: (
    cap: number,
    record: Operation.Record,
    provisional: boolean
  ) => Effect.Effect<Engine.Response, Execution.Failure>
) =>
  Effect.gen(function*() {
    yield* Access.check(subject.grant)
    const record = yield* Operation.record
    const id = record.id
    const started = now()
    const history: Array<Diagnostics.ObservedValue> = []
    const triggers = new Set<"initial" | "change" | "interval">(["initial"])
    let checks = 0
    // Whether the last observation is provisional, so the next round answers with the first complete one
    let provisional = false
    // The locator handler trigger whose wait to be hidden the deadline ended, if one's did, kept on the operation
    const handlerTrigger = () => record.handlerWait
    const failed = (handlerFailure?: Reason.LocatorHandlerFailed, skipExplain = false) =>
      Effect.flatMap(
        // A count or absence is about matching nothing, and a title has no locator: nothing to explain
        skipExplain || handlerFailure !== undefined || expectation._tag === "Count" || expectation._tag === "Hidden" ||
          expectation._tag === "Detached" || expectation._tag === "Title" || expectation._tag === "URL"
          ? Effect.succeed<Explained>({ nearest: Option.none(), suggestions: [] })
          : explain(subject, id),
        (explained) =>
          Effect.fail(
            failure(
              id,
              subject.description,
              condition,
              started,
              history,
              checks,
              triggers,
              explained,
              matcherName,
              undefined,
              handlerFailure,
              handlerTrigger()
            )
          )
      )
    while (true) {
      const left = record.left()
      if (left <= 0 && checks > 0) return yield* failed()
      checks++
      const response:
        | Engine.Response
        | { readonly observation: { readonly error: string }; readonly final: boolean }
        | { readonly deadline: boolean; readonly pendingNavigation: boolean } = yield* execute(
          checks === 1 ? 0 : Runtime.roundCap(left),
          record,
          provisional
        ).pipe(
          Effect.map((
            response
          ): Engine.Response | { readonly observation: { readonly error: string }; readonly final: boolean } =>
            response
          ),
          Effect.catch((
            failure
          ): Effect.Effect<
            | { readonly observation: { readonly error: string }; readonly final: boolean }
            | { readonly deadline: boolean; readonly pendingNavigation: boolean },
            Target.TargetGone | Deadline.Timeout | Expect.ExpectationFailed
          > =>
            failure._tag === "Timeout" || failure._tag === "TargetGone" ?
              Effect.fail(failure)
              : failure._tag === "Reason" && failure.reason._tag === "LocatorHandlerFailed" ?
              failed(failure.reason)
              : failure._tag === "Gone"
              ? Effect.fail(failure.error)
              : failure._tag === "Deadline"
              ? Effect.sync(() => {
                if (failure.pendingNavigation === true && failure.hint !== undefined) {
                  Operation.appendObservation(history, { error: failure.hint })
                }
                return { deadline: true, pendingNavigation: failure.pendingNavigation === true }
              })
              // A dialog nothing will decide holds the page until someone else decides it
              : Effect.succeed({
                observation: reasonObservation(failure.reason),
                final: failure.reason._tag === "PromptBlocking"
              })
          )
        )
      if ("deadline" in response) return yield* failed(undefined, response.pendingNavigation)
      provisional = !("observation" in response) && response._tag === "Expected" && response.provisional === true
      if ("observation" in response) {
        Operation.appendObservation(history, response.observation)
        if (response.final) return yield* failed()
        continue
      }
      switch (response._tag) {
        case "Expected":
          Operation.appendObservation(history, response.observed)
          if (response.changed) triggers.add("change")
          if (response.passed) return
          break
        case "InvalidSelector":
          // A selector that doesn't parse never will
          Operation.appendObservation(history, invalidSelectorObservation(response))
          return yield* failed()
        case "Strict":
          // An iframe on the way matches more than one element: waiting may narrow it
          Operation.appendObservation(history, { error: `an iframe on the way matches ${response.count} elements` })
          break
        case "StaleRef":
          // A ref never rebinds, so waiting can't mend it
          Operation.appendObservation(history, { error: `stale ref (${response.why})` })
          return yield* failed()
        case "Final":
          // An iframe on the way that isn't one never will be
          Operation.appendObservation(history, { error: `${response.final.element} on the way isn't an iframe` })
          return yield* failed()
        default:
          Operation.appendObservation(history, { error: `unexpected answer ${response._tag}` })
      }
    }
  }).pipe(Operation.named(`Expect.${matcherName}`, {
    attributes: { "browser.page.id": subject.page.id, "browser.subject": subject.description }
  }))

/** An expectation on a `Watchable`: its value now, then each change, until it holds or the deadline ends. */
export const watching = <A>(
  subject: Watchable.Watchable<A>,
  holds: (value: A) => boolean,
  matcherName: string,
  description: string,
  condition: string,
  attributes: Readonly<Record<string, unknown>> = {}
): Effect.Effect<void, Expect.ExpectationFailed | Target.TargetGone> =>
  Effect.gen(function*() {
    const record = yield* Operation.record
    const id = record.id
    const started = now()
    const history: Array<Diagnostics.ObservedValue> = []
    const triggers = new Set<"initial" | "change" | "interval">(["initial"])
    let checks = 0
    const found = yield* subject.changes.pipe(
      Stream.filter((value) => {
        checks++
        if (checks > 1) triggers.add("change")
        Operation.appendObservation(history, value)
        return holds(value)
      }),
      Stream.runHead,
      BrowserClock.until(record.budget.at)
    )
    if (Option.isSome(found) && Option.isSome(found.value)) return
    return yield* Effect.fail(
      failure(id, description, condition, started, history, checks, triggers, undefined, matcherName, subject)
    )
  }).pipe(Operation.named(`Expect.${matcherName}`, { attributes: { ...attributes, "browser.subject": description } }))

/** When an expectation checks again, as `Expect.withChecks` sets it, the one way it is set: every 100 ms unless set. */
export const CheckCadence = Context.Reference<Expect.Checks>("@usestrider/browser/Expect/CheckCadence", {
  defaultValue: () => ({ _tag: "Interval", interval: "100 millis" })
})

/** An interval's milliseconds when it is positive and finite, the only intervals a check can wait. */
export const intervalMillis = (input: Duration.Input): number | undefined => {
  const decoded = Duration.fromInput(input)
  if (Option.isNone(decoded)) return undefined
  const millis = Duration.toMillis(decoded.value)
  return Number.isFinite(millis) && millis > 0 ? millis : undefined
}

/** An interval as a failure names it. */
export const showInterval = (input: Duration.Input): string => {
  try {
    return typeof input === "string"
      ? JSON.stringify(input)
      : Duration.isDuration(input)
      ? String(input)
      : JSON.stringify(input) ?? String(input)
  } catch {
    return String(input)
  }
}

/**
 * The waits between an expectation's checks, as `Expect.withChecks` set them: `arm` before each check, so a change
 * during it wakes the wait after it at once; `wait` up to `cap` milliseconds for the next; `release` on every exit.
 * A wait that can't reach its page is a reason the expectation ends, or the page's `TargetGone`.
 */
/** Why a wait on a page's changes couldn't be made: what no further check mends. */
type WaitReason = Reason.Unsupported | Reason.BackendFailure | Reason.PromptBlocking

const isWaitReason = (u: unknown): u is WaitReason =>
  u instanceof Reason.Unsupported || u instanceof Reason.BackendFailure || u instanceof Reason.PromptBlocking

interface Rechecks {
  readonly arm: Effect.Effect<void, Target.TargetGone | WaitReason>
  /** Whether the next check is due: a change came, or the interval passed. */
  readonly wait: (cap: number) => Effect.Effect<boolean, Target.TargetGone | WaitReason>
  readonly release: Effect.Effect<void>
}

const rechecks = (
  checks: Expect.Checks,
  record: Operation.Record,
  onDeadline?: (hint: string) => void
): Rechecks => {
  if (checks._tag === "Interval") {
    const interval = intervalMillis(checks.interval)
    if (interval === undefined) {
      throw new Error(`Expect.withChecks: the interval ${showInterval(checks.interval)} isn't positive and finite`)
    }
    // On the browser's clock: Effect's would stop under TestClock (QUIRKS.md, Q235)
    return {
      arm: Effect.void,
      wait: (cap) => Effect.as(record.clock.sleep(Math.min(interval, cap)), cap >= interval),
      release: Effect.void
    }
  }
  const { entry, grant, runtime } = Handles.page(checks.page)
  const signals: Engine.ChangeSignals = checks._tag === "AnimationFrame" ? "frames" : "mutations"
  const owned: Array<OwnedWatch> = []
  const waits = changeWatcher(runtime, entry, [], record.id, record.budget.at, owned, signals)
  // A page handle whose access was released does nothing more in the page: checked before every request
  const send = (cap: number) =>
    Access.check(grant).pipe(
      Effect.andThen(waits(cap)),
      // An answer that isn't a watch's is a change: what happened since the last is unknown
      Effect.map(({ response }) => response._tag !== "Watching" || response.changed),
      Effect.catch((failure): Effect.Effect<boolean, Target.TargetGone | WaitReason> =>
        Target.isTargetGone(failure)
          ? Effect.fail(failure)
          : failure._tag === "Deadline"
          ? Effect.sync(() => {
            if (failure.pendingNavigation === true && failure.hint !== undefined) onDeadline?.(failure.hint)
            return false
          })
          : failure._tag === "Gone"
          ? Effect.fail(failure.error)
          : Effect.fail(failure.reason)
      )
    )
  return {
    arm: Effect.asVoid(Effect.suspend(() => send(0))),
    wait: (cap) => Effect.suspend(() => send(cap)),
    release: releaseWatches(runtime, owned, record.id)
  }
}

/** A watch a `change` request arms, in the document the request was sent to. */
interface OwnedWatch {
  readonly token: string
  readonly document: Target.DocumentId
}

/**
 * Starts the release of each watch in `owned`, emptying it, without waiting for any: a release stays queued while
 * its document can't run it, as behind a dialog or a long script, so an expectation ends at its own exit, not at
 * the release's. A watch its release never reaches expires in the page after 60 seconds.
 */
const releaseWatches = (runtime: Runtime.Runtime, owned: Array<OwnedWatch>, id: Diagnostics.OperationId) =>
  Effect.suspend(() => Effect.forEach(owned.splice(0), (watch) => releaseWatch(runtime, watch, id), { discard: true }))

/** Starts a watch's release in the model's scope, and returns once it has started. */
const releaseWatch = (runtime: Runtime.Runtime, watch: OwnedWatch, id: Diagnostics.OperationId) =>
  Runtime.releaseInDocument(runtime, watch.document, { op: "unwatch", token: watch.token }, id).pipe(
    Operation.detached,
    Effect.catchCause((cause) => Effect.logWarning("Expectation watch cleanup failed", cause)),
    Effect.forkIn(runtime.model.scope, { startImmediately: true }),
    Effect.asVoid
  )

/**
 * A sequence of waits on a document's change signals, each reading the watch the one before armed. Each request
 * names the watch it arms, and that watch joins `owned` for each document the request is sent to before it is
 * sent, so one whose answer never arrives, as when the wait is interrupted or cut by the deadline, is still
 * released. A watch the answer shows consumed leaves `owned`; one armed in a document the wait didn't end in
 * leaves `owned` once its release has started.
 */
const changeWatcher = (
  runtime: Runtime.Runtime,
  page: Model.PageEntry,
  steps: ReadonlyArray<Engine.Step>,
  id: Diagnostics.OperationId,
  at: Parameters<typeof Runtime.sendRouted>[4],
  owned: Array<OwnedWatch>,
  signals: Engine.ChangeSignals | undefined
) => {
  let token: string | null = null
  return (cap: number) =>
    Effect.suspend(() => {
      const read = token
      const next = crypto.randomUUID()
      const request: Engine.Request = {
        op: "change",
        steps,
        token: read,
        next,
        cap: Runtime.roundCap(cap),
        ...(signals === undefined ? {} : { signals })
      }
      return Runtime.sendRouted(runtime, page, request, id, at, (document) => {
        owned.push({ token: next, document })
      }).pipe(
        Effect.flatMap((answer) => {
          const { response, routed } = answer
          const stale: Array<OwnedWatch> = []
          if (response._tag === "Watching") {
            for (let index = owned.length - 1; index >= 0; index--) {
              const watch = owned[index]!
              if (watch.token !== read && watch.token !== next) continue
              // The watch read is consumed where the wait ended; the next is armed there and nowhere else
              if (watch.token === next && watch.document === routed.document) continue
              // A stale watch stays owned until its release starts, so an interruption before then leaves it to `release`
              if (watch.document !== routed.document) stale.push(watch)
              else owned.splice(index, 1)
            }
          }
          token = response._tag === "Watching" ? next : null
          return Effect.as(
            Effect.forEach(stale, (watch) =>
              Effect.tap(releaseWatch(runtime, watch, id), () =>
                Effect.sync(() => {
                  const index = owned.indexOf(watch)
                  if (index >= 0) owned.splice(index, 1)
                })), { discard: true }),
            answer
          )
        })
      )
    })
}

/**
 * An expectation on any other effect: run again as `Expect.withChecks` set, until its value holds or the deadline ends.
 * The subject runs under the expectation's deadline, so a check still running at it, or failing with it, is a
 * check that didn't finish, and the expectation fails with what the others saw.
 */
export const polling = Operation.fn("Expect.that")(
  function*<A, E, R>(subject: Effect.Effect<A, E, R>, condition: Condition.Condition<A>) {
    const record = yield* Operation.record
    const id = record.id
    const budget = record.budget
    const cadence = yield* Effect.service(CheckCadence)
    const waits = rechecks(cadence, record)
    const trigger = cadence._tag === "Interval" ? "interval" : "change"
    const started = now()
    const history: Array<Diagnostics.ObservedValue> = []
    const triggers = new Set<"initial" | "change" | "interval">(["initial"])
    let checks = 0
    const failed = () =>
      failure(
        id,
        "the subject",
        ConditionImpl.describe(condition),
        started,
        history,
        checks,
        triggers,
        undefined,
        "that",
        subject
      )
    /** A wait the page refused: the observation, and the end, since no check after it would be woken. */
    const refused = (reason: WaitReason) => {
      Operation.appendObservation(history, { error: reason.message })
      return Effect.fail(failed())
    }
    return yield* Effect.gen(function*() {
      while (true) {
        checks++
        // Armed before the check, so a change while it runs wakes the wait after it at once
        yield* waits.arm.pipe(Effect.catchIf(isWaitReason, refused))
        const checked = yield* Operation.under(subject, budget.at).pipe(
          Effect.map(Option.some),
          // A shorter deadline inside the subject is the subject's own failure
          Effect.catchIf(
            (error: E) => Deadline.isTimeout(error) && record.left() <= 0,
            () => Effect.succeedNone
          ),
          BrowserClock.timeoutOn(record.clock, record.left()),
          Effect.map(Option.flatten)
        )
        if (Option.isNone(checked)) {
          // A check cut off at the deadline is the observation only when no check completed
          if (history.length === 0) {
            Operation.appendObservation(history, { error: "a check was still running at the deadline" })
          }
          return yield* Effect.fail(failed())
        }
        Operation.appendObservation(history, checked.value)
        if (ConditionImpl.holds(condition, checked.value)) return
        const left = record.left()
        if (left <= 0) return yield* Effect.fail(failed())
        triggers.add(trigger)
        // Each wait is capped by the time left, so a page that renders no frames ends at the deadline; one that ends
        // with no change waits again, so no check runs without one
        while (!(yield* waits.wait(record.left()).pipe(Effect.catchIf(isWaitReason, refused)))) {
          if (record.left() <= 0) return yield* Effect.fail(failed())
        }
        // Never start a check with no time left: the last completed one is the observation
        if (record.left() <= 0) return yield* Effect.fail(failed())
      }
    }).pipe(Effect.ensuring(waits.release))
  }
)

/** The page's URL is expected to match: checked on each change of it. */
export const toHaveURL = (page: Page.ReadonlyPage, expected: string | RegExp, options?: URLOptions | undefined) =>
  Effect.suspend(() => {
    const waitUntil = NavigationOptions.readinessOptions(options, "commit")
    if (waitUntil instanceof Reason.InvalidInput) {
      return Effect.die(new Error(`Expect.toHaveURL: ${waitUntil.message}`))
    }
    return Handles.page(page).entry.execution.url(page, expected, { ignoreCase: options?.ignoreCase, waitUntil })
  })

/** The options of `toHaveURL`. */
export interface URLOptions {
  readonly ignoreCase?: boolean | undefined
  readonly waitUntil?: PageNavigation.LoadState | undefined
}

/** The readiness a document must have reached for `waitUntil`; `undefined` for `"commit"`, which needs none. */
const readinessFor = (waitUntil: PageNavigation.LoadState | undefined): "interactive" | "complete" | undefined => {
  switch (waitUntil) {
    case undefined:
    case "commit":
      return undefined
    case "domContentLoaded":
      return "interactive"
    case "load":
      return "complete"
  }
}

/** What the URL condition says: the URL, its case, and the readiness its document must reach. */
const urlCondition = (expected: string | RegExp, options: URLOptions | undefined) => {
  const readiness = readinessFor(options?.waitUntil)
  return `to have the URL ${show(expected)}${caseShown(options?.ignoreCase)}${
    readiness === undefined ? "" : ` once its document is ${readiness === "complete" ? "loaded" : readiness}`
  }`
}

/** The page's URL with its current document's readiness, as a URL expectation that waits for a load state sees it. */
interface URLReadiness {
  readonly url: string
  readonly readiness: "loading" | "interactive" | "complete"
}

/** The model-only URL watcher used by ordinary dispatch and suppressed callbacks. */
export const watchURL = (page: Page.ReadonlyPage, expected: string | RegExp, options?: URLOptions | undefined) => {
  const url = casedMatcher(expected, true, options?.ignoreCase)
  const matches = (actual: string) =>
    url._tag === "RegExp"
      ? new RegExp(url.source, url.flags).test(actual)
      : url.ignoreCase === true
      ? actual.toLowerCase() === url.value.toLowerCase()
      : actual === url.value
  const condition = urlCondition(expected, options)
  const attributes = { "browser.page.id": page.id }
  const readiness = readinessFor(options?.waitUntil)
  if (readiness === undefined) return watching(page.url, matches, "toHaveURL", `page ${page.id}`, condition, attributes)
  // The URL and its document's readiness change together in the page's status, so each change is judged as one:
  // a document replaced while waiting starts again at `loading`
  const { entry } = Handles.page(page)
  const status = Watchables.make({
    ref: entry.state,
    project: ({ status }: Model.PageState): Option.Option<URLReadiness> =>
      status._tag === "Open"
        ? Option.some({ url: status.url, readiness: status.document.readiness })
        : Option.none(),
    ended: ({ status }: Model.PageState) => status._tag === "Closed" ? Option.some(status.reason) : Option.none(),
    target: { _tag: "Page", id: page.id },
    operation: "Expect.toHaveURL"
  })
  return watching(
    status,
    (actual: URLReadiness) =>
      matches(actual.url) &&
      (readiness === "interactive" ? actual.readiness !== "loading" : actual.readiness === readiness),
    "toHaveURL",
    `page ${page.id}`,
    condition,
    attributes
  )
}

/** Page-bound URL assertions on opted-in pages use the cooperative check/retry boundary. */
export const handlerURL = (
  page: Page.ReadonlyPage,
  expected: string | RegExp,
  options: URLOptions | undefined,
  execute: (
    request: Engine.CooperativeURLRequest,
    record: Operation.Record
  ) => Effect.Effect<Engine.Response, Execution.Failure>
) => {
  const { entry, runtime } = Handles.page(page)
  const readiness = readinessFor(options?.waitUntil)
  const expectation: Engine.CooperativeURLRequest["expectation"] = {
    _tag: "URL",
    expected: casedMatcher(expected, true, options?.ignoreCase),
    ...(readiness === undefined ? {} : { readiness })
  }
  // Reading the URL is an observe operation, including on a formerly borrowed handle.
  return expectUsing(
    { runtime, page: entry, grant: Option.none(), steps: [], description: `page ${page.id}` },
    expectation,
    "toHaveURL",
    urlCondition(expected, options),
    (cap, record) => execute({ op: "expect", steps: [], expectation, cap }, record)
  )
}

/** The page's title is expected to match, in the page. */
export const toHaveTitle = (page: Page.ReadonlyPage, expected: string | RegExp) => {
  const { entry, grant, runtime } = Handles.page(page)
  return expectIn(
    { runtime, page: entry, grant, steps: [], description: `page ${page.id}` },
    { _tag: "Title", expected: matcher(expected, true) },
    "toHaveTitle",
    `to have the title ${show(expected)}`
  )
}

// ── The matchers' expectations: what each public matcher expects of its subject ──────────────────────────

const stateOf = (
  tag:
    | "Attached"
    | "Detached"
    | "Visible"
    | "Hidden"
    | "Enabled"
    | "Disabled"
    | "Focused"
    | "Editable"
    | "Empty"
) =>
(matcherName: string, condition: string) =>
(locator: Locator.ReadonlyLocator) => expectLocator(locator, { _tag: tag }, matcherName, condition)

export const toBeAttached = stateOf("Attached")("toBeAttached", "to be attached")
export const toBeDetached = stateOf("Detached")("toBeDetached", "to be detached")
export const toBeVisible = stateOf("Visible")("toBeVisible", "to be visible")
export const toBeHidden = stateOf("Hidden")("toBeHidden", "to be hidden")
export const toBeEnabled = stateOf("Enabled")("toBeEnabled", "to be enabled")
export const toBeDisabled = stateOf("Disabled")("toBeDisabled", "to be disabled")
/** The types exclude `checked` beside `indeterminate: true`; a call that gets past them dies. */
export const toBeChecked = (locator: Locator.ReadonlyLocator, options?: Expect.CheckedOptions | undefined) =>
  Effect.suspend(() => {
    if (options?.indeterminate === true && options.checked !== undefined) {
      return Effect.die(new Error("Expect.toBeChecked: indeterminate can't be combined with checked"))
    }
    const expected = options?.indeterminate === true
      ? "indeterminate"
      : options?.checked === false
      ? "unchecked"
      : "checked"
    return expectLocator(locator, { _tag: "Checked", expected }, "toBeChecked", `to be ${expected}`)
  })
export const toBeFocused = stateOf("Focused")("toBeFocused", "to have focus")
export const toBeEmpty = stateOf("Empty")("toBeEmpty", "to be empty")
export const toBeEditable = stateOf("Editable")("toBeEditable", "to be editable")

/** A text expectation's entries, and how its condition names them and its options. */
const textExpectation = (
  expected: string | RegExp | ReadonlyArray<string | RegExp>,
  exact: boolean,
  options: TextOptions | undefined
) => {
  const list = Array.isArray(expected)
  const all = (list ? expected : [expected]) as ReadonlyArray<string | RegExp>
  const useInnerText = options?.useInnerText ?? false
  return {
    expected: all.map((each) => casedMatcher(each, exact, options?.ignoreCase)),
    list,
    useInnerText,
    shown: `${list ? `[${all.map(show).join(", ")}]` : show(all[0]!)}${caseShown(options?.ignoreCase)}${
      useInnerText ? " in its rendered text" : ""
    }`
  }
}

export const toHaveText = (
  locator: Locator.ReadonlyLocator,
  expected: string | RegExp | ReadonlyArray<string | RegExp>,
  options?: TextOptions | undefined
) => {
  const { shown, ...text } = textExpectation(expected, true, options)
  return expectLocator(locator, { _tag: "Text", ...text }, "toHaveText", `to have the text ${shown}`)
}

export const toHaveClass = (
  locator: Locator.ReadonlyLocator,
  expected: string | RegExp | ReadonlyArray<string | RegExp>
) => {
  const list = Array.isArray(expected)
  const all = (list ? expected : [expected]) as ReadonlyArray<string | RegExp>
  return expectLocator(
    locator,
    { _tag: "Class", expected: all.map((each) => matcher(each, true)), list },
    "toHaveClass",
    `to have the class ${list ? `[${all.map(show).join(", ")}]` : show(all[0]!)}`
  )
}

/** A class string's names, split on ASCII whitespace as the `class` attribute is. */
const classNames = (classes: string): ReadonlyArray<string> =>
  classes.split(/[\t\n\f\r ]+/).filter((name) => name !== "")

export const toContainClass = (locator: Locator.ReadonlyLocator, expected: string | ReadonlyArray<string>) => {
  const list = Array.isArray(expected)
  const all = (list ? expected : [expected]) as ReadonlyArray<string>
  return expectLocator(
    locator,
    { _tag: "ContainsClass", expected: all.map(classNames), list },
    "toContainClass",
    `to contain the class ${list ? `[${all.map(show).join(", ")}]` : show(all[0]!)}`
  )
}

export const toContainText = (
  locator: Locator.ReadonlyLocator,
  expected: string | RegExp | ReadonlyArray<string | RegExp>,
  options?: TextOptions | undefined
) => {
  const { shown, ...text } = textExpectation(expected, false, options)
  return expectLocator(locator, { _tag: "ContainsText", ...text }, "toContainText", `to contain the text ${shown}`)
}

export const toHaveValue = (locator: Locator.ReadonlyLocator, expected: string | RegExp) =>
  expectLocator(
    locator,
    { _tag: "Value", expected: matcher(expected, true) },
    "toHaveValue",
    `to have the value ${show(expected)}`
  )

export const toHaveValues = (locator: Locator.ReadonlyLocator, expected: ReadonlyArray<string | RegExp>) =>
  expectLocator(
    locator,
    { _tag: "Values", expected: expected.map((value) => matcher(value, true)) },
    "toHaveValues",
    `to have the values [${expected.map(show).join(", ")}]`
  )

export const toHaveRole = (locator: Locator.ReadonlyLocator, expected: string) =>
  expectLocator(
    locator,
    { _tag: "Role", expected },
    "toHaveRole",
    `to have the role ${show(expected)}`
  )

export const toHaveAttribute = (
  locator: Locator.ReadonlyLocator,
  name: string,
  expected?: string | RegExp | undefined,
  options?: { readonly ignoreCase?: boolean | undefined } | undefined
) =>
  expectLocator(
    locator,
    {
      _tag: "Attribute",
      name,
      expected: expected === undefined ? null : casedMatcher(expected, true, options?.ignoreCase)
    },
    "toHaveAttribute",
    `to have the attribute ${name}${
      expected === undefined ? "" : ` ${show(expected)}${caseShown(options?.ignoreCase)}`
    }`
  )

export const toHaveCount = (locator: Locator.ReadonlyLocator, count: number) =>
  expectLocator(
    locator,
    { _tag: "Count", count },
    "toHaveCount",
    `to match ${count} element${count === 1 ? "" : "s"}`
  )

export const toMatchAria = (
  subject: Locator.ReadonlyLocator | Page.ReadonlyPage,
  pattern: AriaPattern.AriaPattern,
  options?: { readonly not?: boolean | undefined } | undefined
) => {
  const data = AriaPatterns.pattern(pattern)
  const not = options?.not ?? false
  const condition = `${not ? "not " : ""}to match ${AriaPatterns.describe(data)}`
  if (Locator.isLocator(subject)) {
    return expectLocator(subject, { _tag: "Aria", pattern: data, document: false, not }, "toMatchAria", condition)
  }
  // A page's pattern is matched from its document node, in the main frame, as its title is read.
  const { entry, grant, runtime } = Handles.page(subject)
  return expectIn(
    { runtime, page: entry, grant, steps: [], description: `page ${subject.id}` },
    { _tag: "Aria", pattern: data, document: true, not },
    "toMatchAria",
    condition
  )
}

export const toBeInViewport = (
  locator: Locator.ReadonlyLocator,
  options?: { readonly ratio?: number | undefined; readonly inViewport?: boolean | undefined } | undefined
) => {
  const ratio = options?.ratio ?? 0
  const inViewport = options?.inViewport ?? true
  return expectLocator(
    locator,
    { _tag: "Viewport", ratio, inViewport },
    "toBeInViewport",
    `to ${inViewport ? "" : "not "}intersect the viewport at ratio ${ratio}`
  )
}
/** An accessible text's matcher: `ignoreCase`, when given, replaces a regular expression's `i` flag. */
const accessibleText = (expected: string | RegExp, ignoreCase: boolean | undefined) => ({
  expected: typeof expected === "string" ? matcher(expected, true) : casedMatcher(expected, true, ignoreCase),
  ignoreCase: ignoreCase === true,
  shown: `${show(expected)}${caseShown(ignoreCase)}`
})

/** Accessible names use the shared engine only when this expectation is requested. */
export const toHaveAccessibleName = (
  locator: Locator.ReadonlyLocator,
  expected: string | RegExp,
  options?: { readonly ignoreCase?: boolean | undefined } | undefined
) => {
  const { expected: text, ignoreCase, shown } = accessibleText(expected, options?.ignoreCase)
  return expectLocator(
    locator,
    { _tag: "AccessibleName", expected: text, ignoreCase },
    "toHaveAccessibleName",
    `to have the accessible name ${shown}`
  )
}

const toHaveAccessible = (
  tag: "AccessibleDescription" | "AccessibleErrorMessage",
  matcherName: string,
  noun: string
) =>
(
  locator: Locator.ReadonlyLocator,
  expected: string | RegExp,
  options?: { readonly ignoreCase?: boolean | undefined; readonly not?: boolean | undefined } | undefined
) => {
  const { expected: text, ignoreCase, shown } = accessibleText(expected, options?.ignoreCase)
  const not = options?.not ?? false
  return expectLocator(
    locator,
    { _tag: tag, expected: text, ignoreCase, not },
    matcherName,
    `${not ? "not " : ""}to have the accessible ${noun} ${shown}`
  )
}

/** Descriptions and error messages are computed only when these expectations run. */
export const toHaveAccessibleDescription = toHaveAccessible(
  "AccessibleDescription",
  "toHaveAccessibleDescription",
  "description"
)

export const toHaveAccessibleErrorMessage = toHaveAccessible(
  "AccessibleErrorMessage",
  "toHaveAccessibleErrorMessage",
  "error message"
)

export const toHaveCSS = (
  locator: Locator.ReadonlyLocator,
  name: string,
  expected: string | RegExp,
  options?: { readonly not?: boolean | undefined; readonly pseudo?: "before" | "after" | undefined }
) =>
  expectLocator(
    locator,
    {
      _tag: "CSS",
      name,
      expected: matcher(expected, true),
      not: options?.not ?? false,
      pseudo: options?.pseudo ?? null
    },
    "toHaveCSS",
    `${options?.not ? "not " : ""}to have the computed CSS ${name}${options?.pseudo ? ` on ::${options.pseudo}` : ""} ${
      show(expected)
    }`
  )

/**
 * A page function is expected to return `true` on a locator's one match: called in the caller's isolated world on
 * each check, as `evaluate` calls it, and checked again after each change the page makes. No match and several are
 * observations; a function that throws fails the expectation at once.
 */
export const toSatisfy = (locator: Locator.ReadonlyLocator, fn: Function, args: ReadonlyArray<unknown>) =>
  Effect.suspend(() => {
    if (!Locator.isLocator(locator)) return Effect.die(new Error("Expect: not a locator of this library"))
    const impl = locator as LocatorImpl
    const { diagnosticDescription: description, owner, steps } = impl
    const subject: InPage = { runtime: owner.runtime, page: owner.page, grant: owner.grant, steps, description }
    const operation = "Expect.toSatisfy"
    const condition = "to satisfy the page function"
    return Effect.gen(function*() {
      yield* Access.check(subject.grant)
      const record = yield* Operation.record
      const id = record.id
      const started = now()
      const history: Array<Diagnostics.ObservedValue> = []
      const triggers = new Set<"initial" | "change" | "interval">(["initial"])
      // Where no world of Strider's own can run the function, no check could pass
      yield* impl.requires(operation, "isolatedWorlds", id)
      let checks = 0
      let pendingNavigationExpired = false
      // The locator handler trigger whose wait to be hidden the deadline ended, if one's did, kept on the operation
      const handlerTrigger = () => record.handlerWait
      const failed = (handlerFailure?: Reason.LocatorHandlerFailed, skipExplain = false) =>
        Effect.flatMap(
          skipExplain || handlerFailure !== undefined
            ? Effect.succeed<Explained>({ nearest: Option.none(), suggestions: [] })
            : explain(subject, id),
          (explained) =>
            Effect.fail(
              failure(
                id,
                description,
                condition,
                started,
                history,
                checks,
                triggers,
                explained,
                "toSatisfy",
                undefined,
                handlerFailure,
                handlerTrigger()
              )
            )
        )
      // Whether the deadline ended a step: the check that didn't finish is no observation
      const cut = <A, E, R>(self: Effect.Effect<A, E, R>) =>
        self.pipe(
          Effect.map(Option.some),
          Effect.catchIf(
            (error: E) => Deadline.isTimeout(error) && record.left() <= 0,
            (error) => {
              if (Deadline.isTimeout(error) && Operation.isPendingNavigationTimeout(error)) {
                pendingNavigationExpired = true
                if (Option.isSome(error.hint)) {
                  Operation.appendObservation(history, { error: error.hint.value })
                }
              }
              return Effect.succeedNone
            }
          )
        )
      const dispatch = subject.page.execution
      // The watches this expectation armed, with the document each was armed in: released on every exit
      const owned: Array<OwnedWatch> = []
      const releaseAll = releaseWatches(subject.runtime, owned, id)
      type Waited =
        | { readonly _tag: "Waited"; readonly changed: boolean }
        | { readonly _tag: "Routed"; readonly response: Engine.Response }
      /**
       * A sequence of waits on the page's change signals: each answers at once when a signal came since the last
       * one answered, which armed the watch it reads. The first only arms.
       */
      const watcher = () => {
        const waits = changeWatcher(subject.runtime, subject.page, steps, id, record.budget.at, owned, undefined)
        return (cap: number) =>
          waits(cap).pipe(
            Effect.map(({ response }): Waited =>
              response._tag === "Watching"
                ? { _tag: "Waited", changed: response.changed }
                : { _tag: "Routed", response }
            ),
            Effect.catch((failure) =>
              failure._tag === "Deadline"
                ? Effect.sync(() => {
                  if (failure.pendingNavigation === true) {
                    pendingNavigationExpired = true
                    if (failure.hint !== undefined) {
                      Operation.appendObservation(history, { error: failure.hint })
                    }
                  }
                  return { _tag: "Waited", changed: false } as Waited
                })
                : Effect.fail(impl.sendFailure(operation, failure, record))
            )
          )
      }
      // The page's locator handlers: a callback's typed failure fails the expectation with it, and its own
      // Timeout or TargetGone is the expectation's, as in the other locator expectations; the expectation's own
      // deadline passing while it waits for them cuts the check off
      type Handled =
        | { readonly _tag: "Handled"; readonly ran: boolean }
        | { readonly _tag: "HandlerFailed"; readonly reason: Reason.LocatorHandlerFailed }
        | { readonly _tag: "Expired" }
      const handle = Effect.suspend(() => dispatch.handle(checks)).pipe(
        Effect.map((ran): Handled => ({ _tag: "Handled", ran })),
        Effect.catch((failure) =>
          failure._tag === "Reason" && failure.reason._tag === "LocatorHandlerFailed"
            ? Effect.succeed<Handled>({ _tag: "HandlerFailed", reason: failure.reason as Reason.LocatorHandlerFailed })
            : failure._tag === "Deadline"
            ? Effect.sync(() => {
              if (failure.pendingNavigation === true) {
                pendingNavigationExpired = true
                if (failure.hint !== undefined) {
                  Operation.appendObservation(history, { error: failure.hint })
                }
              }
              return { _tag: "Expired" } as Handled
            })
            : Effect.fail(impl.sendFailure(operation, failure, record))
        )
      )
      /** An answer for why there isn't one match: whether the expectation goes on, as for its checks. */
      const observe = (response: Engine.Response): boolean => {
        switch (response._tag) {
          case "NoMatch":
            Operation.appendObservation(history, { matches: 0 })
            return true
          case "Strict":
            Operation.appendObservation(history, { matches: response.count })
            return true
          // What no waiting mends ends it, as it ends the other locator expectations
          case "InvalidSelector":
            Operation.appendObservation(history, invalidSelectorObservation(response))
            return false
          case "StaleRef":
            Operation.appendObservation(history, { error: `stale ref (${response.why})` })
            return false
          case "Final":
            Operation.appendObservation(history, { error: `${response.final.element} on the way isn't an iframe` })
            return false
          default:
            Operation.appendObservation(history, { error: `unexpected answer ${response._tag}` })
            return true
        }
      }
      const cutOff = () => {
        if (history.length === 0) {
          Operation.appendObservation(history, { error: "a check was still running at the deadline" })
        }
        return failed(undefined, pendingNavigationExpired)
      }
      /**
       * One check, with the page's handlers run on each change signal while the function is pending, as an
       * in-page round runs them. A handler still running when the result arrives is let finish before the result
       * is used: the result can be what the handler made, as when the function waits for an overlay's dismissal.
       */
      const check = Effect.fnUntraced(function*() {
        const call = cut(impl.satisfying(operation, fn, args))
        if (!dispatch.handlers) return { checked: yield* call, failure: undefined, expired: false }
        const signals = watcher()
        let done = false
        let busy = false
        const servicing = Effect.gen(function*() {
          yield* signals(0)
          for (;;) {
            if (done) return undefined
            if (record.left() <= 0) return yield* Effect.never
            yield* signals(Runtime.roundCap(record.left()))
            if (done) return undefined
            busy = true
            const outcome = yield* handle
            busy = false
            if (outcome._tag === "HandlerFailed") return outcome.reason
            if (outcome._tag === "Expired") return "expired" as const
          }
        })
        // Servicing lives exactly as long as the check, the join of a running handler included: on every exit no
        // handler starts after it, and one mid-run finishes, before the expectation releases its watches
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.flatMap(Effect.forkChild(servicing), (fiber) => {
            const stop = Effect.suspend(() => {
              done = true
              return busy ? Effect.asVoid(Effect.exit(Fiber.join(fiber))) : Effect.asVoid(Fiber.interrupt(fiber))
            })
            return restore(Effect.gen(function*() {
              const raced = yield* Effect.raceFirst(
                Effect.map(call, (checked) => ({ _tag: "Checked" as const, checked })),
                Effect.map(Fiber.join(fiber), (reason) => ({ _tag: "Serviced" as const, reason }))
              )
              done = true
              const reason = raced._tag === "Serviced"
                ? raced.reason
                : busy
                ? yield* Fiber.join(fiber)
                : yield* Effect.as(Fiber.interrupt(fiber), undefined)
              // The deadline passing while the handlers ran cuts the check off, even when the function answered
              // first: the answer can't count, as the handler it may depend on never finished
              return {
                checked: raced._tag === "Checked" ? raced.checked : Option.none(),
                failure: reason === "expired" ? undefined : reason,
                expired: reason === "expired"
              }
            })).pipe(Effect.ensuring(stop))
          })
        )
      })
      const checking = watcher()
      return yield* Effect.gen(function*() {
        // Armed before the first check, so a change while the function runs wakes the next check at once
        yield* checking(0)
        while (true) {
          checks++
          if (pendingNavigationExpired && record.left() <= 0) return yield* failed(undefined, true)
          // Registered locator handlers run before each check, as they do in the other locator expectations' rounds
          const before = yield* handle
          if (before._tag === "HandlerFailed") return yield* failed(before.reason)
          if (before._tag === "Expired") return yield* cutOff()
          // A check the expectation's deadline cut off is one that didn't finish
          const { checked, expired, failure: handlerFailure } = yield* check()
          if (handlerFailure !== undefined) return yield* failed(handlerFailure)
          if (Option.isNone(checked)) return yield* cutOff()
          const outcome = checked.value
          // An answer that arrived before a handler outlived the deadline is evidence, never success
          if (outcome._tag === "Value") {
            Operation.appendObservation(history, outcome.value)
            if (outcome.value === true && !expired) return
          } else if (!observe(outcome.response)) return yield* failed()
          if (expired) return yield* cutOff()
          const left = record.left()
          if (left <= 0) return yield* failed(undefined, pendingNavigationExpired)
          // Answers at once when anything changed since the watch was armed, before this check
          const waited = yield* checking(Runtime.roundCap(left))
          if (waited._tag === "Routed") {
            if (!observe(waited.response)) return yield* failed()
          } else if (waited.changed) triggers.add("change")
          if (record.left() <= 0) return yield* failed(undefined, pendingNavigationExpired)
        }
      }).pipe(Effect.ensuring(releaseAll))
    }).pipe(Operation.named(operation, {
      attributes: { "browser.page.id": subject.page.id, "browser.subject": description }
    }))
  })

/**
 * A JavaScript property of the one match, read in its document's main world at each check and compared here by
 * deep equality, until it holds or the deadline ends. No match, several, and a value that can't come back by value
 * are observations, checked again as `Expect.withChecks` sets.
 */
export const toHaveJSProperty = (
  locator: Locator.Locator,
  path: string,
  expected: unknown,
  options?: { readonly not?: boolean | undefined }
) =>
  Effect.suspend(() => {
    if (!Locator.isLocator(locator)) return Effect.die(new Error("Expect: not a locator of this library"))
    const subject = locator as unknown as LocatorImpl
    const not = options?.not ?? false
    const keys = path.split(".")
    const condition = `${not ? "not " : ""}to have the JavaScript property ${path} ${showValue(expected)}`
    return Effect.gen(function*() {
      yield* Access.check(subject.owner.grant)
      const record = yield* Operation.record
      const id = record.id
      const cadence = yield* Effect.service(CheckCadence)
      const history: Array<Diagnostics.ObservedValue> = []
      const waits = rechecks(cadence, record, (hint) => Operation.appendObservation(history, { error: hint }))
      const trigger = cadence._tag === "Interval" ? "interval" : "change"
      const started = now()
      const triggers = new Set<"initial" | "change" | "interval">(["initial"])
      let checks = 0
      // The locator handler trigger whose wait to be hidden the deadline ended, if one's did, kept on the operation
      const handlerTrigger = () => record.handlerWait
      const failed = (handlerFailure?: Reason.LocatorHandlerFailed) =>
        failure(
          id,
          subject.diagnosticDescription,
          condition,
          started,
          history,
          checks,
          triggers,
          undefined,
          "toHaveJSProperty",
          undefined,
          handlerFailure,
          handlerTrigger()
        )
      const refused = (reason: WaitReason) => {
        Operation.appendObservation(history, { error: reason.message })
        return Effect.fail(failed())
      }
      return yield* Effect.gen(function*() {
        while (true) {
          checks++
          yield* waits.arm.pipe(Effect.catchIf(isWaitReason, refused))
          // The page's locator handlers run before each check, as the engine's expectations run them
          const serviced = yield* subject.owner.page.execution.beforeCheck(checks).pipe(
            Effect.as(undefined),
            Effect.catch((failure) =>
              failure._tag === "Timeout" || failure._tag === "TargetGone"
                ? Effect.fail(failure)
                : failure._tag === "Gone"
                ? Effect.fail(failure.error)
                : Effect.succeed(failure)
            )
          )
          if (serviced !== undefined) {
            if (serviced._tag === "Reason" && serviced.reason._tag === "LocatorHandlerFailed") {
              return yield* Effect.fail(failed(serviced.reason))
            }
            if (serviced._tag === "Deadline") {
              if (serviced.pendingNavigation === true && serviced.hint !== undefined) {
                Operation.appendObservation(history, { error: serviced.hint })
              }
              return yield* Effect.fail(failed())
            }
            Operation.appendObservation(history, reasonObservation(serviced.reason))
            // A dialog nothing will decide holds the page until someone else decides it
            if (serviced.reason._tag === "PromptBlocking") return yield* Effect.fail(failed())
          }
          const checked = yield* subject.readJSProperty(keys).pipe(
            Effect.map((read) =>
              Option.some(
                read._tag === "Unmatched" ? { observed: { matches: read.matches }, passed: false } : {
                  observed: read.value,
                  passed: deepEqual(read.value, expected) !== not
                }
              )
            ),
            Effect.catchTag("LocatorError", (error) =>
              Effect.succeed(Option.some({ observed: reasonObservation(error.reason), passed: false }))),
            // A check the deadline cut off didn't finish: the observations are what the others saw
            Effect.catchIf(
              (error) =>
                Deadline.isTimeout(error) && record.left() <= 0,
              (error) => {
                if (
                  Deadline.isTimeout(error) && Operation.isPendingNavigationTimeout(error) && Option.isSome(error.hint)
                ) {
                  Operation.appendObservation(history, { error: error.hint.value })
                }
                return Effect.succeedNone
              }
            )
          )
          if (Option.isNone(checked)) {
            if (history.length === 0) {
              Operation.appendObservation(history, { error: "a check was still running at the deadline" })
            }
            return yield* Effect.fail(failed())
          }
          Operation.appendObservation(history, checked.value.observed)
          if (checked.value.passed) return
          const left = record.left()
          if (left <= 0) return yield* Effect.fail(failed())
          triggers.add(trigger)
          // Each wait is capped by the time left, so a page that renders no frames ends at the deadline; one that ends
          // with no change waits again, so no check runs without one
          while (!(yield* waits.wait(record.left()).pipe(Effect.catchIf(isWaitReason, refused)))) {
            if (record.left() <= 0) return yield* Effect.fail(failed())
          }
          if (record.left() <= 0) return yield* Effect.fail(failed())
        }
      }).pipe(Effect.ensuring(waits.release))
    }).pipe(Operation.named("Expect.toHaveJSProperty", {
      attributes: {
        "browser.page.id": subject.owner.page.id,
        "browser.subject": subject.diagnosticDescription,
        "browser.property": path
      }
    }))
  })
