/**
 * The WebSockets and event sources a page opens: connections that stay open and carry messages.
 *
 * A connection is reported to its page and context when it opens. Its frames are a separate subscription, the
 * connection's `frames`.
 *
 * **Gotchas**
 *
 * Connections are a capability, `networkConnections`:
 *
 * - CDP reports both kinds, with their frames.
 * - WebKit reports WebSockets, and an `EventSource` only as its request, so `kind: "eventSource"` fails with
 *   `Unsupported` there.
 * - BiDi reports a WebSocket's handshake as a request and nothing after it, so subscribing fails with
 *   `Unsupported`.
 *
 * While `observeWebSockets` is in place on a page or its context, a page script reports the page's WebSockets too,
 * on every backend. Where the browser reports them as well, as on Chromium, one socket gives two connections; each
 * connection's `observedBy` says which reported it, and a filter's `observedBy` takes one.
 *
 * A WebSocket that fails, as when the server refuses its handshake, is reported through how it ends: its `closed`
 * gives `NetworkConnectionFailed` with the browser's message. There is no separate error event.
 *
 * @stability unstable
 * @since 0.1.0
 */
import type * as DateTime from "effect/DateTime"
import type * as Effect from "effect/Effect"
import type * as Inspectable from "effect/Inspectable"
import type * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Stream from "effect/Stream"
import type * as Deadline from "./Deadline.ts"
import * as NetworkConnectionImpl from "./internal/networkConnection.ts"
import * as MonotonicInstant from "./MonotonicInstant.ts"
import type * as Page from "./Page.ts"
import type * as Subscription from "./Subscription.ts"
import type * as Target from "./Target.ts"
import type * as Url from "./Url.ts"
import type * as UserContext from "./UserContext.ts"

/**
 * Schema for the id of a connection.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Id = Schema.String.pipe(Schema.brand("~@usestrider/browser/NetworkConnection/Id"))

/**
 * Id of a connection.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Id = typeof Id.Type

/**
 * Which kind of connection.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Kind = "webSocket" | "eventSource"

/**
 * One message that crossed a connection.
 *
 * **Details**
 *
 * A payload is `Text` or `Binary`, or `Omitted` with only its size in bytes, when a page script reports the message
 * and it is over 1 MiB, so the page never copies a large message to report it.
 *
 * **Example** (Reading a frame's payload)
 *
 * ```ts import.meta.vitest
 * import { NetworkConnection } from "@usestrider/browser"
 *
 * const describe = (frame: NetworkConnection.Frame) =>
 *   frame.payload._tag === "Text"
 *     ? frame.payload.text
 *     : frame.payload._tag === "Binary"
 *     ? `${frame.payload.bytes.length} bytes`
 *     : `${frame.payload.size} bytes, not reported`
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export class Frame extends Schema.Class<Frame>("@usestrider/browser/NetworkConnection/Frame")({
  direction: Schema.Literals(["sent", "received"]),
  payload: Schema.Union([
    Schema.TaggedStruct("Text", { text: Schema.String }),
    Schema.TaggedStruct("Binary", { bytes: Schema.Uint8Array }),
    Schema.TaggedStruct("Omitted", { size: Schema.Number })
  ]),
  at: MonotonicInstant.MonotonicInstant
}) {}

/**
 * Which reported a connection: `"browser"`, through the browser's protocol, or `"script"`, through the page script
 * that `observeWebSockets` installs.
 *
 * **Example** (Taking only the script's reports)
 *
 * ```ts import.meta.vitest
 * import { NetworkConnection, type Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const observedBy: NetworkConnection.ObservedBy = "script"
 *
 * const fromScript = Effect.fn("fromScript")(function*(page: Page.Page) {
 *   return yield* NetworkConnection.stream(page, { kind: "webSocket", observedBy })
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type ObservedBy = "browser" | "script"

const TypeId = "~@usestrider/browser/NetworkConnection"

/**
 * A WebSocket or EventSource connection.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface NetworkConnection extends Pipeable.Pipeable, Inspectable.Inspectable {
  readonly [TypeId]: typeof TypeId
  readonly id: Id
  /**
   * Which kind of connection it is.
   */
  readonly kind: Kind
  /**
   * The URL it connected to.
   */
  readonly url: Url.Url
  /**
   * Which reported it: `"browser"`, through the browser's protocol, or `"script"`, through the page script that
   * `observeWebSockets` installs. A socket both report is two connections, one from each.
   */
  readonly observedBy: ObservedBy
  /**
   * When it opened, in wall-clock time.
   */
  readonly openedAt: DateTime.Utc
  /**
   * Subscribes to the frames that cross the connection, and gives a stream of every one from then on.
   *
   * **Example** (Watching the first frames of a chat socket)
   *
   * ```ts import.meta.vitest
   * import { NetworkConnection, Page } from "@usestrider/browser"
   * import { Console, Effect, Stream } from "effect"
   *
   * const watchChat = Effect.fn("watchChat")(function*(page: Page.Page) {
   *   const opened = yield* NetworkConnection.next(page, {
   *     kind: "webSocket",
   *     url: "wss://chat.example.com/*"
   *   })
   *   yield* page.getByRole("button", { name: "Open chat" }).click()
   *   const chat = yield* opened
   *   const frames = yield* chat.frames
   *   yield* frames.pipe(
   *     Stream.take(3),
   *     Stream.runForEach((frame) => Console.log(frame.direction))
   *   )
   * })
   * ```
   */
  readonly frames: Effect.Effect<
    Stream.Stream<Frame, Subscription.EventOverflow | Target.TargetGone>,
    Subscription.SubscriptionError,
    Scope.Scope
  >
  /**
   * Waits as long as the connection is open, then gives the reason it ended: `NetworkConnectionClosed` when the
   * page or the server closed it or the page left it, and `NetworkConnectionFailed` when it ended on an error, such
   * as a handshake the server refused, with the browser's message. A page, context or browser that ends before the
   * connection's own close gives its own reason, such as `PageClosed`, even after an error.
   *
   * **Details**
   *
   * A page leaves a connection as it loads another document, as an iframe that opened it loads another document or
   * is removed, or as the worker that opened it ends. The connection stays open through a same-document navigation. A
   * page the browser keeps in its back/forward cache counts as left: `closed` completes at the navigation. Once the
   * page is restored, a WebSocket has nothing more to report, and an EventSource that goes on is a new connection. On
   * WebKit, a WebSocket opened by a worker of a removed iframe is the exception: `closed` waits until the page loads
   * another document. A connection Strider can no longer observe ends `ModelUnavailable`.
   *
   * An EventSource's connection ends as its request does: `NetworkConnectionClosed` when the page calls `close()` or
   * the server ends the stream, `NetworkConnectionFailed` when the request fails. An EventSource that reconnects
   * gives a new connection.
   *
   * The reason stays on the connection, so waiting after it ended gives the same reason at once. The messages are
   * each browser's own: Chromium's names the status (`"Error during WebSocket handshake: Unexpected response code:
   * 400"`), WebKit's doesn't (`"The server did not accept the WebSocket handshake."`). A connection the page script
   * reports (`observedBy: "script"`) fails with the fixed message `"The WebSocket fired an error event, which
   * carries no reason"`, since the page's `error` event has none, and gives `NetworkConnectionUnobserved` when its
   * observation is removed while it is open: the socket itself may still be open then.
   *
   * **Example** (Checking that leaving a chat closes its socket)
   *
   * ```ts import.meta.vitest
   * import { NetworkConnection, Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const leaveChat = Effect.fn("leaveChat")(
   *   function*(page: Page.Page, chat: NetworkConnection.NetworkConnection) {
   *     yield* page.getByRole("button", { name: "Leave chat" }).click()
   *     const reason = yield* chat.closed
   *     return reason._tag === "NetworkConnectionClosed"
   *   }
   * )
   * ```
   */
  readonly closed: Effect.Effect<Target.CloseReason>
}

/**
 * Checks whether a value is a `NetworkConnection`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isNetworkConnection = (u: unknown): u is NetworkConnection => Predicate.hasProperty(u, TypeId)

/**
 * Which connections to match.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Filter {
  /**
   * Match connections to URLs matching this pattern.
   *
   * @default any URL
   */
  readonly url?: Url.Pattern | string | undefined
  /**
   * Match connections of this kind.
   *
   * @default either kind
   */
  readonly kind?: Kind | undefined
  /**
   * Match connections this source reported: `"browser"` or `"script"`. `"browser"` fails with `Unsupported` where
   * the browser can't report connections, as on Firefox, even while a page script reports them.
   *
   * @default either source
   */
  readonly observedBy?: ObservedBy | undefined
}

/**
 * Subscribes to connections and returns the wait: an effect whose value is the first match, the same each time it
 * runs.
 *
 * **Details**
 *
 * The wait fails at once, once it has checked the connections that arrived before, with `EventOverflow`, whose `lostBy`
 * is `"source"`, when a page script watching WebSockets loses reports that the filter could have taken
 * (`Page.observeWebSockets`), and so does one made while that lasts: the connection waited for may be among them, so a
 * later one might not be the first match. A match from before the loss still wins. A filter that allows no script's
 * WebSocket, `observedBy: "browser"` or `kind: "eventSource"`, isn't affected.
 *
 * **Example** (Waiting for a product page's live stock updates)
 *
 * ```ts import.meta.vitest
 * import { NetworkConnection, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const openProduct = Effect.fn("openProduct")(function*(page: Page.Page) {
 *   const opened = yield* NetworkConnection.next(page, {
 *     kind: "eventSource",
 *     url: "https://shop.example.com/api/**"
 *   })
 *   yield* page.goto("https://shop.example.com/products/boots")
 *   const updates = yield* opened
 *   return updates.url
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
  where?: Subscription.Where<NetworkConnection, PE, PR> | undefined
): Effect.Effect<
  Effect.Effect<NetworkConnection, PE | Subscription.EventOverflow | Target.TargetGone | Deadline.Timeout>,
  Subscription.SubscriptionError,
  Scope.Scope | PR
> => NetworkConnectionImpl.next(target, filter, where)

/**
 * Subscribes to connections and emits every match from now on.
 *
 * **Example** (Logging every WebSocket a page opens)
 *
 * ```ts import.meta.vitest
 * import { NetworkConnection, Page } from "@usestrider/browser"
 * import { Console, Effect, Stream } from "effect"
 *
 * const logSockets = Effect.fn("logSockets")(function*(page: Page.ObservedPage) {
 *   const sockets = yield* NetworkConnection.stream(page, { kind: "webSocket" })
 *   yield* sockets.pipe(
 *     Stream.runForEach((socket) => Console.log(socket.url)),
 *     Effect.forkScoped
 *   )
 * })
 * ```
 *
 * **Example** (Taking only the sockets a page script reports)
 *
 * ```ts import.meta.vitest
 * import { NetworkConnection, Page } from "@usestrider/browser"
 * import { Console, Effect, Stream } from "effect"
 *
 * const logScriptSockets = Effect.fn("logScriptSockets")(function*(page: Page.Page) {
 *   yield* page.observeWebSockets({ implementation: "script" })
 *   const sockets = yield* NetworkConnection.stream(page, {
 *     kind: "webSocket",
 *     observedBy: "script"
 *   })
 *   yield* sockets.pipe(
 *     Stream.runForEach((socket) => Console.log(socket.observedBy, socket.url)),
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
  where?: Subscription.Where<NetworkConnection, PE, PR> | undefined
): Effect.Effect<
  Stream.Stream<NetworkConnection, PE | Subscription.EventOverflow | Target.TargetGone>,
  Subscription.SubscriptionError,
  Scope.Scope | PR
> => NetworkConnectionImpl.stream(target, filter, where)

/**
 * Reads the connections the target's event log kept (`UserContext.Options.eventLog`); never waits.
 *
 * **Details**
 *
 * An operation returns only after the events the browser sent before answering it have been handled, so what
 * it caused is here once it returns, as far as the browser reported it by then and the log still keeps it.
 * The exception is a target whose state is still being read, as when it has just attached or its events
 * overflowed: its events reach the log once that read completes.
 *
 * **Example** (Listing the sockets a page has opened)
 *
 * ```ts import.meta.vitest
 * import { NetworkConnection, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const openedSockets = Effect.fn("openedSockets")(function*(page: Page.ObservedPage) {
 *   const history = yield* NetworkConnection.history(page, { kind: "webSocket" })
 *   return history.entries.map((socket) => socket.url)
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
): Effect.Effect<Subscription.History<NetworkConnection>, Subscription.SubscriptionError> =>
  NetworkConnectionImpl.history(target, filter)
