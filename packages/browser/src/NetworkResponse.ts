/**
 * The responses a page or context receives, with their bodies when a subscription asks for them.
 *
 * A `NetworkResponse` is the status and headers of one redirect hop, as immutable data with Effect's `Headers`. A
 * body is collected only for a subscription given a `body` decoder, which needs inspect access. It arrives as a
 * `CapturedResponse`, whose bytes outlive the page and which Effect's `HttpIncomingMessage` decoders read.
 *
 * A response is reported to the page and context whose request it answers: when it arrives, or, with a `body`,
 * once the body has loaded, up to `BodyLimit`, and been decoded. The body of a response a route fulfilled is the
 * route's, read even where the browser keeps no copy or the page cancels the load, except where Firefox decodes it,
 * which is read from the browser (see `CapturedResponse`).
 *
 * @stability unstable
 * @since 0.1.0
 */
import * as ByteSize from "effect/ByteSize"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import { dual } from "effect/Function"
import type * as HttpIncomingMessage from "effect/http/HttpIncomingMessage"
import type * as HttpMethod from "effect/http/HttpMethod"
import * as Predicate from "effect/Predicate"
import * as Redactable from "effect/Redactable"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Stream from "effect/Stream"
import type * as Deadline from "./Deadline.ts"
import * as Diagnostics from "./Diagnostics.ts"
import * as CallTime from "./internal/callTime.ts"
import * as NetworkResponseImpl from "./internal/networkResponse.ts"
import * as ReasonCause from "./internal/reasonCause.ts"
import * as Redaction from "./internal/redaction.ts"
import * as MonotonicInstant from "./MonotonicInstant.ts"
import * as NetworkRequest from "./NetworkRequest.ts"
import type * as Page from "./Page.ts"
import * as Reason from "./Reason.ts"
import type * as Subscription from "./Subscription.ts"
import type * as Target from "./Target.ts"
import * as Url from "./Url.ts"
import type * as UserContext from "./UserContext.ts"

/**
 * Schema for an HTTP status code, from 100 to 599.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const StatusCode = Schema.Int.pipe(
  Schema.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
  Schema.brand("~@usestrider/browser/NetworkResponse/StatusCode")
)

/**
 * An HTTP status code; a number, so it goes wherever Effect's HTTP modules expect a status.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type StatusCode = typeof StatusCode.Type

/**
 * Schema for what answered a request.
 *
 * **Details**
 *
 * - `network`: the server, over the network, including a 304 that revalidated a cached response.
 * - `cache`: the browser's HTTP cache, in memory or on disk.
 * - `serviceWorker`: a service worker's `respondWith`, whether the worker made the response or fetched it.
 * - `cacheOrServiceWorker`: not the network, and the browser doesn't say which. Firefox reports both the same
 *   way, as its `network.servedBy` entry in `browser.capabilities` says.
 * - `route`: a route that fulfilled the request.
 * - `unknown`: the browser says it doesn't know, as WebKit can.
 *
 * **Gotchas**
 *
 * A script or stylesheet reused from the memory cache within the same document produces no request at all on
 * Chromium and WebKit, so it has no response to describe; Firefox reports it as `cacheOrServiceWorker`.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const ServedBy = Schema.Literals([
  "network",
  "cache",
  "serviceWorker",
  "cacheOrServiceWorker",
  "route",
  "unknown"
])

/**
 * What answered a request.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type ServedBy = typeof ServedBy.Type

/**
 * The address of the server a response came from: its IP address and port.
 *
 * **Details**
 *
 * An IPv6 address is written without brackets, such as `::1`.
 *
 * **Example** (Checking which server answered)
 *
 * ```ts import.meta.vitest
 * import { NetworkResponse, Page } from "@usestrider/browser"
 * import { Effect, Option } from "effect"
 *
 * const answeredBy = Effect.fn("answeredBy")(function*(page: Page.Page) {
 *   const document = yield* NetworkResponse.next(page, { url: "https://example.com/" })
 *   yield* page.goto("https://example.com/")
 *   const { serverAddress } = yield* document
 *   return Option.map(serverAddress, ({ ip, port }) => `${ip}:${port}`)
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export class ServerAddress extends Schema.Class<ServerAddress>("@usestrider/browser/NetworkResponse/ServerAddress")({
  ip: Schema.String,
  port: Schema.Int
}) {}

/**
 * The TLS connection and server certificate an HTTPS response came over.
 *
 * **Details**
 *
 * - `protocol` is the TLS version, such as `TLS 1.3`. WebKit reports it only when the response ends, so it's `None`
 *   there; a HAR's `_securityDetails` has it.
 * - `subjectName` is the certificate's subject, its common name, such as `example.com`.
 * - `issuer` is the certificate's issuer, its common name. WebKit doesn't report it, so it's `None` there.
 * - `validFrom` and `validTo` bound the certificate's validity, in seconds since the Unix epoch.
 *
 * Each is `None` where the browser doesn't report it.
 *
 * **Example** (Reading a certificate's expiry)
 *
 * ```ts import.meta.vitest
 * import { NetworkResponse, Page } from "@usestrider/browser"
 * import { Effect, Option } from "effect"
 *
 * const daysLeft = Effect.fn("daysLeft")(function*(page: Page.Page) {
 *   const document = yield* NetworkResponse.next(page, { url: "https://example.com/" })
 *   yield* page.goto("https://example.com/")
 *   const { securityDetails } = yield* document
 *   return Option.flatMap(securityDetails, (details) => details.validTo).pipe(
 *     Option.map((validTo) => Math.floor((validTo * 1000 - Date.now()) / 86_400_000))
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export class SecurityDetails extends Schema.Class<SecurityDetails>(
  "@usestrider/browser/NetworkResponse/SecurityDetails"
)({
  protocol: Schema.Option(Schema.String),
  subjectName: Schema.Option(Schema.String),
  issuer: Schema.Option(Schema.String),
  validFrom: Schema.Option(Schema.Number),
  validTo: Schema.Option(Schema.Number)
}) {}

/**
 * The status and headers of one redirect hop's response.
 *
 * **Details**
 *
 * - `url` is the URL of the request it answers, without a fragment, which is never sent.
 * - `status` is the status the response came with: for one the network answered, the server's, so a revalidated
 *   response is the server's 304, not the cached response the page gets, and its `servedBy` is `network`; for a
 *   route's or a service worker's, the status they gave it. On Chromium, a page's response reported before the
 *   server's status arrives keeps the status the browser gave it, which for a revalidated page is the cached one.
 * - `headerFields` lists the header fields in the order and grouping the browser reports, names in the case
 *   reported, a value the browser joined with a newline split into a field per line. `headers` is the same fields
 *   as one value per lower-cased name: a name's values joined in order, with a newline for `Set-Cookie`, whose
 *   values can hold commas, and with `, ` otherwise.
 * - Chromium groups a name's fields by the case they were sent in and sorts the names: over HTTP/1 the order
 *   they were received in is read back from the response's header text, and over HTTP/2 and later it stays
 *   Chromium's.
 * - Firefox and WebKit can report a field sent more than once as one value already joined with `, `, which stays
 *   one field. WebKit's `Set-Cookie` is split back into a field per cookie, at each `, ` a `name=` follows.
 * - `servedBy` says what answered: the network, a cache, a service worker, or a route.
 * - `headers` and `headerFields` are what the page received, `Set-Cookie` included. For a response a route
 *   fulfilled, or continued with new headers, they are the route's.
 * - `statusText` is the status line's reason phrase as the browser reports it, empty for HTTP/2 and later.
 * - `httpVersion` is the protocol as the browser names it, such as `http/1.1` or `h2`. It's `None` where the
 *   browser doesn't report it with the response, as WebKit doesn't: it reports it only when the response ends.
 * - `serverAddress` is the IP address and port of the server that answered. It's `None` where the browser doesn't
 *   report it with the response: WebKit reports it only when the response ends, and Firefox not at all.
 * - `securityDetails` is the TLS connection and certificate of an HTTPS response. It's `None` for plain HTTP, and
 *   where the browser doesn't report them: Firefox never does, and WebKit not for a redirect hop. WebKit's have no
 *   `protocol`, which it reports only when the response ends.
 *
 * **Gotchas**
 *
 * - Code that builds or decodes a `NetworkResponse` itself supplies every field: `headerFields`, and
 *   `serverAddress` and `securityDetails` as `Option.none()` where they aren't known.
 *
 * **Example** (Checking that a page came over TLS 1.3)
 *
 * ```ts import.meta.vitest
 * import { NetworkResponse, Page } from "@usestrider/browser"
 * import { Effect, Option } from "effect"
 *
 * const usesTls13 = Effect.fn("usesTls13")(function*(page: Page.Page) {
 *   const document = yield* NetworkResponse.next(page, { url: "https://example.com/" })
 *   yield* page.goto("https://example.com/")
 *   const response = yield* document
 *   return Option.exists(
 *     Option.flatMap(response.securityDetails, (details) => details.protocol),
 *     (protocol) => protocol === "TLS 1.3"
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export class NetworkResponse extends Schema.Class<NetworkResponse>("@usestrider/browser/NetworkResponse")({
  hop: NetworkRequest.HopId,
  url: Url.Url,
  status: StatusCode,
  statusText: Schema.String,
  httpVersion: Schema.Option(Schema.String),
  serverAddress: Schema.Option(ServerAddress),
  securityDetails: Schema.Option(SecurityDetails),
  headers: Schema.Headers,
  headerFields: Schema.Array(NetworkRequest.HeaderField),
  servedBy: ServedBy,
  at: MonotonicInstant.MonotonicInstant
}) {
  [Redactable.symbolRedactable](context: Context.Context<never>): unknown {
    return Redaction.withHeaderFields("NetworkResponse", this, context)
  }
}

/**
 * A response whose body was collected and decoded.
 *
 * **Details**
 *
 * `body` is what the subscription's decoder produced. It's also an `HttpIncomingMessage`, so Effect's decoders
 * can read its bytes again.
 *
 * The body of a response a route fulfilled is the route's, with its `Content-Encoding` decoded, read even where the
 * browser keeps no copy or the page cancels the load. Firefox decodes such a body itself, and not always as Node
 * would: it reads only the first of two gzip members, for one. So on Firefox a nonempty body of a fulfilled response
 * with a `Content-Encoding` other than `identity` is what Firefox decoded, read from the browser as a server's body
 * is: textual bytes that aren't valid aren't exact, it can be unavailable, as when it doesn't decode or the page
 * cancels the load, `BodyLimit` holds it by its encoded size, and within that limit a redirect status without a
 * `Location` is refused. A HAR or trace records the same body.
 *
 * **Gotchas**
 *
 * On Firefox and WebKit, a textual response's body read from the browser, such as JavaScript or HTML, is the text the
 * browser decoded, so bytes that aren't valid text in its encoding aren't returned exactly: Firefox gives a body that
 * isn't valid UTF-8 as Latin-1 text, and can drop a body's final bytes when they look like an unfinished UTF-8
 * character, and WebKit replaces invalid bytes and drops a byte-order mark (`Browser.capabilities`,
 * `network.responseBody.textBytes`). Chromium returns the bytes as sent, and a response a route fulfilled gives the
 * route's decoded body exactly, except where Firefox decodes it (see `CapturedResponse`).
 *
 * **Example** (Hashing a script's bytes where the browser gives them exactly)
 *
 * ```ts import.meta.vitest
 * import { Browser, NetworkResponse, Page } from "@usestrider/browser"
 * import { Effect, Option } from "effect"
 * import { createHash } from "node:crypto"
 *
 * const scriptHash = Effect.fn("scriptHash")(function*(page: Page.Page) {
 *   const browser = yield* Browser.Browser
 *   const exact = (yield* browser.capabilities).has("network.responseBody.textBytes")
 *   const loaded = yield* NetworkResponse.next(page, {
 *     url: "https://shop.example.com/app.js",
 *     body: (message) => message.arrayBuffer
 *   })
 *   yield* page.goto("https://shop.example.com")
 *   const response = yield* loaded
 *   return exact
 *     ? Option.some(
 *       createHash("sha256").update(new Uint8Array(response.body)).digest("hex")
 *     )
 *     : Option.none()
 * })
 * ```
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/http/HttpIncomingMessage`
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface CapturedResponse<B> extends NetworkResponse, HttpIncomingMessage.HttpIncomingMessage<ResponseError> {
  readonly body: B
}

/**
 * A response delivered as it arrives, with its body to read as a stream of byte chunks.
 *
 * **Details**
 *
 * `body` gives the bytes received so far, then each chunk as it arrives, and ends when the response has loaded.
 * Chromium reports chunks as they arrive, except on a page whose bodies a decoded subscription or a recording also
 * keeps, where it gives the whole body as one chunk once it has loaded; Firefox and WebKit report none, so their
 * stream always does (`Browser.capabilities`, `network.bodyChunks`). A response a route fulfilled gives its body as
 * one chunk, read from the browser where Firefox decodes it. It fails with `BodyUnavailable`: `failed` when the load
 * fails or the body can't be decoded, `notCollected` when the browser kept none, `evicted` when the browser no longer
 * holds the body or won't hand it over, `overLimit` over `BodyLimit`, `redirect` for a redirect hop, and `released`
 * once the subscription's scope has closed or its access is released. No deadline bounds it, so a body that never
 * ends, such as an event stream's, can be read as it comes. Ending the stream early stops reading it.
 *
 * **Gotchas**
 *
 * The body is readable while the subscription's scope is open; it isn't kept once that scope closes. On Chromium, a
 * dedicated worker's script body read from the browser goes with the worker: once the worker ends, reading it fails
 * with `BodyUnavailable`, `why: "evicted"`, so read it while the worker runs (a script a route fulfilled is still read
 * after the worker ends).
 *
 * On stock WebKit, a 401 response waits for its body before it is delivered. On Firefox, a challenged 401 or 407
 * that Firefox declines without prompting (such as `fetch` with `credentials: "omit"`) is likewise delivered once
 * its body ends, the request fails, or its page closes.
 *
 * On Firefox and WebKit, a textual response's body read from the browser, such as JavaScript or HTML, is the text the
 * browser decoded, so bytes that aren't valid text in its encoding aren't returned exactly: Firefox gives a body that
 * isn't valid UTF-8 as Latin-1 text, and can drop a body's final bytes when they look like an unfinished UTF-8
 * character, and WebKit replaces invalid bytes and drops a byte-order mark (`Browser.capabilities`,
 * `network.responseBody.textBytes`). Chromium returns the bytes as sent, and a response a route fulfilled gives the
 * route's decoded body exactly, except where Firefox decodes it (see `CapturedResponse`).
 *
 * On Chromium, the body of a request already under way when a page's first decoded `body` subscription or recording
 * starts comes whole as it finishes loading, even once that subscription has closed. Where the browser doesn't have
 * all of it, the stream fails with `BodyUnavailable`, `why: "notCollected"`.
 *
 * **Example** (Counting a feed's bytes as they arrive)
 *
 * ```ts import.meta.vitest
 * import { NetworkResponse, Page } from "@usestrider/browser"
 * import { Effect, Stream } from "effect"
 *
 * const feedBytes = Effect.fn("feedBytes")(function*(page: Page.ReadonlyPage) {
 *   const arrived = yield* NetworkResponse.next(page, {
 *     url: "https://example.com/feed",
 *     body: "stream"
 *   })
 *   const response = yield* arrived
 *   return yield* response.body.pipe(
 *     Stream.runFold(() => 0, (total, chunk) => total + chunk.length)
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface StreamedResponse extends NetworkResponse {
  readonly body: Stream.Stream<Uint8Array, ResponseError>
}

/**
 * A function that reads a collected body, such as Effect's `HttpIncomingMessage.schemaBodyJson(schema)` or one
 * reading `.text` or `.arrayBuffer`.
 *
 * **Gotchas**
 *
 * On Firefox and WebKit, a textual body read from the browser is the text the browser decoded, not always the bytes
 * the server sent; a response a route fulfilled gives the route's decoded body exactly, except where Firefox decodes
 * it (see `CapturedResponse`, `network.responseBody.textBytes`).
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/http/HttpIncomingMessage`
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type BodyDecoder<B, DE, DR> = (
  message: HttpIncomingMessage.HttpIncomingMessage<ResponseError>
) => Effect.Effect<B, DE, DR>

/**
 * Which responses to match.
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/http/HttpMethod`
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Filter {
  /**
   * Match responses from URLs matching this pattern.
   *
   * @default any URL
   */
  readonly url?: Url.Pattern | string | undefined
  /**
   * Match responses to requests with this method.
   *
   * @default any method
   */
  readonly method?: HttpMethod.HttpMethod | undefined
  /**
   * Match responses with this status, or whose status satisfies the predicate.
   *
   * @default any status
   */
  readonly status?: StatusCode | number | ((status: StatusCode) => boolean) | undefined
}

/**
 * Reference to the largest response body a subscription or recording collects (10 MiB by default).
 *
 * **Details**
 *
 * A subscription with a `body`, a `Har.record` and a `Trace.record` with `network` each take their limit when they
 * start and declare it to the browser. For a subscription, a larger body fails with `BodyUnavailable`,
 * `why: "overLimit"`. For a recording, its entry is kept with the body omitted. The size compared is the body as
 * sent, content-coded, without its headers or transfer framing, where the browser counts
 * it (Firefox, and Chromium and WebKit unless the body is content-coded and sent chunked or over HTTP/2 or
 * HTTP/3), and the body as read otherwise, which is decoded: a 38-byte gzip body that decodes to 4096 bytes is
 * held to the limit as 38 on Firefox and, chunked, as 4096 on Chromium and WebKit. The body of a response a route
 * fulfilled is measured with its `Content-Encoding` decoded, except on Firefox, which holds one with a
 * `Content-Encoding` to the limit as it does a server's.
 * Effect's `HttpIncomingMessage.MaxBodySize` bounds what this program reads, and is a separate setting.
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/ByteSize`
 * @stability unstable
 * @category references
 * @since 0.1.0
 */
export const BodyLimit: Context.Reference<ByteSize.ByteSize> = Context.Reference<ByteSize.ByteSize>(
  "@usestrider/browser/NetworkResponse/BodyLimit",
  { defaultValue: () => ByteSize.mebibytes(10) }
)

/**
 * Sets the largest response body that subscriptions and recordings started inside an effect collect.
 *
 * **Example** (Collecting a large export)
 *
 * ```ts import.meta.vitest
 * import { NetworkResponse, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const exportReport = Effect.fn("exportReport")(function*(page: Page.Page) {
 *   const exported = yield* NetworkResponse.next(page, {
 *     url: "https://app.example.com/api/report",
 *     body: (message) => message.arrayBuffer
 *   }).pipe(NetworkResponse.withBodyLimit("50 MiB"))
 *   yield* page.getByRole("button", { name: "Export" }).click()
 *   const response = yield* exported
 *   return response.body.byteLength
 * })
 * ```
 *
 * @see {@link BodyLimit} for the reference it sets
 *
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
 * Subscribes to responses and returns the wait: an effect whose value is the first match, the same each time it
 * runs.
 *
 * **Details**
 *
 * `url` is required. Without `body`, only the status and headers are delivered. With `body: "stream"`, the response
 * is delivered when it arrives, with its body as a stream (`StreamedResponse`). With a decoder, body collection is set
 * up before this returns, which needs inspect access (a `ReadonlyPage` or a `UserContext`), and a response
 * matches once its body has loaded and been decoded, within the deadline in force when `next` is called.
 * Collection also ends when borrowed inspect access is released; an expired grant fails with `TargetGone`.
 *
 * On Firefox, a terminal response with status 301, 302, 303, 307, or 308 without a `Location` header fails body
 * collection immediately with `Unsupported`, capability `"network.responseBody.terminalRedirect"`: Firefox does not
 * answer the native body command for it. A body over `BodyLimit` fails with `BodyUnavailable`, `why: "overLimit"`,
 * instead. Other statuses remain readable, and Chromium and WebKit can collect these terminal responses' bodies. A
 * response a route fulfilled is read from the route's body, so it isn't refused, except where Firefox decodes that
 * body (see `CapturedResponse`).
 *
 * On Firefox and WebKit, a textual body read from the browser is the text the browser decoded, not always the bytes
 * the server sent; a response a route fulfilled gives the route's decoded body exactly, except where Firefox decodes
 * it (see `CapturedResponse`, `network.responseBody.textBytes`).
 *
 * On WebKit, response-body collection makes navigation and reload wait for the responded, committed main
 * document to finish loading and for document body reads already started on the page to settle. Unresponded or
 * uncommitted loads and unfinished iframe loads do not delay dispatch. This interruptible wait uses the existing
 * navigation deadline with no grace. An indefinitely streaming main document can consume that deadline and
 * cause `Deadline.Timeout`; close the scopes owning all response-body collection before navigating if preserving
 * the body is unnecessary. Navigation started by page scripts or input is outside this coordination.
 *
 * **Gotchas**
 *
 * On Firefox, a response served from its cache can have no body to read, such as a stylesheet a reload takes from the
 * memory cache: reading it fails with `BodyUnavailable`, `why: "notCollected"`. Chromium and WebKit return the body
 * of a response served from their cache.
 *
 * On Chromium, a request already under way when a page's first decoded `body` subscription or recording starts is
 * read whole. A stream of it that starts later gets the body in one chunk as it finishes loading, even once that
 * subscription has closed. Where the browser doesn't have all of it, reading it fails with `BodyUnavailable`,
 * `why: "notCollected"`.
 *
 * On Chromium, a popup's initial document, when a service worker serves it, has no body to read: reading it fails
 * with `BodyUnavailable`, `why: "evicted"`.
 *
 * Chromium earlier than 157 can report a complete response as aborted, though the page got all of it: a
 * `Cache-Control: no-store` one the page reads with `response.body.getReader()`, when the end of the body arrives
 * separately from its last bytes, or one with an empty body the page never reads. Reading its body fails with
 * `BodyUnavailable`, `why: "failed"`; with `body: "stream"`, that can come after every byte. Chromium 157 fixes it.
 *
 * On Chromium, leaving a page can end the stream of a body still arriving for a cross-site iframe or a dedicated
 * worker, as the browser may stop sending its bytes: it then fails with `BodyUnavailable`, `why: "evicted"`, even if
 * the page is restored and the request finishes.
 *
 * On stock WebKit, a 401 response waits for its body before it is delivered. On Firefox, a challenged 401 or 407
 * that Firefox declines without prompting (such as `fetch` with `credentials: "omit"`) is likewise delivered once
 * its body ends, the request fails, or its page closes.
 *
 * **Example** (Waiting for the cart's response)
 *
 * ```ts import.meta.vitest
 * import { NetworkResponse, Page } from "@usestrider/browser"
 * import { Effect, Schema } from "effect"
 * import { HttpIncomingMessage } from "effect/http"
 *
 * const Cart = Schema.Struct({
 *   items: Schema.Array(Schema.Struct({ id: Schema.String }))
 * })
 *
 * const addToCart = Effect.fn("addToCart")(function*(page: Page.Page) {
 *   const added = yield* NetworkResponse.next(
 *     page,
 *     {
 *       url: "https://shop.example.com/api/cart",
 *       method: "POST",
 *       body: HttpIncomingMessage.schemaBodyJson(Cart)
 *     },
 *     (response) => Effect.succeed(response.body.items.length > 0)
 *   )
 *   yield* page.getByRole("button", { name: "Add to cart" }).click()
 *   const response = yield* added
 *   return response.body.items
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
    filter: Filter & {
      readonly url: Url.Pattern | string
      readonly body: BodyDecoder<B, DE, DR>
    },
    where?: Subscription.Where<CapturedResponse<B>, PE, PR> | undefined
  ): Effect.Effect<
    Effect.Effect<
      CapturedResponse<B>,
      DE | PE | ResponseError | Target.TargetGone | Deadline.Timeout
    >,
    Subscription.SubscriptionError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope | DR | PR
  >
  <PE = never, PR = never>(
    target: Page.ReadonlyPage | UserContext.UserContext,
    filter: Filter & {
      readonly url: Url.Pattern | string
      readonly body: "stream"
    },
    where?: Subscription.Where<StreamedResponse, PE, PR> | undefined
  ): Effect.Effect<
    Effect.Effect<StreamedResponse, PE | ResponseError | Target.TargetGone | Deadline.Timeout>,
    Subscription.SubscriptionError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope | PR
  >
  <PE = never, PR = never>(
    target: Page.ObservedPage | UserContext.ObservedUserContext,
    filter: Filter & { readonly url: Url.Pattern | string },
    where?: Subscription.Where<NetworkResponse, PE, PR> | undefined
  ): Effect.Effect<
    Effect.Effect<NetworkResponse, PE | ResponseError | Target.TargetGone | Deadline.Timeout>,
    Subscription.SubscriptionError,
    Scope.Scope | PR
  >
} = CallTime.atCallTime("next", 3, () => NetworkResponseImpl.next) as typeof next

/**
 * Subscribes to responses and emits every match from now on, with bodies when `body` is given.
 *
 * **Details**
 *
 * With `body: "stream"`, each response is delivered when it arrives, with its body as a stream (`StreamedResponse`),
 * which no deadline bounds. With a decoder, each body has `Deadline.DefaultBudget`, as read when `stream` is called,
 * to finish loading. One that doesn't, such as an event stream's, fails the stream with `BodyUnavailable`,
 * `why: "streaming"`. Collection also ends when borrowed inspect access is released; an expired grant fails with
 * `TargetGone`. Firefox terminal responses with status 301, 302, 303, 307, or 308 without a `Location` header fail
 * body collection immediately with `Unsupported`, capability `"network.responseBody.terminalRedirect"`, because
 * Firefox does not answer the native body command for them. A body over `BodyLimit` fails with `BodyUnavailable`,
 * `why: "overLimit"`, instead. Other statuses remain readable. A response a route fulfilled is read from the route's
 * body, so it isn't refused, except where Firefox decodes that body (see `CapturedResponse`).
 *
 * On Firefox and WebKit, a textual body read from the browser is the text the browser decoded, not always the bytes
 * the server sent; a response a route fulfilled gives the route's decoded body exactly, except where Firefox decodes
 * it (see `CapturedResponse`, `network.responseBody.textBytes`).
 *
 * **Gotchas**
 *
 * On Firefox, a response served from its cache can have no body to read, such as a stylesheet a reload takes from the
 * memory cache: reading it fails with `BodyUnavailable`, `why: "notCollected"`. Chromium and WebKit return the body
 * of a response served from their cache.
 *
 * On Chromium, a request already under way when a page's first decoded `body` subscription or recording starts is
 * read whole. A stream of it that starts later gets the body in one chunk as it finishes loading, even once that
 * subscription has closed. Where the browser doesn't have all of it, reading it fails with `BodyUnavailable`,
 * `why: "notCollected"`.
 *
 * On Chromium, a popup's initial document, when a service worker serves it, has no body to read: reading it fails
 * with `BodyUnavailable`, `why: "evicted"`.
 *
 * Chromium earlier than 157 can report a complete response as aborted, though the page got all of it: a
 * `Cache-Control: no-store` one the page reads with `response.body.getReader()`, when the end of the body arrives
 * separately from its last bytes, or one with an empty body the page never reads. Reading its body fails with
 * `BodyUnavailable`, `why: "failed"`; with `body: "stream"`, that can come after every byte. Chromium 157 fixes it.
 *
 * On Chromium, leaving a page can end the stream of a body still arriving for a cross-site iframe or a dedicated
 * worker, as the browser may stop sending its bytes: it then fails with `BodyUnavailable`, `why: "evicted"`, even if
 * the page is restored and the request finishes.
 *
 * On stock WebKit, a 401 response waits for its body before it is delivered. On Firefox, a challenged 401 or 407
 * that Firefox declines without prompting (such as `fetch` with `credentials: "omit"`) is likewise delivered once
 * its body ends, the request fails, or its page closes.
 *
 * **Example** (Logging server errors)
 *
 * ```ts import.meta.vitest
 * import { NetworkResponse, Page } from "@usestrider/browser"
 * import { Console, Effect, Stream } from "effect"
 *
 * const logServerErrors = Effect.fn("logServerErrors")(
 *   function*(page: Page.ObservedPage) {
 *     const failures = yield* NetworkResponse.stream(page, {
 *       status: (status) => status >= 500
 *     })
 *     yield* failures.pipe(
 *       Stream.runForEach((response) => Console.log(response.status, response.url)),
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
  <B, DE, DR, PE = never, PR = never>(
    target: Page.ReadonlyPage | UserContext.UserContext,
    filter: Filter & { readonly body: BodyDecoder<B, DE, DR> },
    where?: Subscription.Where<CapturedResponse<B>, PE, PR> | undefined
  ): Effect.Effect<
    Stream.Stream<CapturedResponse<B>, DE | PE | ResponseError | Subscription.EventOverflow | Target.TargetGone>,
    Subscription.SubscriptionError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope | DR | PR
  >
  <PE = never, PR = never>(
    target: Page.ReadonlyPage | UserContext.UserContext,
    filter: Filter & { readonly body: "stream" },
    where?: Subscription.Where<StreamedResponse, PE, PR> | undefined
  ): Effect.Effect<
    Stream.Stream<StreamedResponse, PE | Subscription.EventOverflow | Target.TargetGone>,
    Subscription.SubscriptionError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope | PR
  >
  <PE = never, PR = never>(
    target: Page.ObservedPage | UserContext.ObservedUserContext,
    filter?: Filter | undefined,
    where?: Subscription.Where<NetworkResponse, PE, PR> | undefined
  ): Effect.Effect<
    Stream.Stream<NetworkResponse, PE | Subscription.EventOverflow | Target.TargetGone>,
    Subscription.SubscriptionError,
    Scope.Scope | PR
  >
} = CallTime.atCallTime("stream", 3, () => NetworkResponseImpl.stream) as typeof stream

/**
 * Reads the responses the target's event log kept (`UserContext.Options.eventLog`), without their bodies; never
 * waits.
 *
 * **Details**
 *
 * An operation returns only after the events the browser sent before answering it have been handled, so what
 * it caused is here once it returns, as far as the browser reported it by then and the log still keeps it.
 * On Chromium, when navigation waits for document readiness, subresource responses Chromium reported for
 * that document before the readiness event are published first, with received headers where available.
 * Waiting for `load` also includes the current documents in descendant frames.
 * The exception is a target whose state is still being read, as when it has just attached or its events
 * overflowed: its events reach the log once that read completes.
 *
 * **Example** (Listing the failed responses so far)
 *
 * ```ts import.meta.vitest
 * import { NetworkResponse, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const failedResponses = Effect.fn("failedResponses")(
 *   function*(page: Page.ObservedPage) {
 *     const history = yield* NetworkResponse.history(page, {
 *       status: (status) => status >= 400
 *     })
 *     return history.entries.map((response) => `${response.status} ${response.url}`)
 *   }
 * )
 * ```
 *
 * @stability unstable
 * @category getters
 * @since 0.1.0
 */
export const history = (
  target: Page.ObservedPage | UserContext.ObservedUserContext,
  filter?: Filter | undefined
): Effect.Effect<Subscription.History<NetworkResponse>, Subscription.SubscriptionError> =>
  NetworkResponseImpl.history(target, filter)

/**
 * Reason for a body that wasn't available to read.
 *
 * **Details**
 *
 * - `notCollected`: no subscription asked for it, or the browser kept none, as Firefox can for a response served
 *   from its cache, and Chromium for part of a request that started before the subscription.
 * - `evicted`: the browser discarded it or wouldn't hand it over, or too many requests were in flight for Strider to
 *   keep it, before it was read.
 * - `redirect`: redirect hops have no body.
 * - `streaming`: the response is a stream, such as server-sent events.
 * - `overLimit`: it exceeded the collection limit, `BodyLimit`.
 * - `failed`: the request failed after its response started, or the body couldn't be decoded by its
 *   `Content-Encoding`.
 * - `released`: a streamed body's subscription scope closed, or its borrowed access was released, before or while
 *   it was read.
 *
 * @see [Open output](https://usestrider.dev/docs/versioning#open-outputs): `why`
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class BodyUnavailable
  extends Schema.Error<BodyUnavailable>("@usestrider/browser/NetworkResponse/BodyUnavailable")({
    _tag: Schema.tag("BodyUnavailable"),
    why: Schema.Literals(["notCollected", "evicted", "redirect", "streaming", "overLimit", "failed", "released"]),
    hint: Schema.String
  })
{
  override get message(): string {
    return `Body unavailable: ${this.why} (${this.hint})`
  }
}

/**
 * Reason for a body that isn't what it was read as, such as `json` of a body that isn't JSON: the response is at
 * fault, not the browser.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class MalformedBody extends Schema.Error<MalformedBody>("@usestrider/browser/NetworkResponse/MalformedBody")({
  _tag: Schema.tag("MalformedBody"),
  expected: Schema.Literal("json"),
  hint: Schema.String
}) {
  override get message(): string {
    return `The body isn't ${this.expected}: ${this.hint}`
  }
}

/**
 * Schema for the reasons reading a response can fail.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const ResponseErrorReason = Schema.Union([
  BodyUnavailable,
  MalformedBody,
  Reason.Unsupported,
  Reason.BackendFailure
])

/**
 * The reasons reading a response can fail.
 *
 * @see [Open output](https://usestrider.dev/docs/versioning#open-outputs)
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type ResponseErrorReason = typeof ResponseErrorReason.Type

const ResponseErrorTypeId = "~@usestrider/browser/NetworkResponse/ResponseError"

/**
 * Error for a response body that couldn't be read.
 *
 * **Example** (Going on without a body that wasn't available)
 *
 * ```ts import.meta.vitest
 * import { NetworkResponse, Page } from "@usestrider/browser"
 * import { Effect, Option } from "effect"
 *
 * const exportText = Effect.fn("exportText")(function*(page: Page.Page) {
 *   const exported = yield* NetworkResponse.next(page, {
 *     url: "https://app.example.com/api/export",
 *     body: (message) => message.text
 *   })
 *   yield* page.getByRole("button", { name: "Export" }).click()
 *   return yield* exported.pipe(
 *     Effect.map((response) => Option.some(response.body)),
 *     Effect.catchReason("ResponseError", "BodyUnavailable", () => Effect.succeedNone)
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category errors
 * @since 0.1.0
 */
export class ResponseError extends Schema.TaggedError<ResponseError>(ResponseErrorTypeId)("ResponseError", {
  url: Url.Url,
  reason: ResponseErrorReason,
  diagnostics: Diagnostics.Diagnostics
}) {
  readonly [ResponseErrorTypeId] = ResponseErrorTypeId
  override get message(): string {
    return this.reason.message
  }
  override get cause(): unknown {
    return ReasonCause.of(this.reason)
  }
}

/**
 * Checks whether a value is a `ResponseError`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isResponseError = (u: unknown): u is ResponseError => Predicate.hasProperty(u, ResponseErrorTypeId)
