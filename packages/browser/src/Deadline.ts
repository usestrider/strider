/**
 * Time limits for operations: one deadline covers everything an operation does.
 *
 * Inside `within(duration)`, every operation shares that one deadline, and a deadline nested inside it can only be
 * shorter. An operation with no deadline around it gets `DefaultBudget`, counted from when it starts. Deadlines run
 * on the clock the browser runs on: for a real browser, the real monotonic clock, even under `TestClock`.
 *
 * Unlike `Effect.timeout`, nothing interrupts an operation from outside: it reads the time it has left and, when
 * that runs out, fails with its own `Timeout`, which says how far it got, such as whether a click was sent.
 *
 * @stability unstable
 * @since 0.1.0
 */
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import { dual } from "effect/Function"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as Diagnostics from "./Diagnostics.ts"
import * as BrowserClock from "./internal/browserClock.ts"
import * as DurationInput from "./internal/durationInput.ts"
import * as Observations from "./internal/observations.ts"
import type * as MonotonicInstant from "./MonotonicInstant.ts"
import * as Reason from "./Reason.ts"

const readBudget = (input: Duration.Input) =>
  Effect.suspend(() =>
    Option.match(DurationInput.toDeadlineBudget(input), {
      onNone: () =>
        Effect.fail(
          new Reason.InvalidInput({
            input: "deadline budget",
            expected: "a non-negative duration representable in nanoseconds, or positive infinity",
            hint: "Use Infinity, \"Infinity\", or Duration.infinity for an unlimited budget"
          })
        ),
      onSome: Effect.succeed
    })
  )

/**
 * Sets one deadline for the operations and event waits inside an effect.
 *
 * **Details**
 *
 * The deadline is the earlier of the enclosing one and `now + duration`, captured when the effect starts.
 * Every Strider operation inside shares it: three clicks under `within("5 seconds")` have five seconds between them,
 * not five each.
 * Zero sets an immediate deadline. `Infinity`, `"Infinity"`, and `Duration.infinity` leave the enclosing deadline
 * in force and allow unlimited time when there is none. An invalid budget fails with `InvalidInput` before the
 * effect runs, including a negative duration, a non-finite component, or a finite duration that overflows nanoseconds.
 *
 * **Gotchas**
 *
 * An event wait takes the deadline in force where it subscribes, at `next`, not where it is awaited. Put
 * `within` around `next` to give a wait its own budget.
 *
 * Only Strider's operations and the event waits subscribed inside enforce the deadline. Other effects inside, such
 * as `Deferred.await`, `Fiber.join` or `Effect.sleep`, run as long as they take, even after it passes; bound them with
 * `Effect.timeout`. Code inside can still read the time left with `remaining`.
 *
 * **Example** (A shared budget for a checkout)
 *
 * ```ts import.meta.vitest
 * import { Deadline, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const checkout = Effect.fn("checkout")(function*(page: Page.Page) {
 *   yield* page.getByLabel("Card number").fill("4242 4242 4242 4242")
 *   yield* page.getByRole("button", { name: "Pay" }).click()
 * }, Deadline.within("10 seconds"))
 * ```
 *
 * @see {@link withDefaultBudget} for the budget an operation gets when nothing encloses it
 *
 * @stability unstable
 * @category combinators
 * @since 0.1.0
 */
export const within: {
  (duration: Duration.Input): <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E | Reason.InvalidInput, R>
  <A, E, R>(self: Effect.Effect<A, E, R>, duration: Duration.Input): Effect.Effect<A, E | Reason.InvalidInput, R>
} = dual(
  2,
  Effect.fnUntraced(function*<A, E, R>(self: Effect.Effect<A, E, R>, duration: Duration.Input) {
    const { nanos } = yield* readBudget(duration)
    const enclosing = yield* CurrentDeadlineEffect
    const clock = yield* BrowserClockEffect
    const own = clock.now() + nanos
    const deadline = Option.match(enclosing, { onNone: () => own, onSome: (at) => Math.min(at, own) })
    return yield* Effect.provideService(
      self,
      CurrentDeadline,
      Option.some(deadline as MonotonicInstant.MonotonicInstant)
    )
  })
)

/**
 * Sets the budget an operation gets when no deadline encloses it.
 *
 * **Details**
 *
 * Each operation gets the whole budget, counted from when it starts. The default is 30 seconds. A deadline from
 * `within` always wins over this budget, whether it's shorter or longer.
 * Zero gives each operation an immediate deadline. `Infinity`, `"Infinity"`, and `Duration.infinity` give it
 * unlimited time unless a deadline encloses it. The budget follows the same validation as `within` and fails with
 * `InvalidInput` before the effect runs.
 *
 * **Example** (More time for each step of a slow report)
 *
 * ```ts import.meta.vitest
 * import { Deadline, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const nightlyReport = Effect.fn("nightlyReport")(function*(page: Page.Page) {
 *   yield* page.goto("https://app.example.com/reports/nightly")
 *   yield* page.getByRole("button", { name: "Generate" }).click()
 * }, Deadline.withDefaultBudget("2 minutes"))
 * ```
 *
 * @see {@link within} for an explicit deadline
 *
 * @stability unstable
 * @category combinators
 * @since 0.1.0
 */
export const withDefaultBudget: {
  (duration: Duration.Input): <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E | Reason.InvalidInput, R>
  <A, E, R>(self: Effect.Effect<A, E, R>, duration: Duration.Input): Effect.Effect<A, E | Reason.InvalidInput, R>
} = dual(
  2,
  <A, E, R>(self: Effect.Effect<A, E, R>, duration: Duration.Input) =>
    Effect.flatMap(readBudget(duration), ({ duration }) => Effect.provideService(self, DefaultBudget, duration))
)

/**
 * Reads the time left before the enclosing deadline, or `None` when there is none.
 *
 * **Example** (Skipping an optional step when time is short)
 *
 * ```ts import.meta.vitest
 * import { Deadline, Page } from "@usestrider/browser"
 * import { Duration, Effect, Option } from "effect"
 *
 * const placeOrder = Effect.fn("placeOrder")(function*(page: Page.Page) {
 *   yield* page.getByRole("button", { name: "Place order" }).click()
 *   const left = yield* Deadline.remaining
 *   if (Option.exists(left, Duration.isGreaterThan(Duration.seconds(5)))) {
 *     yield* page.getByRole("link", { name: "Download receipt" }).click()
 *   }
 * }, Deadline.within("20 seconds"))
 * ```
 *
 * @stability unstable
 * @category getters
 * @since 0.1.0
 */
export const remaining: Effect.Effect<Option.Option<Duration.Duration>> = Effect.suspend(() =>
  Effect.map(
    Effect.all([CurrentDeadlineEffect, BrowserClockEffect]),
    ([enclosing, clock]) => Option.map(enclosing, (at) => Duration.millis(BrowserClock.millisLeft(clock, at)))
  )
)

/**
 * Reference to the enclosing deadline, if any.
 *
 * **Gotchas**
 *
 * Read it freely, but set it only through `within`, which is what guarantees that nesting only shortens a
 * deadline. Providing it directly could lengthen one.
 *
 * @stability unstable
 * @category references
 * @since 0.1.0
 */
export const CurrentDeadline: Context.Reference<Option.Option<MonotonicInstant.MonotonicInstant>> = Context
  .Reference<Option.Option<MonotonicInstant.MonotonicInstant>>("@usestrider/browser/Deadline/CurrentDeadline", {
    defaultValue: () => Option.none()
  })

const CurrentDeadlineEffect = Effect.service(CurrentDeadline)

const BrowserClockEffect = Effect.service(BrowserClock.CurrentClock)

/**
 * Reference to the budget an operation gets when no deadline encloses it; 30 seconds unless set.
 *
 * **Details**
 *
 * It also bounds closing a page you own, and removing a context Strider created, when its scope closes, whatever
 * deadline encloses the scope: the close waits up to this long for the browser to report the page or the context
 * ended, then stops waiting and leaves it as it is, though the command it sent goes on. Halfway through, a close
 * still waiting logs a warning naming the page or the context and what it waits on: the browser's answer to the
 * command, or the end, or for a context the pages that haven't ended. It warns again if it stops waiting with the
 * page or the context still open.
 *
 * It bounds, too, how long a closing scope waits for a page, context, or virtual authenticator that was still being
 * made when its caller was interrupted or timed out, to close it once it exists: that long after the scope began
 * releasing, or after the creation started if that was later. What the browser makes after that can stay open.
 *
 * @stability unstable
 * @category references
 * @since 0.1.0
 */
export const DefaultBudget: Context.Reference<Duration.Duration> = Context.Reference<Duration.Duration>(
  "@usestrider/browser/Deadline/DefaultBudget",
  { defaultValue: () => Duration.seconds(30) }
)

const TimeoutTypeId = "~@usestrider/browser/Deadline/Timeout"

/**
 * Error for an operation that ran out of time, saying how far it got.
 *
 * **Details**
 *
 * `phase` says how far the operation got:
 *
 * - `"resolving"`: the target was never found.
 * - `"waitingForCondition"`: found, but a check such as `visible` never passed, or a `waitFor` predicate never
 *   held.
 * - `"dispatchedUnconfirmed"`: the input was sent and its effect wasn't confirmed, so it may have happened.
 * - `"postcondition"`: the operation happened, and what it waits for afterwards didn't.
 * - `"waitingForEvent"`: an event wait (`next`) saw no matching event.
 *
 * `history` is what the operation observed, with consecutive repeats dropped, and `last` is the latest of it.
 * A locator action's first readiness round returns early only when its first sample observes a blocker;
 * a sample that only takes the stability baseline keeps waiting in the same round.
 * An incomplete stability baseline adds no evidence; observed blockers and established instability do.
 * Replies must arrive before the deadline to enter history. If none arrives, history can be empty.
 * Late replies cannot change it.
 * `hint` explains common causes, such as a download that started before `Download.next` subscribed, an element
 * that is inert because of an ancestor with the `inert` attribute and a modal dialog that's open, or a pending
 * cross-document navigation the operation was waiting to end (naming its URL, redacted by
 * `Diagnostics.CurrentPreset`, and its `PageNavigation.Id`). A locator action's hint can also say whether it
 * was waiting for another handler to finish, for a handler's callback to finish, or for its trigger to disappear.
 * The hint for the callback or disappearance wait names the trigger. When nothing the operation observed or sent
 * explains the timeout, and the browser left a call unanswered at the deadline, the hint names that
 * call, such as "The browser didn't answer the call into the page before the deadline". An event wait's hint always
 * starts with the event it waited for and what its filter asked, such as
 * `waited for a request whose URL matches "https://example.com/foo.css"`, adding when a `where` predicate also had to
 * accept it. The hint formats the URL pattern under the diagnostics preset in force when the wait subscribes. When
 * an event its filter accepts came before the wait subscribed, the hint names it after that; with a `where`, it says
 * the predicate wasn't checked against that event, since the predicate isn't run at the deadline. The
 * message ends with the hint when there is one, so the failure says what the operation waited on wherever it's
 * printed. Without a hint, it ends with "last observed" and a kind when the `_tag` of `last`'s value is one of the
 * fixed kinds Strider's actions record, such as `NotVisible`, `Inert`, or `InputBusy`. The tag alone decides, so a
 * value recorded with `Operation.observe` is named too when it has one of those tags. Only the kind's name is shown,
 * never the value's other fields, and any other value, tagged or not, stays out of the message and is read from
 * `last`.
 *
 * `url` is the URL the operation was asked to load, such as `Page.goto`'s, and `None` for an operation that loads
 * none. A `Timeout` constructed without it, or decoded from data without it, such as one an earlier release
 * serialized, has `None` too. It is shown as `Diagnostics.CurrentPreset` shows URLs when the operation starts: under
 * the default, `"strict"`, without credentials or fragment and with each query value `REDACTED`; under `"local"`,
 * whole. The message names it after the phase, as in `Page.goto timed out while dispatchedUnconfirmed, navigating to
 * "https://shop.example.com/cart?session=REDACTED"`.
 *
 * **Example** (Recovering when a click may have happened)
 *
 * ```ts import.meta.vitest
 * import { Deadline, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const pay = Effect.fn("pay")(function*(page: Page.Page, recheck: Effect.Effect<void>) {
 *   yield* page.getByRole("button", { name: "Pay" }).click().pipe(
 *     Deadline.within("5 seconds"),
 *     Effect.catchTag(
 *       "Timeout",
 *       (timeout) =>
 *         timeout.phase === "dispatchedUnconfirmed" ? recheck : Effect.fail(timeout)
 *     )
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category errors
 * @since 0.1.0
 */
export class Timeout extends Schema.TaggedError<Timeout>(TimeoutTypeId)("Timeout", {
  operation: Schema.String,
  phase: Schema.Literals([
    "resolving",
    "waitingForCondition",
    "dispatchedUnconfirmed",
    "postcondition",
    "waitingForEvent"
  ]),
  budget: Schema.Duration,
  last: Schema.Option(Diagnostics.ObservedValue),
  history: Schema.Array(Diagnostics.ObservedValue),
  hint: Schema.Option(Schema.String),
  /**
   * The URL the operation was asked to load, as the diagnostics preset showed it when the operation started.
   * Construction and decoding supply `None` when it is omitted.
   *
   * @default Option.none()
   */
  url: Schema.Option(Schema.String).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(Option.none())),
    Schema.withConstructorDefault(Effect.succeed(Option.none()))
  ),
  diagnostics: Diagnostics.Diagnostics
}) {
  readonly [TimeoutTypeId] = TimeoutTypeId
  override get message(): string {
    const phase = `${this.operation} timed out while ${this.phase}`
    const base = Option.isSome(this.url) ? `${phase}, navigating to "${this.url.value}"` : phase
    if (Option.isSome(this.hint)) return `${base}: ${this.hint.value}`
    // Only a kind from Strider's fixed set is named, never a field: any other value can be page or user data
    const kind = Option.match(this.last, { onNone: () => undefined, onSome: ({ value }) => Observations.kindOf(value) })
    return kind === undefined ? base : `${base}: last observed ${kind}`
  }
}

/**
 * Checks whether a value is a `Timeout`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isTimeout = (u: unknown): u is Timeout => Predicate.hasProperty(u, TimeoutTypeId)
