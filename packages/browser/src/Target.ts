/**
 * What operations act on, how each one is identified, and how it ends.
 *
 * A target is a page, a frame, a document, a JavaScript realm, a user context, or the browser. A dialog or file
 * chooser awaiting a decision, a download, and a request's hop can also end, and are named when they do. Strider gives each an
 * id, which only means something where it came from, so ids are accepted only in branded form and checked against
 * their origin when used. When a target ends, every operation on it fails with `TargetGone`, which says what ended
 * and why.
 *
 * @stability unstable
 * @since 0.1.0
 */
import * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as Diagnostics from "./Diagnostics.ts"

/**
 * Schema for the id of a page or a frame, which the HTML spec calls a navigable.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const NavigableId = Schema.String.pipe(Schema.brand("~@usestrider/browser/Target/NavigableId"))

/**
 * Id of a page or a frame.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type NavigableId = typeof NavigableId.Type

/**
 * Schema for the id of one document. A navigation that replaces the document gives the new one a new id.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const DocumentId = Schema.String.pipe(Schema.brand("~@usestrider/browser/Target/DocumentId"))

/**
 * Id of one document.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type DocumentId = typeof DocumentId.Type

/**
 * Schema for the id of one JavaScript realm: a document's main or isolated world, or a worker.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const RealmId = Schema.String.pipe(Schema.brand("~@usestrider/browser/Target/RealmId"))

/**
 * Id of one JavaScript realm.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type RealmId = typeof RealmId.Type

/**
 * The one-line fix every close reason carries: a field of its own, so a reason built without one has this.
 */
const hinted = (hint: string) => Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed(hint)))

/**
 * Reason for a target that ended because the browser closed or its launched process exited with a code.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class BrowserClosed extends Schema.Error<BrowserClosed>("@usestrider/browser/Target/BrowserClosed")({
  _tag: Schema.tag("BrowserClosed"),
  hint: hinted("Launch or connect to a browser again")
}) {
  override get message(): string {
    return `The browser closed (${this.hint})`
  }
}

/**
 * Reason for a target that ended after its launched browser process was confirmed to have exited by signal.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class BrowserCrashed extends Schema.Error<BrowserCrashed>("@usestrider/browser/Target/BrowserCrashed")({
  _tag: Schema.tag("BrowserCrashed"),
  hint: hinted("Launch the browser again; its own log says why")
}) {
  override get message(): string {
    return `The browser crashed (${this.hint})`
  }
}

/**
 * Reason for a target that ended because Strider's connection to the browser broke.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class ConnectionLost extends Schema.Error<ConnectionLost>("@usestrider/browser/Target/ConnectionLost")({
  _tag: Schema.tag("ConnectionLost"),
  hint: hinted("Connect again; the browser may have exited")
}) {
  override get message(): string {
    return `The connection to the browser was lost (${this.hint})`
  }
}

/**
 * Reason for a target that ended because Strider can no longer tell what the browser holds.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class ModelUnavailable extends Schema.Error<ModelUnavailable>("@usestrider/browser/Target/ModelUnavailable")({
  _tag: Schema.tag("ModelUnavailable"),
  hint: hinted("Open the page again; if it keeps happening, report it")
}) {
  override get message(): string {
    return `Strider lost track of the browser's state (${this.hint})`
  }
}

/**
 * Reason for a target that ended because its user context was removed.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class UserContextRemoved
  extends Schema.Error<UserContextRemoved>("@usestrider/browser/Target/UserContextRemoved")({
    _tag: Schema.tag("UserContextRemoved"),
    hint: hinted("Create a new user context")
  })
{
  override get message(): string {
    return `The user context was removed (${this.hint})`
  }
}

/**
 * Reason for a handle whose access was released: the `Scope` that held it closed.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class AccessReleased extends Schema.Error<AccessReleased>("@usestrider/browser/Target/AccessReleased")({
  _tag: Schema.tag("AccessReleased"),
  hint: hinted("Call `.control` or `.inspect` again for a new handle")
}) {
  override get message(): string {
    return `The access this handle held was released (${this.hint})`
  }
}

/**
 * Reason for a target that ended because its page's renderer crashed.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class PageCrashed extends Schema.Error<PageCrashed>("@usestrider/browser/Target/PageCrashed")({
  _tag: Schema.tag("PageCrashed"),
  hint: hinted("Open the page again")
}) {
  override get message(): string {
    return `The page crashed (${this.hint})`
  }
}

/**
 * Reason for a target that ended because its frame was removed from the page.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class FrameDetached extends Schema.Error<FrameDetached>("@usestrider/browser/Target/FrameDetached")({
  _tag: Schema.tag("FrameDetached"),
  hint: hinted("Find the frame again from its page's frames")
}) {
  override get message(): string {
    return `The frame was detached (${this.hint})`
  }
}

/**
 * Reason for a target that ended because a navigation replaced its document.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class DocumentReplaced extends Schema.Error<DocumentReplaced>("@usestrider/browser/Target/DocumentReplaced")({
  _tag: Schema.tag("DocumentReplaced"),
  hint: hinted("Locate again in the page's current document")
}) {
  override get message(): string {
    return `The document was replaced (${this.hint})`
  }
}

/**
 * Reason for a target that ended because the browser dropped its document from the back-forward cache.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class DocumentEvicted extends Schema.Error<DocumentEvicted>("@usestrider/browser/Target/DocumentEvicted")({
  _tag: Schema.tag("DocumentEvicted"),
  hint: hinted("Navigate to it again")
}) {
  override get message(): string {
    return `The document was evicted (${this.hint})`
  }
}

/**
 * Reason for a target that ended because the browser destroyed its document.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class DocumentDestroyed extends Schema.Error<DocumentDestroyed>("@usestrider/browser/Target/DocumentDestroyed")({
  _tag: Schema.tag("DocumentDestroyed"),
  hint: hinted("Locate again in the page's current document")
}) {
  override get message(): string {
    return `The document was destroyed (${this.hint})`
  }
}

/**
 * Reason for a target that ended because its document unloaded.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class DocumentUnloaded extends Schema.Error<DocumentUnloaded>("@usestrider/browser/Target/DocumentUnloaded")({
  _tag: Schema.tag("DocumentUnloaded"),
  hint: hinted("Locate again in the page's current document")
}) {
  override get message(): string {
    return `The document was unloaded (${this.hint})`
  }
}

/**
 * Reason for a target that ended because its JavaScript realm ended, such as with its document or a worker.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class RealmDestroyed extends Schema.Error<RealmDestroyed>("@usestrider/browser/Target/RealmDestroyed")({
  _tag: Schema.tag("RealmDestroyed"),
  hint: hinted("Evaluate again in the page's current realm")
}) {
  override get message(): string {
    return `The realm was destroyed (${this.hint})`
  }
}

/**
 * Reason for a WebSocket or EventSource that closed, whether the page or the server closed it, or the page left it
 * by loading another document, removing its iframe or ending its worker.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class NetworkConnectionClosed
  extends Schema.Error<NetworkConnectionClosed>("@usestrider/browser/Target/NetworkConnectionClosed")({
    _tag: Schema.tag("NetworkConnectionClosed"),
    hint: hinted("Open the connection again")
  })
{
  override get message(): string {
    return `The network connection closed (${this.hint})`
  }
}

/**
 * Reason for a WebSocket whose page-script observation was removed while the socket was still open.
 *
 * **Details**
 *
 * The socket itself may still be open: nothing more of it is reported, its `frames` end, and `closed` gives this
 * reason rather than waiting for a close that the script no longer reports.
 *
 * **Example** (Telling a removed observation from a closed socket)
 *
 * ```ts import.meta.vitest
 * import type { NetworkConnection } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const stillOpen = Effect.fn("stillOpen")(
 *   function*(socket: NetworkConnection.NetworkConnection) {
 *     const reason = yield* socket.closed
 *     return reason._tag === "NetworkConnectionUnobserved"
 *   }
 * )
 * ```
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class NetworkConnectionUnobserved
  extends Schema.Error<NetworkConnectionUnobserved>("@usestrider/browser/Target/NetworkConnectionUnobserved")({
    _tag: Schema.tag("NetworkConnectionUnobserved"),
    hint: hinted("Observe the page's WebSockets again before it opens the connection")
  })
{
  override get message(): string {
    return `The observation reporting the network connection was removed while it was open (${this.hint})`
  }
}

/**
 * Reason for a WebSocket or EventSource that ended on an error, such as a handshake the server refused, with the
 * browser's message.
 *
 * **Details**
 *
 * `error` is the browser's own text, such as Chromium's `"Error during WebSocket handshake: Unexpected response
 * code: 400"`. A socket that closes without an error ends `NetworkConnectionClosed` instead. A page, context or
 * browser that ends before the socket's own close gives its reason instead, such as `PageClosed`, even after an
 * error.
 *
 * **Example** (Reading why a WebSocket failed)
 *
 * ```ts import.meta.vitest
 * import type { NetworkConnection } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const failure = Effect.fn("failure")(
 *   function*(socket: NetworkConnection.NetworkConnection) {
 *     const reason = yield* socket.closed
 *     return reason._tag === "NetworkConnectionFailed" ? reason.error : undefined
 *   }
 * )
 * ```
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class NetworkConnectionFailed
  extends Schema.Error<NetworkConnectionFailed>("@usestrider/browser/Target/NetworkConnectionFailed")({
    _tag: Schema.tag("NetworkConnectionFailed"),
    error: Schema.String,
    hint: hinted("Check the server the connection was opened to, then open it again")
  })
{
  override get message(): string {
    return `The network connection failed: ${this.error} (${this.hint})`
  }
}

/**
 * Reason for a page that closed.
 *
 * **Details**
 *
 * `by` says what closed it: `"command"` when `page.close` did, `"script"` when the page closed itself or the user
 * did, and `"userContextRemoved"` when its context was removed. `reason` is the text given to `page.close`, if any,
 * which the message quotes, so an operation that fails with `TargetGone` carrying it, such as an expectation still
 * waiting as the page closed, says why.
 *
 * **Example** (Reading the reason a page was closed with)
 *
 * ```ts import.meta.vitest
 * import { Target } from "@usestrider/browser"
 *
 * const closed = new Target.PageClosed({ by: "command", reason: "The checkout finished" })
 * console.log(closed.message)
 * // The page closed (by command: "The checkout finished"; Open a new page)
 * ```
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class PageClosed extends Schema.Error<PageClosed>("@usestrider/browser/Target/PageClosed")({
  _tag: Schema.tag("PageClosed"),
  by: Schema.Literals(["command", "script", "userContextRemoved"]),
  reason: Schema.optional(Schema.String),
  hint: hinted("Open a new page")
}) {
  override get message(): string {
    const reason = this.reason === undefined ? "" : `: ${JSON.stringify(this.reason)}`
    return `The page closed (by ${this.by}${reason}; ${this.hint})`
  }
}

/**
 * Reason for a dialog, file chooser, or paused request that ended before it was decided, or was decided already.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class ObligationEnded extends Schema.Error<ObligationEnded>("@usestrider/browser/Target/ObligationEnded")({
  _tag: Schema.tag("ObligationEnded"),
  hint: hinted("It was decided or its page moved on; handle the next one")
}) {
  override get message(): string {
    return `The dialog, file chooser, or paused request ended (${this.hint})`
  }
}

/**
 * Reason for a download that Strider no longer holds.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class DownloadEnded extends Schema.Error<DownloadEnded>("@usestrider/browser/Target/DownloadEnded")({
  _tag: Schema.tag("DownloadEnded"),
  hint: hinted("Start the download again")
}) {
  override get message(): string {
    return `The download ended (${this.hint})`
  }
}

/**
 * Reason for a request's hop that Strider no longer holds.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class HopEnded extends Schema.Error<HopEnded>("@usestrider/browser/Target/HopEnded")({
  _tag: Schema.tag("HopEnded"),
  hint: hinted("Read a request soon after it finishes; Strider keeps only the latest ones")
}) {
  override get message(): string {
    return `The request's hop ended (${this.hint})`
  }
}

/**
 * Reason for a target that ended for a reason Strider did not see.
 *
 * **Details**
 *
 * Strider knows the target is gone but was told neither why nor by what, such as a page that was created and gone
 * before it could be reported. A cause Strider did see has a reason of its own.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class Vanished extends Schema.Error<Vanished>("@usestrider/browser/Target/Vanished")({
  _tag: Schema.tag("Vanished"),
  hint: hinted("Open it again; if it keeps happening, report it")
}) {
  override get message(): string {
    return `It ended for a reason Strider did not see (${this.hint})`
  }
}

/**
 * Schema for why a target ended: one of the reasons below, each a class with a `hint`.
 *
 * **Details**
 *
 * - Browser-wide: `BrowserClosed`, `BrowserCrashed`, `ConnectionLost`, `ModelUnavailable` (Strider lost track
 *   of the browser's state). A context or page still held when its browser's scope closes ends with
 *   `BrowserClosed`.
 * - Context and access: `UserContextRemoved`, `AccessReleased`.
 * - Pages and frames: `PageClosed` (with what closed it, and the reason `page.close` was given), `PageCrashed`,
 *   `FrameDetached`.
 * - Dialogs, file choosers, paused requests, downloads, and request hops: `ObligationEnded` (a dialog, file chooser,
 *   or paused request), `DownloadEnded`, `HopEnded`.
 * - No cause seen: `Vanished`, for a target Strider knows is gone but not why.
 * - Documents and realms: `DocumentReplaced`, `DocumentEvicted`, `DocumentDestroyed`, `DocumentUnloaded`,
 *   `RealmDestroyed`. A realm that ends with a page Strider closes (`page.close`, the page's scope, or its
 *   context's removal) carries the page's reason instead, such as `PageClosed` with the reason `page.close` was
 *   given; so does a dedicated worker of that page. On Chromium, the worker of a page that closes itself
 *   (`window.close()`) can end with `RealmDestroyed`, because Chromium ends the worker before it reports the page's
 *   close.
 *   A dedicated worker can take the reason its frame ended: on Firefox, a removed frame's worker ends with
 *   `FrameDetached` when the frame's removal arrives before the worker's own destruction (or Firefox omits the
 *   worker's), and with `RealmDestroyed` when the worker's destruction arrives first; on Chromium and WebKit it ends
 *   with `RealmDestroyed`.
 * - Connections: `NetworkConnectionClosed`, for a WebSocket or EventSource the page or the server closed or the
 *   page left, and `NetworkConnectionFailed`, for one that ended on an error, with the browser's message, and
 *   `NetworkConnectionUnobserved`, for a WebSocket whose page-script observation was removed while it was open. A
 *   connection whose page, context or browser ends first takes that reason instead.
 *   (`ConnectionLost` is the browser's connection.)
 *
 * **Example** (Telling why a target ended)
 *
 * ```ts import.meta.vitest
 * import { Target } from "@usestrider/browser"
 *
 * const describe = (reason: Target.CloseReason): string => {
 *   switch (reason._tag) {
 *     case "PageClosed":
 *       return `The page closed, by ${reason.by}`
 *     case "BrowserClosed":
 *       return "The browser closed"
 *     case "RealmDestroyed":
 *       return "The page's document went"
 *     default:
 *       return reason.message
 *   }
 * }
 *
 * console.log(describe(new Target.PageClosed({ by: "command" })))
 * ```
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const CloseReason = Schema.Union([
  BrowserClosed,
  BrowserCrashed,
  ConnectionLost,
  ModelUnavailable,
  UserContextRemoved,
  AccessReleased,
  PageClosed,
  ObligationEnded,
  DownloadEnded,
  HopEnded,
  PageCrashed,
  FrameDetached,
  DocumentReplaced,
  DocumentEvicted,
  DocumentDestroyed,
  DocumentUnloaded,
  RealmDestroyed,
  NetworkConnectionClosed,
  NetworkConnectionFailed,
  NetworkConnectionUnobserved,
  Vanished
])

/**
 * Why a target ended.
 *
 * @see [Open output](https://usestrider.dev/docs/versioning#open-outputs)
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type CloseReason = typeof CloseReason.Type

/**
 * Schema for which target an operation was acting on.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Description = Schema.Union([
  Schema.TaggedStruct("Page", { id: NavigableId }),
  Schema.TaggedStruct("Frame", { id: NavigableId }),
  Schema.TaggedStruct("Document", { id: DocumentId }),
  Schema.TaggedStruct("Realm", { id: RealmId }),
  Schema.TaggedStruct("UserContext", {}),
  Schema.TaggedStruct("Browser", {}),
  Schema.TaggedStruct("Obligation", { id: Schema.String }),
  Schema.TaggedStruct("Download", { id: Schema.String }),
  Schema.TaggedStruct("Hop", { id: Schema.String })
])

/**
 * Which target an operation was acting on.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Description = typeof Description.Type

/**
 * Schema for which target produced an event: a page, or a worker's realm.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const EventOrigin = Schema.Union([
  Schema.TaggedStruct("Page", { page: NavigableId }),
  Schema.TaggedStruct("Worker", { realm: RealmId })
])

/**
 * Which target produced an event: a page, or a worker's realm.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type EventOrigin = typeof EventOrigin.Type

const TargetGoneTypeId = "~@usestrider/browser/Target/TargetGone"

/**
 * Error for an operation whose target ended before or while it ran.
 *
 * **Details**
 *
 * Every operation on a page, frame, document, realm, context, or browser can fail this way, so it isn't part of
 * any module's error. `reason` is one of the `CloseReason` classes, such as `PageClosed`, each with a `hint` that
 * says what to do next; match one with `Effect.catchReason`. When a page closes normally, its event streams end instead of failing; its waits and other
 * operations still fail.
 *
 * **Example** (Treating a closed popup as done)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const dismiss = Effect.fn("dismiss")(function*(popup: Page.Page) {
 *   yield* popup.getByRole("button", { name: "Close" }).click().pipe(
 *     Effect.catchReason("TargetGone", "PageClosed", () => Effect.void)
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category errors
 * @since 0.1.0
 */
export class TargetGone extends Schema.TaggedError<TargetGone>(TargetGoneTypeId)("TargetGone", {
  target: Description,
  reason: CloseReason,
  diagnostics: Diagnostics.Diagnostics
}) {
  readonly [TargetGoneTypeId] = TargetGoneTypeId
  override get message(): string {
    return `${this.target._tag} gone: ${this.reason.message}`
  }
}

/**
 * Checks whether a value is a `TargetGone`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isTargetGone = (u: unknown): u is TargetGone => Predicate.hasProperty(u, TargetGoneTypeId)
