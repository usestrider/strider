/**
 * User contexts: isolated browser sessions, at two access levels.
 *
 * A context, which Playwright calls a browser context, keeps its storage, cookies, permissions, and emulation apart
 * from every other context. An `ObservedUserContext` is one you don't control, such as an attached browser's
 * default context; a `UserContext` is one you do. There are only two levels, because reads happen on pages.
 *
 * The options a context is created with are declarations held for its life: `Options.emulation` is `emulate(…)`
 * without a scope, and `Options.permissions` is `grant(…)` without one.
 *
 * A context Strider creates saves downloads into a temporary directory of its own, removed when the context closes,
 * unless its `downloads` option says otherwise; the directory's path is on the context's span, as
 * `browser.context.downloads`. It also answers file choosers, canceling those no handler answers. Neither happens
 * on a backend without the capability (`downloads`, `fileChooser`), such as WebKit.
 *
 * @stability unstable
 * @since 0.1.0
 */
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type * as Equal from "effect/Equal"
import { dual } from "effect/Function"
import type * as Cookies from "effect/http/Cookies"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import type * as HttpClientResponse from "effect/http/HttpClientResponse"
import type * as Inspectable from "effect/Inspectable"
import * as Option from "effect/Option"
import type * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Binding from "./Binding.ts"
import type * as BrowserWorker from "./BrowserWorker.ts"
import * as CookieJar from "./CookieJar.ts"
import type * as Deadline from "./Deadline.ts"
import type * as Declaration from "./Declaration.ts"
import * as Diagnostics from "./Diagnostics.ts"
import type * as Emulation from "./Emulation.ts"
import type * as InitScript from "./InitScript.ts"
import * as ReasonCause from "./internal/reasonCause.ts"
import type * as RoutePhaseDiagnostic from "./internal/routePhaseDiagnostic.ts"
import { defaultCookiePath, isSecureCookieUrl } from "./internal/urls.ts"
import type * as Keyboard from "./Keyboard.ts"
import type * as Page from "./Page.ts"
import type * as PageClock from "./PageClock.ts"
import * as Reason from "./Reason.ts"
import type * as Route from "./Route.ts"
import * as StorageState from "./StorageState.ts"
import type * as Target from "./Target.ts"
import type * as Url from "./Url.ts"
import type * as Watchable from "./Watchable.ts"
import type * as WebSocketObservation from "./WebSocketObservation.ts"
import type * as WebSocketRoute from "./WebSocketRoute.ts"

/**
 * Schema for the id of a user context.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Id = Schema.String.pipe(Schema.brand("~@usestrider/browser/UserContext/Id"))

/**
 * Id of a user context.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Id = typeof Id.Type

const TypeId = "~@usestrider/browser/UserContext"

/**
 * A context you can observe but not control, such as an attached browser's default context.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface ObservedUserContext extends Pipeable.Pipeable, Equal.Equal, Inspectable.Inspectable {
  readonly [TypeId]: typeof TypeId
  readonly id: Id
  /**
   * The context's pages, as they open and close.
   *
   * **Example** (Waiting for a second page)
   *
   * ```ts import.meta.vitest
   * import { UserContext } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const secondPage = Effect.fn("secondPage")(
   *   function*(context: UserContext.ObservedUserContext) {
   *     const pages = yield* context.pages.waitFor((pages) => pages.length >= 2)
   *     return pages[1]
   *   }
   * )
   * ```
   */
  readonly pages: Watchable.Watchable<ReadonlyArray<Page.ObservedPage>>
  /**
   * The context's workers: its pages' dedicated workers, and its shared and service workers.
   *
   * **Gotchas**
   *
   * On Chromium, the dedicated workers a page already had as Strider connected can join the list shortly after the
   * connection is made. Reading this doesn't wait for them; a page's `workers` does.
   *
   * **Example** (Waiting for the service worker)
   *
   * ```ts import.meta.vitest
   * import { UserContext } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const serviceWorker = Effect.fn("serviceWorker")(
   *   function*(context: UserContext.ObservedUserContext) {
   *     const workers = yield* context.workers.waitFor((workers) =>
   *       workers.some((each) => each.kind === "service")
   *     )
   *     return workers.find((each) => each.kind === "service")
   *   }
   * )
   * ```
   */
  readonly workers: Watchable.Watchable<ReadonlyArray<BrowserWorker.ObservedBrowserWorker>>
  /**
   * Waits as long as the context lives, then gives the reason it ended.
   *
   * **Details**
   *
   * On launched stock WebKit, when an independent context's MiniBrowser loses its connection unexpectedly,
   * Strider uses a known exit status or waits up to 50 ms for one before disconnect cleanup signals the process.
   * An exit code gives `BrowserClosed`, a confirmed signal gives `BrowserCrashed`, and an unknown status at
   * expiry gives `ConnectionLost`. Held targets in the context end with the same reason, and the main browser
   * stays connected.
   *
   * **Example** (Logging why a context ended)
   *
   * ```ts import.meta.vitest
   * import { UserContext } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const logEnd = Effect.fn("logEnd")(function*(context: UserContext.ObservedUserContext) {
   *   const reason = yield* context.closed
   *   yield* Effect.log(`The context ended: ${reason._tag}`)
   * })
   * ```
   */
  readonly closed: Effect.Effect<Target.CloseReason>
  /**
   * Gains control of the context for the scope. Even reading its storage, with `exportStorageState`, needs
   * control.
   *
   * **Gotchas**
   *
   * A default context the launch configured with `defaultContext` is controlled for the layer's life, so `control`
   * returns that context, and closing the scope that called it takes nothing away.
   *
   * **Example** (Reading the storage of an attached browser's default context)
   *
   * ```ts import.meta.vitest
   * import { Browser } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const defaultStorage = Effect.fn("defaultStorage")(function*() {
   *   const browser = yield* Browser.Browser
   *   const context = yield* browser.defaultContext.control
   *   return yield* context.exportStorageState
   * })
   * ```
   */
  readonly control: Effect.Effect<UserContext, UserContextError, Scope.Scope>
}

/**
 * Permissions a context can grant, by their Permissions API names.
 *
 * **Details**
 *
 * The type takes any other name too, for permissions added after this list.
 *
 * `local-network-access` lets a page reach addresses on the local network and on the machine itself, such as
 * `192.168.0.2` or `127.0.0.1`, from a public origin. Chromium checks those requests against `local-network` for
 * private addresses and `loopback-network` for loopback ones, so granting or denying `local-network-access` there
 * sets all three; `local-network` and `loopback-network` can also be set alone. Firefox has none of the three and
 * refuses them with `InvalidInput` (`permissions.localNetwork`).
 *
 * **Example** (A public page that reaches a local server)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const reachLocalServer = Effect.fn("reachLocalServer")(function*(page: Page.Page) {
 *   yield* page.context.grant(["local-network-access"], {
 *     origin: "https://app.example.com"
 *   })
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Permission =
  | "geolocation"
  | "notifications"
  | "camera"
  | "microphone"
  | "clipboard-read"
  | "clipboard-write"
  | "midi"
  | "background-sync"
  | "persistent-storage"
  | "accelerometer"
  | "gyroscope"
  | "magnetometer"
  | "payment-handler"
  | "storage-access"
  | "local-fonts"
  | "screen-wake-lock"
  | "local-network-access"
  | "local-network"
  | "loopback-network"
  | (string & {})

/**
 * Settings for `grant` and `deny`.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface GrantOptions {
  /**
   * The origin the permissions apply to. Granting or denying to every origin is `Unsupported` on Firefox
   * (`permissions.anyOrigin`).
   *
   * @default every origin
   */
  readonly origin?: Url.Origin | string | undefined
}

/**
 * A context you control.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface UserContext extends ObservedUserContext {
  /**
   * Opens a page in this context. It is closed, with the popups it opened, when the scope closes.
   *
   * **Details**
   *
   * Interrupting it while the browser is still making the page ends it at once. A page the browser goes on to make
   * is closed once it exists, as one is that arrives after the deadline, and the scope waits for that as it closes, up
   * to `Deadline.DefaultBudget`. A page the browser makes after that can stay open.
   *
   * **Example** (A second page in the same session)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const openCart = Effect.fn("openCart")(function*(page: Page.Page) {
   *   const cart = yield* page.context.newPage
   *   yield* cart.goto("https://shop.example.com/cart")
   *   return cart
   * })
   * ```
   */
  readonly newPage: Effect.Effect<Page.Page, Page.PageError | Target.TargetGone | Deadline.Timeout, Scope.Scope>
  readonly pages: Watchable.Watchable<ReadonlyArray<Page.Page>>
  readonly workers: Watchable.Watchable<ReadonlyArray<BrowserWorker.BrowserWorker>>
  /**
   * The context's cookies.
   */
  readonly cookies: CookieJar.CookieJar
  /**
   * Replaces saved storage in this context while preserving its existing pages and their URLs.
   *
   * **Details**
   *
   * Requires `storageStateTracking: true` at context creation. Untracked contexts and contexts with acquired
   * virtual authenticators refuse before mutation: their credentials are outside StorageState, and replacement does
   * not invalidate their live scoped handles. Non-HTTP(S) storage and opaque ancestor partitions refuse. Clears cookies, localStorage, IndexedDB, and available origin-private
   * files for incoming and previously visited origins and partitions, then writes the supplied state, its
   * origin-private files included. Strider refuses a state containing origin-private files before mutation, with
   * `Unsupported` (`storageState.opfs`), on stock WebKit (where `storageState.opfs` is `unsupported`, including on a
   * persistent attach where the page exposes them), and for an origin that can't be a secure context: one that isn't
   * HTTPS or HTTP on a loopback host such as `localhost` or `127.0.0.1`, or, for a partitioned origin, whose top-level
   * origin isn't. A cookie with an empty name refuses before mutation, with
   * `Unsupported` (`cookies.nameless`), on Firefox and stock WebKit. A cookie browsers refuse, one that `CookieJar`'s
   * `set` would refuse (a `SameSite=None`, partitioned, or `__Secure-` cookie that isn't `Secure`, or a `__Host-`
   * cookie that isn't `Secure`, has a leading-dot domain, or has a path other than `/`), refuses before mutation and
   * before any capability check with `InvalidInput`, naming each cookie and its rule, on every browser.
   * Existing-page sessionStorage, HTTP cache, and service-worker registrations are unchanged.
   *
   * **Gotchas**
   *
   * Stop page and worker writers and release storage handles first. Failure or interruption after mutation starts
   * can leave partial changes (`StorageState.PartiallyApplied` for runtime failures); a blocked IndexedDB deletion can complete later when its connection closes.
   * There is no rollback.
   *
   * **Example** (Replacing a live context's login)
   *
   * ```ts import.meta.vitest
   * import { Browser, StorageState } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const reset = Effect.fn("reset")(function*(state: StorageState.StorageState) {
   *   const context = yield* Browser.newContext({ storageStateTracking: true })
   *   const page = yield* context.newPage
   *   yield* context.setStorageState(state)
   *   return page
   * })
   * ```
   */
  readonly setStorageState: (
    state: StorageState.StorageState
  ) => Effect.Effect<void, UserContextError | Target.TargetGone | Deadline.Timeout>
  /**
   * Reads the context's storage, to save and start other contexts from.
   * A cookie or page read that exceeds the operation's deadline fails with `Deadline.Timeout`.
   *
   * **Details**
   *
   * It reads the cookies, and the `localStorage`, IndexedDB, and private files (`opfs`) of every origin the
   * context has seen: those of its pages and frames, open or since closed or navigated away from, and those of the
   * storage state it started from. An origin no page has open is read from a page Strider opens and closes before
   * the export returns. An origin with nothing stored is left out. A context Strider didn't create, such as the
   * browser's default, has its origins recorded from when it is controlled, starting with the documents it has open
   * then, until the last control of it ends.
   * A file a worker holds open through a sync access handle is read as it stands.
   *
   * **Example** (Saving a login as JSON)
   *
   * ```ts import.meta.vitest
   * import { Page, StorageState } from "@usestrider/browser"
   * import { Effect, Schema } from "effect"
   *
   * const saveLogin = Effect.fn("saveLogin")(function*(page: Page.Page) {
   *   const state = yield* page.context.exportStorageState
   *   return yield* Schema.encodeEffect(StorageState.Json)(state)
   * })
   * ```
   */
  readonly exportStorageState: Effect.Effect<
    StorageState.StorageState,
    UserContextError | Target.TargetGone | Deadline.Timeout
  >
  /**
   * A clock for every page of the context, as one timeline, once installed.
   */
  readonly clock: PageClock.PageClock
  /**
   * Intercepts requests matching `pattern` from every page and worker of the context, at one phase, while the
   * registration lives. A page's own routes are asked first; otherwise it works as `Page.route` does.
   *
   * **Details**
   *
   * The route is in force for requests that start after this declaration returns. On Chromium, a request
   * already underway without response interception may miss a later response route. Existing response pauses
   * select the current routes by precedence.
   *
   * While a `"request"` or `"response"` route is in force, the requests of the context's documents, frames, and
   * dedicated workers bypass the browser's HTTP cache, so a request the route continues reaches the server. The
   * cache is used again once the last such route is removed; an `"auth"` route leaves it alone.
   *
   * A `RegExp` or a `URLPattern` object, which the browser can't read, pauses every request of the context while
   * the route is registered, and Strider tests each. A string pattern can pause fewer, though it can still pause some
   * it doesn't match, such as every URL under a `URLPattern` string's fixed start.
   *
   * A page restored from the back/forward cache catches up: a route added while it was cached takes its requests,
   * and one removed no longer does. Restored by a history traversal of Strider's, it catches up before that returns,
   * though the traversal can return first while a dialog is open or as the page is left again. After the page calls
   * `history.back()`, Chromium catches up soon after the restore, and on Firefox and stock WebKit the routes apply
   * from the start.
   *
   * **Gotchas**
   *
   * On an attached Chromium, a `noopener` popup, as a `target="_blank"` link opens by default, and a tab that opens
   * by itself aren't paused as they open, so their first requests can pass the route. A popup that can access its
   * opener waits until the route is in place.
   *
   * On Chromium, a route added while a dialog is open, on a page with no route yet, can miss the request the
   * page's script starts as that dialog returns, such as a `fetch` right after `alert`. Requests that start later
   * are routed.
   *
   * On Chromium, when an iframe from another site navigates to a `srcdoc`, `blob:`, or `about:blank` document of the
   * page's own site, the requests that document makes as it starts can miss the route; later ones are routed.
   *
   * On Chromium, the cache setting is confirmed before this returns, except on a page a navigation is under way
   * in or a dialog is open on: there it is sent before this returns, and the page has it from the dialog's close,
   * or shortly after the new document commits. A route added while a page is navigating may not keep that new
   * document's earliest requests out of the HTTP cache, so one its first script sends can still be answered from
   * the cache; add the route before navigating to be sure. On Firefox, a dedicated worker's requests still use the
   * cache, and a popup another context opens while this route is in force may send its first requests past the
   * cache too, before it gets its own context's setting.
   *
   * On Chromium the route also sees the requests of the context's service and shared workers, a new worker's
   * script load included. Firefox and stock WebKit don't attach service or shared workers, so their requests pass
   * every context route (`network.serviceWorkers`), except on stock WebKit a new service worker's script download,
   * which the context reports and its routes see.
   *
   * On stock WebKit, a route doesn't see a synchronous XHR: the request goes to the network unrouted. A route
   * whose pattern matches the URL of a `<link rel=preload>` stops the preload from loading at all, and no
   * request, response, or failure is reported for it.
   *
   * On Chromium, a page restored from the back/forward cache runs before it catches up: a request the page or a
   * same-site iframe starts by then, as in `pageshow` or a timer soon after, can miss a route added meanwhile,
   * unless the page has had some route in force ever since it was left. Once `page.back()` returns with no dialog
   * open, the page has caught up.
   *
   * A request sent from a `pagehide` handler, such as an analytics beacon, can go past the routes. In every browser
   * they miss the ones sent as the page closes. On Chromium, such requests from a cross-site iframe can bypass routes
   * when the page or the iframe navigates. Removing an iframe can also let its requests through, even on the same site.
   *
   * The phase defaults to `"request"`. Response-only handlers require `{ phase: "response" }`, and
   * authentication handlers require `{ phase: "auth" }`. When options may omit the phase, the handler must
   * also handle `"request"`; union phases require a handler compatible with every possible phase.
   *
   * **Example** (Blocking analytics in every page)
   *
   * ```ts import.meta.vitest
   * import { Page, Route } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const blockAnalytics = Effect.fn("blockAnalytics")(function*(page: Page.Page) {
   *   yield* page.context.route(
   *     "https://analytics.example.com/**",
   *     () => Route.abort()
   *   )
   * })
   * ```
   */
  route<E, R, P extends Route.Phase = "request">(
    pattern: Url.Filter,
    handler: Route.Handler<E, R, NoInfer<P>>,
    options: Route.Options<P> & { readonly phase: P }
  ): Effect.Effect<Route.Registration, Route.RouteError | Target.TargetGone | Deadline.Timeout, Scope.Scope | R>
  route<E, R>(
    pattern: Url.Filter,
    handler: Route.Handler<E, R>,
    options?: Route.Options | undefined
  ): Effect.Effect<Route.Registration, Route.RouteError | Target.TargetGone | Deadline.Timeout, Scope.Scope | R>
  route<E, R, P extends Route.Phase = "request">(
    pattern: Url.Filter,
    handler: Route.Handler<E, R, NoInfer<P> | "request">,
    options?: Route.Options<P> | undefined
  ): Effect.Effect<Route.Registration, Route.RouteError | Target.TargetGone | Deadline.Timeout, Scope.Scope | R>
  route<E, R, P extends Route.Phase = "request", D extends Route.Phase = P | "request">(
    pattern: Url.Filter,
    handler: RoutePhaseDiagnostic.Handler<E, R, NoInfer<P> | "request", D>,
    options?: Route.Options<P> | undefined
  ): Effect.Effect<Route.Registration, Route.RouteError | Target.TargetGone | Deadline.Timeout, Scope.Scope | R>
  /**
   * Mocks or proxies future WebSocket constructions in this context for the caller's scope.
   *
   * **Details**
   *
   * The handler returns its connection's decision, the `Decision` that `open`, `connectToServer` or `fail`
   * produces, so a handler that decides nothing does not compile.
   *
   * Requires explicit script consent. The shim also reaches loaded documents, but cannot capture existing sockets
   * or constructors saved before installation. A page's own routes (`Page.routeWebSocket`) come first; among the
   * context's, the newest matching registration wins. WebKit and attached Chromium require explicit bestEffort timing,
   * since they can't arm every new popup before its first script; Firefox refuses workers. Only dedicated workers started later are covered.
   *
   * A page restored from the back/forward cache catches up: a route added while it was cached takes its new sockets,
   * and one removed no longer does. Restored by a history traversal of Strider's, it catches up before that returns,
   * though the traversal can return first while a dialog is open, and the page catches up once the dialog is handled.
   * After a restore the page starts itself, such as by `history.back()`, it happens soon after, except on Firefox and
   * WebKit, where such a restore goes unnoticed and the page doesn't catch up. The restored page's own `pageshow` runs
   * first, so a route added meanwhile doesn't take a socket it opens there. A socket still waiting for a handler is
   * offered again, and one already decided fails, with `error` and `close` 1006.
   *
   * A pattern that doesn't start with `*` or a scheme resolves against the context's `baseURL`, with the base's
   * `http:` made `ws:` and its `https:` made `wss:`: with a base of `http://localhost:3000/`, `"/socket"` routes
   * `ws://localhost:3000/socket`.
   *
   * **Example** (Echoing a mocked connection)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const mockSocket = Effect.fn("mockSocket")(function*(page: Page.Page) {
   *   yield* page.context.routeWebSocket(
   *     "ws://example.invalid/socket",
   *     (connection) =>
   *       connection.open({ fromPage: (message, reply) => reply.send(message) }),
   *     { implementation: "script" }
   *   )
   * })
   * ```
   */
  routeWebSocket<E, R>(
    pattern: Url.Pattern | string,
    handler: (connection: WebSocketRoute.Connection) => Effect.Effect<WebSocketRoute.Decision, E, R>,
    options: WebSocketRoute.Options
  ): Effect.Effect<
    WebSocketRoute.Registration,
    WebSocketRoute.WebSocketRouteError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope | R
  >
  /**
   * Watches the WebSockets of every page of this context through a page script for the caller's scope, so their
   * messages and closes are reported as `NetworkConnection`s, on Firefox too.
   *
   * **Details**
   *
   * Requires explicit script consent. The script also reaches loaded documents, from now on. While it is in place,
   * a `NetworkConnection` subscription on this context or one of its pages is accepted on Firefox, which otherwise
   * refuses it. On Chromium and WebKit, the script's reports come in addition to the browser's own. WebKit and
   * attached Chromium require explicit bestEffort timing, since they can't reach every new popup before its first
   * script. Only dedicated workers started later are covered.
   *
   * A page restored from the back/forward cache catches up: an observation added while it was cached watches its new
   * sockets, and one removed no longer does. Restored by a history traversal of Strider's, it catches up before that
   * returns, though the traversal can return first while a dialog is open, and the page catches up once the dialog is
   * handled. After a restore the page starts itself, such as by `history.back()`, it happens soon after, except on
   * Firefox and WebKit, where such a restore goes unnoticed and the page doesn't catch up. Sockets open as the page was
   * left are reported no further. The restored page's own `pageshow` runs first: an observation added meanwhile misses
   * a socket it opens there, and so does a kept one on Firefox.
   *
   * **Gotchas**
   *
   * Sockets already open, constructors saved before registration, `WebSocketStream`, shared and service workers,
   * EventSource, and sockets a `routeWebSocket` mock answers aren't reported. Frames are the messages the page's script
   * sends and receives, with no ping, pong or fragment frames, and one over 1 MiB is `Omitted`. A failed handshake
   * fails with a fixed message. Each socket's messages are held to 256, or 4 MiB, not yet taken, past which its
   * `frames` fail with `EventOverflow`. In each document, socket creations, opens, errors and closes are held to 1024
   * not yet taken; past that, nothing more of the document is reported until it ends, and the `NetworkConnection`
   * subscriptions on its page or this context whose `kind` and `observedBy` allow a script's WebSocket, whatever their
   * `url`, streams and `next` waits alike, fail with `EventOverflow`, as do those subscribed later, until the document
   * ends or the registration is removed. The registration's reports are held to 4096 waiting; past that, the document
   * of a report refused is treated the same way, until it ends or the registration is removed. Removing it ends the
   * connections it reported that are still open: their `frames` end, and `closed` gives `NetworkConnectionUnobserved`.
   * Page scripts can see and interfere with the replacement.
   *
   * **Example** (Reading a socket's messages on Firefox)
   *
   * ```ts import.meta.vitest
   * import { NetworkConnection, Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const firstSocket = Effect.fn("firstSocket")(function*(page: Page.Page) {
   *   yield* page.context.observeWebSockets({ implementation: "script" })
   *   const opened = yield* NetworkConnection.next(page.context, { kind: "webSocket" })
   *   yield* page.goto("https://example.com/chat")
   *   return yield* opened
   * })
   * ```
   */
  observeWebSockets(
    options: WebSocketObservation.Options
  ): Effect.Effect<
    WebSocketObservation.Registration,
    WebSocketObservation.WebSocketObservationError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope
  >
  /**
   * Exposes a host function that every page of this context, its popups and its frames, call as `window[name](...)`, while the registration lives.
   *
   * **Details**
   *
   * In the page, the function returns a promise. Its arguments cross by value, as an evaluation's result does, as they
   * are when the call is made, and are decoded by `arguments`; the handler's value is encoded by `result`, crosses as
   * an evaluation's argument does, and resolves the promise. A decoding failure or a failed handler rejects it with an
   * `Error` carrying the message; a defect or an interruption rejects it with a fixed message and is
   * logged. The function is in the main world of documents already open and of every document after, before their
   * own scripts, and not in workers. Removing it deletes it from open documents and rejects the calls still
   * waiting. A name the page or its context already exposes fails with `NameTaken`. On WebKit, a new popup may run its first scripts before the binding arrives.
   * A document holds at most 4096 waiting calls per binding; the next one rejects. The name must be ASCII letters, digits, `_` or `$`, not starting with a digit (`/^[A-Za-z_$][\w$]*$/`), or the call fails with `InvalidInput`.
   *
   * A page restored from the back/forward cache catches up: a binding added while it was cached appears in it, and one
   * removed meanwhile is deleted. `page.back()` and `page.forward()` return once that is done, though they can return
   * before it while a dialog is open. After a restore the page starts itself, such as by `history.back()`, it happens
   * soon after, except on Firefox and WebKit, where such a restore goes unnoticed and the page doesn't catch up. The
   * restored page's own `pageshow` runs first, so a binding added meanwhile isn't there yet.
   *
   * **Gotchas**
   *
   * A call reaches the handler even if its document goes away right after, as one made just before the page
   * navigates or its iframe is removed does. There is then no document to answer, so its promise doesn't settle. A
   * document kept in the back/forward cache gets the answer once its page is restored, whether the handler answered
   * before or after, except after a restore that goes unnoticed (above). Answers are kept for up to 64 departed
   * documents of a binding. Some
   * calls made from a `pagehide` handler are still lost, as the browser doesn't deliver them:
   *
   * - when the page closes, all of them on Firefox and WebKit, and those of its iframes on Chromium
   * - when the page navigates, all of them on Chromium
   * - when an iframe navigates, those of a cross-site iframe on Chromium, and now and then on Firefox
   * - when an iframe is removed, those of a cross-site iframe on Firefox.
   *
   * A handler that fails while the calling document isn't there is logged, as the document may never come back. If its
   * page is restored, the promise rejects then.
   *
   * **Example** (Reading a value the test holds)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect, Schema } from "effect"
   *
   * const exposeAnswer = Effect.fn("exposeAnswer")(function*(page: Page.Page) {
   *   yield* page.context.exposeBinding(
   *     "answer",
   *     { arguments: Schema.Tuple([Schema.String]), result: Schema.Number },
   *     ([question]) => Effect.succeed(question.length)
   *   )
   *   yield* page.evaluateInMainWorld(() => (window as any).answer("why?"))
   * })
   * ```
   */
  exposeBinding<A extends ReadonlyArray<unknown>, B, E, R>(
    name: string,
    schemas: Binding.Schemas<A, B>,
    handler: Binding.Handler<NoInfer<A>, NoInfer<B>, E, R>
  ): Effect.Effect<Binding.Registration, Binding.BindingError | Target.TargetGone | Deadline.Timeout, Scope.Scope | R>
  /**
   * Runs a script in every new document of every page while the registration lives.
   *
   * **Gotchas**
   *
   * On Chromium and Firefox, some same-origin iframes and popups load their first document without a run of its own.
   * See `InitScript` for which.
   *
   * **Example** (Turning on a feature flag in every page)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const enableBeta = Effect.fn("enableBeta")(function*(page: Page.Page) {
   *   yield* page.context.addInitScript(() => {
   *     // A new page's blank document has no storage to write to
   *     if (location.origin === "https://app.example.com") {
   *       localStorage.setItem("beta", "on")
   *     }
   *   })
   * })
   * ```
   */
  addInitScript(
    script: InitScript.Source,
    options?: InitScript.Options | undefined
  ): Effect.Effect<
    InitScript.InitScript,
    Declaration.DeclarationError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope
  >
  /**
   * Overrides the given settings for every page while the registration lives.
   *
   * **Gotchas**
   *
   * - On Chromium, a shared or service worker's `navigator.userAgent` stays the browser's own under an emulated
   *   `userAgent`, though its requests send the emulated one (`emulation.userAgent.sharedWorkers`).
   * - On Firefox, a dedicated worker's requests send the browser's own `user-agent` header, though its
   *   `navigator.userAgent` is emulated (`emulation.userAgent.dedicatedWorkerRequests`).
   * - A dedicated worker that's already running keeps the `navigator.userAgent` it started with; its languages and
   *   request headers follow a new or removed declaration.
   * - On Chromium, frames of one site can share a renderer process, which holds some settings for all of them. As a
   *   frame or page sharing it goes away, Chromium resets them, and Strider sends them again after: a script that
   *   runs in between sees the browser's own values, and runs even where JavaScript is disabled. Pages of one
   *   context that declare different locales, time zones, CPU slowdowns, or network conditions on themselves can
   *   share a renderer, where only one value applies.
   * - On Chromium, a frame or popup that shared a renderer already emulating the locale can run the first scripts of
   *   a document on another site without it.
   * - Settings may not cover what a page does in a `pagehide` handler. On Chromium, when a page or a cross-site iframe
   *   navigates, requests from `pagehide` can lack the extra headers and use the browser's own user agent. When the
   *   page navigates, scripts in `pagehide` can also read the browser's own language and color scheme. When the page
   *   navigates or closes, requests from `pagehide` can reach the server even under `network: "offline"`. On Firefox
   *   and WebKit, requests sent as the page closes go without `extraHTTPHeaders`.
   *
   * **Example** (Dark mode for every page)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const darkMode = Effect.fn("darkMode")(function*(page: Page.Page) {
   *   yield* page.context.emulate({ media: { colorScheme: "dark" } })
   * })
   * ```
   */
  emulate(
    settings: Emulation.Emulation
  ): Effect.Effect<
    Declaration.Registration,
    Declaration.DeclarationError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope
  >
  /**
   * Grants permissions while the registration lives. Grants are combined (AND) with Permissions Policy.
   *
   * **Details**
   *
   * Removing one leaves the others in force, and a later `deny` of the same permission, for its origin or every
   * origin, overrides it while the denial lives. A name the browser doesn't know fails with `InvalidInput`
   * naming it: Firefox's list is shorter than Chromium's. An invalid `origin` fails with `InvalidInput`, formatted
   * under `Diagnostics.CurrentPreset`. WebKit can't grant permissions, so there `grant` fails with `Unsupported`
   * (`permissions`).
   *
   * **Example** (Geolocation for one origin)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const allowLocation = Effect.fn("allowLocation")(function*(page: Page.Page) {
   *   yield* page.context.grant(["geolocation"], { origin: "https://maps.example.com" })
   * })
   * ```
   */
  grant(
    permissions: ReadonlyArray<Permission>,
    options?: GrantOptions | undefined
  ): Effect.Effect<
    Declaration.Registration,
    Declaration.DeclarationError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope
  >
  /**
   * Denies permissions while the registration lives, so the Permissions API reports them `denied` and requests for
   * them fail.
   *
   * **Details**
   *
   * For each permission and origin, the latest grant or denial in force that covers it wins, whether it names that
   * origin or every origin. Removing a denial restores what the others say, or `prompt` when none is left: there is no separate
   * way to set a permission back to `prompt`. Only the permissions named are denied. A name the browser doesn't know
   * fails with `InvalidInput` naming it, and an invalid `origin` fails with `InvalidInput`, formatted under
   * `Diagnostics.CurrentPreset`. WebKit can't set permissions, so there `deny` fails with `Unsupported`
   * (`permissions`).
   *
   * **Example** (Notifications refused for one origin)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const noAlerts = Effect.fn("noAlerts")(function*(page: Page.Page) {
   *   yield* page.context.deny(["notifications"], { origin: "https://news.example.com" })
   * })
   * ```
   */
  deny(
    permissions: ReadonlyArray<Permission>,
    options?: GrantOptions | undefined
  ): Effect.Effect<
    Declaration.Registration,
    Declaration.DeclarationError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope
  >
}

/**
 * Checks whether a value is a context.
 *
 * **Gotchas**
 *
 * This identifies the kind, not the access: it narrows to `ObservedUserContext`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isUserContext = (u: unknown): u is ObservedUserContext => Predicate.hasProperty(u, TypeId)

type CookieFailure = CookieJar.CookieJarError | Target.TargetGone | Deadline.Timeout

const addRequestCookies = (jar: CookieJar.CookieJar, request: HttpClientRequest.HttpClientRequest) => {
  const url = Option.getOrUndefined(HttpClientRequest.toUrl(request))
  if (url === undefined || (url.protocol !== "http:" && url.protocol !== "https:")) return Effect.succeed(request)
  return Effect.map(jar.listFor(url.href), (cookies) => {
    if (cookies.length === 0) return request
    const cookie = cookies.slice()
      .sort((left, right) => right.path.length - left.path.length)
      .map(({ name, value }) => name === "" ? Redacted.value(value) : `${name}=${Redacted.value(value)}`)
      .join("; ")
    const explicit = request.headers.cookie
    return HttpClientRequest.setHeader(request, "cookie", explicit ? `${explicit}; ${cookie}` : cookie)
  })
}

const responseCookie = Effect.fnUntraced(function*(url: URL, cookie: Cookies.Cookie, now: number) {
  const options = cookie.options
  if (options?.partitioned || (options?.secure && !isSecureCookieUrl(url))) return undefined
  const host = url.hostname
  const domain = options?.domain?.replace(/^\./, "").toLowerCase()
  let storedDomain = host
  if (domain !== undefined && domain.includes(".") && !/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    if (domain !== host && !host.endsWith(`.${domain}`)) return
    const { isPublicSuffix } = yield* Effect.promise(() => import("./internal/cookiePublicSuffix.ts"))
    if (!isPublicSuffix(domain)) storedDomain = `.${domain}`
    else if (domain !== host) return
  } else if (domain !== undefined && domain !== host) return
  const maxAge = options?.maxAge === undefined ? undefined : Duration.toMillis(options.maxAge)
  const expires = maxAge === undefined ? options?.expires?.getTime() : maxAge <= 0 ? 0 : now + maxAge
  const epochMillis = expires === undefined ? undefined : Math.min(8.64e15, Math.max(0, expires))
  return {
    name: cookie.name,
    value: Redacted.make(cookie.valueEncoded),
    scope: {
      domain: storedDomain,
      path: options?.path ?? defaultCookiePath(url.pathname)
    },
    expires: epochMillis,
    httpOnly: options?.httpOnly,
    secure: options?.secure,
    sameSite: options?.sameSite
  } satisfies CookieJar.Input
})

/** A cookie the jar rejected as invalid. Other write failures still fail the request. */
const refusedResponseCookie = Effect.fnUntraced(function*(error: CookieFailure) {
  if (!CookieJar.isCookieJarError(error)) return false
  const reason = error.reason
  if (reason._tag === "InvalidInput") return true
  if (reason._tag !== "BackendFailure") return false
  const { isProtocolError } = yield* Effect.promise(() => import("./protocol/Protocol.ts"))
  if (!isProtocolError(reason.cause)) return false
  const reply = reason.cause.reason
  if (reply._tag !== "Rejected") return false
  return (reply.method === "Storage.setCookies" && reply.code === -32602 &&
    reply.description === "Invalid cookie fields") ||
    (reply.method === "storage.setCookie" && reply.code === "unable to set cookie" &&
      reply.description.startsWith("Invalid cookie: "))
})

const storeResponseCookies = Effect.fnUntraced(function*(
  jar: CookieJar.CookieJar,
  response: HttpClientResponse.HttpClientResponse
) {
  const cookies = response.cookies.cookies
  if (cookies.length === 0) return
  const url = URL.parse(response.url)
  if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) return
  const now = Date.now()
  for (const cookie of cookies) {
    const input = yield* responseCookie(url, cookie, now)
    if (input === undefined) continue
    yield* jar.set(input).pipe(
      Effect.catch((error) =>
        Effect.flatMap(refusedResponseCookie(error), (refused) => refused ? Effect.void : Effect.fail(error))
      )
    )
  }
})

/**
 * Wraps an Effect HTTP client so its requests share a context's cookies.
 *
 * **Details**
 *
 * Before each request, appends the cookies for its URL, including HttpOnly cookies, to any Cookie header the
 * request already has. Before returning a response, applies its Set-Cookie headers to the context's jar, so
 * navigation immediately afterward can use them. The client keeps its response body and its original errors.
 * Cookie scope and expiry come from the response URL and cookie attributes. The wrapper skips a cookie the jar
 * refuses as invalid and continues with later cookies. It also skips cookies for a foreign domain or parent
 * public suffix, Secure cookies from insecure URLs, and Partitioned response cookies, which need a browser
 * top-level site. The jar's setter does not carry the response cookie's Priority attribute.
 *
 * **Gotchas**
 *
 * Apply this wrapper before `HttpClient.followRedirects()` to share cookies on each hop. With FetchHttpClient,
 * also configure `FetchHttpClient.RequestInit` with `redirect: "manual"` so the client can see each hop.
 * Requests run in the program, outside the browser's routes, network events, traces, and HAR recordings.
 * On stock WebKit, the client can send only the cookies that the jar can read from its open pages.
 * Cookie read failures and write failures such as a closed target, a timeout, or a lost connection stay typed.
 * A write failure can leave earlier cookies from that response in the jar.
 *
 * **Example** (Signing in through an API)
 *
 * ```ts import.meta.vitest
 * import { Page, UserContext } from "@usestrider/browser"
 * import { Effect } from "effect"
 * import { HttpClient } from "effect/http"
 *
 * const signIn = Effect.fn("signIn")(function*(page: Page.Page, token: string) {
 *   const client = (yield* HttpClient.HttpClient).pipe(
 *     UserContext.withCookies(page.context),
 *     HttpClient.filterStatusOk
 *   )
 *   yield* client.post("https://app.example.com/api/session", {
 *     headers: { authorization: `Bearer ${token}` }
 *   })
 *   yield* page.goto("https://app.example.com/account")
 * })
 * ```
 *
 * @see {@link CookieJar.CookieJar} for the context's cookie operations
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/http/HttpClient`
 * @stability unstable
 * @category combinators
 * @since 0.1.0
 */
export const withCookies: {
  (
    context: UserContext
  ): <E, R>(self: HttpClient.HttpClient.With<E, R>) => HttpClient.HttpClient.With<E | CookieFailure, R>
  <E, R>(self: HttpClient.HttpClient.With<E, R>, context: UserContext): HttpClient.HttpClient.With<E | CookieFailure, R>
} = dual(2, <E, R>(self: HttpClient.HttpClient.With<E, R>, context: UserContext) =>
  HttpClient.makeWith(
    (request) =>
      request.pipe(
        Effect.flatMap((request) => addRequestCookies(context.cookies, request)),
        Effect.flatMap((request) => self.postprocess(Effect.succeed(request))),
        Effect.tap((response) => storeResponseCookies(context.cookies, response))
      ),
    self.preprocess
  ))

/**
 * Settings for a new context. An unset option keeps the browser's own value unless a default is stated.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Options {
  /**
   * Collects native request phase timings for this new context, read with `NetworkRequest.timing`.
   * No timing state is collected when false or omitted. Cannot enable timings on an existing context.
   *
   * @default false
   */
  readonly requestTiming?: boolean | undefined
  /**
   * Collects native byte counts for this new context, read with `NetworkRequest.sizes`.
   * No size state is collected when false or omitted. Cannot enable sizes on an existing context.
   *
   * @default false
   */
  readonly requestSizes?: boolean | undefined

  /**
   * Accepts HTTPS certificate errors in this context alone.
   *
   * **Details**
   *
   * Chromium, Firefox, and launched stock WebKit support this when creating a context. On Chromium each of the
   * context's pages, popups included, ignores certificate errors before it loads anything, and a reclaimable
   * context refuses `true` with `Unsupported`. Attached stock WebKit cannot create contexts. Reclaiming an
   * existing context refuses either explicit value: this setting can only be chosen at creation. Omitting it
   * preserves the existing context's setting.
   *
   * **Gotchas**
   *
   * On Chromium the override is sent to the context's pages, not to service workers or shared workers (CDP exposes
   * no `Security` domain on worker sessions and has no per-context certificate override, while browser-wide
   * `Security.setIgnoreCertificateErrors` would leak across sibling contexts). Dedicated workers inherit their
   * owning page's override and work. Registering a service worker on an untrusted HTTPS origin fails on the script
   * fetch, a service worker's fetches to untrusted HTTPS origins fail, and a shared worker's fetches to untrusted
   * HTTPS origins its creating page hasn't already loaded fail.
   *
   * **Example** (A local HTTPS test site)
   *
   * ```ts import.meta.vitest
   * import { Browser } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const open = Effect.fn("open")(function*() {
   *   const context = yield* Browser.newContext({ acceptInsecureCerts: true })
   *   const page = yield* context.newPage
   *   yield* page.goto("https://localhost:8443")
   * })
   * ```
   *
   * @default false for new contexts
   */
  readonly acceptInsecureCerts?: boolean | undefined

  /**
   * Presents TLS client certificates to the HTTPS sites whose origins they name, in this context alone.
   *
   * **Details**
   *
   * Each entry gives a PEM `cert` with its `key`, or a `pfx` archive, with a `passphrase` when the key is
   * encrypted. `origin` must be an HTTPS origin, and matches scheme, hostname, and effective port, so a
   * certificate for `https://example.com` is not sent to `https://example.com:8443`. The key, archive and
   * passphrase are `Redacted`, and never appear in errors or traces. Every entry is loaded when the context is
   * created, so an unreadable file or a wrong passphrase fails with `InvalidInput` then.
   *
   * The context's HTTPS and WebSocket-over-TLS traffic, local sites included, goes through a proxy Strider runs
   * on 127.0.0.1 for that context, which closes with it. The proxy connects to each site itself, presents the
   * matching certificate when the site asks for one, and checks the site's certificate against Node's trusted
   * certificates, unless `acceptInsecureCerts` is true. When the site can't be reached or isn't trusted, the
   * proxy closes the browser's connection, and the request fails as a connection error. On Firefox the
   * context's plain HTTP goes through the proxy too, which forwards it unchanged. A context without this option
   * starts no proxy.
   *
   * **Gotchas**
   *
   * Chromium and a Firefox Strider launched support this. A Firefox Strider connected to, stock WebKit, a
   * reclaimable context, and a context that also sets `proxy` refuse it with `Unsupported`. Pages connect to
   * the site over HTTP/1.1.
   * On Chromium the certificate override for the proxy's self-signed certificate is sent to the context's pages, not
   * to service workers or shared workers (CDP has no per-worker or per-context certificate override). Dedicated
   * workers inherit their owning page's override and work. Registering a service worker on a proxied HTTPS origin
   * fails on the script fetch, a service worker's HTTPS fetches fail, and a shared worker's fetches to HTTPS origins
   * its creating page hasn't already loaded fail (fetches on an origin the creating page already loaded reuse the
   * page's accepted certificate state).
   *
   * **Example** (A site that requires a client certificate)
   *
   * ```ts import.meta.vitest
   * import { Browser } from "@usestrider/browser"
   * import { Effect, FileSystem, Redacted } from "effect"
   *
   * const open = Effect.fn("open")(function*() {
   *   const fs = yield* FileSystem.FileSystem
   *   const context = yield* Browser.newContext({
   *     clientCertificates: [{
   *       origin: "https://internal.example.com",
   *       cert: yield* fs.readFile("client.pem"),
   *       key: Redacted.make(yield* fs.readFile("client-key.pem"))
   *     }]
   *   })
   *   const page = yield* context.newPage
   *   yield* page.goto("https://internal.example.com")
   * })
   * ```
   *
   * @default no client certificates, and no proxy
   */
  readonly clientCertificates?:
    | ReadonlyArray<{
      readonly origin: string
      readonly cert?: Uint8Array | undefined
      readonly key?: Redacted.Redacted<Uint8Array> | undefined
      readonly pfx?: Redacted.Redacted<Uint8Array> | undefined
      readonly passphrase?: Redacted.Redacted<string> | undefined
    }>
    | undefined

  /**
   * Answers website authentication challenges with these credentials. User auth routes run first;
   * falling through uses these credentials. The pair is submitted once per request, including its whole
   * redirect chain. A later challenge in that chain is canceled, even at another origin.
   * `origin`, when given, must be an HTTP(S) origin and matches scheme, hostname, and effective port.
   * An omitted origin permits any website. Proxy challenges never receive these credentials.
   * Chromium and Firefox support this option; stock WebKit refuses it with `Unsupported`.
   * Chromium enables request interception for this context, which can affect request timing.
   *
   * **Example** (Website credentials)
   *
   * ```ts import.meta.vitest
   * import { Browser } from "@usestrider/browser"
   * import { Config, Effect } from "effect"
   *
   * const open = Effect.fn("open")(function*() {
   *   const password = yield* Config.Redacted("HTTP_PASSWORD")
   *   return yield* Browser.newContext({
   *     httpCredentials: { origin: "https://example.com", username: "automation", password }
   *   })
   * })
   * ```
   *
   * @default no automatic website credentials or additional interception
   */
  readonly httpCredentials?: {
    readonly origin?: string | undefined
    readonly username: string
    readonly password: Redacted.Redacted<string>
  } | undefined

  /**
   * Routes this context's HTTP, HTTPS, and WebSocket traffic through a proxy. `server` is an `http://`,
   * `https://`, `socks5://`, or `socks4://` URL, or `host:port` for HTTP, without credentials, path, query, or
   * fragment. An omitted port is 80 for HTTP, 443 for HTTPS, and 1080 for SOCKS.
   *
   * **Details**
   *
   * `bypass` lists hostnames or IP addresses to connect to directly, without URLs, ports, wildcards, or CIDR.
   * A hostname matches that host; `.example.com` matches the subdomains of `example.com`, not `example.com`
   * itself. Launched stock WebKit refuses the leading-dot form, and also bypasses a hostname's subdomains. Loopback
   * destinations (`localhost`, `*.localhost`, `127.0.0.1`, and `::1`) and link-local ones, such as `169.254.0.0/16`,
   * go through the proxy unless `bypass` lists them, except on an attached Firefox, which sends loopback directly
   * unless its own profile sets `network.proxy.allow_hijacking_localhost`.
   * Credentials answer proxy challenges once per request; website authentication still uses auth routes.
   * Stock WebKit supports proxies only when launched, and refuses credentials with `Unsupported`.
   * A launch's `defaultContext` takes a proxy for the browser's default context; a context created without one then
   * connects directly rather than through it. A context Strider didn't create refuses one.
   * Firefox credentials require a freshly launched browser. Firefox shares its proxy authentication cache:
   * each successfully created context binds its endpoint's credential pair (or no credentials) for the connection's
   * life. Conflicting pending creations are refused. A confirmed creation rejection or unused setup
   * rollback releases only that creation's reservation; an uncertain outcome keeps it. Conflicting settings fail
   * with `Unsupported`, even after a successfully created context closes.
   * A SOCKS proxy resolves the destination's name. Chromium refuses `socks4://`, whose names it would resolve
   * itself; Firefox and stock WebKit speak SOCKS4a. Only Chromium connects to an `https://` proxy, which needs a
   * certificate the browser trusts. A SOCKS proxy takes no credentials. Each refusal is `Unsupported` naming its
   * capability.
   *
   * **Example** (An authenticated proxy)
   *
   * ```ts import.meta.vitest
   * import { Browser } from "@usestrider/browser"
   * import { Config, Effect } from "effect"
   *
   * const open = Effect.fn("open")(function*() {
   *   const password = yield* Config.Redacted("PROXY_PASSWORD")
   *   return yield* Browser.newContext({
   *     proxy: {
   *       server: "http://proxy.example.com:8080",
   *       credentials: { username: "automation", password }
   *     }
   *   })
   * })
   * ```
   *
   * @default existing browser proxy settings, or direct after a launch whose `defaultContext` set a proxy; bypass
   * defaults to [], credentials to none
   */
  readonly proxy?: {
    readonly server: string
    readonly bypass?: ReadonlyArray<string> | undefined
    readonly credentials?: {
      readonly username: string
      readonly password: Redacted.Redacted<string>
    } | undefined
  } | undefined

  /**
   * Lets `setStorageState` replace the context's storage, clearing the origins and partitions it has visited,
   * including those whose pages have closed.
   *
   * **Details**
   *
   * Enabled only when creating a context; reclaiming accepts false or omission and refuses true as invalid input.
   * A context that omits it refuses `setStorageState`. Every context records the origins it visits, for
   * `exportStorageState`, with or without it.
   *
   * @default false
   */
  readonly storageStateTracking?: boolean | undefined
  /**
   * Storage to start from, such as a saved login.
   *
   * **Gotchas**
   *
   * A cookie with an empty name fails the context with `Unsupported` (`cookies.nameless`) before it is created,
   * on Firefox and stock WebKit. A cookie browsers refuse, one that `CookieJar`'s `set` would refuse (a
   * `SameSite=None`, partitioned, or `__Secure-` cookie that isn't `Secure`, or a `__Host-` cookie that isn't
   * `Secure`, has a leading-dot domain, or has a path other than `/`), fails it with `InvalidInput` before it is
   * created and before any capability check, naming each cookie and its rule, on every browser.
   *
   * @default empty storage
   */
  readonly storageState?: StorageState.StorageState | undefined
  /**
   * What happens to a dialog no handler decides: `"dismiss"` and `"accept"` decide it at once, and `"leaveOpen"`
   * leaves it open, blocking its page. Under `"dismiss"` a `beforeunload` dialog still leaves the page, so closing
   * it never hangs.
   *
   * @default "dismiss"
   */
  readonly dialogs?: "dismiss" | "accept" | "leaveOpen" | undefined
  /**
   * `"emulated"` makes every page report focus, so many pages can run at once, and a popup's opener keeps
   * rendering. On Chromium it also opens each page you create as a tab, not as a window of its own, and keeps
   * focus emulated for the context's life, which makes creating a page and closing a context faster. `"system"`
   * keeps each page you create in a window of its own, so focus and visibility are the browser's: use it for
   * suites that test real focus or visibility.
   * On a WebKit Strider launches, `"emulated"` gives each page of the context, and each popup it opens, the
   * system's focus. `Unsupported` on Firefox, and on a WebKit Strider attaches to (`emulation.focus`).
   *
   * **Gotchas**
   *
   * On WebKit, every page keeps focus only on a display with no window manager, such as Xvfb. Where a window
   * manager takes focus from the browser's other emulated pages, in this context or another, as a page is focused,
   * creating that page fails with
   * `Unsupported` (`emulation.focus`), and for a popup, every operation on it but closing it and answering its
   * dialogs does.
   *
   * The default applies to a context Strider creates. A context it takes over rather than creates, such as a
   * launch's default context or one `UserContext.reclaim` returns, keeps the system's focus unless this names
   * `"emulated"`.
   *
   * @default "emulated" on Chromium, "system" on Firefox and WebKit
   */
  readonly focus?: "system" | "emulated" | undefined
  /**
   * Lets the context's pages run what their Content Security Policy forbids: inline scripts, `eval`, and the
   * scripts and tags you add, in every document and frame, cross-site ones included. `Unsupported` on Firefox,
   * which doesn't implement it yet, and on WebKit (`bypassCSP`).
   *
   * **Details**
   *
   * It is set for the context's life, before its first page. A context that leaves it off keeps every policy.
   *
   * **Example** (Running an inline script a policy forbids)
   *
   * ```ts import.meta.vitest
   * import { Browser } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const program = Effect.fn("program")(function*() {
   *   const page = yield* Browser.newPage({ bypassCSP: true })
   *   yield* page.goto("https://example.com")
   *   return yield* page.evaluate(() => eval("1 + 1"))
   * })
   * ```
   *
   * @default false
   */
  readonly bypassCSP?: boolean | undefined
  /**
   * Cancels an HTTP authentication challenge that no route answers, so the page gets the server's response, its
   * `401` page included, instead of the browser's own handling. `Unsupported` on WebKit, which can't pause a
   * challenge (`network.challenges`).
   *
   * **Details**
   *
   * Headless, the browser's own handling answers nothing: on Chromium a navigation fails with
   * `net::ERR_INVALID_AUTH_CREDENTIALS` and a `fetch` never settles; Firefox waits on a prompt. On Chromium,
   * canceling means pausing every document the context loads, which keeps request interception on and makes
   * every request a little slower, so it is off unless you ask for it. On Chromium a `fetch`'s or a subresource's
   * challenge still waits.
   *
   * A reclaimed context keeps the setting it was claimed with, unless the reclaim sets it.
   *
   * **Example** (Getting the server's 401 page on Chromium)
   *
   * ```ts import.meta.vitest
   * import { Browser } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const program = Effect.fn("program")(function*() {
   *   const page = yield* Browser.newPage({ cancelChallenges: true })
   *   const response = yield* page.goto("https://example.com/private")
   *   return response
   * })
   * ```
   *
   * @default true on Firefox, false on Chromium
   */
  readonly cancelChallenges?: boolean | undefined
  /**
   * The keyboard layout that key presses and typing use on the context's pages: `press`, `pressSequentially`, and
   * `page.keyboard`. On Firefox a key event's `key` follows the layout, but its `code` is the one Firefox gives that
   * key on a US keyboard, and there are no AltGr or dead keys. WebKit types characters and named keys, not a
   * layout's physical keys (`input.keyboardLayout`).
   *
   * @default "us"
   */
  readonly keyboardLayout?: Keyboard.Layout | undefined
  /**
   * The attribute `getByTestId` matches on the context's pages, such as `"data-qa"`. Other contexts keep their
   * own. A program that reclaims the context (`Ledger`) sets its own attribute, and omitting it keeps the current
   * one. A locator keeps the attribute of the context it was made in; a relative locator, which has no context,
   * takes the one of the locator whose `filter` it's placed in. A name that isn't an HTML attribute name, such as
   * one with whitespace, quotes, `>`, `/`, or `=`, fails with `InvalidInput` before the context is created.
   *
   * **Example** (Finding elements by `data-qa`)
   *
   * ```ts import.meta.vitest
   * import { Browser } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const checkout = Effect.fn("checkout")(function*() {
   *   const context = yield* Browser.newContext({ testIdAttribute: "data-qa" })
   *   const page = yield* context.newPage
   *   yield* page.goto("https://shop.example/cart")
   *   // Matches <button data-qa="checkout">
   *   yield* page.getByTestId("checkout").click()
   * })
   * ```
   *
   * @default "data-testid"
   */
  readonly testIdAttribute?: string | undefined
  /**
   * The URL that relative URLs and URL patterns given to the context and its pages resolve against.
   *
   * **Details**
   *
   * - `goto` resolves a URL that isn't absolute as a link in a page at the base would: `"/cart"` replaces the
   *   base's path, and `"cart"` its last segment.
   * - A URL pattern, as `route`, `routeWebSocket`, a HAR's `url` and event filters take, resolves against the base
   *   unless it starts with `*` or a scheme, keeping its `*`, `**` and `:name` parts: with a base of
   *   `http://localhost:3000/`, `"/api/**"` matches what `"http://localhost:3000/api/**"` would. What it takes
   *   from the base matches only as literal text, so a `*` or `:name` in the base's path or query is no syntax.
   * - A WebSocket route's pattern takes the base's scheme as `ws:` for `http:`, and `wss:` for `https:`.
   *
   * A base that isn't an absolute URL fails with `InvalidInput`, formatted under `Diagnostics.CurrentPreset`.
   *
   * **Example** (Navigating and routing against a local server)
   *
   * ```ts import.meta.vitest
   * import { Browser, Route } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const cart = Effect.fn("cart")(function*() {
   *   const context = yield* Browser.newContext({ baseURL: "http://localhost:3000/" })
   *   const page = yield* context.newPage
   *   yield* page.route("/analytics/**", () => Route.abort())
   *   // Opens http://localhost:3000/cart
   *   yield* page.goto("/cart")
   * })
   * ```
   *
   * @default undefined, which leaves a relative `goto` failing and patterns as given
   */
  readonly baseURL?: Url.Url | string | undefined
  /**
   * Events kept for `history`, per event module, for each page and for the context; 0 keeps none.
   *
   * @default 100
   */
  readonly eventLog?: number | undefined
  /**
   * Where the context's downloads go: `"temporary"`, a directory Strider makes for the context and removes after
   * it; `"deny"`, no downloads are allowed; or `{ directory }`, one the caller owns, which is never removed.
   *
   * **Details**
   *
   * - A relative `directory` is resolved against the program's working directory, not the browser's. That needs
   *   Effect's `Path` in the browser's layer, as `NodeServices.layer` provides; without it, a relative directory
   *   fails with `InvalidInput`.
   * - A browser the program shares no file system with saves downloads where it can't read them: on such a
   *   browser, `Download.stream` and `saveAs` fail with `Unsupported`.
   * - A backend without the `downloads` capability, such as WebKit, has no downloads by default, and any value
   *   fails the context with `Unsupported`.
   *
   * @default "temporary", or none on a backend without the `downloads` capability
   */
  readonly downloads?: "temporary" | "deny" | { readonly directory: string } | undefined
  /**
   * Settings held for the context's life, declared before its first page: `emulate(…)` without a scope. A
   * field the backend can't apply fails the context with `Unsupported`.
   *
   * @default none
   */
  readonly emulation?: Emulation.Emulation | undefined
  /**
   * Permissions granted for the context's life, for every origin: `grant(…)` without a scope. `Unsupported`
   * on Firefox, which grants to one origin at a time (`permissions.anyOrigin`), and on WebKit (`permissions`).
   *
   * @default none
   */
  readonly permissions?: ReadonlyArray<Permission> | undefined
}

/**
 * Schema for the reasons a context operation can fail.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const UserContextErrorReason = Schema.Union([
  StorageState.Incompatible,
  StorageState.PartiallyApplied,
  Reason.InvalidInput,
  Reason.NotPermitted,
  Reason.Unsupported,
  Reason.BackendFailure,
  Reason.ViewportMismatch
])

/**
 * The reasons a context operation can fail.
 *
 * @see [Open output](https://usestrider.dev/docs/versioning#open-outputs)
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type UserContextErrorReason = typeof UserContextErrorReason.Type

const UserContextErrorTypeId = "~@usestrider/browser/UserContext/UserContextError"

/**
 * Error for a context that couldn't be created or controlled, or whose storage couldn't be read or replaced.
 *
 * **Example** (Falling back where focus can't be emulated)
 *
 * ```ts import.meta.vitest
 * import { Browser } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const parallelContext = Effect.fn("parallelContext")(function*() {
 *   return yield* Browser.newContext({ focus: "emulated" }).pipe(
 *     Effect.catchReason("UserContextError", "Unsupported", () => Browser.newContext())
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category errors
 * @since 0.1.0
 */
export class UserContextError extends Schema.TaggedError<UserContextError>(UserContextErrorTypeId)(
  "UserContextError",
  {
    operation: Schema.String,
    reason: UserContextErrorReason,
    diagnostics: Diagnostics.Diagnostics
  }
) {
  readonly [UserContextErrorTypeId] = UserContextErrorTypeId
  override get message(): string {
    return `${this.operation}: ${this.reason.message}`
  }
  override get cause(): unknown {
    return ReasonCause.of(this.reason)
  }
}

/**
 * Checks whether a value is a `UserContextError`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isUserContextError = (u: unknown): u is UserContextError =>
  Predicate.hasProperty(u, UserContextErrorTypeId)
