/**
 * Watches a context's or a page's WebSockets through a page script, so their messages and closes are reported as
 * `NetworkConnection`s on every backend, Firefox included.
 *
 * **Details**
 *
 * Firefox's WebDriver BiDi reports a WebSocket's handshake as a request, and not its messages or its close. A
 * registration replaces the page's `WebSocket` constructor with a script that reports each socket it creates
 * without changing its traffic, and `observeWebSockets` asks for that choice with `implementation: "script"`. While
 * it is in place, a `NetworkConnection` subscription on its target, or on a page of its context, is accepted on
 * Firefox. On Chromium and WebKit, the script's reports come in addition to the browser's own, so one socket is
 * reported twice.
 *
 * **Gotchas**
 *
 * - It sees only sockets opened after the registration, through the constructor it replaced.
 * - It misses a constructor the page saved earlier, `WebSocketStream`, and shared and service workers.
 * - Frames are messages as the page's script sends and receives them, not wire frames: there are no ping, pong or
 *   fragment frames.
 * - A message over 1 MiB is reported as `Omitted`, with its size.
 * - A failed handshake fails the connection with a fixed message, since the page's `error` event carries no reason.
 * - Each socket's messages are held to 256, or 4 MiB, that Strider hasn't taken yet. Past that, the connection's
 *   `frames` fail with `EventOverflow` and its later messages aren't reported; its close still is.
 * - In each document or worker it watches, the socket creations, opens, errors and closes are held to 1024 that
 *   Strider hasn't taken yet, across that document's sockets. Past that, nothing is dropped unseen: it reports nothing
 *   more of that document, whose open connections' `frames` fail with `EventOverflow`, and whose closes come only when
 *   the document ends. The `NetworkConnection` subscriptions on the document's page or its context that could have
 *   taken a script's report fail with `EventOverflow` too: those whose `kind` allows `"webSocket"` and whose
 *   `observedBy` allows `"script"`, whatever their `url`: streams, and `next` waits, which fail at once, once they
 *   have checked the connections that arrived before, rather than at their deadline. Ones subscribed later fail at once,
 *   until the document ends or the registration is removed.
 * - Each registration's reports are held to 4096 waiting at once. A report past that, or one that can't be read,
 *   may have been any of them, so its document is treated as above: its open connections' `frames` fail, and the
 *   same subscriptions fail, as do those made later, until the document ends or the registration is removed.
 * - Removing the registration ends the connections it reported that are still open: their `frames` end, and
 *   `closed` gives `NetworkConnectionUnobserved`, since the socket itself may still be open.
 * - Page scripts can see the replacement and interfere with it.
 * - A socket a `routeWebSocket` mock answers isn't reported; one a route passes through to the server is.
 * - In a HAR recording, when a page opens more than one same-URL socket whose handshakes can't be told apart by
 *   frame (such as in different frames on Chromium or WebKit), the handshake entries are kept with no messages;
 *   `webSocketFrames: true` stays exact.
 * - EventSource connections aren't covered.
 *
 * @stability unstable
 * @since 0.1.0
 */
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import type * as Declaration from "./Declaration.ts"
import * as Diagnostics from "./Diagnostics.ts"
import * as ReasonCause from "./internal/reasonCause.ts"
import * as Reason from "./Reason.ts"

/**
 * Schema for a WebSocket observation failure.
 *
 * **Example** (Decoding a failure's reason)
 *
 * ```ts import.meta.vitest
 * import { WebSocketObservation } from "@usestrider/browser"
 * import { Schema } from "effect"
 *
 * const decode = Schema.decodeUnknownSync(
 *   WebSocketObservation.WebSocketObservationErrorReason
 * )
 * ```
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const WebSocketObservationErrorReason = Schema.Union([
  Reason.InvalidInput,
  Reason.NotPermitted,
  Reason.Unsupported,
  Reason.BackendFailure
])
/**
 * The reasons watching WebSockets can fail.
 *
 * @see [Open output](https://usestrider.dev/docs/versioning#open-outputs)
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type WebSocketObservationErrorReason = typeof WebSocketObservationErrorReason.Type
const ErrorTypeId = "~@usestrider/browser/WebSocketObservation/WebSocketObservationError"

/**
 * Error for a registration that couldn't start watching WebSockets.
 *
 * **Example** (Telling a refused registration apart)
 *
 * ```ts import.meta.vitest
 * import type { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const watch = Effect.fn("watch")(function*(page: Page.Page) {
 *   return yield* page.observeWebSockets({ implementation: "script" }).pipe(
 *     Effect.catchTag(
 *       "WebSocketObservationError",
 *       (error) => Effect.succeed(error.reason._tag)
 *     )
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category errors
 * @since 0.1.0
 */
export class WebSocketObservationError extends Schema.TaggedError<WebSocketObservationError>(
  "@usestrider/browser/WebSocketObservation/WebSocketObservationError"
)("WebSocketObservationError", {
  reason: WebSocketObservationErrorReason,
  diagnostics: Diagnostics.Diagnostics
}) {
  readonly [ErrorTypeId] = ErrorTypeId
  override get message(): string {
    return this.reason.message
  }
  override get cause(): unknown {
    return ReasonCause.of(this.reason)
  }
}
/**
 * Checks whether a value is a WebSocket observation error.
 *
 * **Example** (Checking an unknown failure)
 *
 * ```ts import.meta.vitest
 * import { WebSocketObservation } from "@usestrider/browser"
 *
 * const describe = (failure: unknown) =>
 *   WebSocketObservation.isWebSocketObservationError(failure)
 *     ? failure.reason._tag
 *     : "other"
 * ```
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isWebSocketObservationError = (value: unknown): value is WebSocketObservationError =>
  Predicate.hasProperty(value, ErrorTypeId)
/**
 * The registration removed early or with its owning scope, after which no new socket is reported.
 *
 * **Details**
 *
 * A connection still open when it is removed ends: its `frames` end, and its `closed` gives
 * `NetworkConnectionUnobserved`, since the script no longer reports it and the socket itself may still be open.
 * A document opened while it is being removed isn't watched once it is.
 *
 * A page that doesn't answer, as one with a dialog open on it, is waited for one command timeout
 * (`Protocol.CommandTimeout`, 30 seconds by default) at most, and `remove` returns. The page's own `WebSocket` is
 * restored once it answers.
 *
 * **Example** (Watching a page's WebSockets for a while)
 *
 * ```ts import.meta.vitest
 * import type { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const watchBriefly = Effect.fn("watchBriefly")(function*(page: Page.Page) {
 *   const registration = yield* page.observeWebSockets({ implementation: "script" })
 *   yield* page.getByRole("button", { name: "Connect" }).click()
 *   yield* registration.remove
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Registration extends Declaration.Registration {}
/**
 * Explicit script consent and coverage of a registration.
 *
 * **Example** (Watching a context's pages and their workers)
 *
 * ```ts import.meta.vitest
 * import type { UserContext, WebSocketObservation } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const options: WebSocketObservation.Options = {
 *   implementation: "script",
 *   workers: true,
 *   timing: "bestEffort"
 * }
 *
 * const watch = Effect.fn("watch")(function*(context: UserContext.UserContext) {
 *   return yield* context.observeWebSockets(options)
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Options {
  readonly implementation: "script"
  /**
   * Includes dedicated workers started after registration, where supported.
   *
   * @default false
   */
  readonly workers?: boolean | undefined
  /**
   * Whether future documents must be watched before author scripts. A context's registration requires bestEffort
   * on WebKit and attached Chromium, which can't reach every new popup in time; a page's takes either.
   *
   * @default "beforeAuthorScript"
   */
  readonly timing?: "beforeAuthorScript" | "bestEffort" | undefined
}
