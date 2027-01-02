/**
 * Errors a page or its workers threw and didn't catch, and promise rejections nothing handled.
 *
 * An exception is reported to its page and its context, as console messages are.
 *
 * On Firefox, a message the browser writes to the console itself, such as a Content Security Policy violation or a
 * request blocked by CORS, arrives here too, with no stack, as Firefox sends it as a script error. On stock WebKit,
 * "Fetch API cannot load … due to access control checks" arrives here too: WebKit sends it on its `javascript`
 * channel at level `error`, which is how Strider reads an uncaught exception on WebKit. Each backend's `console`
 * capability says so.
 *
 * @stability unstable
 * @since 0.1.0
 */
import type * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Stream from "effect/Stream"
import * as ConsoleMessage from "./ConsoleMessage.ts"
import type * as Deadline from "./Deadline.ts"
import * as UncaughtExceptionImpl from "./internal/uncaughtException.ts"
import * as MonotonicInstant from "./MonotonicInstant.ts"
import type * as Page from "./Page.ts"
import type * as Subscription from "./Subscription.ts"
import * as Target from "./Target.ts"
import type * as UserContext from "./UserContext.ts"

/**
 * One uncaught error or unhandled rejection.
 *
 * **Details**
 *
 * - `kind` is `"thrown"` or `"unhandledRejection"`, or `"unknown"` where the browser reports both the same way, as
 *   Firefox does (`exceptions.kind`).
 * - `name` and `message` are what the error's `name` and `message` read in the page, so a subclass that sets no
 *   `name` of its own reads as its parent's, such as `Error`, except on Chromium (see Gotchas). Each is read from
 *   what the browser sends with the error, without running code in the page, so an error is reported at once, even
 *   while the page shows a dialog or runs a long script.
 * - A thrown value that isn't an `Error`, such as a string, `undefined`, `null` or a plain object, reads as an
 *   `Error` whose `message` is the value as text, such as `"undefined"`.
 * - `stack` is the error's stack in the format Chromium writes `error.stack` in, on every browser: the error's text,
 *   such as `TypeError: message`, then a line for each frame, `    at fn (url:line:column)`, or `    at url:line:column`
 *   for a script's top level. Chromium's is the page's own where it sends what was thrown; elsewhere, and on Chromium
 *   for a script from another origin or a timer that evaluated code started, it is written from the browser's reported
 *   frames (keeping a script's `sourceURL` name even when it isn't an absolute URL, where `stackTrace` has no `url`),
 *   so its lines and columns are that browser's. A thrown value that isn't an `Error`, such as a string, has none,
 *   except where the browser doesn't say what was thrown (Gotchas).
 * - `stackTrace` is the stack it was thrown from, the innermost frame first, and empty where the browser sent none.
 * - `location` is where it was thrown: the top frame's, or where there are no frames, as for a script that doesn't
 *   parse, the script's URL, line, and column as the browser reports them. It is `none` where the browser names no
 *   script with a URL.
 *
 * **Gotchas**
 *
 * - Firefox (WebDriver BiDi) and stock WebKit never send the value a script threw, and Chromium doesn't for a script
 *   from another origin loaded without CORS or a timer started by code that `page.evaluate` or
 *   `page.evaluateInMainWorld` ran, such as `setTimeout(() => { throw "oops" })`: they send only the exception's text
 *   (`name: message`) and its frames. Because nothing there tells an `Error` from another thrown value, `name` is what
 *   comes before the first `": "` (cutting a name that contains `": "` there), a thrown `undefined` reads the same as
 *   a thrown string `"undefined"`, and every such exception with frames has a `stack`, written from its frames under
 *   its text — so a thrown string such as `"oops"` reads `oops` (or `uncaught exception: oops` on Firefox) followed by
 *   its frames. Only Chromium where it sends the exception object gives a value that isn't an `Error` no `stack`
 *   (`exceptions.thrownValue`).
 * - Stock WebKit renders a thrown string as itself, an error whose name is empty as its bare message, and an error
 *   whose message is empty as its bare name (the same as a thrown string), so there a name with whitespace in it is
 *   not read as one, an empty name reads as an `Error` whose `message` is the text, an error with an empty message
 *   such as `new TypeError()` reads as `Error` with message `"TypeError"`, and a thrown string such as `"code: text"`
 *   reads as an error named `code`.
 * - Where Chromium sends the exception object, it sends an error's own `name` and `message`, but an inherited `name`
 *   only as the first line of its description of the error, `name: message`. That line names the error's class instead
 *   where the inherited `name` is empty, isn't a string, or is the `Error` a subclass gets: an uncaught
 *   `class ValidationError extends Error {}` reads as `ValidationError` there, and as `Error` on Firefox and stock
 *   WebKit. An inherited `name` containing `": "` is cut there when the error has no own `message`, or when it also
 *   contains the start of a long message (over 100 characters). When the throw-site frames do not match the error's
 *   stack, the shortened stack preview stops before the second frame (or is omitted by preview overflow), and either
 *   the error has no own `message` in its preview (an inherited message or preview overflow) or the text before the
 *   first V8-formatted frame line (`    at …:line:col`) would itself produce the same shortened 100-character message
 *   preview (over 100 characters ending with the same 49 characters, or an exact 100-character literal with `…` at
 *   index 50), trailing V8-formatted message lines cannot be told apart on the wire from duplicated recursive frames
 *   and are cut at the first frame line.
 * - Some exceptions thrown from a `pagehide` handler aren't reported:
 *     - when the page closes, all of them on Firefox and WebKit, and those of its iframes on Chromium
 *     - when the page navigates, all of them on Chromium and Firefox, unless `page.back()` restores the page, which
 *       reports them all
 *     - when the page reloads, all of them on Chromium, and all but a same-site iframe's on Firefox
 *     - when an iframe navigates, all of them on Firefox, and those of a cross-site iframe on Chromium
 *     - when an iframe is removed, all of them on Firefox.
 * - On Chromium, where a page goes back or forward by itself, as with `history.back()`, what a cross-site iframe
 *   throws as the page is restored can be missed if the iframe then leaves that document, unless the page had a
 *   route, a binding, an init script, or an override in force (a viewport aside), or one of its cached iframes had a
 *   request in flight. `page.back()` and `page.forward()` report it.
 *
 * **Example** (Where a page's script failed to parse)
 *
 * ```ts import.meta.vitest
 * import { Page, UncaughtException } from "@usestrider/browser"
 * import { Effect, Option } from "effect"
 *
 * const syntaxErrors = Effect.fn("syntaxErrors")(function*(page: Page.ObservedPage) {
 *   const exceptions = yield* UncaughtException.history(page)
 *   return exceptions.entries
 *     .filter((exception) => exception.name === "SyntaxError")
 *     .map((exception) =>
 *       Option.map(exception.location, ({ url, line }) => `${url}:${line}`)
 *     )
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export class UncaughtException extends Schema.Class<UncaughtException>("@usestrider/browser/UncaughtException")({
  kind: Schema.Literals(["thrown", "unhandledRejection", "unknown"]),
  name: Schema.String,
  message: Schema.String,
  stack: Schema.Option(Schema.String),
  stackTrace: Schema.Array(ConsoleMessage.StackFrame),
  location: Schema.Option(ConsoleMessage.SourceLocation),
  origin: Target.EventOrigin,
  at: MonotonicInstant.MonotonicInstant
}) {}

/**
 * Which uncaught exceptions to match.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Filter {
  /**
   * Match exceptions whose message contains this string or matches this expression.
   *
   * @default any message
   */
  readonly message?: string | RegExp | undefined
}

/**
 * Subscribes to uncaught exceptions and returns the wait: an effect that gives the first match, the same each
 * time it runs.
 *
 * **Example** (The error a broken button throws)
 *
 * ```ts import.meta.vitest
 * import { Page, UncaughtException } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const checkoutError = Effect.fn("checkoutError")(function*(page: Page.Page) {
 *   const thrown = yield* UncaughtException.next(page)
 *   yield* page.getByRole("button", { name: "Checkout" }).click()
 *   const exception = yield* thrown
 *   return `${exception.name}: ${exception.message}`
 * })
 * ```
 *
 * @stability unstable
 * @category subscriptions
 * @since 0.1.0
 */
export const next = <PE = never, PR = never>(
  target: Page.ObservedPage | UserContext.ObservedUserContext,
  filter?: Filter | undefined,
  where?: Subscription.Where<UncaughtException, PE, PR> | undefined
): Effect.Effect<
  Effect.Effect<UncaughtException, PE | Target.TargetGone | Deadline.Timeout>,
  Subscription.SubscriptionError,
  Scope.Scope | PR
> => UncaughtExceptionImpl.next(target, filter, where)

/**
 * Subscribes to uncaught exceptions and emits every match from now on.
 *
 * **Example** (Logging every uncaught error)
 *
 * ```ts import.meta.vitest
 * import { Page, UncaughtException } from "@usestrider/browser"
 * import { Effect, Stream } from "effect"
 *
 * const logExceptions = Effect.fn("logExceptions")(function*(page: Page.ObservedPage) {
 *   const exceptions = yield* UncaughtException.stream(page)
 *   yield* exceptions.pipe(
 *     Stream.runForEach((exception) =>
 *       Effect.logError(`${exception.name}: ${exception.message}`)
 *     ),
 *     Effect.forkScoped
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category subscriptions
 * @since 0.1.0
 */
export const stream = <PE = never, PR = never>(
  target: Page.ObservedPage | UserContext.ObservedUserContext,
  filter?: Filter | undefined,
  where?: Subscription.Where<UncaughtException, PE, PR> | undefined
): Effect.Effect<
  Stream.Stream<UncaughtException, PE | Subscription.EventOverflow | Target.TargetGone>,
  Subscription.SubscriptionError,
  Scope.Scope | PR
> => UncaughtExceptionImpl.stream(target, filter, where)

/**
 * Reads the uncaught exceptions still in the event log; never waits.
 *
 * **Details**
 *
 * An operation returns only after the events the browser sent before answering it have been handled, so what
 * it caused is here once it returns, as far as the browser reported it by then and the log still keeps it.
 * The exception is a target whose state is still being read, as when it has just attached or its events
 * overflowed: its events reach the log once that read completes.
 *
 * **Example** (Errors so far, and whether the log dropped any)
 *
 * ```ts import.meta.vitest
 * import { Page, UncaughtException } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const errorsSoFar = Effect.fn("errorsSoFar")(function*(page: Page.ObservedPage) {
 *   const errors = yield* UncaughtException.history(page)
 *   return { count: errors.entries.length, dropped: errors.dropped }
 * })
 * ```
 *
 * **Example** (What the current document threw)
 *
 * ```ts import.meta.vitest
 * import { Page, UncaughtException } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const thrownHere = Effect.fn("thrownHere")(function*(page: Page.Page) {
 *   yield* page.goto("https://example.com/checkout")
 *   const errors = yield* UncaughtException.history(page, undefined, {
 *     sinceNavigation: true
 *   })
 *   return errors.entries.map((error) => error.message)
 * })
 * ```
 *
 * @stability unstable
 * @category getters
 * @since 0.1.0
 */
export const history = (
  target: Page.ObservedPage | UserContext.ObservedUserContext,
  filter?: Filter | undefined,
  options?: HistoryOptions | undefined
): Effect.Effect<Subscription.History<UncaughtException>, Subscription.SubscriptionError> =>
  UncaughtExceptionImpl.history(target, filter, options)

/**
 * Settings for reading the uncaught exceptions in the event log.
 *
 * **Example** (Counting only the current document's)
 *
 * ```ts import.meta.vitest
 * import { Page, UncaughtException } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const freshErrors = Effect.fn("freshErrors")(function*(page: Page.ObservedPage) {
 *   const options: UncaughtException.HistoryOptions = { sinceNavigation: true }
 *   const errors = yield* UncaughtException.history(page, undefined, options)
 *   return errors.entries.length
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface HistoryOptions {
  /**
   * Read only the uncaught exceptions that came after their page's main frame last loaded a new document. A navigation
   * within the same document, such as to a fragment or through `history.pushState`, doesn't count. On a context,
   * each one is measured against its own page's navigation, and one that belongs to no page, as a service
   * worker's, is kept. `dropped` is 0 when everything the log dropped came before that navigation.
   *
   * @default false
   */
  readonly sinceNavigation?: boolean | undefined
}

/**
 * Empties the event log of uncaught exceptions for a page or a context, so a later `history` reads only what comes after;
 * never waits.
 *
 * **Details**
 *
 * It resets `dropped` to 0 too. It empties only the log of the target it is given: clearing a page's leaves its
 * context's as it is, and clearing a context's leaves its pages'. Subscriptions from `next` and `stream`, and
 * trace recordings, keep their own queues, so they still see every uncaught exception. Nothing is sent to the browser.
 *
 * **Example** (Only what a step throws)
 *
 * ```ts import.meta.vitest
 * import { Page, UncaughtException } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const thrownBySave = Effect.fn("thrownBySave")(function*(page: Page.Page) {
 *   yield* UncaughtException.clearHistory(page)
 *   yield* page.getByRole("button", { name: "Save" }).click()
 *   const errors = yield* UncaughtException.history(page)
 *   return errors.entries.map((error) => error.message)
 * })
 * ```
 *
 * @stability unstable
 * @category mutations
 * @since 0.1.0
 */
export const clearHistory = (
  target: Page.ObservedPage | UserContext.ObservedUserContext
): Effect.Effect<void, Subscription.SubscriptionError> => UncaughtExceptionImpl.clearHistory(target)
