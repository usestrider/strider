/**
 * Failure reasons that more than one module's error can carry.
 *
 * Every module has one error, and what went wrong is its `reason`. Reasons that belong to one module are declared
 * there, such as `Locator.StrictViolation` or `PageNavigation.NavigationFailed`. The ones here are shared: a bad
 * argument, missing access, a capability the backend lacks, a protocol failure, the two ways an evaluated
 * function can fail, and a dialog that blocks the page. Match them with `Effect.catchReason`; each carries a
 * one-line `hint`, which its `message` includes.
 *
 * @stability unstable
 * @since 0.1.0
 */
import * as Schema from "effect/Schema"
// oxlint-disable-next-line no-unused-vars -- resolves a {@link} in the JSDoc
import type * as Capability from "./Capability.ts"
// oxlint-disable-next-line no-unused-vars -- resolves a {@link} in the JSDoc
import type * as JSHandle from "./JSHandle.ts"

/**
 * The fields every reason has, whichever module declares it.
 *
 * **Details**
 *
 * `hint` is the one-line fix shown in the rendered message, such as "call `.control` on this page".
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Reason {
  readonly _tag: string
  readonly hint: string
  readonly message: string
}

/**
 * Reason for an argument that can never succeed, such as a malformed selector or URL pattern.
 *
 * **Details**
 *
 * An invalid input fails at once, without waiting for the deadline.
 *
 * **Example** (Reporting a date the field refuses)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const setDeliveryDate = Effect.fn("setDeliveryDate")(
 *   function*(page: Page.Page, date: string) {
 *     yield* page.getByLabel("Delivery date").fill(date).pipe(
 *       Effect.catchReason(
 *         "LocatorError",
 *         "InvalidInput",
 *         (invalid) => Effect.logWarning(invalid.hint)
 *       )
 *     )
 *   }
 * )
 * ```
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class InvalidInput extends Schema.Error<InvalidInput>("@usestrider/browser/Reason/InvalidInput")({
  _tag: Schema.tag("InvalidInput"),
  input: Schema.String,
  expected: Schema.String,
  hint: Schema.String
}) {
  override get message(): string {
    return `Invalid ${this.input}: expected ${this.expected} (${this.hint})`
  }
}

/**
 * Reason for an operation that needs more access than the caller holds.
 *
 * **Details**
 *
 * Access is a grant held by a `Scope`, and the hint names the call that gains it. The types rule out most of
 * these. Most others come from a page in a context Strider didn't create: its `page.context` refuses what needs
 * control until `page.context.control` gains it.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class NotPermitted extends Schema.Error<NotPermitted>("@usestrider/browser/Reason/NotPermitted")({
  _tag: Schema.tag("NotPermitted"),
  required: Schema.Literals(["inspect", "control", "browserWide"]),
  hint: Schema.String
}) {
  override get message(): string {
    return `Needs ${this.required} access (${this.hint})`
  }
}

/**
 * Reason for a capability the connected backend doesn't offer.
 *
 * **Details**
 *
 * `capability` names what is missing, and the hint says why, such as which backends have it. Nothing is
 * emulated in its place.
 *
 * **Example** (Skipping dark mode where the browser can't emulate it)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const darkMode = Effect.fn("darkMode")(function*(page: Page.Page) {
 *   yield* page.emulate({ media: { colorScheme: "dark" } }).pipe(
 *     Effect.catchReason(
 *       "DeclarationError",
 *       "Unsupported",
 *       (unsupported) => Effect.logInfo(`No dark mode on ${unsupported.backend}`)
 *     )
 *   )
 * })
 * ```
 *
 * @see {@link Capability.Capability} for features reached through a typed handle
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class Unsupported extends Schema.Error<Unsupported>("@usestrider/browser/Reason/Unsupported")({
  _tag: Schema.tag("Unsupported"),
  capability: Schema.String,
  backend: Schema.String,
  hint: Schema.String
}) {
  override get message(): string {
    return `${this.capability} is unsupported on ${this.backend} (${this.hint})`
  }
}

/**
 * Reason for a protocol command the browser rejected, or answered in a shape the backend didn't expect.
 *
 * **Details**
 *
 * `method` is the protocol command, such as `Input.dispatchMouseEvent`. A failure the browser reported carries
 * its `ProtocolError` as `cause`, with the browser's own code and message. `file` is the path of a finished file
 * the failure left somewhere other than where it was asked for, such as a video that couldn't be moved to its `path`.
 *
 * **Example** (Logging the browser's own message)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Protocol } from "@usestrider/browser/protocol"
 * import { Effect } from "effect"
 *
 * const printInvoice = Effect.fn("printInvoice")(function*(page: Page.ReadonlyPage) {
 *   return yield* page.pdf().pipe(
 *     Effect.catchReason(
 *       "PageError",
 *       "BackendFailure",
 *       (failure, error) =>
 *         Effect.logError(
 *           Protocol.isProtocolError(failure.cause) ? failure.cause.message : failure.hint
 *         ).pipe(
 *           Effect.andThen(Effect.fail(error))
 *         )
 *     )
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class BackendFailure extends Schema.Error<BackendFailure>("@usestrider/browser/Reason/BackendFailure")({
  _tag: Schema.tag("BackendFailure"),
  kind: Schema.Literals(["Rejected", "IncompatibleResponse"]),
  method: Schema.String,
  hint: Schema.String,
  file: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect())
}) {
  override get message(): string {
    const left = this.file === undefined ? "" : `; the file stays at ${this.file}`
    return `${this.method}: ${this.kind} (${this.hint}${left})`
  }
}

/**
 * Reason for an evaluated function that threw, or returned a promise that rejected.
 *
 * **Details**
 *
 * `exception` is the thrown error's name, message and stack. The name is the Error's own even when it isn't an
 * identifier, such as `My Error`, and `new TypeError()` reads as `TypeError` with an empty message. Firefox and stock
 * WebKit convert a name or message that isn't a string to one, and read an empty name as `Error`. A thrown value that
 * isn't an object, such as `throw "missing"` or `Promise.reject(7)`, reads as an `Error` whose message is the value,
 * with no stack.
 *
 * Chromium's name and message come from the browser's description of the error. A name holding `: ` is cut there; a
 * name that is empty, isn't a string, or is the `Error` a subclass inherits reads as the class's name, such as
 * `MyError`; and a message that isn't a string reads as empty. Lines of a message that look like stack frames can be
 * read as the stack there when no frames of the error's own follow them.
 *
 * An Error's `stack` is written as Chromium writes `error.stack` on every browser: `Error: boom`, then one line a
 * frame, innermost first, such as `    at inner (<anonymous>:4:28)`, where `<anonymous>` is evaluated code that names
 * no source URL (Firefox gives the page's address there): a function with a `//# sourceURL=` comment of its own has
 * that URL, and a script of the page's has its own. On Chromium it is the browser's own text, and on Firefox it is
 * built from the same frames, with the same lines and columns. Stock WebKit gives the evaluated function's frames no
 * position, so they read as names alone (`    at inner`, or `    at <anonymous>` for an unnamed function); a frame of
 * the page's own script has WebKit's line and column, and its URL without the query.
 *
 * On Firefox, the error of a rejected promise can have no stack, only its name and message. It can be missing for
 * a promise that rejects in `evaluateInMainWorld` once a page with an init script or a binding has navigated, for one
 * the page made before the first evaluation, and for one a browser API such as `fetch` returns to `evaluate` before
 * anything was evaluated in the page's own world. A rejected string such as `"TypeError: x"` then reads as a
 * `TypeError` with the message `x`, and an Error with no message, such as `new TypeError()`, as an `Error` whose
 * message is its name.
 *
 * **Gotchas**
 *
 * Functions are serialized and run in the page, so they must be self-contained. A `ReferenceError` for a
 * name from the surrounding module is the usual sign, and its hint says so.
 *
 * **Example** (Treating unreadable saved state as none)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect, Option } from "effect"
 *
 * const savedCart = Effect.fn("savedCart")(function*(page: Page.ReadonlyPage) {
 *   const read = page.evaluate(() =>
 *     JSON.parse(localStorage.getItem("cart") ?? "") as { items: number }
 *   )
 *   return yield* read.pipe(
 *     Effect.map(Option.some),
 *     Effect.catchReason(
 *       "PageError",
 *       "EvaluationThrown",
 *       (thrown, error) =>
 *         thrown.exception.name === "SyntaxError"
 *           ? Effect.succeedNone
 *           : Effect.fail(error)
 *     )
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class EvaluationThrown extends Schema.Error<EvaluationThrown>("@usestrider/browser/Reason/EvaluationThrown")({
  _tag: Schema.tag("EvaluationThrown"),
  exception: Schema.Struct({
    name: Schema.String,
    message: Schema.String,
    stack: Schema.Option(Schema.String)
  }),
  hint: Schema.String
}) {
  override get message(): string {
    const { message, name } = this.exception
    return `${message === "" ? name : `${name}: ${message}`} (${this.hint})`
  }
}

/**
 * Reason for an evaluation's argument or result that can't cross by value.
 *
 * **Details**
 *
 * `path` locates the offending value, such as `args[0]` or `result.items[3].element`. The types catch DOM nodes
 * in a result; this covers what only shows at run time, such as an argument that refers to itself or a handle
 * from another realm.
 *
 * @see {@link JSHandle.Serialized} for what does cross
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class NotSerializable extends Schema.Error<NotSerializable>("@usestrider/browser/Reason/NotSerializable")({
  _tag: Schema.tag("NotSerializable"),
  path: Schema.String,
  hint: Schema.String
}) {
  override get message(): string {
    return `Not serializable at ${this.path} (${this.hint})`
  }
}

/**
 * Reason for an operation on a page that a dialog blocks, when nothing will decide the dialog.
 *
 * **Details**
 *
 * A dialog pauses its page: the input that opened it waits for it, and on some backends so does every
 * evaluation. When a handler or the context's `dialogs` policy will decide the dialog, the operation waits within
 * its deadline. When nothing will (the policy is `"leaveOpen"` and no `Dialog.handle` was registered when it
 * opened), the operation fails at once with this reason. `text` is the dialog's message, empty for a
 * `beforeunload`.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class PromptBlocking extends Schema.Error<PromptBlocking>("@usestrider/browser/Reason/PromptBlocking")({
  _tag: Schema.tag("PromptBlocking"),
  kind: Schema.Literals(["alert", "confirm", "prompt", "beforeunload", "unknown"]),
  text: Schema.String,
  hint: Schema.String
}) {
  override get message(): string {
    return `An open ${this.kind}${this.text === "" ? "" : ` "${this.text}"`} blocks the page (${this.hint})`
  }
}

/**
 * Reason for a viewport that did not match the requested CSS dimensions within the confirmation limit.
 *
 * **Details**
 *
 * Stock WebKit confirms dimensions immediately and on resize events for up to five seconds, capped by the
 * operation deadline. This records the last measurement; it does not establish permanent lack of support.
 * A failed-change rollback failure is reported separately and must not be treated as a restored viewport.
 * Ordinary scope release logs restoration failures without failing teardown; gone pages need no restoration.
 *
 * **Example** (Reading the measured size)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const resize = (page: Page.Page) =>
 *   page.emulate({ viewport: { width: 1440, height: 1000 } }).pipe(
 *     Effect.catchReason(
 *       "DeclarationError",
 *       "ViewportMismatch",
 *       (reason) => Effect.logWarning(reason.actual)
 *     )
 *   )
 * ```
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class ViewportMismatch extends Schema.Error<ViewportMismatch>("@usestrider/browser/Reason/ViewportMismatch")({
  _tag: Schema.tag("ViewportMismatch"),
  requested: Schema.Struct({ width: Schema.Number, height: Schema.Number }),
  actual: Schema.Struct({ width: Schema.Number, height: Schema.Number }),
  hint: Schema.String
}) {
  override get message(): string {
    return `Viewport ${this.requested.width}x${this.requested.height} was not confirmed; measured ${this.actual.width}x${this.actual.height} (${this.hint})`
  }
}

/**
 * Reason for a locator handler callback that failed while preparing an action or assertion.
 *
 * **Details**
 *
 * `error` preserves the original typed error, including its identity and custom fields, in this process.
 * Serialized diagnostics are a projection and do not promise lossless transport of arbitrary callback values.
 * Defects and interruption propagate as causes; step timeouts and ended targets retain their error types.
 * The trigger description and diagnostic hint follow the active diagnostics preset.
 *
 * **Example** (Recovering a handler's original error)
 *
 * ```ts import.meta.vitest
 * import { Locator, Reason } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const submit = Effect.fn("submit")(function*(button: Locator.Locator) {
 *   yield* button.click().pipe(
 *     Effect.catchTag(
 *       "LocatorError",
 *       (error) =>
 *         error.reason._tag === "LocatorHandlerFailed"
 *           ? Effect.logWarning("handler failed", error.reason.error)
 *           : Effect.fail(error)
 *     )
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class LocatorHandlerFailed extends Schema.Error<LocatorHandlerFailed>(
  "@usestrider/browser/Reason/LocatorHandlerFailed"
)({
  _tag: Schema.tag("LocatorHandlerFailed"),
  error: Schema.Unknown,
  trigger: Schema.String,
  hint: Schema.String
}) {
  override get message(): string {
    return `Locator handler for ${this.trigger} failed (${this.hint})`
  }
}

/**
 * Reason for an element a caller added, such as a script tag, whose resource didn't load.
 *
 * **Details**
 *
 * The browser fired the element's `error` event: the URL was unreachable, answered with an error status, or
 * wasn't a script it could run. It names no cause, since the page isn't told one.
 *
 * `url` and the message follow `Diagnostics.CurrentPreset` when the load fails. A URL the preset withholds is
 * shown as `REDACTED`.
 *
 * **Example** (Falling back when a library doesn't load)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const loadCharts = Effect.fn("loadCharts")(function*(page: Page.Page) {
 *   yield* page.addScriptTag({ url: "https://cdn.example.com/charts.js" }).pipe(
 *     Effect.catchReason(
 *       "PageError",
 *       "ResourceFailed",
 *       () => page.addScriptTag({ url: "https://mirror.example.com/charts.js" })
 *     )
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class ResourceFailed extends Schema.Error<ResourceFailed>("@usestrider/browser/Reason/ResourceFailed")({
  _tag: Schema.tag("ResourceFailed"),
  url: Schema.String,
  hint: Schema.String
}) {
  override get message(): string {
    return `${this.url} didn't load (${this.hint})`
  }
}

/**
 * Reason for an element a caller added, such as a script tag, that the page's Content Security Policy refused.
 *
 * **Details**
 *
 * `directive` is the one the browser reports as refusing it, such as `script-src-elem`, and `blocked` is what it
 * refused. URLs in `blocked` and the message follow `Diagnostics.CurrentPreset` when the browser refuses the
 * element. A URL the preset withholds is shown as `REDACTED`. Keywords such as `inline` stay visible.
 *
 * **Example** (Logging the directive that refused a script)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const tryHelper = Effect.fn("tryHelper")(function*(page: Page.Page) {
 *   yield* page.addScriptTag({ source: "window.helperReady = true" }).pipe(
 *     Effect.catchReason(
 *       "PageError",
 *       "RefusedByPolicy",
 *       (refused) => Effect.logWarning(`Refused under ${refused.directive}`)
 *     )
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class RefusedByPolicy extends Schema.Error<RefusedByPolicy>("@usestrider/browser/Reason/RefusedByPolicy")({
  _tag: Schema.tag("RefusedByPolicy"),
  directive: Schema.String,
  blocked: Schema.String,
  hint: Schema.String
}) {
  override get message(): string {
    return `The page's Content Security Policy refused ${this.blocked} under ${this.directive} (${this.hint})`
  }
}
