/**
 * The dialogs that closed on a page or in a context, however they were decided: by a `Dialog.handle` handler, by
 * the context's `dialogs` policy, or outside Strider, as by the user or another connection to the browser.
 *
 * Each close is a `DialogClose`, whose `dialog` has the same `id` as the `Dialog` its opening reported. A close is
 * reported to the dialog's page and its context. Only a close the browser reports is an event: a dialog still open
 * when its page closes or crashes reports none.
 *
 * @stability unstable
 * @since 0.1.0
 */
import type * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Stream from "effect/Stream"
import * as AutoResolution from "./AutoResolution.ts"
import type * as Deadline from "./Deadline.ts"
import * as Dialog from "./Dialog.ts"
import * as DialogCloseImpl from "./internal/dialogClose.ts"
import * as MonotonicInstant from "./MonotonicInstant.ts"
import type * as Page from "./Page.ts"
import type * as Subscription from "./Subscription.ts"
import type * as Target from "./Target.ts"
import type * as UserContext from "./UserContext.ts"

/**
 * Schema for how a dialog closed, as the browser reported it.
 *
 * **Example** (Decoding an outcome)
 *
 * ```ts import.meta.vitest
 * import { DialogClose } from "@usestrider/browser"
 * import { Schema } from "effect"
 *
 * const dismissed = Schema.decodeUnknownSync(DialogClose.Outcome)({ _tag: "Dismissed" })
 * ```
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Outcome = Schema.Union([
  Schema.TaggedStruct("Accepted", { text: Schema.Option(Schema.String) }),
  Schema.TaggedStruct("Dismissed", {}),
  Schema.TaggedStruct("Unknown", {})
])

/**
 * How a dialog closed, as the browser reported it.
 *
 * **Details**
 *
 * - `Accepted`: answered as its OK button would, or a `beforeunload` dialog left; `text` is what a prompt was
 *   answered with, when the browser reports it.
 * - `Dismissed`: answered as its Cancel button would, or a `beforeunload` dialog stayed on.
 * - `Unknown`: the browser reported the close but not how. Stock WebKit reports only that a dialog closed, so a
 *   dialog Strider didn't answer there, as one the user closed, is `Unknown`.
 *
 * **Example** (Reading what a prompt was answered with)
 *
 * ```ts import.meta.vitest
 * import { DialogClose } from "@usestrider/browser"
 * import { Option } from "effect"
 *
 * const answer = (outcome: DialogClose.Outcome): string | undefined =>
 *   outcome._tag === "Accepted" ? Option.getOrUndefined(outcome.text) : undefined
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Outcome = typeof Outcome.Type

/**
 * Schema for who decided a dialog.
 *
 * **Example** (Checking a decider read from a log)
 *
 * ```ts import.meta.vitest
 * import { DialogClose } from "@usestrider/browser"
 * import { Schema } from "effect"
 *
 * const isDecidedBy = Schema.is(DialogClose.DecidedBy)
 * ```
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const DecidedBy = Schema.Union([
  Schema.TaggedStruct("Handler", {}),
  Schema.TaggedStruct("Policy", { policy: AutoResolution.Policy }),
  Schema.TaggedStruct("Outside", {})
])

/**
 * Who decided a dialog.
 *
 * **Details**
 *
 * - `Handler`: the page's `Dialog.handle` handler.
 * - `Policy`: the context's `dialogs` option, because no handler decided; the same decision is reported as an
 *   `AutoResolution`. A handler that fails, or whose decision the browser refuses, leaves the dialog to the policy.
 * - `Outside`: something other than Strider, such as the user or another connection to the browser, as when the
 *   policy is `"leaveOpen"`.
 *
 * **Gotchas**
 *
 * The decider is recorded as it sends its decision, before the browser answers. If something outside Strider
 * closes the dialog while that decision is on its way, and the browser then refuses the decision, the close still
 * names the handler or the policy.
 *
 * **Example** (Describing who decided)
 *
 * ```ts import.meta.vitest
 * import { DialogClose } from "@usestrider/browser"
 *
 * const describe = (decidedBy: DialogClose.DecidedBy): string => {
 *   switch (decidedBy._tag) {
 *     case "Handler":
 *       return "a handler"
 *     case "Policy":
 *       return "the context's policy"
 *     case "Outside":
 *       return "something outside Strider"
 *   }
 * }
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type DecidedBy = typeof DecidedBy.Type

/**
 * A dialog that closed: which dialog, how it closed, and who decided it.
 *
 * **Details**
 *
 * It is data, so a history of closes can be encoded with `Subscription.History`. `dialog.id` matches the `id` of
 * the `Dialog` its opening reported.
 *
 * **Example** (Encoding the dialogs a page closed)
 *
 * ```ts import.meta.vitest
 * import { DialogClose, Page, Subscription } from "@usestrider/browser"
 * import { Effect, Schema } from "effect"
 *
 * const encodedCloses = Effect.fn("encodedCloses")(function*(page: Page.Page) {
 *   const closes = yield* DialogClose.history(page)
 *   return Schema.encodeUnknownSync(Subscription.History(DialogClose.DialogClose))(closes)
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export class DialogClose extends Schema.Class<DialogClose>("@usestrider/browser/DialogClose")({
  dialog: Dialog.Dialog,
  outcome: Outcome,
  decidedBy: DecidedBy,
  at: MonotonicInstant.MonotonicInstant
}) {}

/**
 * Which dialog closes to match.
 *
 * **Example** (Matching confirms nothing in Strider decided)
 *
 * ```ts import.meta.vitest
 * import { DialogClose } from "@usestrider/browser"
 *
 * const outsideConfirms: DialogClose.Filter = { kind: "Confirm", decidedBy: "Outside" }
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Filter {
  /**
   * Match dialogs of these kinds. On launched stock WebKit `alert`, `confirm`, and `prompt` dialogs arrive as
   * `Unknown` (`prompts.kind`), and `beforeunload` prompts never open (on navigation, reload, or close); on
   * inspector-only attachment (`WebKit.layerAttach`), no Automation session runs (`prompts` is `Unsupported`) and
   * dialogs block the page unreported.
   *
   * @default any kind
   */
  readonly kind?: Dialog.Kind | ReadonlyArray<Dialog.Kind> | undefined
  /**
   * Match dialogs decided by these: `"Handler"`, `"Policy"`, or `"Outside"`.
   *
   * @default anyone
   */
  readonly decidedBy?: DecidedBy["_tag"] | ReadonlyArray<DecidedBy["_tag"]> | undefined
}

/**
 * Subscribes to dialog closes and returns the wait: an effect that gives the first match, the same each time it
 * runs.
 *
 * **Gotchas**
 *
 * On a backend without the `prompts` capability, such as attached WebKit, it fails at once with `SubscriptionError`,
 * reason `Unsupported`.
 *
 * **Example** (Checking what the user answered a confirm with)
 *
 * ```ts import.meta.vitest
 * import { DialogClose, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const confirmDelete = Effect.fn("confirmDelete")(function*(page: Page.Page) {
 *   const closed = yield* DialogClose.next(page, { kind: "Confirm" })
 *   yield* page.getByRole("button", { name: "Delete account" }).click()
 *   const close = yield* closed
 *   return close.outcome._tag === "Accepted"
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
  where?: Subscription.Where<DialogClose, PE, PR> | undefined
): Effect.Effect<
  Effect.Effect<DialogClose, PE | Target.TargetGone | Deadline.Timeout>,
  Subscription.SubscriptionError,
  Scope.Scope | PR
> => DialogCloseImpl.next(target, filter, where)

/**
 * Subscribes to dialog closes and emits every match from now on.
 *
 * **Gotchas**
 *
 * On a backend without the `prompts` capability, such as attached WebKit, it fails at once with `SubscriptionError`,
 * reason `Unsupported`.
 *
 * **Example** (Logging who decided each dialog in a context)
 *
 * ```ts import.meta.vitest
 * import { DialogClose, Page } from "@usestrider/browser"
 * import { Effect, Stream } from "effect"
 *
 * const logDialogs = Effect.fn("logDialogs")(function*(page: Page.Page) {
 *   const closes = yield* DialogClose.stream(page.context)
 *   yield* closes.pipe(
 *     Stream.runForEach((close) =>
 *       Effect.log(
 *         `${close.dialog._tag} ${close.outcome._tag} by ${close.decidedBy._tag}`
 *       )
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
  where?: Subscription.Where<DialogClose, PE, PR> | undefined
): Effect.Effect<
  Stream.Stream<DialogClose, PE | Subscription.EventOverflow | Target.TargetGone>,
  Subscription.SubscriptionError,
  Scope.Scope | PR
> => DialogCloseImpl.stream(target, filter, where)

/**
 * Reads the dialog closes still in the event log; never waits.
 *
 * **Details**
 *
 * An operation returns only after the events the browser sent before answering it have been handled, so what
 * it caused is here once it returns, as far as the browser reported it by then and the log still keeps it.
 * The exception is a target whose state is still being read, as when it has just attached or its events
 * overflowed: its events reach the log once that read completes.
 *
 * **Example** (Checking that no dialog was closed outside Strider)
 *
 * ```ts import.meta.vitest
 * import { DialogClose, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const noneOutside = Effect.fn("noneOutside")(function*(page: Page.Page) {
 *   const closes = yield* DialogClose.history(page, { decidedBy: "Outside" })
 *   return closes.entries.length === 0
 * })
 * ```
 *
 * @stability unstable
 * @category getters
 * @since 0.1.0
 */
export const history = (
  target: Page.ObservedPage | UserContext.ObservedUserContext,
  filter?: Filter | undefined
): Effect.Effect<Subscription.History<DialogClose>, Subscription.SubscriptionError> =>
  DialogCloseImpl.history(target, filter)
