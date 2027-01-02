/**
 * The requests a page or context sends, as events and as the data routes and responses refer to.
 *
 * A `NetworkRequest` is one redirect hop, as immutable data with Effect's `Headers`. It's a Schema, so it can be
 * encoded for export. Header values that carry credentials, such as cookies and authorization, are redacted.
 *
 * A request is reported when it's sent, to the page and context that made it: a frame's requests reach its page,
 * and a worker's reach its page or context. Firefox attributes a dedicated worker's requests to the document that
 * started the worker, as `initiator` shows, and `frame` reads the frame on every backend.
 *
 * `data:`, `blob:`, and `about:` URLs (such as `about:blank` and `about:srcdoc`) are never reported as requests, on
 * any backend: the browser answers them without the network. Nor is the request the browser makes on its own for a
 * site's `/favicon.ico` after a page loads; a page's own `fetch` or `<img>` of that URL is reported.
 *
 * @stability unstable
 * @since 0.1.0
 */
import * as ByteSize from "effect/ByteSize"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import { dual } from "effect/Function"
import type * as Headers from "effect/http/Headers"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import type * as HttpIncomingMessage from "effect/http/HttpIncomingMessage"
import type * as HttpMethod from "effect/http/HttpMethod"
import * as Option from "effect/Option"
import * as Redactable from "effect/Redactable"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Stream from "effect/Stream"
import type * as Deadline from "./Deadline.ts"
import * as Diagnostics from "./Diagnostics.ts"
import * as CallTime from "./internal/callTime.ts"
import * as NetworkRequestImpl from "./internal/networkRequest.ts"
import * as Redaction from "./internal/redaction.ts"
import * as StackFrames from "./internal/stackFrame.ts"
import * as MonotonicInstant from "./MonotonicInstant.ts"
import type * as NetworkResponse from "./NetworkResponse.ts"
import type * as Page from "./Page.ts"
import * as Reason from "./Reason.ts"
import type * as Subscription from "./Subscription.ts"
import * as Target from "./Target.ts"
import * as Url from "./Url.ts"
import type * as UserContext from "./UserContext.ts"

/**
 * Schema for the id of a request, shared by its redirect hops.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Id = Schema.String.pipe(Schema.brand("~@usestrider/browser/NetworkRequest/Id"))

/**
 * Id of a request, shared by its redirect hops.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Id = typeof Id.Type

/**
 * Schema for the id of one redirect hop of a request.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const HopId = Schema.String.pipe(Schema.brand("~@usestrider/browser/NetworkRequest/HopId"))

/**
 * Id of one redirect hop of a request: the request id and how many redirects preceded it.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type HopId = typeof HopId.Type

/**
 * Schema for what kind of resource a request loads.
 *
 * **Details**
 *
 * A WebSocket's handshake is a `"webSocket"` request, which its 101 response ends; its messages are the
 * `NetworkConnection`'s. The handshake's URL is the socket's `ws:` or `wss:` one.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const ResourceType = Schema.Literals([
  "document",
  "stylesheet",
  "image",
  "media",
  "font",
  "script",
  "fetch",
  "xhr",
  "webSocket",
  "eventSource",
  "manifest",
  "ping",
  "other"
])

/**
 * What kind of resource a request loads.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type ResourceType = typeof ResourceType.Type

/**
 * Schema for what started a request.
 *
 * **Details**
 *
 * - `Document`: a page or frame. `navigation` is set for a navigation request and `None` for a subresource.
 * - `Worker`: a worker's realm. `navigable` is the frame whose document started a dedicated worker, and `None`
 *   for a shared or service worker, or where the browser doesn't say.
 * - `Unattributed`: nothing the browser could name, such as a service worker's fetch with no client or a new
 *   service worker's script load, which a context's events report with no frame, or a frame
 *   the browser doesn't name, as for a WebSocket's handshake on WebKit or in a page's own process on Chromium,
 *   whose events reach its page without naming the frame that opened the socket (on Chromium, an out-of-process
 *   iframe supplies its frame and a worker can supply a `Worker` initiator), or a hop whose frame was removed
 *   before the browser named it for that hop, as for a keepalive request's redirect paused after the frame that
 *   sent it is gone. A hop attributed before its frame was removed keeps naming that frame.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Initiator = Schema.Union([
  Schema.TaggedStruct("Document", {
    navigable: Target.NavigableId,
    // PageNavigation.Id's brand, declared here so the module graph stays acyclic
    navigation: Schema.Option(Schema.String.pipe(Schema.brand("~@usestrider/browser/PageNavigation/Id")))
  }),
  Schema.TaggedStruct("Worker", { realm: Target.RealmId, navigable: Schema.Option(Target.NavigableId) }),
  Schema.TaggedStruct("Unattributed", {})
])

/**
 * What started a request.
 *
 * **Example** (Telling navigations from subresources)
 *
 * ```ts import.meta.vitest
 * import { NetworkRequest } from "@usestrider/browser"
 * import { Option } from "effect"
 *
 * const isNavigation = (request: NetworkRequest.NetworkRequest) =>
 *   request.initiator._tag === "Document" && Option.isSome(request.initiator.navigation)
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Initiator = typeof Initiator.Type

/**
 * Schema for how a request started, as the browser reports it.
 *
 * **Details**
 *
 * - `Parser`: the document's markup named the resource, such as an `<img>`'s `src`. `url` is the document's, and
 *   `line` and `column` are where in it, 1-based; each is `None` where the browser doesn't say. Stock WebKit gives
 *   no column, and Firefox reports no request as `Parser`.
 * - `Script`: a script started it, such as with `fetch`. `stackTrace` is the stack it was started from, innermost
 *   first, with lines and columns 1-based as `ConsoleMessage.StackFrame` has them. It's empty where the browser
 *   gives no stack. On stock WebKit, the innermost frame is the native function the script called, such as
 *   `fetch`, with no URL.
 * - `Preflight`: the browser sent it as a CORS preflight for another request. On Chromium, a preflight's request and
 *   response can arrive after the request it precedes has been answered; to observe one, subscribe with
 *   `NetworkRequest.next` or `NetworkResponse.next` before starting the request rather than reading `history` once it
 *   answers.
 * - `Other`: anything else, such as a navigation or a request the browser made of its own accord, and every
 *   request on Firefox, which reports the cause of none.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Cause = Schema.Union([
  Schema.TaggedStruct("Parser", {
    url: Schema.Option(Url.Url),
    line: Schema.Option(Schema.Int),
    column: Schema.Option(Schema.Int)
  }),
  Schema.TaggedStruct("Script", { stackTrace: Schema.Array(StackFrames.StackFrame) }),
  Schema.TaggedStruct("Preflight", {}),
  Schema.TaggedStruct("Other", {})
])

/**
 * How a request started: the document's markup, a script, a CORS preflight, or anything else.
 *
 * **Example** (The function that fetched)
 *
 * ```ts import.meta.vitest
 * import { NetworkRequest } from "@usestrider/browser"
 * import { Option } from "effect"
 *
 * const caller = (request: NetworkRequest.NetworkRequest) =>
 *   Option.flatMap(
 *     request.cause,
 *     (cause) =>
 *       cause._tag === "Script" && cause.stackTrace.length > 0
 *         ? Option.some(cause.stackTrace[0]!.functionName)
 *         : Option.none()
 *   )
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Cause = typeof Cause.Type

/**
 * Schema for the HTTP methods Effect's `HttpMethod` names.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Method = Schema.Literals(
  [
    "GET",
    "POST",
    "PUT",
    "DELETE",
    "PATCH",
    "HEAD",
    "OPTIONS",
    "TRACE",
    "QUERY"
  ] as const satisfies ReadonlyArray<HttpMethod.HttpMethod>
)

/**
 * One header field as the browser reported it: its name, in the case reported, and its value.
 *
 * **Details**
 *
 * A request's or response's `headerFields` lists them in the order and grouping the browser reports, a value it
 * joined with a newline split into a field per line. A browser can report a field sent more than once as one
 * value already joined with `, `, which is then one `HeaderField`.
 *
 * **Example** (Listing the cookies a response set)
 *
 * ```ts import.meta.vitest
 * import { NetworkResponse, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const cookiesSet = Effect.fn("cookiesSet")(function*(page: Page.Page) {
 *   const document = yield* NetworkResponse.next(page, { url: "https://example.com/" })
 *   yield* page.goto("https://example.com/")
 *   const { headerFields } = yield* document
 *   return headerFields.filter(({ name }) => name.toLowerCase() === "set-cookie").map((
 *     { value }
 *   ) => value)
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export class HeaderField extends Schema.Class<HeaderField>("@usestrider/browser/NetworkRequest/HeaderField")({
  name: Schema.String,
  value: Schema.String
}) {}

/**
 * One redirect hop of a request.
 *
 * **Details**
 *
 * `headerFields` lists the header fields in the order and grouping the browser reports, names in the case
 * reported, a value the browser joined with a newline split into a field per line. Firefox and WebKit can report
 * a field sent more than once as one value already joined with `, `, which stays one field. `headers` is the same
 * fields as one value per lower-cased name: a name's values joined in order, with a newline for `Set-Cookie`,
 * whose values can hold commas, and with `, ` otherwise.
 *
 * `url` is the URL the request was sent to, without a fragment, which is never sent: a navigation to
 * `https://example.com/docs#intro` requests `https://example.com/docs`. The page's URL keeps the fragment.
 *
 * `initiator` is what made the request, and `cause` how it started, `None` where the browser reported nothing: a
 * request a route paused on Chromium before Chromium reported it has none.
 *
 * It stays the request as the page made it when a route changes it; `continued` gives the
 * request the route sent.
 *
 * `wallTime` is when the browser started this hop, by the browser's wall clock, in milliseconds since the Unix
 * epoch, so a host busy when the request event arrives doesn't move it. Each redirect hop has its own. `at` is when
 * Strider handled the request's event, on its monotonic clock.
 *
 * **Gotchas**
 *
 * `wallTime` is always a time a `Date` can hold: a finite number within ±8.64e15. Constructing or decoding a
 * request with another value fails. Where the browser gives no wall time, or one outside that range,
 * `wallTime` is the host's wall clock as Strider handled the event: a hop a route paused before the browser reported
 * its request, Chromium's unannounced dedicated-worker script redirects, a response stock WebKit served from its
 * memory cache, and requests in `Browser.layerTest`.
 *
 * **Example** (When the browser started a page's document request)
 *
 * ```ts import.meta.vitest
 * import { Browser, NetworkRequest } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const startedAt = Effect.fn("startedAt")(function*() {
 *   const page = yield* Browser.newPage()
 *   const sent = yield* NetworkRequest.next(page, { url: "https://example.com/" })
 *   yield* page.goto("https://example.com")
 *   const request = yield* sent
 *   return new Date(request.wallTime).toISOString()
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export class NetworkRequest extends Schema.Class<NetworkRequest>("@usestrider/browser/NetworkRequest")({
  hop: HopId,
  method: Method,
  url: Url.Url,
  headers: Schema.Headers,
  headerFields: Schema.Array(HeaderField),
  resourceType: ResourceType,
  initiator: Initiator,
  cause: Schema.Option(Cause),
  wallTime: Schema.Finite.check(Schema.isBetween({ minimum: -8.64e15, maximum: 8.64e15 })),
  at: MonotonicInstant.MonotonicInstant
}) {
  [Redactable.symbolRedactable](context: Context.Context<never>): unknown {
    const preset = Context.get(context, Diagnostics.CurrentPreset)
    const url = (value: Url.Url) => Redaction.url(value, preset)
    return {
      ...Redaction.withHeaderFields("NetworkRequest", this, context),
      // The document and scripts that started it carry URLs too
      cause: Option.map(this.cause, (cause): unknown =>
        cause._tag === "Parser"
          ? { ...cause, url: Option.map(cause.url, url) }
          : cause._tag === "Script"
          ? { ...cause, stackTrace: cause.stackTrace.map((frame) => ({ ...frame, url: Option.map(frame.url, url) })) }
          : cause)
    }
  }
}

/**
 * Which requests to match.
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/http/HttpMethod`
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Filter {
  /**
   * Match requests to URLs matching this pattern.
   *
   * @default any URL
   */
  readonly url?: Url.Pattern | string | undefined
  /**
   * Match requests with this method.
   *
   * @default any method
   */
  readonly method?: HttpMethod.HttpMethod | undefined
  /**
   * Match requests for these kinds of resource.
   *
   * @default any kind
   */
  readonly resourceType?: ResourceType | ReadonlyArray<ResourceType> | undefined
}

/**
 * Subscribes to requests and returns the wait: an effect whose value is the first match, the same each time it
 * runs.
 *
 * **Details**
 *
 * `url` is required here, unlike in `stream` and `history`. A `body` decoder declares scoped collection before
 * this returns and needs inspect access. Capture starts when a matching request arrives, without waiting for
 * its response. The decoded result is owned and available as `Option`; `None` means the native protocol indicates no payload.
 * Firefox reports both an empty payload and no payload that way. Stock WebKit refuses empty or missing reports
 * because they cannot establish completeness. Missing or incomplete data fails instead.
 * Collection also ends when borrowed inspect access is released; an expired grant fails with `TargetGone`.
 * Without `body`, this collects no body data.
 *
 * The request, its body included, is the one the page made, and `url` and `method` match that one, even where a
 * route changes it before it's sent; `continued` gives what the route sent.
 *
 * Text uses the declared charset, or UTF-8 by default; unknown charsets fall back to UTF-8 and invalid sequences
 * are replaced. Stock WebKit preserves its protocol-reported text and refuses exact-byte reads; its multipart
 * reports can omit files and are refused. Chromium's multipart fallback can also omit files. A redirected hop
 * whose bytes cannot be addressed independently fails with `BodyUnavailable`, rather than reading another hop.
 *
 * **Example** (Waiting for the order request)
 *
 * ```ts import.meta.vitest
 * import { NetworkRequest, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const placeOrder = Effect.fn("placeOrder")(function*(page: Page.Page) {
 *   const sent = yield* NetworkRequest.next(page, {
 *     url: "https://shop.example.com/api/orders",
 *     method: "POST"
 *   })
 *   yield* page.getByRole("button", { name: "Place order" }).click()
 *   const request = yield* sent
 *   return request.headers["content-type"]
 * })
 * ```
 *
 * @stability unstable
 * @category subscriptions
 * @since 0.1.0
 */
export const next: {
  <B, DE, DR, PE = never, PR = never>(
    target: Page.ReadonlyPage | UserContext.UserContext,
    filter: Filter & { readonly url: Url.Pattern | string; readonly body: BodyDecoder<B, DE, DR> },
    where?: Subscription.Where<CapturedRequest<B>, PE, PR> | undefined
  ): Effect.Effect<
    Effect.Effect<CapturedRequest<B>, DE | PE | RequestError | Target.TargetGone | Deadline.Timeout>,
    Subscription.SubscriptionError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope | DR | PR
  >
  <PE = never, PR = never>(
    target: Page.ObservedPage | UserContext.ObservedUserContext,
    filter: Filter & { readonly url: Url.Pattern | string; readonly body?: never },
    where?: Subscription.Where<NetworkRequest, PE, PR> | undefined
  ): Effect.Effect<
    Effect.Effect<NetworkRequest, PE | Target.TargetGone | Deadline.Timeout>,
    Subscription.SubscriptionError,
    Scope.Scope | PR
  >
} = CallTime.atCallTime("next", 3, () => NetworkRequestImpl.next) as typeof next

/**
 * Subscribes to requests and emits every match from now on, decoding bodies when requested.
 *
 * **Details**
 *
 * With `body`, capture starts when this returns, even before consumption. Its scope owns collection and
 * outstanding reads. Each body read and decoder uses the `Deadline.DefaultBudget` read at acquisition;
 * failures fail the stream. Without `body`, only immutable request metadata is delivered.
 *
 * Each request, its body included, is the one the page made, even where a route changes it before it's sent;
 * `continued` gives what the route sent.
 *
 * **Example** (Logging fetches until the page closes)
 *
 * ```ts import.meta.vitest
 * import { NetworkRequest, Page } from "@usestrider/browser"
 * import { Console, Effect, Stream } from "effect"
 *
 * const logFetches = Effect.fn("logFetches")(function*(page: Page.ObservedPage) {
 *   const requests = yield* NetworkRequest.stream(page, { resourceType: "fetch" })
 *   yield* requests.pipe(
 *     Stream.runForEach((request) => Console.log(request.method, request.url)),
 *     Effect.forkScoped
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category subscriptions
 * @since 0.1.0
 */
export const stream: {
  <B, DE, DR, PE = never, PR = never>(
    target: Page.ReadonlyPage | UserContext.UserContext,
    filter: Filter & { readonly body: BodyDecoder<B, DE, DR> },
    where?: Subscription.Where<CapturedRequest<B>, PE, PR> | undefined
  ): Effect.Effect<
    Stream.Stream<
      CapturedRequest<B>,
      DE | PE | RequestError | Subscription.EventOverflow | Target.TargetGone | Deadline.Timeout
    >,
    Subscription.SubscriptionError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope | DR | PR
  >
  <PE = never, PR = never>(
    target: Page.ObservedPage | UserContext.ObservedUserContext,
    filter?: (Filter & { readonly body?: never }) | undefined,
    where?: Subscription.Where<NetworkRequest, PE, PR> | undefined
  ): Effect.Effect<
    Stream.Stream<NetworkRequest, PE | Subscription.EventOverflow | Target.TargetGone>,
    Subscription.SubscriptionError,
    Scope.Scope | PR
  >
} = CallTime.atCallTime("stream", 3, () => NetworkRequestImpl.stream) as typeof stream

/**
 * Reads the requests the target's event log kept (`UserContext.Options.eventLog`); never waits.
 *
 * **Details**
 *
 * An operation returns only after the events the browser sent before answering it have been handled, so what
 * it caused is here once it returns, as far as the browser reported it by then and the log still keeps it.
 * The exception is a target whose state is still being read, as when it has just attached or its events
 * overflowed: its events reach the log once that read completes.
 *
 * Each entry is the request the page made, even where a route changed it before it was sent; `continued` gives what
 * the route sent.
 *
 * **Example** (Counting the images a page loaded)
 *
 * ```ts import.meta.vitest
 * import { NetworkRequest, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const countImages = Effect.fn("countImages")(function*(page: Page.ObservedPage) {
 *   const images = yield* NetworkRequest.history(page, { resourceType: "image" })
 *   return { count: images.entries.length, complete: images.dropped === 0 }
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
): Effect.Effect<Subscription.History<NetworkRequest>, Subscription.SubscriptionError> =>
  NetworkRequestImpl.history(target, filter)

/**
 * The frame a request came from: the document's frame that sent it, or, for a dedicated worker's request, the
 * frame whose document started the worker.
 *
 * **Details**
 *
 * - `None` for a shared or service worker's request, and for one the browser attributed to no frame. Such a
 *   request can still belong to a page: on WebKit and for same-process page or iframe sockets on Chromium, WebSocket
 *   handshakes name no frame, while their events still reach the page that opened the socket; a full-detail HAR names
 *   that page's top-level document as the entry's `pageref` (and a trace's `trace.network` names the page itself),
 *   with no `_frameref` (on Chromium, an out-of-process iframe supplies its frame and a worker can supply a worker
 *   realm). A hop whose frame was already removed when the browser named it, such as a keepalive request's
 *   redirect paused after the frame that sent it is gone, names no frame either; a route on the page it paused in
 *   still sees it. A hop attributed before its frame was removed keeps naming that frame.
 * - The frame is the main frame for a page's own requests, so its id is the page's.
 *
 * **Example** (Telling a frame's requests from its page's)
 *
 * ```ts import.meta.vitest
 * import { NetworkRequest, Page } from "@usestrider/browser"
 * import { Option } from "effect"
 *
 * const fromFrame = (page: Page.Page, request: NetworkRequest.NetworkRequest) =>
 *   Option.exists(NetworkRequest.frame(request), (frame) => frame !== page.id)
 * ```
 *
 * @stability unstable
 * @category getters
 * @since 0.1.0
 */
export const frame = (request: NetworkRequest): Option.Option<Target.NavigableId> =>
  request.initiator._tag === "Document"
    ? Option.some(request.initiator.navigable)
    : request.initiator._tag === "Worker"
    ? request.initiator.navigable
    : Option.none()

/**
 * Converts a captured request to an `HttpClientRequest`, to replay it with Effect's `HttpClient`.
 *
 * **Gotchas**
 *
 * - The result has the request's method, URL, and headers, and no body: a replay of a `POST` sets one.
 * - Header values are whole, so a replay sends the credentials the page put in, such as an `Authorization`
 *   header. Effect's `Headers` still redact them wherever the result is logged or inspected.
 * - On Chromium and WebKit, the headers leave out what the network adds, `Cookie` among them. On Firefox they
 *   include the `Cookie` the browser sent, so the replay sends it too.
 *
 * **Example** (Replaying a search request)
 *
 * ```ts import.meta.vitest
 * import { NetworkRequest, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 * import { HttpClient } from "effect/http"
 *
 * const replaySearch = Effect.fn("replaySearch")(function*(page: Page.Page) {
 *   const searched = yield* NetworkRequest.next(page, {
 *     url: "https://shop.example.com/api/search?*"
 *   })
 *   yield* page.goto("https://shop.example.com/search?q=boots")
 *   const request = yield* searched
 *   const response = yield* HttpClient.execute(
 *     NetworkRequest.toHttpClientRequest(request)
 *   )
 *   return response.status
 * })
 * ```
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/http/HttpClientRequest`
 * @stability unstable
 * @category converting
 * @since 0.1.0
 */
export const toHttpClientRequest = (request: NetworkRequest): HttpClientRequest.HttpClientRequest =>
  HttpClientRequest.make(request.method)(request.url, { headers: request.headers })

/**
 * Gives a request's sent headers, waiting until the browser can attribute them to that request.
 *
 * **Details**
 *
 * - A request's `headers` are the ones its event gives, which on Chromium and WebKit leave out what the network
 *   adds, such as `Cookie`. On Chromium this can wait for response or redirect information even after the extra
 *   headers arrive, so they cannot be confused with another redirect hop's headers. On WebKit it waits for the
 *   response, or, for a request a route paused, until its body has loaded. On Firefox, whose request event leaves
 *   out `Priority`, it waits for the response or the failure; for a challenged 401 or 407 (carrying a matching
 *   `WWW-Authenticate` or `Proxy-Authenticate` header), sent headers stay held until the challenge settles or its
 *   credentials retry responds. The operation's deadline bounds the wait.
 * - If the request finishes, fails, is canceled, is evicted from retention, or loses its frame, worker, context, page,
 *   or browser connection before its sent headers are known, this
 *   returns the available sent headers. If none were reported, it returns the headers a route sent where one changed
 *   the request, and the request event's otherwise. Those can omit network additions such as `Cookie`.
 * - Where a route changed the request's headers or body and the browser took the change, they are the headers the
 *   route set, with the new body's `Content-Length`, and with those the browser adds as it sends, such as `Cookie`.
 *   On WebKit, a routed request that redirects or fails leaves out what the network adds, such as `Host`.
 * - `target` is the page or context the request was seen on.
 * - Strider keeps the last 1000 redirect hops; for an older request, this gives its event's headers.
 * - On Chromium, a route handler can get its request before the browser has reported the request itself; this
 *   then waits for that report too, under the same deadline, and gives the request event's headers if the browser
 *   reports the request's end without it.
 *
 * **Gotchas**
 *
 * In a request-phase route handler, awaiting this before continuing the request prevents it from being sent.
 * On Chromium, awaiting this before letting the same response proceed also waits until the deadline, and on Firefox
 * the same applies inside a response-phase route handler pausing a challenged 401 or 407. Continue the route first,
 * then inspect sent headers outside its handler, or read `request.headers` immediately if its possible omissions are
 * acceptable.
 *
 * On WebKit, the headers sent include `Cookie` only for a request a route continued that finishes. Other requests,
 * and a routed request that redirects or fails, leave it out (`network.headersSent` is partial there).
 *
 * **Example** (Checking that a request sent cookies)
 *
 * ```ts import.meta.vitest
 * import { NetworkRequest, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const sentSession = Effect.fn("sentSession")(function*(page: Page.Page) {
 *   const sent = yield* NetworkRequest.next(page, {
 *     url: "https://app.example.com/api/session"
 *   })
 *   yield* page.goto("https://app.example.com")
 *   const headers = yield* NetworkRequest.headersSent(page, yield* sent)
 *   return headers["cookie"] !== undefined
 * })
 * ```
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/http/Headers`
 * @stability unstable
 * @category getters
 * @since 0.1.0
 */
export const headersSent = (
  target: Page.ObservedPage | UserContext.ObservedUserContext,
  request: NetworkRequest
): Effect.Effect<Headers.Headers, Deadline.Timeout> => NetworkRequestImpl.headersSent(target, request)

/**
 * A request as a route's changes sent it, which `continued` reads.
 *
 * **Details**
 *
 * - `url` and `method` are the ones sent: the route's, or the page's where the route left them alone.
 * - `headers` are the request event's with the route's changes, and a new body's `Content-Length`. As the event's do,
 *   they can leave out what the browser adds as it sends, such as `Cookie`; `headersSent` gives those too.
 * - `body` is the body the route set, empty when it cleared the page's, and `None` when it set none, so the page's
 *   body, if it had one, was sent.
 *
 * Header values that carry credentials are redacted where it's logged or inspected, and the URL as a
 * `NetworkRequest`'s is. The body is left out there.
 *
 * **Example** (Reading the body a route set)
 *
 * ```ts import.meta.vitest
 * import { NetworkRequest } from "@usestrider/browser"
 * import { Option } from "effect"
 *
 * const bodySet = (continued: NetworkRequest.Continued) =>
 *   Option.map(continued.body, (bytes) => new TextDecoder().decode(bytes))
 * ```
 *
 * @see {@link continued} for reading it
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export class Continued extends Schema.Class<Continued>("@usestrider/browser/NetworkRequest/Continued")({
  url: Url.Url,
  method: Method,
  headers: Schema.Headers,
  body: Schema.Option(Schema.Uint8Array)
}) {
  [Redactable.symbolRedactable](context: Context.Context<never>): unknown {
    const { body: _, ...shown } = this
    return Redaction.withUrl("NetworkRequest.Continued", shown, context)
  }
}

/**
 * Reads the request a route sent in place of the one the page made, if a route changed it; never waits.
 *
 * **When to use**
 *
 * Use to check what a route's `continueWith` or `fallthroughWith` sent. The request that `next`, `stream`, and
 * `history` give stays the one the page made, so both can be read.
 *
 * **Details**
 *
 * - `None` when no route changed the request: none matched, or they let it continue as it was, fulfilled it, or
 *   aborted it.
 * - `None` too when the browser couldn't send the change, so the request went on as the page made it, such as a
 *   `fetch` continued to a new URL on Firefox.
 * - `target` is the page or context the request was seen on.
 * - Strider keeps the last 1000 redirect hops; for an older request, this gives `None`.
 *
 * **Gotchas**
 *
 * A request is reported before its route decides, so this gives `None` until the browser has taken the change. Read
 * it once the response has arrived, not in the route's handler.
 *
 * Each redirect hop is a request of its own. On Chromium and Firefox a header change carries to the later hops, but
 * this gives `None` for one that no route changed itself; `headersSent` gives the headers it was sent with. On stock
 * WebKit the change reaches only the first hop (`interception.redirects`).
 *
 * **Example** (Checking where a route sent a request)
 *
 * ```ts import.meta.vitest
 * import { NetworkRequest, Page, Route } from "@usestrider/browser"
 * import { Effect, Option } from "effect"
 * import { HttpClientRequest } from "effect/http"
 *
 * const sentToStaging = Effect.fn("sentToStaging")(function*(page: Page.Page) {
 *   yield* page.route("https://shop.example.com/", () =>
 *     Route.continueWith(
 *       HttpClientRequest.setUrl("https://shop.example.com/staging")
 *     ))
 *   const made = yield* NetworkRequest.next(page, { url: "https://shop.example.com/" })
 *   yield* page.goto("https://shop.example.com/")
 *   const continued = yield* NetworkRequest.continued(page, yield* made)
 *   return Option.map(continued, ({ method, url }) => `${method} ${url}`)
 * })
 * ```
 *
 * @see {@link headersSent} for the headers as sent, with those the browser added
 * @stability unstable
 * @category getters
 * @since 0.1.0
 */
export const continued = (
  target: Page.ObservedPage | UserContext.ObservedUserContext,
  request: NetworkRequest
): Effect.Effect<Option.Option<Continued>> => NetworkRequestImpl.continued(target, request)

/**
 * A request whose collected body has been decoded; `None` means the native protocol indicates no payload.
 *
 * **Details**
 *
 * The decoder result is owned by the caller and outlives the subscription and page. Browsers can conflate an
 * empty body with no body; unavailable or incomplete data fails instead of producing `None`. Stock WebKit
 * refuses empty or missing native text, which cannot establish completeness.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface CapturedRequest<B> extends NetworkRequest {
  readonly body: Option.Option<B>
}

/**
 * Reads collected request data with Effect's HTTP decoders, using `text`, `arrayBuffer`, `json`, or `urlParamsBody`.
 *
 * **Gotchas**
 *
 * Stock WebKit supplies reported text only: exact-byte reads (`arrayBuffer` and `stream`) fail. Multipart bodies
 * whose completeness cannot be established fail before decoding. URL-encoded forms retain duplicate keys.
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/http/HttpIncomingMessage`
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type BodyDecoder<B, DE, DR> = (
  message: HttpIncomingMessage.HttpIncomingMessage<RequestError>
) => Effect.Effect<B, DE, DR>

/**
 * Reference to the largest request body a subscription collects; 10 MiB unless set.
 *
 * **Details**
 *
 * Read when a subscription with `body` starts. Each subscription enforces its own limit. For stock WebKit's
 * reported text, the limit counts its UTF-8 representation; the protocol does not expose the original bytes.
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/ByteSize`
 * @stability unstable
 * @category references
 * @since 0.1.0
 */
export const BodyLimit: Context.Reference<ByteSize.ByteSize> = Context.Reference<ByteSize.ByteSize>(
  "@usestrider/browser/NetworkRequest/BodyLimit",
  { defaultValue: () => ByteSize.mebibytes(10) }
)

/**
 * Sets the collection limit for request body subscriptions acquired inside an effect.
 *
 * **Example** (Bounding a submitted form)
 *
 * ```ts import.meta.vitest
 * import { NetworkRequest, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const submittedForm = (page: Page.ReadonlyPage) =>
 *   NetworkRequest.next(page, {
 *     url: "https://example.com/submit",
 *     body: (message) => message.urlParamsBody
 *   }).pipe(NetworkRequest.withBodyLimit("1 MiB"))
 * ```
 *
 * @see {@link BodyLimit} for the reference it sets
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/ByteSize`
 * @stability unstable
 * @category combinators
 * @since 0.1.0
 */
export const withBodyLimit: {
  (limit: ByteSize.Input): <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  <A, E, R>(self: Effect.Effect<A, E, R>, limit: ByteSize.Input): Effect.Effect<A, E, R>
} = dual(
  2,
  <A, E, R>(self: Effect.Effect<A, E, R>, limit: ByteSize.Input): Effect.Effect<A, E, R> =>
    Effect.provideService(self, BodyLimit, ByteSize.fromInputUnsafe(limit))
)

/**
 * Reason for a body the browser cannot supply, including a redirect hop whose data has been replaced.
 *
 * @see [Open output](https://usestrider.dev/docs/versioning#open-outputs): `why`
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class BodyUnavailable
  extends Schema.Error<BodyUnavailable>("@usestrider/browser/NetworkRequest/BodyUnavailable")({
    _tag: Schema.tag("BodyUnavailable"),
    why: Schema.Literals(["notCollected", "redirect", "unavailable", "unsupportedRepresentation"]),
    hint: Schema.String
  })
{
  override get message(): string {
    return `Request body unavailable: ${this.why} (${this.hint})`
  }
}

/**
 * Reason for request data that exceeds its collection limit or is incomplete; no partial data reaches a decoder.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class BodyTruncated extends Schema.Error<BodyTruncated>("@usestrider/browser/NetworkRequest/BodyTruncated")({
  _tag: Schema.tag("BodyTruncated"),
  why: Schema.Literals(["overLimit", "incomplete"]),
  hint: Schema.String
}) {
  override get message(): string {
    return `Request body incomplete: ${this.why} (${this.hint})`
  }
}

/**
 * Reason for a collected request body that cannot be parsed as JSON.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class MalformedBody extends Schema.Error<MalformedBody>("@usestrider/browser/NetworkRequest/MalformedBody")({
  _tag: Schema.tag("MalformedBody"),
  expected: Schema.Literal("json"),
  hint: Schema.String
}) {
  override get message(): string {
    return `Request body is not ${this.expected}: ${this.hint}`
  }
}

/**
 * A request failure: its error text and whether it was canceled.
 *
 * **Details**
 *
 * `canceled` is `Some(true)` for reported cancellation and `Some(false)` otherwise on Chromium and WebKit.
 * On BiDi it is `None`: that protocol reports error text without a cancellation flag. Error text is not a
 * portable error code and is never used to infer cancellation here.
 *
 * On Chromium, a script the browser blocks before sending its request fails with the reason it gives for the
 * block: `csp` for one the page's content security policy refuses, and `mixed-content` for one over plain HTTP from
 * an HTTPS page. Firefox and WebKit report no request for such a script at all. A frame's navigation the page's
 * content security policy refuses fails on Chromium with the browser's error, `net::ERR_BLOCKED_BY_CSP`.
 *
 * One failure is Strider's own: Chromium reports no end for a document's request that the next navigation cut off
 * by committing before that document finished loading, so the request fails as that navigation commits, with
 * `net::ERR_ABORTED` and `canceled` `Some(true)`.
 *
 * **Example** (Reading why a script failed to load)
 *
 * ```ts import.meta.vitest
 * import { NetworkRequestEnd, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const scriptFailure = Effect.fn("scriptFailure")(
 *   function*(page: Page.Page, url: string) {
 *     const ended = yield* NetworkRequestEnd.next(page, { url, end: "failed" })
 *     yield* page.goto("https://app.example.com/")
 *     const end = yield* ended
 *     return end._tag === "Failed" ? end.failure.errorText : undefined
 *   }
 * )
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export class Failure extends Schema.Class<Failure>("@usestrider/browser/NetworkRequest/Failure")({
  errorText: Schema.String,
  canceled: Schema.Option(Schema.Boolean)
}) {}

/**
 * A request hop the browser finished loading, whatever its HTTP status: a 404 finishes too.
 *
 * **Details**
 *
 * `request` is the request as it was delivered, so `failure`, `timing`, `sizes`, and `response` accept it. Each
 * redirect hop finishes on its own.
 *
 * **Gotchas**
 *
 * On Chromium, a page's document request whose response has an error status and an empty body, such as a bare 404,
 * doesn't finish: it fails with `net::ERR_HTTP_RESPONSE_CODE_FAILURE`, though the navigation commits with that
 * response.
 *
 * **Example** (Reading where a finished request went)
 *
 * ```ts import.meta.vitest
 * import { NetworkRequest } from "@usestrider/browser"
 *
 * const describeFinished = (end: NetworkRequest.Finished) =>
 *   `${end.request.method} ${end.request.url} finished`
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export class Finished extends Schema.TaggedClass<Finished>("@usestrider/browser/NetworkRequest/Finished")(
  "Finished",
  {
    request: NetworkRequest,
    at: MonotonicInstant.MonotonicInstant
  }
) {}

/**
 * A request hop that failed before it finished: refused, aborted by a route, or canceled.
 *
 * **Details**
 *
 * `failure` is what `failure` reads: the browser's error text, and on Chromium and WebKit whether the page or a
 * navigation canceled it. On Chromium, a document's request that the next navigation cut off before it finished
 * loading fails with `net::ERR_ABORTED` and canceled set as that navigation commits, since Chromium reports no end
 * for it. A page, context, or browser connection that closes while a request is in flight doesn't make it fail.
 *
 * **Example** (Reading why a request failed)
 *
 * ```ts import.meta.vitest
 * import { NetworkRequest } from "@usestrider/browser"
 *
 * const describeFailed = (end: NetworkRequest.Failed) =>
 *   `${end.request.url}: ${end.failure.errorText}`
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export class Failed extends Schema.TaggedClass<Failed>("@usestrider/browser/NetworkRequest/Failed")("Failed", {
  request: NetworkRequest,
  failure: Failure,
  at: MonotonicInstant.MonotonicInstant
}) {}

/**
 * How a request hop ended: `Finished` or `Failed`.
 *
 * **Example** (Telling the two ends apart)
 *
 * ```ts import.meta.vitest
 * import { NetworkRequest } from "@usestrider/browser"
 *
 * const outcome = (end: NetworkRequest.End) =>
 *   end._tag === "Failed" ? end.failure.errorText : "finished"
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export const End = Schema.Union([Finished, Failed])

/**
 * How a request hop ended: `Finished` or `Failed`.
 *
 * **Example** (Counting the failures among ends)
 *
 * ```ts import.meta.vitest
 * import type { NetworkRequest } from "@usestrider/browser"
 *
 * const failures = (ends: ReadonlyArray<NetworkRequest.End>) =>
 *   ends.filter((end) => end._tag === "Failed").length
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type End = Finished | Failed

/**
 * Reason a request's live observation is unavailable.
 *
 * **Details**
 *
 * `notRetained` includes unknown, evicted, copied, or decoded request snapshots; the request a route handler was
 * given for a hop is the hop's own, not a copy. `foreignTarget` means the
 * request belongs to another page or context. `ownerLost` means its page, context, frame, worker, or browser
 * connection is gone. `timingNotEnabled` or `sizesNotEnabled` means its context did not opt into
 * the corresponding collection.
 * None of these proves that the network request failed.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class RequestUnavailable
  extends Schema.Error<RequestUnavailable>("@usestrider/browser/NetworkRequest/RequestUnavailable")({
    _tag: Schema.tag("RequestUnavailable"),
    why: Schema.Literals(["notRetained", "foreignTarget", "ownerLost", "timingNotEnabled", "sizesNotEnabled"]),
    hint: Schema.String
  })
{
  override get message(): string {
    return `Request observation unavailable: ${this.why} (${this.hint})`
  }
}

/**
 * Reason a request's response association is no longer available.
 *
 * **Details**
 *
 * `evicted` means the bounded request index forgot the hop. `foreignTarget` means the retained hop belongs to
 * another page or context. `released` means the acquiring scope closed. `targetClosed` means the target closed
 * before a response arrived. A network failure without a response instead succeeds with `Option.none`.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class ResponseUnavailable
  extends Schema.Error<ResponseUnavailable>("@usestrider/browser/NetworkRequest/ResponseUnavailable")({
    _tag: Schema.tag("ResponseUnavailable"),
    why: Schema.Literals(["evicted", "foreignTarget", "released", "targetClosed"]),
    hint: Schema.String
  })
{
  override get message(): string {
    return `Request response unavailable: ${this.why} (${this.hint})`
  }
}

/**
 * Reason redirect evidence cannot be read at this time.
 *
 * **Details**
 *
 * `evicted` means the request or its neighbor is not retained. `foreignTarget` means the retained hop belongs
 * to another page or context. `unavailable` means the snapshot was reconstructed or required response evidence
 * is missing. It also covers an absent navigation outcome when its history is disabled or incomplete. `released` ends scoped access and `targetClosed` ends access through a closed target or connection.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class RedirectUnavailable
  extends Schema.Error<RedirectUnavailable>("@usestrider/browser/NetworkRequest/RedirectUnavailable")({
    _tag: Schema.tag("RedirectUnavailable"),
    why: Schema.Literals(["evicted", "foreignTarget", "unavailable", "released", "targetClosed"]),
    hint: Schema.String
  })
{
  override get message(): string {
    return `Redirect evidence is ${this.why} (${this.hint})`
  }
}

/**
 * Reason the browser has not proved whether a request has a successor or ends its chain.
 *
 * **Details**
 *
 * `inFlight` means the hop has not ended. `completedRedirect` means a redirect response ended but no successor
 * or retained terminal navigation outcome proves what follows. This is distinct from missing request evidence.
 * It can persist for a manual fetch on Firefox or WebKit. Neither case waits or infers an absent link.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class RedirectUnknown
  extends Schema.Error<RedirectUnknown>("@usestrider/browser/NetworkRequest/RedirectUnknown")({
    _tag: Schema.tag("RedirectUnknown"),
    why: Schema.Literals(["inFlight", "completedRedirect"]),
    hint: Schema.String
  })
{
  override get message(): string {
    return `Redirect successor is unknown: ${this.why} (${this.hint})`
  }
}

/**
 * Schema for the reasons reading a request body, timing, sizes, failure, response association, or redirect links can fail.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const RequestErrorReason = Schema.Union([
  BodyUnavailable,
  RequestUnavailable,
  ResponseUnavailable,
  BodyTruncated,
  MalformedBody,
  Reason.BackendFailure,
  Reason.Unsupported,
  RedirectUnavailable,
  RedirectUnknown
])

/**
 * The reasons reading a request body, timing, sizes, failure, response association, or redirect links can fail.
 *
 * @see [Open output](https://usestrider.dev/docs/versioning#open-outputs)
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type RequestErrorReason = typeof RequestErrorReason.Type

/**
 * Error for a request body, timing, sizes, failure, response association, or redirect links that could not be read.
 *
 * **Details**
 *
 * Body collection failures include the request URL; timing, response association, and redirect failures may omit it.
 *
 * @stability unstable
 * @category errors
 * @since 0.1.0
 */
export class RequestError
  extends Schema.TaggedError<RequestError>("@usestrider/browser/NetworkRequest/RequestError")("RequestError", {
    hop: HopId,
    url: Schema.optional(Url.Url),
    reason: RequestErrorReason,
    diagnostics: Diagnostics.Diagnostics
  })
{
  override get message(): string {
    return this.reason.message
  }
}

/**
 * Native byte counts for one request hop, with unavailable or ambiguous counts represented by `None`.
 *
 * **Details**
 *
 * Request fields count sent headers and body. `responseHeadersSize` counts received headers;
 * `responseBodySize` counts the body as sent, content-coded, without its transfer framing (HTTP/1.1's chunks,
 * HTTP/2's and HTTP/3's frames).
 * `responseBodyEncodedSize` counts content-encoded entity bytes without transfer framing;
 * `responseBodyDecodedSize` counts entity bytes after content decoding. `responseTransferSize`
 * counts the received HTTP response, transfer framing included, excluding the request and TCP/TLS overhead. Native header
 * accounting can differ between protocols. Zero is a known zero, never a replacement for missing data.
 *
 * | Field | Chromium | Firefox | Stock WebKit |
 * | --- | --- | --- | --- |
 * | Request headers | None | Native sent headers | Native sent bytes |
 * | Request body | None | None | Native sent bytes |
 * | Response headers | Received headers over HTTP/1.x, with any interim 103 response's; else None | Native headers | Native headers |
 * | Response body | Decoded size where not content-coded; total less headers where content-coded over HTTP/1.x unchunked; else None | Native encoded size | Decoded size where not content-coded; received body where content-coded over HTTP/1.x unchunked; else None |
 * | Encoded entity | None | Native encoded size | None |
 * | Decoded entity | Native chunks on completion | None | Native decoded size |
 * | Response total | Native total | Native total | Native headers plus received body, framing included |
 *
 * Firefox decoded size is unavailable because the browser reports zero for nonempty bodies. Stock WebKit counts a
 * received body only with its framing, so its response body is its decoded size where the response has no content
 * coding, on any protocol; where it has one, the received count over HTTP/1.x without chunking, and `None` when
 * chunked or over HTTP/2 or HTTP/3. Chromium counts a response's headers only over HTTP/1.x, and the rest of its
 * total, framing included, is the body: so its response body follows the same rule, taking a content-coded body as
 * the total less its headers. After an interim 103 response, Chromium's header count includes that response's
 * header block too, so the body, the total less the headers, stays exact.
 * Sums and differences require valid counts from the same completed network hop. Cache,
 * revalidation, and routed responses can leave every field unavailable. A worker's requests are counted in its
 * context like a frame's, a service or shared worker's in the context it serves.
 * Chromium's and stock WebKit's received `Transfer-Encoding` and `Content-Encoding` headers and native protocol select
 * which native count is the response body; no size is estimated from header objects, Content-Length, or downloaded bodies.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export class Sizes extends Schema.Class<Sizes>("@usestrider/browser/NetworkRequest/Sizes")({
  requestHeadersSize: Schema.Option(Schema.Number),
  requestBodySize: Schema.Option(Schema.Number),
  responseHeadersSize: Schema.Option(Schema.Number),
  responseBodySize: Schema.Option(Schema.Number),
  responseBodyEncodedSize: Schema.Option(Schema.Number),
  responseBodyDecodedSize: Schema.Option(Schema.Number),
  responseTransferSize: Schema.Option(Schema.Number)
}) {}

/**
 * Reads the native sizes observed so far for an original request, without waiting or sending browser commands.
 *
 * **Details**
 *
 * Create the context with `requestSizes: true`; the default is false and collects no size state.
 * This setting is independent of timings and body capture. Final body and transfer totals appear
 * only after successful completion. Failure preserves earlier evidence without inventing final totals.
 * Missing counts prove neither failure nor completion. Redirect hops never share size observations;
 * Chromium and stock WebKit redirect totals are unavailable.
 *
 * Reads require the original request instance, or the one a route handler was given for the hop, in the bounded
 * 1000-hop index and live page/context, frame/worker, and browser owners. Copied, decoded, evicted, and foreign
 * requests refuse with
 * `RequestError` / `RequestUnavailable`; omitted opt-in refuses with `sizesNotEnabled`.
 * History does not pin sizes. Save the returned immutable Schema snapshot to retain it beyond its owners.
 * See `Sizes` for the per-browser availability table.
 *
 * **Example** (Opting into native sizes)
 *
 * ```ts import.meta.vitest
 * import { Browser, NetworkRequest } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const inspect = Effect.fn("inspect")(function*() {
 *   const context = yield* Browser.newContext({ requestSizes: true })
 *   const page = yield* context.newPage
 *   const sent = yield* NetworkRequest.next(page, { url: "https://example.com/" })
 *   yield* page.goto("https://example.com")
 *   return yield* NetworkRequest.sizes(page, yield* sent)
 * })
 * ```
 *
 * @see Sizes
 * @stability unstable
 * @category getters
 * @since 0.1.0
 */
export const sizes = (
  target: Page.ObservedPage | UserContext.ObservedUserContext,
  request: NetworkRequest
): Effect.Effect<Sizes, RequestError> => NetworkRequestImpl.sizes(target, request)

/**
 * A snapshot of a request hop's native timings, with unavailable phases represented by `None`.
 *
 * **Details**
 *
 * `startTime` is milliseconds since the Unix epoch. Every other value is milliseconds from that same
 * hop's native baseline. A missing value proves neither completion nor failure. Earlier snapshots never
 * change. Connection reuse, cache responses, and missing browser evidence can leave phases unavailable.
 * `requestStart` can describe browser-reported cache access as well as request sending. Cache reuse can omit
 * a second observable request entirely. Source labels alone do not establish whether the server was contacted.
 * `secureConnectionStart` is currently unavailable; TLS phase mapping is not advertised.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export class Timing extends Schema.Class<Timing>("@usestrider/browser/NetworkRequest/Timing")({
  startTime: Schema.Option(Schema.Number),
  domainLookupStart: Schema.Option(Schema.Number),
  domainLookupEnd: Schema.Option(Schema.Number),
  connectStart: Schema.Option(Schema.Number),
  connectEnd: Schema.Option(Schema.Number),
  secureConnectionStart: Schema.Option(Schema.Number),
  requestStart: Schema.Option(Schema.Number),
  responseStart: Schema.Option(Schema.Number),
  responseEnd: Schema.Option(Schema.Number)
}) {}

/**
 * Reads the timing observed so far for an original request, without waiting or sending browser commands.
 *
 * **Details**
 *
 * Create the context with `requestTiming: true` before opening its pages. Omitted or false configuration
 * collects no timing state. Reads otherwise fail with `RequestError` / `RequestUnavailable`.
 * The original request, or the one a route handler was given for the hop, must remain in the bounded 1000-hop
 * index with live page, context, frame or worker, and connection owners. Copied, decoded, evicted, and foreign
 * requests refuse. Save the returned Schema
 * snapshot to retain it beyond those owners. History does not pin timing observations.
 *
 * `responseEnd` appears only after successful transfer completion. A failure after headers preserves earlier
 * phases with no successful end. On Chromium, the next request event can bound when a redirect hop completed.
 * The stock WebKit inspector omits timing on redirect responses, so all timing fields for those hops are `None`.
 *
 * Response-header boundaries differ by backend. Chromium reports header start when present, Firefox its
 * native response start, and stock WebKit its native response-header start. Unknown origins leave dependent
 * values unavailable. Stock WebKit's ambiguous zero phases are unavailable. A worker's requests are timed in its
 * context like a frame's, a service or shared worker's in the context it serves.
 *
 * **Example** (Opting into timings)
 *
 * ```ts import.meta.vitest
 * import { Browser, NetworkRequest } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const inspect = Effect.fn("inspect")(function*() {
 *   const context = yield* Browser.newContext({ requestTiming: true })
 *   const page = yield* context.newPage
 *   const sent = yield* NetworkRequest.next(page, { url: "https://example.com/" })
 *   yield* page.goto("https://example.com")
 *   return yield* NetworkRequest.timing(page, yield* sent)
 * })
 * ```
 *
 * @stability unstable
 * @category getters
 * @since 0.1.0
 */
export const timing = (
  target: Page.ObservedPage | UserContext.ObservedUserContext,
  request: NetworkRequest
): Effect.Effect<Timing, RequestError> => NetworkRequestImpl.timing(target, request)

/**
 * Retains one request hop in the caller's scope and returns a wait for its response, without collecting its body.
 *
 * **Details**
 *
 * Acquire on the page or context that observed the request, while it is still among the last 1000 retained hops.
 * Each redirect hop has its own response. The returned effect gives an already-arrived response immediately, or
 * waits under the deadline in force when it runs. A request that ends without a response gives `Option.none`.
 * In-flight model eviction fails with `ResponseUnavailable`; scope closure releases the hop and fails pending
 * and subsequent waits with `released`. Closing the target before arrival fails with `targetClosed`.
 * Only this explicit acquisition retains the hop beyond a lookup; it enables no browser instrumentation or body capture.
 * On Chromium, a route handler can get its request before the browser has reported the request itself; it can be
 * acquired then, and the wait first waits for that report.
 *
 * **Gotchas**
 *
 * Awaiting a response inside a request-phase route handler before continuing that request prevents it from being
 * sent. Continue the request first. Response bodies require a separate `NetworkResponse` body subscription set
 * up before the request.
 *
 * **Example** (Finding the response to an observed request)
 *
 * ```ts import.meta.vitest
 * import { NetworkRequest, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const status = Effect.fn("status")(function*(page: Page.Page) {
 *   const sent = yield* NetworkRequest.next(page, { url: "https://example.com/" })
 *   yield* page.goto("https://example.com/")
 *   const response = yield* NetworkRequest.response(page, yield* sent)
 *   return yield* response
 * })
 * ```
 *
 * @stability unstable
 * @category subscriptions
 * @since 0.1.0
 */
export const response = (
  target: Page.ObservedPage | UserContext.ObservedUserContext,
  request: NetworkRequest
): Effect.Effect<
  Effect.Effect<Option.Option<NetworkResponse.NetworkResponse>, RequestError | Deadline.Timeout>,
  RequestError,
  Scope.Scope
> => NetworkRequestImpl.response(target, request)

/**
 * Retains one request hop in the caller's scope and returns a wait for its end.
 *
 * **Details**
 *
 * Acquire on the page or context that observed the request, while the hop is still in the bounded request index,
 * which keeps 1000 hops and drops completed ones first. Once acquired, the wait gives the hop's end at once if it
 * has ended, even after the index has dropped it, and otherwise waits under the deadline in force when it runs.
 * It fails with `ResponseUnavailable`: `evicted` when the index drops the hop before it ends, `released` once the
 * scope closes, `targetClosed` when the target or the browser connection closes first, and `foreignTarget` when
 * another page or context observed the request. Only this acquisition retains the hop; it enables no browser
 * instrumentation. On Chromium, a route handler can get its request before the browser has reported the request
 * itself; it can be acquired then, and the wait first waits for that report.
 *
 * **Gotchas**
 *
 * On Chromium, the end of a request from a page's own dedicated worker isn't reported if the server answers while
 * the page is in the back/forward cache. The end of a cross-site iframe's own request (not its worker's) may not be
 * reported either, if the server answers just as the page is left, before the iframe's `pagehide` has run.
 *
 * **Example** (Waiting for a download request to finish loading)
 *
 * ```ts import.meta.vitest
 * import { NetworkRequest, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const loaded = Effect.fn("loaded")(function*(page: Page.Page) {
 *   const sent = yield* NetworkRequest.next(page, {
 *     url: "https://example.com/report.pdf"
 *   })
 *   yield* page.goto("https://example.com/reports")
 *   const ended = yield* NetworkRequest.end(page, yield* sent)
 *   const end = yield* ended
 *   return end._tag === "Finished"
 * })
 * ```
 *
 * @stability unstable
 * @category subscriptions
 * @since 0.1.0
 */
export const end = (
  target: Page.ObservedPage | UserContext.ObservedUserContext,
  request: NetworkRequest
): Effect.Effect<
  Effect.Effect<End, RequestError | Deadline.Timeout>,
  RequestError,
  Scope.Scope
> => NetworkRequestImpl.end(target, request)

/**
 * Reads the failure reported for a request so far, without waiting or sending browser commands.
 *
 * **Details**
 *
 * Returns `None` for a live request still in flight or one that finished successfully, including HTTP 404/503
 * responses and redirect hops. On Chromium, a page's document request whose response has an error status and an
 * empty body fails with `net::ERR_HTTP_RESPONSE_CODE_FAILURE`, though the navigation commits with that response. A
 * failed transfer can have received response headers before failing.
 * `Some` preserves the failure text and cancellation evidence; it does not classify HTTP status codes.
 *
 * Pass the original request observation, or the request a route handler was given for the hop, and its page or
 * context. The bounded index keeps at most 1000 hops
 * across the connection, dropping completed hops first. Missing, evicted, copied, and foreign requests fail
 * with `RequestError` / `RequestUnavailable`. Loss of the owning page, context, frame, worker, or connection
 * makes even a completed request unavailable. Save a returned `Failure` if it must outlive that owner.
 * This read adds no retention, subscription, or instrumentation.
 *
 * **Example** (Inspecting a request after an action completes)
 *
 * ```ts import.meta.vitest
 * import { NetworkRequest, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const inspectSave = Effect.fn("inspectSave")(function*(page: Page.Page) {
 *   const sent = yield* NetworkRequest.next(page, {
 *     url: "https://app.example.com/api/save"
 *   })
 *   yield* page.getByRole("button", { name: "Save" }).click()
 *   return yield* NetworkRequest.failure(page, yield* sent)
 * })
 * ```
 *
 * @stability unstable
 * @category getters
 * @since 0.1.0
 */
export const failure = (
  target: Page.ObservedPage | UserContext.ObservedUserContext,
  request: NetworkRequest
): Effect.Effect<Option.Option<Failure>, RequestError> => NetworkRequestImpl.failure(target, request)

/**
 * Scoped access to neighboring request snapshots in the browser's bounded hop index.
 *
 * **Details**
 *
 * Both members read immediately. `None` means a proven boundary; insufficient terminal evidence fails with
 * `RedirectUnknown`, separately from `RedirectUnavailable`.
 * Pass the original snapshot received from this target, or the request a route handler was given for the hop,
 * rather than a decoded or copied request.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Redirects {
  /** Reads the preceding hop, or `None` for the first hop. */
  readonly from: (request: NetworkRequest) => Effect.Effect<Option.Option<NetworkRequest>, RequestError>
  /** Reads an observed successor, or `None` with terminal proof; insufficient proof fails with `RedirectUnknown`. */
  readonly to: (request: NetworkRequest) => Effect.Effect<Option.Option<NetworkRequest>, RequestError>
}

/**
 * Opens scoped access to a page's or context's redirect links without enabling additional request tracking.
 *
 * **Details**
 *
 * All backends reuse the existing connection-wide index of at most 1000 hops. Completed hops are evicted
 * oldest first, then unfinished hops if necessary. Other contexts can therefore evict evidence. This retains
 * no additional requests, installs no listeners, and sends no protocol commands. Closing the scope revokes access;
 * closing the target or connection also prevents reads. Access may read requests sent before it opened.
 *
 * `from` and `to` use chain identity and hop ordinal, including when URLs repeat. They require the exact original
 * snapshot, or the request a route handler was given for the hop, and its owning page or context. Missing hops fail with `RedirectUnavailable` (`evicted`), and a retained
 * hop owned by another target fails with `foreignTarget`. `to` gives observed links first, including Chromium's
 * canceled successor attempt for a manual fetch. Otherwise a completed failure or non-redirect response proves
 * the end. A retained committed navigation outcome naming this exact response hop also proves the end, including
 * a 302 without Location. This navigation proof comes from the page's bounded event log (`Options.eventLog`).
 *
 * Without terminal proof, `to` fails with `RedirectUnknown`: `inFlight` before completion or `completedRedirect`
 * after a redirect response. Firefox reports redirect completion before its next request, and does not expose
 * fetch redirect mode. Firefox and WebKit manual fetches can therefore remain unknown. A missing retained
 * navigation outcome cannot prove a boundary either. If the needed outcome is absent and navigation history is
 * disabled or has dropped entries, `RedirectUnavailable` (`unavailable`) preserves that retention failure.
 * Neither member waits, installs tracking, or sends commands.
 *
 * **Example** (Reading a redirect's predecessor)
 *
 * ```ts import.meta.vitest
 * import { NetworkRequest, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const predecessor = Effect.fn("predecessor")(
 *   function*(page: Page.ObservedPage, request: NetworkRequest.NetworkRequest) {
 *     const redirects = yield* NetworkRequest.redirects(page)
 *     return yield* redirects.from(request)
 *   }
 * )
 * ```
 *
 * **Example** (Treating unknown as no successor seen)
 *
 * This handles only uncertainty. Other errors remain failures. Here `None` means no successor was seen,
 * rather than proof that none exists.
 *
 * ```ts import.meta.vitest
 * import { NetworkRequest, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const successorSeen = Effect.fn("successorSeen")(
 *   function*(page: Page.ObservedPage, request: NetworkRequest.NetworkRequest) {
 *     const links = yield* NetworkRequest.redirects(page)
 *     return yield* links.to(request).pipe(
 *       Effect.catchReason("RequestError", "RedirectUnknown", () => Effect.succeedNone)
 *     )
 *   }
 * )
 * ```
 *
 * @stability unstable
 * @category getters
 * @since 0.1.0
 */
export const redirects = (
  target: Page.ObservedPage | UserContext.ObservedUserContext
): Effect.Effect<Redirects, never, Scope.Scope> => NetworkRequestImpl.redirects(target)
