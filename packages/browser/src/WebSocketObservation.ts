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
 * - A flood of messages past the report bound fails that connection's `frames` with `EventOverflow`; its close is
 *   still reported.
 * - Page scripts can see the replacement and interfere with it.
 * - A socket a `routeWebSocket` mock answers isn't reported; one a route passes through to the server is.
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
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type WebSocketObservationErrorReason = typeof WebSocketObservationErrorReason.Type
const ErrorTypeId = "~@usestrider/browser/WebSocketObservation/WebSocketObservationError"

/**
 * Error for a registration that couldn't start watching WebSockets.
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
 * A connection still open when it is removed fails its `frames` with `EventOverflow`, since the script no longer
 * reports them.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Registration extends Declaration.Registration {}
/**
 * Explicit script consent and coverage of a registration.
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
   * on WebKit and attached Chromium, which can't reach a new popup in time; a page's takes either.
   *
   * @default "beforeAuthorScript"
   */
  readonly timing?: "beforeAuthorScript" | "bestEffort" | undefined
}
