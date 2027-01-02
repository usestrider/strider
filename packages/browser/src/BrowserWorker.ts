/**
 * Workers that pages and contexts start: a page's dedicated workers, and a context's shared and service workers.
 *
 * A worker has its owner's access: waiting on a `Page` or a `UserContext` gives a `BrowserWorker` you can evaluate
 * in, and waiting on a page or context you only observe gives an `ObservedBrowserWorker`.
 *
 * A worker is reported when it starts: a dedicated worker to its page and context, including one that another
 * dedicated worker of the page starts, and a shared or service worker to its context. Shared and service workers are reported on Chromium only; asking for them on Firefox or WebKit
 * fails with `Unsupported` (`workers.shared`, `workers.service`).
 *
 * On Chromium and Firefox, leaving a document closes its dedicated worker handles. A back/forward cache restore reports any
 * surviving workers with fresh handles for their existing JavaScript state. A connection made after a page left a
 * document doesn't list that document's workers either.
 *
 * On Chromium, a dedicated worker that was still starting as its page was left can stay stuck once the page is restored:
 * it answers nothing, and no handle is reported for it. Strider logs a warning naming a worker that hasn't started
 * 5 seconds after the restore; it can miss one, or name one that the page before started as it was left. If a worker of
 * the page doesn't answer, and its script isn't still loading, reloading the page starts it again. To avoid this, wait
 * for the worker's first message before leaving the page.
 *
 * A service worker lives until the browser ends it. Once it is unregistered, or a newer version replaces it, Strider
 * lets go of it, so Chromium can end it and its `closed` gives the reason; one that still controls a page keeps
 * running until that page leaves it, as the Service Workers specification has it. Strider learns this from the
 * worker's own `statechange` event, through a listener added before the worker's script runs. A classic worker with a
 * top-level `function serviceWorker()` declaration overwrites `self.serviceWorker` before Strider's pre-script pause,
 * and a worker that already existed when Strider connected to its browser—running, or held by another debugging
 * client—gets the listener without a pause. Strider adds it as soon as it connects, at whatever point the worker's
 * script has reached, even while that client has its top level paused; if the worker has no version yet, Strider adds
 * it once the script's top level has run, after any `statechange` listener of the script's own. In those cases,
 * overwriting `self.serviceWorker`, replacing the event methods, or stopping `statechange` propagation keeps the worker
 * running. One whose `self.serviceWorker` is still `null` once its script has run gets no listener, and Strider logs a
 * warning.
 *
 * @stability unstable
 * @since 0.1.0
 */
import type * as Effect from "effect/Effect"
import type * as Inspectable from "effect/Inspectable"
import type * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Stream from "effect/Stream"
import type * as Deadline from "./Deadline.ts"
import * as Diagnostics from "./Diagnostics.ts"
import * as BrowserWorkerImpl from "./internal/browserWorker.ts"
import * as ReasonCause from "./internal/reasonCause.ts"
import type * as JSHandle from "./JSHandle.ts"
import type * as Page from "./Page.ts"
import * as Reason from "./Reason.ts"
import type * as Subscription from "./Subscription.ts"
import type * as Target from "./Target.ts"
import type * as Url from "./Url.ts"
import type * as UserContext from "./UserContext.ts"

/**
 * Which kind of worker.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Kind = "dedicated" | "shared" | "service"

const TypeId = "~@usestrider/browser/BrowserWorker"

/**
 * A worker you can observe but not evaluate in.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface ObservedBrowserWorker extends Pipeable.Pipeable, Inspectable.Inspectable {
  readonly [TypeId]: typeof TypeId
  /**
   * The worker's realm; fixed.
   */
  readonly realm: Target.RealmId
  /**
   * Which kind of worker; fixed.
   */
  readonly kind: Kind
  /**
   * The worker's script URL; fixed, because a worker's script never changes.
   */
  readonly url: Url.Url
  /**
   * Waits as long as the worker lives, then gives the reason it ended.
   *
   * **Details**
   *
   * A dedicated worker whose page Strider closes, with `page.close`, the page's scope, or its context's removal, ends
   * with the page's reason: `PageClosed`, with what closed the page and the reason `page.close` was given.
   *
   * **Gotchas**
   *
   * On Chromium, the dedicated worker of a page that closes itself (`window.close()`) can end with `RealmDestroyed`
   * rather than the page's `PageClosed`, because Chromium ends the worker before it reports the page's close.
   *
   * On Chromium and Firefox, a dedicated worker's handle closes when the page leaves its document. If the browser
   * restores that document from the back/forward cache, `page.workers` gives a fresh handle for each surviving
   * worker.
   *
   * On WebKit, a dedicated worker ends when its page's main document is replaced, whichever frame started it: WebKit
   * can omit the worker's end then, and doesn't say which frame started it. It has ended by the time the new document
   * is reported. A frame's own navigation leaves it running.
   *
   * On stock WebKit (WebKitGTK 2.54.1), a module worker whose static import fails to load stays in
   * `page.workers` and `closed` stays pending until the worker ends for another reason, such as replacement
   * of its page's main document.
   *
   * **Example** (Logging when a worker ends)
   *
   * ```ts import.meta.vitest
   * import { BrowserWorker } from "@usestrider/browser"
   * import { Console, Effect } from "effect"
   *
   * const watchWorker = Effect.fn("watchWorker")(
   *   function*(worker: BrowserWorker.ObservedBrowserWorker) {
   *     const reason = yield* worker.closed
   *     yield* Console.log(`${worker.url} ended: ${reason._tag}`)
   *   }
   * )
   * ```
   */
  readonly closed: Effect.Effect<Target.CloseReason>
}

/**
 * A worker you can evaluate in.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface BrowserWorker extends ObservedBrowserWorker {
  /**
   * Calls `fn` in the worker and returns the result by value.
   *
   * **Details**
   *
   * Workers have no isolated world, so evaluating in one needs control of its owner.
   *
   * Arguments cross by value, as `Page.evaluate`'s do: primitives, `Date`, `RegExp`, `Map`, `Set`, arrays, and
   * plain objects, recursively. A `JSHandle` from the worker's realm, such as one `evaluateHandle` returned,
   * crosses as the value it refers to, whether it is an argument or nested anywhere inside one; one from another
   * realm, or a value that can't cross, such as an invalid `Date`, fails with `NotSerializable`, naming its path. So
   * does an argument whose arrays, objects, maps, and sets nest more than 296 levels.
   *
   * On Chromium, an evaluation in a dedicated worker that has just started waits until the worker's script has
   * loaded and any init scripts for it have run, then goes ahead; if the worker ends first, it fails with the
   * worker's end. The wait counts against the evaluation's deadline.
   *
   * **Gotchas**
   *
   * On stock WebKit (WebKitGTK 2.54.1), evaluation in a module worker can succeed after a static import fails
   * to load, even though the module body never ran.
   *
   * **Example** (Reading each worker's user agent)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const workerAgents = Effect.fn("workerAgents")(function*(page: Page.Page) {
   *   const workers = yield* page.workers
   *   return yield* Effect.forEach(
   *     workers,
   *     (worker) => worker.evaluate(() => navigator.userAgent)
   *   )
   * })
   * ```
   */
  evaluate<Args extends ReadonlyArray<unknown>, B>(
    fn: (...args: Args) => B | Promise<B>,
    ...args: Args
  ): Effect.Effect<JSHandle.Serialized<B>, BrowserWorkerError | Target.TargetGone | Deadline.Timeout>
  /**
   * Calls `fn` in the worker and returns its result as a handle in the worker's realm, released when the caller's
   * scope closes, for values that can't come back by value, such as the worker's global.
   *
   * **Details**
   *
   * Arguments cross as they do for `evaluate`: by value, a handle from the worker's realm as itself, and one
   * from another realm refused with `NotSerializable`. The handle
   * ends with the worker: using it after the worker ends fails with `TargetGone`. On Chromium, a call in a
   * dedicated worker that has just started waits for the worker's script to load, as `evaluate` does, and fails
   * with `TargetGone` if the worker ends before it loads.
   *
   * **Gotchas**
   *
   * Fails with `Unsupported` on Firefox, which can't evaluate in a worker (`workers.evaluate`).
   *
   * **Example** (Holding a worker's global)
   *
   * ```ts import.meta.vitest
   * import { BrowserWorker, Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const workerOrigin = Effect.fn("workerOrigin")(function*(page: Page.Page) {
   *   const started = yield* BrowserWorker.next(page)
   *   yield* page.getByRole("button", { name: "Start" }).click()
   *   const worker = yield* started
   *   const global = yield* worker.evaluateHandle(() => self)
   *   return yield* global.evaluate((scope) => scope.location.origin)
   * })
   * ```
   */
  evaluateHandle<Args extends ReadonlyArray<unknown>, B>(
    fn: (...args: Args) => B | Promise<B>,
    ...args: Args
  ): Effect.Effect<
    JSHandle.JSHandle<Awaited<B>>,
    BrowserWorkerError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope
  >
}

/**
 * Checks whether a value is a worker.
 *
 * **Gotchas**
 *
 * This identifies the kind, not the access: it narrows to `ObservedBrowserWorker`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isBrowserWorker = (u: unknown): u is ObservedBrowserWorker => Predicate.hasProperty(u, TypeId)

/**
 * Which workers to match.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Filter {
  /**
   * Match workers whose script URL matches this pattern.
   *
   * @default any URL
   */
  readonly url?: Url.Pattern | string | undefined
  /**
   * Match workers of this kind. On a page, only `"dedicated"`: shared and service workers belong to the context,
   * and asking a page for them fails with `InvalidInput`.
   *
   * @default any kind
   */
  readonly kind?: Kind | undefined
}

/**
 * Subscribes to workers and returns the wait: an effect that gives the first match, with its owner's access, and
 * gives the same worker each time it runs.
 *
 * **Gotchas**
 *
 * On stock WebKit (WebKitGTK 2.54.1), `page.workers` omits a classic or module dedicated worker if its main
 * script returns HTTP 404. It also omits a classic dedicated worker if its main script returns HTTP 200 with
 * a content type of `text/plain` or `text/html`. Waiting for any of these workers can time out.
 *
 * **Example** (Waiting for the search worker)
 *
 * ```ts import.meta.vitest
 * import { BrowserWorker, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const searchWorker = Effect.fn("searchWorker")(function*(page: Page.Page) {
 *   const started = yield* BrowserWorker.next(page, {
 *     url: "https://shop.example.com/workers/*"
 *   })
 *   yield* page.goto("https://shop.example.com/search")
 *   return yield* started
 * })
 * ```
 *
 * @stability unstable
 * @category subscriptions
 * @since 0.1.0
 */
export const next: {
  <PE = never, PR = never>(
    target: Page.Page | UserContext.UserContext,
    filter?: Filter | undefined,
    where?: Subscription.Where<BrowserWorker, PE, PR> | undefined
  ): Effect.Effect<
    Effect.Effect<BrowserWorker, PE | Target.TargetGone | Deadline.Timeout>,
    Subscription.SubscriptionError,
    Scope.Scope | PR
  >
  <PE = never, PR = never>(
    target: Page.ObservedPage | UserContext.ObservedUserContext,
    filter?: Filter | undefined,
    where?: Subscription.Where<ObservedBrowserWorker, PE, PR> | undefined
  ): Effect.Effect<
    Effect.Effect<ObservedBrowserWorker, PE | Target.TargetGone | Deadline.Timeout>,
    Subscription.SubscriptionError,
    Scope.Scope | PR
  >
} = BrowserWorkerImpl.next as typeof next

/**
 * Subscribes to workers and returns a stream of every match from now on, with their owner's access.
 *
 * **Example** (Logging service workers as they start)
 *
 * ```ts import.meta.vitest
 * import { BrowserWorker, UserContext } from "@usestrider/browser"
 * import { Console, Effect, Stream } from "effect"
 *
 * const logServiceWorkers = Effect.fn("logServiceWorkers")(
 *   function*(context: UserContext.UserContext) {
 *     const workers = yield* BrowserWorker.stream(context, { kind: "service" })
 *     yield* workers.pipe(
 *       Stream.runForEach((worker) => Console.log(`service worker ${worker.url}`)),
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
export const stream: {
  <PE = never, PR = never>(
    target: Page.Page | UserContext.UserContext,
    filter?: Filter | undefined,
    where?: Subscription.Where<BrowserWorker, PE, PR> | undefined
  ): Effect.Effect<
    Stream.Stream<BrowserWorker, PE | Subscription.EventOverflow | Target.TargetGone>,
    Subscription.SubscriptionError,
    Scope.Scope | PR
  >
  <PE = never, PR = never>(
    target: Page.ObservedPage | UserContext.ObservedUserContext,
    filter?: Filter | undefined,
    where?: Subscription.Where<ObservedBrowserWorker, PE, PR> | undefined
  ): Effect.Effect<
    Stream.Stream<ObservedBrowserWorker, PE | Subscription.EventOverflow | Target.TargetGone>,
    Subscription.SubscriptionError,
    Scope.Scope | PR
  >
} = BrowserWorkerImpl.stream as typeof stream

/**
 * Reads the workers already reported, from the page's or context's event log; never waits.
 *
 * **Details**
 *
 * An operation returns only after the events the browser sent before answering it have been handled, so what
 * it caused is here once it returns, as far as the browser reported it by then and the log still keeps it.
 * The exception is a target whose state is still being read, as when it has just attached or its events
 * overflowed: its events reach the log once that read completes.
 *
 * **Example** (Listing the workers a page started)
 *
 * ```ts import.meta.vitest
 * import { BrowserWorker, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const workerScripts = Effect.fn("workerScripts")(function*(page: Page.ObservedPage) {
 *   const history = yield* BrowserWorker.history(page)
 *   return history.entries.map((worker) => worker.url)
 * })
 * ```
 *
 * @stability unstable
 * @category getters
 * @since 0.1.0
 */
export const history: {
  (
    target: Page.Page | UserContext.UserContext,
    filter?: Filter | undefined
  ): Effect.Effect<Subscription.History<BrowserWorker>, Subscription.SubscriptionError>
  (
    target: Page.ObservedPage | UserContext.ObservedUserContext,
    filter?: Filter | undefined
  ): Effect.Effect<Subscription.History<ObservedBrowserWorker>, Subscription.SubscriptionError>
} = BrowserWorkerImpl.history as typeof history

/**
 * Schema for the reasons evaluating in a worker can fail.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const BrowserWorkerErrorReason = Schema.Union([
  Reason.EvaluationThrown,
  Reason.NotSerializable,
  Reason.NotPermitted,
  Reason.Unsupported,
  Reason.BackendFailure
])

/**
 * The reasons evaluating in a worker can fail.
 *
 * @see [Open output](https://usestrider.dev/docs/versioning#open-outputs)
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type BrowserWorkerErrorReason = typeof BrowserWorkerErrorReason.Type

const BrowserWorkerErrorTypeId = "~@usestrider/browser/BrowserWorker/BrowserWorkerError"

/**
 * Error for an evaluation in a worker that failed.
 *
 * **Example** (Falling back when the worker's code throws)
 *
 * ```ts import.meta.vitest
 * import { BrowserWorker } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const cacheNames = Effect.fn("cacheNames")(
 *   function*(worker: BrowserWorker.BrowserWorker) {
 *     return yield* worker.evaluate(() => caches.keys()).pipe(
 *       Effect.catchReason(
 *         "BrowserWorkerError",
 *         "EvaluationThrown",
 *         () => Effect.succeed([])
 *       )
 *     )
 *   }
 * )
 * ```
 *
 * @stability unstable
 * @category errors
 * @since 0.1.0
 */
export class BrowserWorkerError extends Schema.TaggedError<BrowserWorkerError>(BrowserWorkerErrorTypeId)(
  "BrowserWorkerError",
  {
    reason: BrowserWorkerErrorReason,
    diagnostics: Diagnostics.Diagnostics
  }
) {
  readonly [BrowserWorkerErrorTypeId] = BrowserWorkerErrorTypeId
  override get message(): string {
    return this.reason.message
  }
  override get cause(): unknown {
    return ReasonCause.of(this.reason)
  }
}

/**
 * Checks whether a value is a `BrowserWorkerError`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isBrowserWorkerError = (u: unknown): u is BrowserWorkerError =>
  Predicate.hasProperty(u, BrowserWorkerErrorTypeId)
