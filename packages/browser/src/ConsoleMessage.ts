/**
 * The messages on a page's console: what the page or its workers write to it, and what the browser writes there
 * itself, such as a Content Security Policy violation, a request blocked by CORS, or a resource that failed to load.
 *
 * The browser's own messages are reported as its developer tools console shows them, one message for each entry, so
 * one failure can be one message on one browser and several on another. On Firefox they arrive as uncaught
 * exceptions instead, as Firefox sends them as script errors. Stock WebKit's "Fetch API cannot load … due to access
 * control checks" arrives as an uncaught exception too: WebKit sends it on its `javascript` channel at level `error`,
 * which is how Strider reads an uncaught exception on WebKit. Each backend's `console.source` capability says which
 * of the browser's own messages it reports.
 *
 * A message's `source` says whether the page wrote it, with a `console` call, or the browser did, and for the
 * browser's own what it is about, such as `security` for a CSP violation or `network` for a failed load.
 *
 * A message is reported to its page and its context: a dedicated worker's messages reach its page, and a shared or
 * service worker's only its context. Each backend's `console` capability says what it reports from workers.
 *
 * A message's `text` is the page's content, so a capture policy applies to it before it leaves the process, as to
 * everything from the page that an agent or an exported trace receives.
 *
 * @stability unstable
 * @since 0.1.0
 */
import type * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Stream from "effect/Stream"
import type * as Deadline from "./Deadline.ts"
import * as ConsoleMessageImpl from "./internal/consoleMessage.ts"
import * as StackFrames from "./internal/stackFrame.ts"
import type * as JSHandle from "./JSHandle.ts"
import * as MonotonicInstant from "./MonotonicInstant.ts"
import type * as Page from "./Page.ts"
import type * as Subscription from "./Subscription.ts"
import * as Target from "./Target.ts"
import * as Url from "./Url.ts"
import type * as UserContext from "./UserContext.ts"

/**
 * Schema for a console message's level.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Level = Schema.Literals(["debug", "log", "info", "warning", "error"])

/**
 * A console message's level.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Level = typeof Level.Type

/**
 * Schema for the `console` method a page called to write a message, by the Console Standard's name.
 *
 * **Details**
 *
 * The names are the Console Standard's on every browser: `warn`, not CDP's `warning`, and `group` and `groupEnd`,
 * not `startGroup` and `endGroup`. A message's `level` is the one its browser reports, which a method doesn't fix:
 * `console.timeEnd` of a timer that doesn't exist writes at `warning` on Chromium and stock WebKit, and at `log` on
 * Firefox.
 *
 * **Gotchas**
 *
 * Browsers send some methods alike, or not at all, so a message can read as another method, or not arrive:
 *
 * - Chromium sends `timeLog` as a plain message, which reads as `log`, and `countReset`, `timeLog`, and `timeEnd` of
 *   a counter or timer that doesn't exist as a warning, which reads as `warn`.
 * - Firefox sends no message for `groupEnd` or `clear`. A counter or timer that doesn't exist keeps its method, at
 *   level `log`.
 * - Stock WebKit sends `timeLog` as it sends `timeEnd`, which it reads as, `count` as a plain message at level
 *   `debug`, which reads as `debug`, and `countReset` of a counter that doesn't exist as a warning, which reads as
 *   `warn`. `timeLog` and `timeEnd` of a timer that doesn't exist read as `timeEnd`, at level `warning`.
 * - `countReset` of a counter that exists writes no message on Chromium and stock WebKit, and `time`, `profile`, and
 *   `profileEnd` write none on any browser.
 *
 * The `console.method` capability says so.
 *
 * **Example** (How many messages a page wrote with each method)
 *
 * ```ts import.meta.vitest
 * import { ConsoleMessage, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const countByMethod = Effect.fn("countByMethod")(
 *   function*(page: Page.ObservedPage) {
 *     const messages = yield* ConsoleMessage.history(page)
 *     const counts = new Map<ConsoleMessage.Method, number>()
 *     for (const message of messages.entries) {
 *       if (message.source._tag === "Page") {
 *         const method = message.source.method
 *         counts.set(method, (counts.get(method) ?? 0) + 1)
 *       }
 *     }
 *     return counts
 *   }
 * )
 * ```
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Method = Schema.Literals([
  "log",
  "debug",
  "info",
  "warn",
  "error",
  "dir",
  "dirxml",
  "table",
  "trace",
  "clear",
  "group",
  "groupCollapsed",
  "groupEnd",
  "assert",
  "count",
  "countReset",
  "time",
  "timeLog",
  "timeEnd",
  "profile",
  "profileEnd"
])

/**
 * The `console` method a page called to write a message.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Method = typeof Method.Type

/**
 * Schema for where in a script a message was written.
 *
 * **Details**
 *
 * `line` and `column` are 1-based, as stack traces print them, and `0` where the browser doesn't know them, as
 * for the column of a syntax error on stock WebKit. The column is where the browser places the call, which differs
 * between engines by a few characters. `scriptId` is the browser's id for the script, which tells apart two scripts
 * at one URL; it is `none` on Firefox, which reports none.
 *
 * **Example** (Where a message was logged, with its script)
 *
 * ```ts import.meta.vitest
 * import { ConsoleMessage, Page } from "@usestrider/browser"
 * import { Effect, Option } from "effect"
 *
 * const loggedAt = Effect.fn("loggedAt")(function*(page: Page.ObservedPage) {
 *   const message = yield* yield* ConsoleMessage.next(page, { level: "error" })
 *   return Option.map(message.location, ({ url, line, column, scriptId }) => ({
 *     at: `${url}:${line}:${column}`,
 *     script: Option.getOrElse(scriptId, () => "unknown")
 *   }))
 * })
 * ```
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const SourceLocation = Schema.Struct({
  url: Url.Url,
  line: Schema.Int,
  column: Schema.Int,
  scriptId: Schema.Option(Schema.String)
})

/**
 * Where in a script a message was written.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type SourceLocation = typeof SourceLocation.Type

/**
 * Schema for one frame of a stack trace: a function that was running, and where in its script.
 *
 * **Details**
 *
 * `functionName` is `""` for code outside any named function, such as a script's top level or an anonymous
 * function. `url` is `none` for a script with no URL, such as code run by `eval` that names no source URL. `line`
 * and `column` are 1-based, as in a `SourceLocation`, and `0` where the browser doesn't know them, as for the
 * native `eval` frame stock WebKit reports. `scriptId` is the browser's id for the script, which tells apart two scripts at one URL,
 * or two evaluated ones; it is `none` on Firefox, which reports none.
 *
 * **Example** (The functions a message was written from)
 *
 * ```ts import.meta.vitest
 * import { ConsoleMessage, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const callers = Effect.fn("callers")(function*(page: Page.ObservedPage) {
 *   const message = yield* yield* ConsoleMessage.next(page, { level: "error" })
 *   return message.stackTrace.map((frame) => frame.functionName || "<anonymous>")
 * })
 * ```
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const StackFrame = StackFrames.StackFrame

/**
 * One frame of a stack trace: a function that was running, and where in its script.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type StackFrame = typeof StackFrame.Type

/**
 * Schema for what a message the browser wrote to the console is about.
 *
 * **Details**
 *
 * One set serves every browser, and a browser's own name for what it sends isn't kept; what maps to none of these is
 * `other`:
 *
 * - `network`: a failed or blocked load, on Chromium and WebKit.
 * - `security`: a Content Security Policy violation or a request CORS blocked, on Chromium and WebKit.
 * - `deprecation`, `intervention` and `violation`: a deprecated feature, a request the browser changed or refused
 *   to protect the user, and a slow handler or forced layout, on Chromium.
 * - `rendering`: what rendering reports, on Chromium and WebKit.
 * - `storage`: what storage reports, on Chromium and WebKit. Chromium's application cache messages are `storage`.
 * - `other`: everything else, such as Chromium's `xml` and `recommendation` messages and WebKit's `css`, `media`
 *   and `content-blocker` ones.
 *
 * **Example** (Counting the browser's messages by category)
 *
 * ```ts import.meta.vitest
 * import { ConsoleMessage, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const countByCategory = Effect.fn("countByCategory")(
 *   function*(page: Page.ObservedPage) {
 *     const messages = yield* ConsoleMessage.history(page)
 *     const counts = new Map<ConsoleMessage.Category, number>()
 *     for (const message of messages.entries) {
 *       if (message.source._tag === "Browser") {
 *         const category = message.source.category
 *         counts.set(category, (counts.get(category) ?? 0) + 1)
 *       }
 *     }
 *     return counts
 *   }
 * )
 * ```
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Category = Schema.Literals([
  "network",
  "security",
  "deprecation",
  "intervention",
  "violation",
  "rendering",
  "storage",
  "other"
])

/**
 * What a message the browser wrote to the console is about.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Category = typeof Category.Type

/**
 * Schema for who wrote a console message: the page, with the `console` method it called in a page or worker, or
 * the browser, with its `category`.
 *
 * **Gotchas**
 *
 * Firefox sends the browser's own messages as script errors, so they arrive as uncaught exceptions and every
 * console message on Firefox is `Page`. Stock WebKit sends "Fetch API cannot load … due to access control checks"
 * the same way. The `console.source` capability says so.
 *
 * **Example** (The CSP violations a page caused)
 *
 * ```ts import.meta.vitest
 * import { ConsoleMessage, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const securityMessages = Effect.fn("securityMessages")(
 *   function*(page: Page.ObservedPage) {
 *     const messages = yield* ConsoleMessage.history(page)
 *     return messages.entries.filter((message) =>
 *       message.source._tag === "Browser" && message.source.category === "security"
 *     )
 *   }
 * )
 * ```
 *
 * **Example** (The groups a page opened)
 *
 * ```ts import.meta.vitest
 * import { ConsoleMessage, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const groups = Effect.fn("groups")(
 *   function*(page: Page.ObservedPage) {
 *     const messages = yield* ConsoleMessage.history(page)
 *     return messages.entries.filter((message) =>
 *       message.source._tag === "Page" &&
 *       (message.source.method === "group" || message.source.method === "groupCollapsed")
 *     )
 *   }
 * )
 * ```
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Source = Schema.Union([
  Schema.TaggedStruct("Page", { method: Method }),
  Schema.TaggedStruct("Browser", { category: Category })
])

/**
 * Who wrote a console message: the page with the `console` method it called, or the browser with what its message
 * is about.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Source = typeof Source.Type

/**
 * One message written to the console.
 *
 * **Details**
 *
 * `text` has the call's format specifiers, such as `%s`, `%d`, and `%f`, applied as the Console Standard's formatter
 * applies them: Strider applies it to what Chromium and WebKit report, and Firefox applies its own, which writes
 * `%f` as printf does (`1.250000`). An object reads as a preview of its value, as the browser's developer tools
 * print it: `console.log([1, 2, 3], {a: 1}, window)` reads `[1, 2, 3] {a: 1} Window`. A preview shows an object's
 * first five properties and an array's first hundred items, with `…` for the rest; inside it, a string is quoted
 * and an object reads as its class (`{b: Object}`). An `Error` reads as its name and its whole message, without its
 * stack (`Error: boom`), except inside a preview on Firefox, where it reads as its class (`[Error]`). A function, a
 * symbol, a date, or an instance of a class can read differently from one browser to another. `source` says whether the
 * page or the browser wrote it, and for the page, which `console` method it called.
 *
 * `stackTrace` is the stack the message was written from, the innermost frame first, and empty where the browser
 * sent none, as for most of what the browser writes itself. `location` is its top frame's, or for a message with no
 * stack, the line of the document the browser names; it is `none` where that script has no URL. `frame` is the id
 * of the frame whose document wrote the message, which compares with `Frame.id` and is the page's own id for its
 * main frame, and `none` for a worker's message. It is always `none` on stock WebKit, which names no frame for a
 * console message, and `none` on Firefox for a frame's messages while it has a dedicated worker running, for a page's
 * while it is restored with one until the worker's owner is known, and for a replaced document's late messages if it
 * had one, since Firefox sends the worker's messages as the frame's. It is
 * `none` on Chromium for a message Strider first hears of after the document that wrote it is gone, as when its frame
 * was removed, or loaded another document, before Strider connected. Chromium keeps such a message as one string,
 * so its `text` is Chromium's own, which can differ from how the same call reads otherwise: an object reads
 * `[object Object]` and format specifiers such as `%s` can be left in place. It has no arguments. What a
 * cross-site iframe logged while its page was restored has no arguments either, where the iframe then moved to its
 * parent's process or was removed before the restore finished: it names the iframe's frame where that is still there,
 * and otherwise `none`. Where `page.back()` or `page.forward()` restored the page, Strider hears what a cross-site
 * iframe logged before it left its restored document. Where the page went back or forward by itself, as with
 * `history.back()`, it can miss that unless the page had a route, a binding, an init script, or an override in force
 * (a viewport aside), or one of its cached iframes had a request in flight.
 * What a same-site iframe logs as its page is restored can have no arguments too, where the iframe then moves to
 * another site, or is inside another iframe and loads another document. It names the iframe's frame.
 *
 * `timestamp` is when the browser logged the message, by the browser's wall clock, to the millisecond: the time a
 * message logged again was logged again, on every browser. It is the clock of the machine the browser runs on, so it
 * compares with the test's own `Date.now()` only when that is the same machine, and a page's `Date`, which a page
 * clock can set, doesn't move it. `at` is when Strider received the message, by Strider's monotonic clock, which
 * orders it among the other events Strider reports but never reads as a date.
 *
 * **Gotchas**
 *
 * Chromium sends an `Error`'s message and stack as one text, so on Chromium a line of the message that starts with
 * four spaces and `at ` can be lost, in two cases. A message whose own last lines are stack frames, as when it embeds
 * another error's stack, can lose them: `console.log(new Error("failed\n    at load (app.js:1:2)"))` reads
 * `Error: failed`. And Chromium and stock WebKit shorten a long `Error` inside a preview around 100 characters, ending
 * it with `…`; when Chromium cuts it partway through a line that starts with four spaces and `at `, that line can be
 * lost, as it can't be told from a cut stack frame: `console.log([new Error("boom\n    at " + "x".repeat(200))])` reads
 * `[Error: boom]`.
 *
 * Some messages logged from a `pagehide` handler aren't reported:
 *
 * - when the page closes, all of them on Firefox and WebKit, and those of its iframes on Chromium
 * - when the page navigates, all of them on Chromium, unless `page.back()` restores the page
 * - when the page reloads, all of them on Chromium, and those of its cross-site iframes on Firefox
 * - when an iframe navigates, those of a cross-site iframe on Chromium
 * - when an iframe is removed, those of a cross-site iframe on Firefox.
 *
 * **Example** (How long after navigating a page logged an error)
 *
 * ```ts import.meta.vitest
 * import { ConsoleMessage, Page } from "@usestrider/browser"
 * import { DateTime, Effect } from "effect"
 *
 * const errorDelay = Effect.fn("errorDelay")(function*(page: Page.Page) {
 *   const error = yield* ConsoleMessage.next(page, { level: "error" })
 *   const started = DateTime.makeUnsafe(Date.now())
 *   yield* page.goto("https://app.example.com")
 *   const message = yield* error
 *   return DateTime.distance(started, message.timestamp)
 * })
 * ```
 *
 * **Example** (Where an error was logged, and from which frame)
 *
 * ```ts import.meta.vitest
 * import { ConsoleMessage, Page } from "@usestrider/browser"
 * import { Effect, Option } from "effect"
 *
 * const whereLogged = Effect.fn("whereLogged")(function*(page: Page.ObservedPage) {
 *   const message = yield* yield* ConsoleMessage.next(page, { level: "error" })
 *   const mainFrame = yield* page.frames
 *   return {
 *     at: Option.map(
 *       message.location,
 *       ({ url, line, column }) => `${url}:${line}:${column}`
 *     ),
 *     fromMainFrame: Option.contains(message.frame, mainFrame.id)
 *   }
 * })
 * ```
 *
 * **Example** (The stack traces a page printed)
 *
 * ```ts import.meta.vitest
 * import { ConsoleMessage, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const traces = Effect.fn("traces")(function*(page: Page.ObservedPage) {
 *   const messages = yield* ConsoleMessage.history(page)
 *   return messages.entries
 *     .filter((message) =>
 *       message.source._tag === "Page" && message.source.method === "trace"
 *     )
 *     .map((message) => message.text)
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export class ConsoleMessage extends Schema.Class<ConsoleMessage>("@usestrider/browser/ConsoleMessage")({
  level: Level,
  text: Schema.String,
  location: Schema.Option(SourceLocation),
  stackTrace: Schema.Array(StackFrame),
  origin: Target.EventOrigin,
  frame: Schema.Option(Target.NavigableId),
  source: Source,
  timestamp: Schema.DateTimeUtc,
  at: MonotonicInstant.MonotonicInstant
}) {}

/**
 * Which console messages to match.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Filter {
  /**
   * Match messages at these levels.
   *
   * @default any level
   */
  readonly level?: Level | ReadonlyArray<Level> | undefined
  /**
   * Match messages whose text contains this string or matches this expression.
   *
   * @default any text
   */
  readonly text?: string | RegExp | undefined
}

/**
 * Subscribes to console messages and returns the wait: an effect that gives the first match, the same each time
 * it runs.
 *
 * **Example** (Waiting for the app to log that it's ready)
 *
 * ```ts import.meta.vitest
 * import { ConsoleMessage, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const openApp = Effect.fn("openApp")(function*(page: Page.Page) {
 *   const ready = yield* ConsoleMessage.next(page, { text: "App ready" })
 *   yield* page.goto("https://app.example.com")
 *   return yield* ready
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
  where?: Subscription.Where<ConsoleMessage, PE, PR> | undefined
): Effect.Effect<
  Effect.Effect<ConsoleMessage, PE | Target.TargetGone | Deadline.Timeout>,
  Subscription.SubscriptionError,
  Scope.Scope | PR
> => ConsoleMessageImpl.next(target, filter, where)

/**
 * Subscribes to console messages and emits every match from now on.
 *
 * **Example** (Echoing a context's errors, workers' included)
 *
 * ```ts import.meta.vitest
 * import { ConsoleMessage, UserContext } from "@usestrider/browser"
 * import { Console, Effect, Stream } from "effect"
 *
 * const echoErrors = Effect.fn("echoErrors")(
 *   function*(context: UserContext.ObservedUserContext) {
 *     const errors = yield* ConsoleMessage.stream(context, { level: "error" })
 *     yield* errors.pipe(
 *       Stream.runForEach((message) => Console.error(message.text)),
 *       Effect.forkScoped
 *     )
 *   }
 * )
 * ```
 *
 * @stability unstable
 * @category subscriptions
 * @since 0.1.0
 */
export const stream = <PE = never, PR = never>(
  target: Page.ObservedPage | UserContext.ObservedUserContext,
  filter?: Filter | undefined,
  where?: Subscription.Where<ConsoleMessage, PE, PR> | undefined
): Effect.Effect<
  Stream.Stream<ConsoleMessage, PE | Subscription.EventOverflow | Target.TargetGone>,
  Subscription.SubscriptionError,
  Scope.Scope | PR
> => ConsoleMessageImpl.stream(target, filter, where)

/**
 * Reads the console messages still in the event log; never waits.
 *
 * **Details**
 *
 * An operation returns only after the events the browser sent before answering it have been handled, so the
 * messages an evaluation logged are here once it returns, unless the log has since dropped them for newer ones.
 * The exception is a target whose state is still being read, as when it has just attached or its events
 * overflowed: its events reach the log once that read completes.
 *
 * **Example** (The errors logged so far)
 *
 * ```ts import.meta.vitest
 * import { ConsoleMessage, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const loggedErrors = Effect.fn("loggedErrors")(function*(page: Page.ObservedPage) {
 *   const errors = yield* ConsoleMessage.history(page, { level: "error" })
 *   return errors.entries.map((message) => message.text)
 * })
 * ```
 *
 * **Example** (What the current document logged)
 *
 * ```ts import.meta.vitest
 * import { ConsoleMessage, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const loggedHere = Effect.fn("loggedHere")(function*(page: Page.Page) {
 *   yield* page.goto("https://example.com/checkout")
 *   const messages = yield* ConsoleMessage.history(page, undefined, {
 *     sinceNavigation: true
 *   })
 *   return messages.entries.map((message) => message.text)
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
): Effect.Effect<Subscription.History<ConsoleMessage>, Subscription.SubscriptionError> =>
  ConsoleMessageImpl.history(target, filter, options)

/**
 * Settings for reading the console messages in the event log.
 *
 * **Example** (Counting only the current document's)
 *
 * ```ts import.meta.vitest
 * import { ConsoleMessage, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const freshWarnings = Effect.fn("freshWarnings")(function*(page: Page.ObservedPage) {
 *   const options: ConsoleMessage.HistoryOptions = { sinceNavigation: true }
 *   const warnings = yield* ConsoleMessage.history(page, { level: "warning" }, options)
 *   return warnings.entries.length
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface HistoryOptions {
  /**
   * Read only the console messages that came after their page's main frame last loaded a new document. A navigation
   * within the same document, such as to a fragment or through `history.pushState`, doesn't count. On a context,
   * each one is measured against its own page's navigation, and one that belongs to no page, as a service
   * worker's, is kept. `dropped` is 0 when everything the log dropped came before that navigation.
   *
   * @default false
   */
  readonly sinceNavigation?: boolean | undefined
}

/**
 * Empties the event log of console messages for a page or a context, so a later `history` reads only what comes after;
 * never waits.
 *
 * **Details**
 *
 * It resets `dropped` to 0 too. It empties only the log of the target it is given: clearing a page's leaves its
 * context's as it is, and clearing a context's leaves its pages'. Subscriptions from `next` and `stream`, and
 * trace recordings, keep their own queues, so they still see every console message. Nothing is sent to the browser.
 *
 * **Example** (Only what a step logs)
 *
 * ```ts import.meta.vitest
 * import { ConsoleMessage, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const loggedBySave = Effect.fn("loggedBySave")(function*(page: Page.Page) {
 *   yield* ConsoleMessage.clearHistory(page)
 *   yield* page.getByRole("button", { name: "Save" }).click()
 *   const messages = yield* ConsoleMessage.history(page)
 *   return messages.entries.map((message) => message.text)
 * })
 * ```
 *
 * @stability unstable
 * @category mutations
 * @since 0.1.0
 */
export const clearHistory = (
  target: Page.ObservedPage | UserContext.ObservedUserContext
): Effect.Effect<void, Subscription.SubscriptionError> => ConsoleMessageImpl.clearHistory(target)

/**
 * A console message with handles to the values the page passed the console.
 *
 * **Details**
 *
 * The handles belong to the subscription that delivered the call: they end with its scope, or earlier with each
 * handle's `release`. Two subscriptions that receive the same call each get their own handles, and one releasing its
 * handles leaves the other's working. `args` is empty for a message the browser wrote itself.
 *
 * **Example** (Counting the arguments of a page's warnings)
 *
 * ```ts import.meta.vitest
 * import { ConsoleMessage, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const argumentCount = (call: ConsoleMessage.Call) => call.args.length
 *
 * const nextWarning = Effect.fn("nextWarning")(function*(page: Page.Page) {
 *   const warned = yield* ConsoleMessage.nextCall(page, { level: "warning" })
 *   return argumentCount(yield* warned)
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Call {
  /** The message, as `next` and `stream` give it. */
  readonly message: ConsoleMessage
  /** The values passed to the console, in order. */
  readonly args: ReadonlyArray<JSHandle.JSHandle>
}

/**
 * Subscribes to console calls, each message with handles to its arguments, and returns the wait: an effect that
 * gives the first match, the same each time it runs.
 *
 * **When to use**
 *
 * Use when a test reads the values a page logged, not only their text. A page or context keeps console arguments
 * only while it has a subscription to calls; `next` and `stream` keep none. The handles run code in the page's own
 * scripts, so this takes a `Page` or a `UserContext`, which control gives.
 *
 * **Gotchas**
 *
 * - The arguments are what the browser reports, which differs from what the page passed when the first argument is
 *   a format string: Chromium sends a `%s` argument as the string it formats to, and Firefox sends what it made of
 *   the format. The `console.arguments` capability says how each backend's arguments are held.
 * - On Firefox, an argument with no by-value form, such as a function, fails `NotSerializable` when read.
 * - Messages logged before the subscription have no arguments.
 *
 * **Example** (Reading the object a page logged)
 *
 * ```ts import.meta.vitest
 * import { ConsoleMessage, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const loggedUser = Effect.fn("loggedUser")(function*(page: Page.Page) {
 *   const logged = yield* ConsoleMessage.nextCall(page, { text: "user" })
 *   yield* page.evaluateInMainWorld(() => console.log("user", { name: "Ada" }))
 *   const call = yield* logged
 *   return yield* call.args[1]!.read
 * })
 * ```
 *
 * @stability unstable
 * @category subscriptions
 * @since 0.1.0
 */
export const nextCall: <PE = never, PR = never>(
  target: Page.Page | UserContext.UserContext,
  filter?: Filter | undefined,
  where?: Subscription.Where<ConsoleMessage, PE, PR> | undefined
) => Effect.Effect<
  Effect.Effect<Call, PE | Target.TargetGone | Deadline.Timeout>,
  Subscription.SubscriptionError | Target.TargetGone | Deadline.Timeout,
  Scope.Scope | PR
> = ConsoleMessageImpl.nextCall

/**
 * Subscribes to console calls and emits every match from now on, each message with handles to its arguments.
 *
 * **Details**
 *
 * The handles run code in the page's own scripts, so this takes a `Page` or a `UserContext`, which control gives.
 * A stream that overflows, or whose target ends, still delivers the calls it queued before, with their arguments.
 *
 * **Gotchas**
 *
 * - The arguments are what the browser reports, which differs from what the page passed when the first argument is
 *   a format string: Chromium sends a `%s` argument as the string it formats to, and Firefox sends what it made of
 *   the format. The `console.arguments` capability says how each backend's arguments are held.
 * - On Firefox, an argument with no by-value form, such as a function, fails `NotSerializable` when read.
 * - Every call's handles last until the subscription's scope closes, so release the ones a long stream is done with.
 *
 * **Example** (Collecting the objects a page logs)
 *
 * ```ts import.meta.vitest
 * import { ConsoleMessage, Page } from "@usestrider/browser"
 * import { Effect, Stream } from "effect"
 *
 * const loggedValues = Effect.fn("loggedValues")(function*(page: Page.Page) {
 *   const calls = yield* ConsoleMessage.streamCalls(page)
 *   return yield* calls.pipe(
 *     Stream.take(3),
 *     Stream.mapEffect((call) => Effect.forEach(call.args, (arg) => arg.read)),
 *     Stream.runCollect
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category subscriptions
 * @since 0.1.0
 */
export const streamCalls: <PE = never, PR = never>(
  target: Page.Page | UserContext.UserContext,
  filter?: Filter | undefined,
  where?: Subscription.Where<ConsoleMessage, PE, PR> | undefined
) => Effect.Effect<
  Stream.Stream<Call, PE | Subscription.EventOverflow | Target.TargetGone>,
  Subscription.SubscriptionError | Target.TargetGone | Deadline.Timeout,
  Scope.Scope | PR
> = ConsoleMessageImpl.streamCalls
