/**
 * Page time: the clock a page's scripts read, under your control.
 *
 * One timeline covers a page, or a whole context, across every document and frame, so time doesn't reset when the
 * page navigates: each operation reaches every current document, and a new document starts where the timeline is. One
 * that a timer opens as `adjust`, `setTime`, or `pauseAt` moves the clock starts at the time it is moving to.
 * Readiness checks use the browser's own rendering, so a paused clock never stalls `click`, and nothing advances
 * page time unless you do. Page time never touches Strider's deadlines, and `TestClock` never touches the page.
 * `adjust` and `setTime` mean what they mean on `TestClock`.
 *
 * **Details**
 *
 * The clock is a script Strider runs in each document's main world before the page's own. It replaces `Date`,
 * `performance.now`, the timers, animation frames, `AbortSignal.timeout`, and the functions of `Temporal.Now` that
 * read the time, and `performance.timeOrigin`. A signal from `AbortSignal.timeout` aborts when
 * the clock reaches its time, as a timer fires. Its controls are on a symbol, which a page that lists the window's
 * symbols can find.
 *
 * On a clock installed as controlled, `performance.now()` is the controlled time that has passed in a document,
 * from 0 where the clock reached it, and `performance.timeOrigin` is the clock's time then, which stays put while
 * the clock does. After `pauseAt`, `performance.now()` carries on from where it was instead of starting from 0,
 * and `performance.timeOrigin` becomes the time it counts from. After `resume`, `performance.now()` carries on in
 * real time from where it was, and a clock that was paused keeps the `performance.timeOrigin` of its pause. Controlled
 * time moves by whole milliseconds. On a fixed or offset clock that was never paused,
 * `performance.timeOrigin` is the browser's own, except in a frame whose own document replaced its blank first one,
 * where it stays the first document's, and `performance.now()` counts from it. `performance.now()` runs in real time, and moves forward with the timers when `adjust` moves the clock, or when
 * `setTime` moves an offset clock forward. An offset clock's wall time runs on that same timeline: it reads the
 * browser's own `Date.now()` only where it starts running, which can drift a millisecond or so from
 * `performance.now()` after that. A timer set in controlled time fires when `Date.now()` reaches the time it was set
 * for, across `resume` and `pauseAt`. A timer set while the clock runs is due on `performance.now()`, which can read
 * a fraction of a millisecond: if it's still pending when the clock is paused, its deadline rounds up to the first
 * whole millisecond at or after its original one, which can be 1 ms past the wall time it was set at plus its
 * delay. Animation frames on a fixed or offset clock follow the
 * browser's rendering: moving the clock doesn't run them sooner.
 *
 * Calls on one clock that run at the same time take turns, in the order they start: each applies to the time the
 * one before it left.
 *
 * **Gotchas**
 *
 * - Workers keep real time unless the clock is installed with `workers: true`, which Firefox can't do. CSS
 *   animations and `document.timeline` always keep real time.
 * - A document loaded before `install` gets the clock then; what its scripts read before that keeps real time.
 * - A page's clock and its context's can't both be installed: one timeline covers a page.
 * - On one connection, every handle with control of the same page or context shares its clock: one installed through
 *   a handle is moved through any of them.
 *
 * @stability unstable
 * @since 0.1.0
 */
import type * as DateTime from "effect/DateTime"
import type * as Duration from "effect/Duration"
import type * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Deadline from "./Deadline.ts"
import type * as Declaration from "./Declaration.ts"
import * as Diagnostics from "./Diagnostics.ts"
import * as ReasonCause from "./internal/reasonCause.ts"
import * as Reason from "./Reason.ts"
import type * as Target from "./Target.ts"

/**
 * How the page's clock behaves once installed.
 *
 * **Details**
 *
 * - `fixed`: wall time frozen at `at`; timers still run in real time, and `adjust` fires them sooner.
 * - `offset`: wall time shifted by `by`, truncated toward zero to a whole millisecond; it runs in real time, and
 *   `adjust` and `setTime` move it forward. A `by` that isn't finite, or has a part that isn't, such as
 *   `{ seconds: NaN }`, fails with `InvalidInput`.
 * - `controlled`: wall time, monotonic time, timers, and animation frames move only when you call `adjust` or
 *   `setTime`. `pauseAt` makes any clock controlled, and `resume` makes it run again as an `offset` clock.
 *
 * **Example** (Running a page a week ahead)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const nextWeek = Effect.fn("nextWeek")(function*(page: Page.Page) {
 *   yield* page.clock.install({ mode: "offset", by: "7 days" })
 *   yield* page.goto("https://app.example.com/calendar")
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Mode =
  | { readonly mode: "fixed"; readonly at: DateTime.DateTime.Input }
  | { readonly mode: "offset"; readonly by: Duration.Input }
  | { readonly mode: "controlled"; readonly at: DateTime.DateTime.Input }

/**
 * Settings for `install`.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface InstallOptions {
  /**
   * Whether the pages' dedicated workers get the clock too, on the same timeline: a running worker gets it at
   * once, and a later one before its own script. `adjust`, `setTime`, `pauseAt`, and `resume` reach workers as
   * they reach documents. Fails with `Unsupported` on Firefox (`initScripts.workers`).
   *
   * **Details**
   *
   * On Chromium, `install` first waits for the workers that a page already open and running as Strider attached to
   * it had. Where its deadline passes meanwhile, as where one is in a page or cross-site iframe with a dialog open or a
   * script busy, it fails with `Timeout`, and no page gets the clock. A worker that answers nothing itself, as in a
   * synchronous request, is waited for only until its setup is given up after `Protocol.CommandTimeout`, and is left
   * without the clock.
   *
   * @default false
   */
  readonly workers?: boolean | undefined
}

/**
 * The clock of a page or context.
 *
 * **Example** (Paused application time)
 *
 * ```ts import.meta.vitest
 * import { Expect, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const sessionExpires = Effect.fn("sessionExpires")(function*(page: Page.Page) {
 *   yield* page.clock.install({ mode: "controlled", at: "2026-01-01T09:00:00Z" })
 *   yield* page.goto("https://app.example.com/session")
 *   yield* page.getByRole("button", { name: "Start" }).click()
 *   yield* page.clock.adjust("5 minutes")
 *   yield* page.getByText("Session expired").pipe(Expect.toBeVisible)
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface PageClock {
  /**
   * Installs the clock in every current and later document of the page or context, until the registration is
   * removed or its scope closes. Removing it affects later documents only: a document it reached keeps the clock.
   * Fails with `Conflict` when a clock, installed on a page or on its context, already covers any of the same pages.
   *
   * **Details**
   *
   * A document that opens as `adjust`, `setTime`, or `pauseAt` moves the clock, such as an iframe one of the page's
   * timers adds or a page it redirects to, starts at the time the clock is moving to, so it's ahead of the page that
   * opened it until the operation returns. A timer it sets counts from that time.
   *
   * A page restored from the back/forward cache catches up with a clock installed or moved while it was cached, its
   * frames included: it takes the clock's time and mode, and each timer that came due meanwhile fires once, an interval
   * too, as with `setTime`. A frame the page was waiting for when it was left runs once too, if the clock has since
   * passed its time, the next multiple of 16 ms. A timer that `pageshow` sets is moved with the others, so it can fire
   * as the clock catches up, but it never waits longer than its delay. `page.back()` and `page.forward()` return once
   * that is done, though they can return before it while a dialog is open. After a restore the page starts itself, such
   * as by `history.back()`, it happens soon after, except on Firefox, where such a restore goes unnoticed and the page
   * doesn't catch up. The restored page's own `pageshow` runs first, before the clock catches up. A running clock's
   * timer that came due in real time while the page was cached can fire before that too, even if the clock was paused
   * meanwhile. A timer that fires as the clock catches up reads the clock's time and mode now, the ones the page has
   * once the traversal returns, not those it would have read when it came due. With a context's clock, `page.back()`
   * and `page.forward()` also wait for a clock operation still running in another page, each up to its own deadline. A
   * clock removed and installed again while the page was cached is taken as the new one, with what passed since that
   * install: what the removed one did meanwhile isn't applied.
   *
   * **Example** (Freezing the date)
   *
   * ```ts import.meta.vitest
   * import { Expect, Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const newYearBanner = Effect.fn("newYearBanner")(function*(page: Page.Page) {
   *   yield* page.clock.install({ mode: "fixed", at: "2027-01-01T08:00:00Z" })
   *   yield* page.goto("https://shop.example.com")
   *   yield* page.getByText("Happy New Year").pipe(Expect.toBeVisible)
   * })
   * ```
   */
  install(
    mode: Mode,
    options?: InstallOptions | undefined
  ): Effect.Effect<
    Declaration.Registration,
    Declaration.DeclarationError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope
  >
  /**
   * Advances the clock by `duration`, firing every due timer in order, an interval as often as it falls due.
   *
   * **Details**
   *
   * A controlled clock stays at the time it reaches. An `offset` clock's wall time and `performance.now()` move by
   * `duration`, and it keeps running from there. A `fixed` clock's timers and `performance.now()` move, and its wall
   * time stays put.
   *
   * A fractional duration is rounded up to a whole millisecond. After each timer, the page's queued tasks run:
   * the clock waits for the messages the document posted, to a port or to its window, for as long as it keeps
   * posting them, then for one real timer. A timer those tasks set fires within the same call if it falls due. A timer set
   * by a timer, or by those tasks, with no delay waits 1 ms, so it fires in this call only if that 1 ms is within
   * it. A duration that is negative or isn't finite, or has a part that isn't, fails with `InvalidInput`.
   *
   * **Gotchas**
   *
   * - A timer that throws is reported to the page, as an uncaught error is, and the other timers still run. Once
   *   the clock has reached its time, `adjust` fails with `EvaluationThrown`, naming the first error and the
   *   document it threw in.
   * - Each timer costs real time, for the page's tasks after it: a long adjustment over a frequent interval, such
   *   as a day over a 16 ms animation loop, can outlast the operation's deadline. `setTime` fires each due timer
   *   once instead.
   * - The clock waits while the document keeps posting messages, not for work in other documents, workers, or the
   *   network: a timer set from a frame's reply, a worker's message, or a response can miss the call it falls due
   *   in, and fire in a later one.
   * - A page that keeps posting messages keeps the clock waiting until the operation's deadline. Then the
   *   remaining due timers run without waiting, the clock reaches its time, and `adjust` fails with `Timeout`.
   *
   * **Example** (Letting a toast time out)
   *
   * ```ts import.meta.vitest
   * import { Expect, Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const toastHides = Effect.fn("toastHides")(function*(page: Page.Page) {
   *   yield* page.clock.install({ mode: "controlled", at: "2026-01-01T09:00:00Z" })
   *   yield* page.goto("https://shop.example.com/products/42")
   *   yield* page.getByRole("button", { name: "Add to cart" }).click()
   *   yield* page.getByRole("status").pipe(Expect.toBeVisible)
   *   yield* page.clock.adjust("5 seconds")
   *   yield* page.getByRole("status").pipe(Expect.toBeHidden)
   * })
   * ```
   */
  adjust(duration: Duration.Input): Effect.Effect<void, PageClockError | Target.TargetGone | Deadline.Timeout>
  /**
   * Jumps the clock to `at`; due timers fire at most once.
   *
   * **Details**
   *
   * On a controlled or `offset` clock, a jump forward passes time as `adjust` does: `performance.now()` moves with
   * it, the page's queued tasks run between the timers it fires, and a timer that throws makes it fail with
   * `EvaluationThrown` once the clock is at `at`. A jump back moves only the wall time. An `offset` clock keeps
   * running from `at`. On a `fixed` clock, it sets the frozen wall time, and the timers keep their schedule.
   *
   * **Example** (Jumping past the end of a sale)
   *
   * ```ts import.meta.vitest
   * import { Expect, Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const saleEnds = Effect.fn("saleEnds")(function*(page: Page.Page) {
   *   yield* page.clock.install({ mode: "controlled", at: "2026-11-30T23:59:00Z" })
   *   yield* page.goto("https://shop.example.com/sale")
   *   yield* page.clock.setTime("2026-12-01T00:00:01Z")
   *   yield* page.getByText("The sale has ended").pipe(Expect.toBeVisible)
   * })
   * ```
   */
  setTime(at: DateTime.DateTime.Input): Effect.Effect<void, PageClockError | Target.TargetGone | Deadline.Timeout>
  /**
   * Stops the clock at `at`, making it controlled: from there, time moves only when you call `adjust` or
   * `setTime`, and `resume` runs it again.
   *
   * **Details**
   *
   * The clock jumps to `at` as `setTime` does, so the timers due on the way fire at most once. A timer set before
   * the pause keeps the delay it had left, in controlled time, and `performance.now()` carries on from where it
   * was. A running clock stops at the next whole millisecond, so a timer set in controlled time is still due at the
   * wall time it was due at. A timer set while the clock ran becomes due at the first whole millisecond at or after
   * its deadline on `performance.now()`, which can be 1 ms past the wall time it was set at plus its delay. A time earlier than the clock's own fails with `InvalidInput`, checked against the clock's time when the
   * call starts: on an offset clock, real time can pass `at` before the pause reaches a document, which then stops
   * at `at` a few milliseconds back.
   *
   * **Example** (Pausing a running clock before a deadline)
   *
   * ```ts import.meta.vitest
   * import { Expect, Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const lastMinute = Effect.fn("lastMinute")(function*(page: Page.Page) {
   *   yield* page.clock.install({ mode: "offset", by: 0 })
   *   yield* page.goto("https://shop.example.com/sale")
   *   yield* page.clock.pauseAt("2026-11-30T23:59:00Z")
   *   yield* page.getByText("1 minute left").pipe(Expect.toBeVisible)
   * })
   * ```
   */
  pauseAt(at: DateTime.DateTime.Input): Effect.Effect<void, PageClockError | Target.TargetGone | Deadline.Timeout>
  /**
   * Lets the clock run in real time again, from the time it shows now: it becomes an `offset` clock, and the
   * timers waiting on a controlled clock fire in real time, keeping the delay each had left.
   *
   * **Details**
   *
   * The wall time and `performance.now()` carry on together from where they were, so a timer set in controlled
   * time fires when the wall time reaches the time it is due at, also across a later `pauseAt`. A timer set after
   * `resume` is due on `performance.now()`, which can read a fraction of a millisecond, so after a later `pauseAt` it
   * is due at the next whole millisecond, which can be 1 ms past the wall time it was set at plus its delay.
   *
   * **Example** (Jumping to the next day, then running in real time)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const tomorrow = Effect.fn("tomorrow")(function*(page: Page.Page) {
   *   yield* page.clock.install({ mode: "controlled", at: "2026-06-01T09:00:00Z" })
   *   yield* page.goto("https://app.example.com/calendar")
   *   yield* page.clock.setTime("2026-06-02T09:00:00Z")
   *   yield* page.clock.resume
   * })
   * ```
   */
  readonly resume: Effect.Effect<void, PageClockError | Target.TargetGone | Deadline.Timeout>
}

/**
 * Reason for a clock operation with no clock installed.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class NotInstalled extends Schema.Error<NotInstalled>("@usestrider/browser/PageClock/NotInstalled")({
  _tag: Schema.tag("NotInstalled"),
  hint: Schema.String
}) {
  override get message(): string {
    return `No clock is installed (${this.hint})`
  }
}

/**
 * Schema for the reasons a clock operation can fail.
 *
 * **Example** (Reading the error a page's timer threw)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const pastTheTimers = Effect.fn("pastTheTimers")(function*(page: Page.Page) {
 *   yield* page.clock.adjust("1 minute").pipe(
 *     Effect.catchReason(
 *       "PageClockError",
 *       "EvaluationThrown",
 *       (reason) => Effect.logWarning(`A timer threw: ${reason.exception.message}`)
 *     )
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const PageClockErrorReason = Schema.Union([
  NotInstalled,
  Reason.InvalidInput,
  Reason.EvaluationThrown,
  Reason.BackendFailure
])

/**
 * The reasons a clock operation can fail.
 *
 * @see [Open output](https://usestrider.dev/docs/versioning#open-outputs)
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type PageClockErrorReason = typeof PageClockErrorReason.Type

const PageClockErrorTypeId = "~@usestrider/browser/PageClock/PageClockError"

/**
 * Error for a clock operation that failed.
 *
 * **Example** (Advancing a clock only once it is installed)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const skipAhead = Effect.fn("skipAhead")(function*(page: Page.Page) {
 *   yield* page.clock.adjust("10 minutes").pipe(
 *     Effect.catchReason(
 *       "PageClockError",
 *       "NotInstalled",
 *       (reason) => Effect.logWarning(`No clock to advance: ${reason.hint}`)
 *     )
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category errors
 * @since 0.1.0
 */
export class PageClockError extends Schema.TaggedError<PageClockError>(PageClockErrorTypeId)("PageClockError", {
  operation: Schema.String,
  reason: PageClockErrorReason,
  diagnostics: Diagnostics.Diagnostics
}) {
  readonly [PageClockErrorTypeId] = PageClockErrorTypeId
  override get message(): string {
    return `${this.operation}: ${this.reason.message}`
  }
  override get cause(): unknown {
    return ReasonCause.of(this.reason)
  }
}

/**
 * Checks whether a value is a `PageClockError`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isPageClockError = (u: unknown): u is PageClockError => Predicate.hasProperty(u, PageClockErrorTypeId)
