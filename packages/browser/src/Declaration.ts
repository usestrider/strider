/**
 * Declarations: settings and handlers that change how a page or context behaves for as long as their scope lasts.
 *
 * Routes, dialog and file-chooser handlers, init scripts, emulation, permission grants and denials, and page clocks are all
 * declarations. Each needs a `Scope`, returns a handle whose `remove` is safe to call more than once, and is undone
 * when its scope closes. Removing one early leaves nothing for the scope to undo, except a route whose handler is
 * still running: it stops matching at once, and its scope ends it once that handler has decided.
 *
 * @stability unstable
 * @since 0.1.0
 */
import type * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as Diagnostics from "./Diagnostics.ts"
import * as ReasonCause from "./internal/reasonCause.ts"
import * as Reason from "./Reason.ts"
import type * as Watchable from "./Watchable.ts"

/**
 * The handle every declaration returns.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Registration {
  /**
   * Removes the declaration early. Running it again does nothing, and neither does closing the scope, except for a
   * route whose handler is still running, which closing the scope interrupts. A page that doesn't answer,
   * as one with a dialog open on it, is waited for one command timeout (`Protocol.CommandTimeout`, 30 seconds by
   * default) at most, and `remove` returns. The page catches up once it answers.
   *
   * **Example** (Going back online after the first load)
   *
   * ```ts import.meta.vitest
   * import { Page, Route } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const offlineFirstLoad = Effect.fn("offlineFirstLoad")(function*(page: Page.Page) {
   *   const offline = yield* page.route(
   *     "https://shop.example.com/api/**",
   *     () => Route.abort()
   *   )
   *   yield* page.goto("https://shop.example.com")
   *   yield* offline.remove
   *   yield* page.reload()
   * })
   * ```
   */
  readonly remove: Effect.Effect<void>
}

/**
 * The handle a dialog or file-chooser handler returns.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface HandlerRegistration extends Registration {
  /**
   * How many dialogs or file choosers this handler has decided.
   *
   * **Example** (Waiting until the leave-page dialog is decided)
   *
   * ```ts import.meta.vitest
   * import { Dialog, Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const leaveDraft = Effect.fn("leaveDraft")(function*(page: Page.Page) {
   *   const handler = yield* Dialog.handle(page, Dialog.acceptAll)
   *   yield* page.getByRole("link", { name: "Home" }).click()
   *   yield* handler.handled.waitFor((count) => count === 1)
   * })
   * ```
   */
  readonly handled: Watchable.Watchable<number>
}

/**
 * Reason for a declaration that needs to run before the page's own scripts, on a backend that can't
 * guarantee it.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class TimingUnsupported
  extends Schema.Error<TimingUnsupported>("@usestrider/browser/Declaration/TimingUnsupported")({
    _tag: Schema.tag("TimingUnsupported"),
    needed: Schema.Literal("beforeAuthorScript"),
    hint: Schema.String
  })
{
  override get message(): string {
    return `Can't guarantee ${this.needed} timing (${this.hint})`
  }
}

/**
 * Reason for a declaration that conflicts with one already in force, such as a second clock on one page.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class Conflict extends Schema.Error<Conflict>("@usestrider/browser/Declaration/Conflict")({
  _tag: Schema.tag("Conflict"),
  with: Schema.String,
  hint: Schema.String
}) {
  override get message(): string {
    return `Conflicts with ${this.with} (${this.hint})`
  }
}

/**
 * Reason for a declaration whose dependency (an init script in `after`) was already removed.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class DependencyReleased extends Schema.Error<DependencyReleased>(
  "@usestrider/browser/Declaration/DependencyReleased"
)({
  _tag: Schema.tag("DependencyReleased"),
  hint: Schema.String
}) {
  override get message(): string {
    return `A dependency was already removed (${this.hint})`
  }
}

/**
 * Schema for the reasons a declaration can fail.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const DeclarationErrorReason = Schema.Union([
  TimingUnsupported,
  Conflict,
  DependencyReleased,
  Reason.InvalidInput,
  Reason.NotPermitted,
  Reason.Unsupported,
  Reason.BackendFailure,
  Reason.ViewportMismatch
])

/**
 * The reasons a declaration can fail.
 *
 * @see [Open output](https://usestrider.dev/docs/versioning#open-outputs)
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type DeclarationErrorReason = typeof DeclarationErrorReason.Type

const DeclarationErrorTypeId = "~@usestrider/browser/Declaration/DeclarationError"

/**
 * Error for a declaration that couldn't take effect.
 *
 * **Details**
 *
 * `declaration` names it, such as `Page.addInitScript` or `Page.emulate`. A declaration either takes effect as
 * stated or fails; it never applies partly.
 *
 * **Example** (Freezing time unless a clock is already installed)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const freezeTime = Effect.fn("freezeTime")(function*(page: Page.Page) {
 *   yield* page.clock.install({ mode: "fixed", at: "2026-01-01T09:00:00Z" }).pipe(
 *     Effect.catchReason(
 *       "DeclarationError",
 *       "Conflict",
 *       (conflict) => Effect.logWarning(`Time is already controlled by ${conflict.with}`)
 *     )
 *   )
 *   yield* page.goto("https://shop.example.com/offers")
 * })
 * ```
 *
 * @stability unstable
 * @category errors
 * @since 0.1.0
 */
export class DeclarationError extends Schema.TaggedError<DeclarationError>(DeclarationErrorTypeId)(
  "DeclarationError",
  {
    declaration: Schema.String,
    reason: DeclarationErrorReason,
    diagnostics: Diagnostics.Diagnostics
  }
) {
  readonly [DeclarationErrorTypeId] = DeclarationErrorTypeId
  override get message(): string {
    return `${this.declaration}: ${this.reason.message}`
  }
  override get cause(): unknown {
    return ReasonCause.of(this.reason)
  }
}

/**
 * Checks whether a value is a `DeclarationError`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isDeclarationError = (u: unknown): u is DeclarationError =>
  Predicate.hasProperty(u, DeclarationErrorTypeId)
