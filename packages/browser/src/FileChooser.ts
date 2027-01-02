/**
 * File choosers: the file picker a page opens when a file input is clicked.
 *
 * A chooser doesn't pause the page, but something must answer it, by choosing files or canceling. `next`, `stream`,
 * and `history` report a chooser as data; `handle` registers a scoped handler that answers it, given as `Pending`
 * with the decisions. In a context Strider creates no chooser is shown: one no handler answers is canceled and
 * reported as an `AutoResolution`. `locator.setInputFiles` sets an input's files without a chooser.
 *
 * **Gotchas**
 *
 * - A picker no file input backs, such as `showOpenFilePicker()`'s, is not a chooser and is never reported. On
 *   Chromium, in a context Strider creates, the page's call is rejected with an `AbortError`.
 * - On Firefox and launched stock WebKit the input gets a `cancel` event as the chooser opens, before any
 *   decision; the files a handler chooses still arrive after it, with `input` and `change` (`fileChooser`).
 * - A launched browser's local path with no file fails the handler's decision with `FileUnreadable` naming the
 *   path, checked through the captured `FileSystem` before the browser is asked, and the chooser is canceled.
 *   Without that service the browser decides: Firefox refuses it the same way, while Chromium and stock WebKit put
 *   the file on the input and the page's read of it fails.
 * - On a backend without the `fileChooser` capability, such as attached stock WebKit, no chooser is reported:
 *   `next`, `stream`, `history`, and `handle` fail with `Unsupported`, and the chooser is left to the browser.
 * - On launched stock WebKit, files given by path to an input that isn't in the document are refused
 *   (`fileChooser.detachedInput`), and the chooser is canceled and reported as an `AutoResolution`.
 * - On launched stock WebKit, files given by path to an input that keeps another window's prototypes, such as one
 *   created in an iframe's document and adopted, are refused (`upload.otherWindowInput`): the refusal is logged, the
 *   chooser is canceled and reported as an `AutoResolution`, and the next chooser is reported as usual. Files given
 *   as bytes (`FileInput.bytes`) work.
 * - On launched stock WebKit, once the page replaces or removes its global `Node`, files given by path to an input
 *   that isn't an `instanceof` the page's current `Node` are refused the same way (`upload.replacedNode`).
 * - On launched stock WebKit, a chooser whose input wasn't identified, one inside a closed shadow root that no
 *   script opens with `click` or `showPicker`, is reported without its input, and files for it are refused
 *   (`fileChooser`): the chooser is canceled and reported as an `AutoResolution`.
 *
 * @stability unstable
 * @since 0.1.0
 */
import type * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Stream from "effect/Stream"
import type * as Deadline from "./Deadline.ts"
import type * as Declaration from "./Declaration.ts"
import * as Diagnostics from "./Diagnostics.ts"
import type * as FileInput from "./FileInput.ts"
import * as FileChooserImpl from "./internal/fileChooser.ts"
import * as ReasonCause from "./internal/reasonCause.ts"
import type * as Page from "./Page.ts"
import * as Reason from "./Reason.ts"
import type * as Subscription from "./Subscription.ts"
import type * as Target from "./Target.ts"

const DecisionTypeId = "~@usestrider/browser/FileChooser/Decision"

/**
 * How a file chooser is answered: the value produced by the Effect a handler returns.
 *
 * **Details**
 *
 * A `Pending` chooser offers Effects that produce these decisions. Return one directly from a handler,
 * or use `return yield*` after other work in a generator.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Decision {
  readonly [DecisionTypeId]: typeof DecisionTypeId
}

/**
 * Checks whether a value is a file chooser `Decision`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isDecision = (u: unknown): u is Decision => Predicate.hasProperty(u, DecisionTypeId)

/**
 * Schema for a file chooser, as events report it: one that accepts one file or several.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const FileChooser = Schema.Union([Schema.TaggedStruct("Single", {}), Schema.TaggedStruct("Multiple", {})])

/**
 * A file chooser, as events report it. Seeing one doesn't decide it.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type FileChooser = typeof FileChooser.Type

/**
 * A file chooser as a handler receives it, with the decisions it offers: `select` and `cancel`.
 *
 * **Details**
 *
 * `select` and `cancel` are Effects: return one directly from a handler, or use `return yield*` after other
 * work in a generator. Its result is the decision the handler machinery sends to the browser.
 *
 * `select` checks the files before it decides. On a launched browser that takes files only (Firefox, stock WebKit),
 * a local folder fails with `FileChooserError`, reason `Unsupported`. Against the input that opened the chooser,
 * where the browser names it, a local folder for an input without `webkitdirectory`, or a local file, bytes, or more
 * than one selection for one with it, fails with reason `InvalidInput`; a `remote` path's kind is left to the
 * browser. A failed read of that input fails `select` too, with the read's reason, `Target.TargetGone`, or
 * `Deadline.Timeout`. A handler that fails leaves the chooser canceled, so the input's selection isn't changed and
 * no `input` or `change` event fires.
 *
 * **Example** (Choosing files by how many the chooser takes)
 *
 * ```ts import.meta.vitest
 * import { FileChooser, FileInput, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const attachReceipts = Effect.fn("attachReceipts")(function*(page: Page.Page) {
 *   const march = FileInput.local("./march.pdf")
 *   yield* FileChooser.handle(page, (chooser) =>
 *     chooser._tag === "Multiple"
 *       ? chooser.select([march, FileInput.local("./april.pdf")])
 *       : chooser.select(march))
 *   yield* page.getByRole("button", { name: "Attach receipts" }).click()
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Pending =
  | {
    readonly _tag: "Single"
    select(file: FileInput.FileInput): Effect.Effect<Decision, FileChooserError | Target.TargetGone | Deadline.Timeout>
    readonly cancel: Effect.Effect<Decision>
  }
  | {
    readonly _tag: "Multiple"
    select(
      files: ReadonlyArray<FileInput.FileInput>
    ): Effect.Effect<Decision, FileChooserError | Target.TargetGone | Deadline.Timeout>
    readonly cancel: Effect.Effect<Decision>
  }

/**
 * Which file choosers to match.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Filter {
  /**
   * Match only choosers that accept several files, or only those that accept one.
   *
   * @default either
   */
  readonly multiple?: boolean | undefined
}

/**
 * Subscribes to file choosers and returns the wait: an effect that gives the first match, the same each time it
 * runs. Waiting for a chooser doesn't decide it.
 *
 * **Gotchas**
 *
 * On a backend without the `fileChooser` capability, such as attached stock WebKit, it fails at once with `SubscriptionError`,
 * reason `Unsupported`.
 *
 * **Example** (Checking that a picker takes several files)
 *
 * ```ts import.meta.vitest
 * import { FileChooser, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const takesSeveral = Effect.fn("takesSeveral")(function*(page: Page.Page) {
 *   const choosers = yield* FileChooser.next(page)
 *   yield* page.getByRole("button", { name: "Add photos" }).click()
 *   const chooser = yield* choosers
 *   return chooser._tag === "Multiple"
 * })
 * ```
 *
 * @stability unstable
 * @category subscriptions
 * @since 0.1.0
 */
export const next = <PE = never, PR = never>(
  target: Page.Page,
  filter?: Filter | undefined,
  where?: Subscription.Where<FileChooser, PE, PR> | undefined
): Effect.Effect<
  Effect.Effect<FileChooser, PE | Target.TargetGone | Deadline.Timeout>,
  Subscription.SubscriptionError,
  Scope.Scope | PR
> => FileChooserImpl.next(target, filter, where)

/**
 * Subscribes to file choosers and emits every match from now on. Seeing a chooser doesn't decide it.
 *
 * **Gotchas**
 *
 * On a backend without the `fileChooser` capability, such as attached stock WebKit, it fails at once with `SubscriptionError`,
 * reason `Unsupported`.
 *
 * **Example** (Logging every chooser a page opens)
 *
 * ```ts import.meta.vitest
 * import { FileChooser, Page } from "@usestrider/browser"
 * import { Effect, Stream } from "effect"
 *
 * const logChoosers = Effect.fn("logChoosers")(function*(page: Page.Page) {
 *   const choosers = yield* FileChooser.stream(page)
 *   yield* choosers.pipe(
 *     Stream.runForEach((chooser) => Effect.log(`${chooser._tag} file chooser`)),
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
  target: Page.Page,
  filter?: Filter | undefined,
  where?: Subscription.Where<FileChooser, PE, PR> | undefined
): Effect.Effect<
  Stream.Stream<FileChooser, PE | Subscription.EventOverflow | Target.TargetGone>,
  Subscription.SubscriptionError,
  Scope.Scope | PR
> => FileChooserImpl.stream(target, filter, where)

/**
 * Reads the file choosers still in the page's event log; never waits.
 *
 * **Details**
 *
 * An operation returns only after the events the browser sent before answering it have been handled, so what
 * it caused is here once it returns, as far as the browser reported it by then and the log still keeps it.
 * The exception is a target whose state is still being read, as when it has just attached or its events
 * overflowed: its events reach the log once that read completes.
 *
 * **Gotchas**
 *
 * On a backend without the `fileChooser` capability, such as attached stock WebKit, it fails with `SubscriptionError`, reason
 * `Unsupported`.
 *
 * **Example** (Whether a page has opened a picker)
 *
 * ```ts import.meta.vitest
 * import { FileChooser, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const pickerOpened = Effect.fn("pickerOpened")(function*(page: Page.Page) {
 *   const choosers = yield* FileChooser.history(page)
 *   return choosers.entries.length > 0
 * })
 * ```
 *
 * @stability unstable
 * @category getters
 * @since 0.1.0
 */
export const history = (
  target: Page.Page,
  filter?: Filter | undefined
): Effect.Effect<Subscription.History<FileChooser>, Subscription.SubscriptionError> =>
  FileChooserImpl.history(target, filter)

/**
 * Registers a handler that decides the page's file choosers while its scope lives.
 *
 * **Details**
 *
 * Each chooser goes to the page's most recent handler at the moment the chooser opens. Removing a handler, or
 * closing its scope, leaves later choosers to the handler registered before it. A handler has
 * `Deadline.DefaultBudget`, read when `handle` is called, to decide each chooser. `handled` counts the choosers it
 * has decided.
 *
 * Each decision is an operation named `FileChooser.handle`, with a span on the page that carries whether the
 * chooser takes several files (`browser.file_chooser.multiple`) and, once decided, the decision
 * (`browser.handler.decision`). A trace of the page records it as a step of its own after the action that opened
 * the chooser, not inside the span `handle` was called in, and the operations the handler runs as its steps. A
 * decision that fails or runs out of time is a failed step.
 *
 * **Gotchas**
 *
 * - A handler that fails, is interrupted, or runs out of time leaves the chooser canceled, reported as an
 *   `AutoResolution`, and its failure is logged at Effect's `References.UnhandledLogLevel`.
 * - On a backend without the `fileChooser` capability, such as attached stock WebKit, it fails at once with `DeclarationError`,
 *   reason `Unsupported`: no chooser would reach the handler.
 *
 * **Example** (Uploading through the page's own picker)
 *
 * ```ts import.meta.vitest
 * import { FileChooser, FileInput, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const uploadReport = Effect.fn("uploadReport")(function*(page: Page.Page) {
 *   yield* FileChooser.handle(page, FileChooser.choose(FileInput.local("./report.pdf")))
 *   yield* page.getByRole("button", { name: "Upload" }).click()
 * })
 * ```
 *
 * @stability unstable
 * @category handlers
 * @since 0.1.0
 */
export const handle = <E, R>(
  page: Page.Page,
  handler: (chooser: Pending) => Effect.Effect<Decision, E, R>
): Effect.Effect<Declaration.HandlerRegistration, Declaration.DeclarationError | Target.TargetGone, Scope.Scope | R> =>
  FileChooserImpl.handle(page, handler)

/** Sets made files on a chooser's input, then lets the chooser go. */

/**
 * A handler that selects `files`, or clears the input when `files` is empty.
 *
 * **Gotchas**
 *
 * A `Single` chooser given several files fails the handler with `InvalidInput`, so the chooser is canceled
 * rather than given the first file; given none, it clears the input, as a `Multiple` chooser does. A selection
 * of the wrong kind for the input that opened the chooser fails the handler too: a local folder for an input
 * without `webkitdirectory`, or a local file, bytes, or more than one selection for one with it, with
 * `InvalidInput`; and a local folder on a launched browser that takes files only, with `Unsupported`. A `remote`
 * path's kind, and every kind where the browser didn't say which input opened the chooser, are left to the browser.
 * A failed read of the input fails the handler too. A canceled chooser leaves the input's selection unchanged, with
 * no `input` or `change` event.
 *
 * Launched local files use native paths, with `Path` needed only for relative paths, and may combine with
 * remote paths. Attached local files transfer through captured `FileSystem` and `Path` services and may combine
 * with bytes. Native paths and transferred files cannot be mixed. Transfer and reads share the handler's original
 * deadline; failures are reported and cancel the chooser. Transferred files and empty selections need the
 * browser to identify the chooser input; otherwise the decision fails with `Unsupported`. See `FileInput.local`
 * for deployment caveats and the known stock WebKit native replacement limitation.
 *
 * On Chromium, a folder's files arrive once the browser has listed the folder, and the handler's decision learns
 * that from the input's `input`, `change`, or `cancel` event, within the handler's deadline. Strider's own listener
 * sees these before the page's, except in the cases below. There, a page listener that stops the event leaves the
 * decision to fail with `Deadline.Timeout` at the handler's deadline, reported as a handler's failure is, although
 * the input holds the files: a `cancel` from an input in a shadow tree, stopped on the input's root (Chromium fires
 * it, in place of `input` and `change`, only when it declines to list the folder); any of the three events from an
 * input under a closed shadow root, stopped on the input's root; a document that was open before Strider attached
 * to the browser, or that `document.open()` replaced, where the page's listener was added first; and a page or
 * frame that refused Strider's setup script.
 *
 * **Example** (Choosing two photos)
 *
 * ```ts import.meta.vitest
 * import { FileChooser, FileInput, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const addPhotos = Effect.fn("addPhotos")(function*(page: Page.Page) {
 *   const photos = [FileInput.local("./front.jpg"), FileInput.local("./back.jpg")]
 *   yield* FileChooser.handle(page, FileChooser.choose(photos))
 *   yield* page.getByRole("button", { name: "Add photos" }).click()
 * })
 * ```
 *
 * **Example** (Clearing a file input through its chooser)
 *
 * ```ts import.meta.vitest
 * import { FileChooser, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const removeAvatar = Effect.fn("removeAvatar")(function*(page: Page.Page) {
 *   // The avatar input takes one file; choosing none empties it
 *   yield* FileChooser.handle(page, FileChooser.choose([]))
 *   yield* page.getByRole("button", { name: "Change avatar" }).click()
 * })
 * ```
 *
 * @stability unstable
 * @category handlers
 * @since 0.1.0
 */
export const choose =
  (
    files: FileInput.FileInput | ReadonlyArray<FileInput.FileInput>
  ) =>
  (chooser: Pending): Effect.Effect<Decision, FileChooserError | Target.TargetGone | Deadline.Timeout> =>
    FileChooserImpl.choose(files)(chooser)

/**
 * Schema for the reasons choosing files can fail.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const FileChooserErrorReason = Schema.Union([
  Reason.InvalidInput,
  Reason.Unsupported,
  Reason.EvaluationThrown,
  Reason.BackendFailure,
  Reason.PromptBlocking
])

/**
 * The reasons choosing files can fail.
 *
 * @see [Open output](https://usestrider.dev/docs/versioning#open-outputs)
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type FileChooserErrorReason = typeof FileChooserErrorReason.Type

const FileChooserErrorTypeId = "~@usestrider/browser/FileChooser/FileChooserError"

/**
 * Error when a selection doesn't fit the chooser or the input that opened it can't be read.
 *
 * **Example** (Canceling when a selection doesn't fit the chooser)
 *
 * ```ts import.meta.vitest
 * import { FileChooser, FileInput, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const attachFiles = Effect.fn("attachFiles")(
 *   function*(page: Page.Page, files: ReadonlyArray<FileInput.FileInput>) {
 *     yield* FileChooser.handle(
 *       page,
 *       (chooser) =>
 *         FileChooser.choose(files)(chooser).pipe(
 *           Effect.catchReason("FileChooserError", "InvalidInput", () => chooser.cancel)
 *         )
 *     )
 *     yield* page.getByRole("button", { name: "Attach" }).click()
 *   }
 * )
 * ```
 *
 * @stability unstable
 * @category errors
 * @since 0.1.0
 */
export class FileChooserError extends Schema.TaggedError<FileChooserError>(FileChooserErrorTypeId)(
  "FileChooserError",
  {
    reason: FileChooserErrorReason,
    diagnostics: Diagnostics.Diagnostics
  }
) {
  readonly [FileChooserErrorTypeId] = FileChooserErrorTypeId
  override get message(): string {
    return this.reason.message
  }
  override get cause(): unknown {
    return ReasonCause.of(this.reason)
  }
}

/**
 * Checks whether a value is a `FileChooserError`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isFileChooserError = (u: unknown): u is FileChooserError =>
  Predicate.hasProperty(u, FileChooserErrorTypeId)
