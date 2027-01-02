/**
 * Routes intercept a page's or context's requests, and a route's handler decides what happens to each one.
 *
 * A route works at one phase: before the request is sent (the default), when its response starts, or at an
 * authentication challenge. Its handler returns an Effect that produces a `Decision` valid at that phase. A
 * handler that fails, interrupts itself, runs out of time, or returns a decision the backend can't apply gets the
 * default, `continue`, and its failure is logged, except an interruption, which is not. A handler interrupted
 * because its route's scope closed falls
 * through to the routes below instead, with nothing logged. A fulfilled response is an `HttpServerResponse`, and a change to a request is a function
 * of `HttpClientRequest`. The page's routes are asked before its context's, the most recent first.
 * A route is in force for requests that start after its declaration returns. On Chromium, a request already underway
 * without response interception may miss a later response route. Existing response pauses select the current routes
 * by precedence. On Chromium, a route added while a dialog is open, on a page with no route yet, can miss the
 * request the page's script starts as that dialog returns, such as a `fetch` right after `alert`; requests that
 * start later are routed. On Chromium, a page restored from the back/forward cache can miss a route added while it
 * was cached in the requests it starts before it catches up, as in `pageshow`, unless it has had some route in force
 * ever since it was left.
 *
 * On Chromium, when an iframe from another site navigates to a `srcdoc`, `blob:`, or `about:blank` document of the
 * page's own site, the requests that document makes as it starts can miss the route; later ones are routed.
 *
 * **Gotchas**
 *
 * A `data:`, `blob:`, or `about:` URL can't be routed: the browser answers it without the network, so no route sees
 * it. Nor does a route see the request the browser makes on its own for a site's `/favicon.ico`, which goes to the
 * network untouched; a page's own request for that URL is routed.
 *
 * This module uses `effect/http`'s types, which Effect marks unstable, so it can change when they do.
 *
 * @stability unstable
 * @since 0.1.0
 */
import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import * as Headers from "effect/http/Headers"
import type * as HttpClient from "effect/http/HttpClient"
import type * as HttpClientError from "effect/http/HttpClientError"
import type * as HttpClientRequest from "effect/http/HttpClientRequest"
import type * as HttpClientResponse from "effect/http/HttpClientResponse"
import type * as HttpServerResponse from "effect/http/HttpServerResponse"
import type * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import type * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as CookieJar from "./CookieJar.ts"
import type * as Deadline from "./Deadline.ts"
import type * as Declaration from "./Declaration.ts"
import * as Diagnostics from "./Diagnostics.ts"
import type * as FilePath from "./FilePath.ts"
import type * as Har from "./Har.ts"
import * as HarReplay from "./internal/harReplay.ts"
import * as ReasonCause from "./internal/reasonCause.ts"
import * as RouteDecision from "./internal/routeDecision.ts"
import * as RouteFetch from "./internal/routeFetch.ts"
import type * as NetworkRequest from "./NetworkRequest.ts"
import type * as NetworkResponse from "./NetworkResponse.ts"
import * as Reason from "./Reason.ts"
import type * as Target from "./Target.ts"
import * as Url from "./Url.ts"
import type * as Watchable from "./Watchable.ts"

const DecisionTypeId = RouteDecision.TypeId

/**
 * Where a request is paused: before it's sent, when its response starts, or at an authentication challenge.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Phase = "request" | "response" | "auth"

/**
 * What happens to an intercepted request: the value produced by a handler's Effect, valid at the phases `P`.
 *
 * **Details**
 *
 * A decision valid at more phases is assignable where fewer are required: `Decision<Phase>` is assignable to
 * `Decision<"request">`, while `Decision<"auth">` is not. `Route.continue` produces a decision valid at every
 * phase; `Route.provideCredentials` returns an Effect producing a decision valid at `auth`. With an explicit
 * `phase` option, a route handler must produce a decision compatible with that phase.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Decision<in P extends Phase = Phase> {
  readonly [DecisionTypeId]: (phase: P) => void
}

/**
 * Checks whether a value is a `Decision`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isDecision = (u: unknown): u is Decision<never> => Predicate.hasProperty(u, DecisionTypeId)

/**
 * An authentication challenge as the server sent it, with its scheme lowercased (`"basic"`).
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Challenge {
  readonly origin: string
  readonly scheme: string
  readonly realm: string
}

/**
 * What every paused request offers.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Paused {
  /**
   * The request as it was when paused, with the changes the routes above made with `fallthroughWith`.
   */
  readonly request: NetworkRequest.NetworkRequest
  /**
   * The request's body as it was sent, or as the routes above changed it with `fallthroughWith`; `None` if it has
   * none.
   *
   * **Example** (Logging the orders a page places)
   *
   * ```ts import.meta.vitest
   * import { Page, Route } from "@usestrider/browser"
   * import { Console, Effect, Option } from "effect"
   *
   * const logOrders = Effect.fn("logOrders")(function*(page: Page.Page) {
   *   yield* page.route(
   *     "https://shop.example.com/api/orders",
   *     ({ requestBody }) =>
   *       requestBody.pipe(
   *         Effect.tap((body) =>
   *           Console.log(Option.map(body, (bytes) => new TextDecoder().decode(bytes)))
   *         ),
   *         Effect.andThen(Route.continue)
   *       )
   *   )
   * })
   * ```
   */
  readonly requestBody: Effect.Effect<Option.Option<Uint8Array>, RouteError | Target.TargetGone | Deadline.Timeout>
}

/**
 * A request paused before it is sent.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface RequestPhase extends Paused {
  readonly phase: "request"
}

/**
 * Settings for the separate host request made by {@link fetch}.
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/http/HttpClientRequest`
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface FetchOptions {
  /**
   * Changes the host request after it has the paused request's method, headers and effective body. Use
   * Effect's request combinators to change the URL, method, headers or body. A WebSocket's handshake, paused by its
   * `ws:` or `wss:` URL, is given with the `http:` or `https:` one.
   *
   * @default use the effective paused request
   */
  readonly change?: ((request: HttpClientRequest.HttpClientRequest) => HttpClientRequest.HttpClientRequest) | undefined
  /**
   * How many redirects to follow. Zero returns the first redirect response. A positive limit fails
   * with `RouteError` if the last allowed hop redirects again.
   *
   * @default 20
   */
  readonly maxRedirects?: number | undefined
  /**
   * Whether the supplied client's response body still uses the server's content coding. Use `"encoded"`
   * for clients that return compressed bytes, which the response keeps with their `Content-Encoding`, and which
   * `fulfill` gives the page decoded. For a decoded body with a content coding, the returned response drops the
   * original `Content-Encoding` and `Content-Length` headers, which would otherwise have it decoded again.
   *
   * @default "decoded", as with a platform Fetch client that decodes compressed responses
   */
  readonly responseBodyEncoding?: "decoded" | "encoded" | undefined
}

/**
 * Sends a separate HTTP request from the program while the browser request stays paused for your decision.
 *
 * **Details**
 *
 * The supplied Effect `HttpClient` shares cookies with the context on every hop. A `Cookie` header set by
 * `change` applies before the first redirect, and redirect destinations get cookies from the jar. Authorization
 * is removed on cross-origin redirects. Configured website credentials answer one Basic challenge within
 * their origin scope. Redirects resolve `Location` against the previous URL and preserve its resolved query.
 * Other challenges and HTTP error statuses are returned as responses.
 * A WebSocket's handshake, whose paused URL is `ws:` or `wss:`, is requested by its `http:` or `https:` one, which
 * `change` sees. The request opens no socket.
 *
 * **Gotchas**
 *
 * Supply a client that exposes each HTTP exchange, without rewriting the URL, following redirects, or filtering statuses.
 * This operation selects manual redirects for `FetchHttpClient`. Configure any transport retries on the
 * supplied client, and use a replayable request body if a redirect or a challenge can re-send it.
 * Set `responseBodyEncoding: "encoded"` when the client returns compressed bytes. A platform Fetch client
 * that decompresses the body uses the default `"decoded"`, so fulfillment sends the decoded bytes with matching headers.
 * `fulfill` reads the response's body whole before it answers the browser, so the browser receives nothing until
 * the body has ended.
 * The response body is available until the caller's scope or the handler ends, whichever comes first.
 * The program's request runs outside browser routes, cache, service workers and recordings. Contexts with
 * configured proxies, custom TLS or launch settings that change routing, name resolution or trust, or with
 * inherited settings Strider cannot verify, fail with `Unsupported` before sending. The launch check includes
 * arguments, preferences and the process environment. The route needs access to the context's cookie jar. On
 * stock WebKit, cookie sharing uses the cookies that the jar can read from open pages.
 *
 * **Example** (Answering with a response fetched by the program)
 *
 * ```ts import.meta.vitest
 * import { Page, Route } from "@usestrider/browser"
 * import { Effect } from "effect"
 * import { FetchHttpClient, HttpServerResponse } from "effect/http"
 *
 * const proxyApi = Effect.fn("proxyApi")(function*(page: Page.Page) {
 *   yield* page.route(
 *     "https://app.example.com/api/**",
 *     (paused) =>
 *       Route.fetch(paused).pipe(
 *         Effect.flatMap((response) =>
 *           Route.fulfill(HttpServerResponse.fromClientResponse(response))
 *         )
 *       )
 *   ).pipe(Effect.provide(FetchHttpClient.layer))
 * })
 * ```
 *
 * @see {@link fulfill} to answer the browser request with the fetched response
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/http/HttpClient`, `effect/http/HttpClientError`, `effect/http/HttpClientRequest`, `effect/http/HttpClientResponse`
 * @stability unstable
 * @category operations
 * @since 0.1.0
 */
export const fetch: (
  paused: RequestPhase,
  options?: FetchOptions
) => Effect.Effect<
  HttpClientResponse.HttpClientResponse,
  RouteError | CookieJar.CookieJarError | Target.TargetGone | Deadline.Timeout | HttpClientError.HttpClientError,
  HttpClient.HttpClient | Scope.Scope
> = RouteFetch.fetch

/**
 * A request paused when its response starts, before the page sees it.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface ResponsePhase extends Paused {
  readonly phase: "response"
  /**
   * The response's status and headers, which don't change.
   */
  readonly response: NetworkResponse.NetworkResponse
  /**
   * The response's body. It fails with `Unsupported` where the backend can't read a paused response
   * (`interception.responseBody`: CDP only).
   *
   * **Example** (Rewriting a response's body)
   *
   * ```ts import.meta.vitest
   * import { Page, Route } from "@usestrider/browser"
   * import { Effect } from "effect"
   * import { HttpServerResponse } from "effect/http"
   *
   * const showProPlan = Effect.fn("showProPlan")(function*(page: Page.Page) {
   *   yield* page.route(
   *     "https://app.example.com/api/plan",
   *     ({ responseBody }) =>
   *       Effect.flatMap(responseBody, (bytes) => {
   *         const text = new TextDecoder().decode(bytes).replace("Free", "Pro")
   *         return Route.fulfill(
   *           HttpServerResponse.text(text, { contentType: "application/json" })
   *         )
   *       }),
   *     { phase: "response" }
   *   )
   * })
   * ```
   */
  readonly responseBody: Effect.Effect<Uint8Array, RouteError | Target.TargetGone | Deadline.Timeout>
}

/**
 * A request paused at an authentication challenge.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface AuthPhase extends Paused {
  readonly phase: "auth"
  readonly challenge: Challenge
}

/**
 * A request paused at the phase `P`, waiting for its handler's decision.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Intercepted<P extends Phase = Phase> = {
  readonly request: RequestPhase
  readonly response: ResponsePhase
  readonly auth: AuthPhase
}[P]

/**
 * A route handler: decides what happens to each request paused at its phase.
 *
 * **Details**
 *
 * A failure `E` is logged, and the default decision, `continue`, applies. A handler valid at more phases
 * can be used where fewer phases are selected: it accepts all of their inputs and returns decisions valid
 * at every selected phase.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Handler<E, R, P extends Phase = "request"> = (
  intercepted: Intercepted<P>
) => Effect.Effect<Decision<P>, E, R>

/**
 * Settings for `route`.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Options<P extends Phase = "request"> {
  /**
   * Which phase the route sees. Response-only handlers require an explicit `"response"`, and authentication
   * handlers require an explicit `"auth"`. If this may be omitted, the handler must also handle `"request"`.
   *
   * @default "request"
   */
  readonly phase?: P | undefined
  /**
   * How many requests the route handles before it removes itself, so the routes registered before it handle the
   * rest. Every run of the handler counts, whatever it decides, falling through and failing included.
   *
   * **Details**
   *
   * Requests the route matches at the same time each take one of its uses before its handler runs, so the handler
   * runs no more than `times` times; once they are taken, the route falls through at once. It removes itself after
   * the last request it handled is decided, so a handler still running finishes, and `remove` then does nothing.
   *
   * **Gotchas**
   *
   * A value that isn't a positive integer fails `route` with `RouteError`, reason `InvalidInput`.
   *
   * **Example** (Failing the first request, then letting the rest through)
   *
   * ```ts import.meta.vitest
   * import { Page, Route } from "@usestrider/browser"
   * import { HttpServerResponse } from "effect/http"
   *
   * const failOnce = (page: Page.Page) =>
   *   page.route(
   *     "https://shop.example.com/api/cart",
   *     () => Route.fulfill(HttpServerResponse.empty({ status: 503 })),
   *     { times: 1 }
   *   )
   * ```
   *
   * @default unlimited: the route stays until it is removed or its scope closes
   */
  readonly times?: number | undefined
}

// A value, so its export needs a binding at run time
const _continue: Effect.Effect<Decision<Phase>> = Effect.succeed(RouteDecision.make({ _tag: "Continue" }))

export {
  /**
   * Lets the request continue, with the changes the routes above made with `fallthroughWith`; at the `auth` phase,
   * the page gets the challenge's response.
   *
   * **Details**
   *
   * At the `auth` phase, the browser never shows its own prompt.
   *
   * **Example** (Logging API calls without changing them)
   *
   * ```ts import.meta.vitest
   * import { Page, Route } from "@usestrider/browser"
   * import { Console, Effect } from "effect"
   *
   * const logApiCalls = Effect.fn("logApiCalls")(function*(page: Page.Page) {
   *   yield* page.route(
   *     "https://shop.example.com/api/**",
   *     ({ request }) =>
   *       Effect.andThen(Console.log(request.method, request.url), Route.continue)
   *   )
   * })
   * ```
   *
   * @stability unstable
   * @category constructors
   * @since 0.1.0
   */
  _continue as continue
}

/**
 * A change to a response paused at the `response` phase: what the page sees instead of what the server sent.
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/http/Headers`
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface ResponseChange {
  /**
   * The status, with its standard phrase.
   *
   * @default the server's
   */
  readonly status?: number | undefined
  /**
   * The headers, which replace all of the server's: to change one, start from the paused response's `headers`.
   *
   * @default the server's
   */
  readonly headers?: Headers.Input | undefined
}

/**
 * Lets the request continue, changed by `change`.
 *
 * **Details**
 *
 * What the change leaves alone is kept: adding a header keeps the request's body. At the `response` phase, the
 * change sets the status or headers, and the body, and the status or headers it doesn't set, stay as the server sent
 * them. The response's event, reported once the browser has taken the change, has the changed status and headers.
 * A browser following a redirect continued with a new `Location` goes to that `Location`, a response the change turns
 * into a 301, 302, 303, 307 or 308 with a `Location` is followed as a redirect, and a redirect the change turns into
 * a status that isn't a redirect, such as a 200, isn't followed. A redirect whose status the change sets to another
 * redirect status is followed as the new status calls for: a 307 or 308 keeps the request's method and body, and a
 * 303 turns any method but `HEAD` into a `GET`. On Chromium, a redirect with a new `Location` or a new status goes out
 * with no body, and so does a redirect turned into another status. A `Set-Cookie` the change adds or replaces is
 * stored by the browser.
 *
 * A change can't set or remove a request header the browser owns, the ones a page's script can't set either:
 * `Cookie`, `Origin`, `Host`, `Referer`, `Content-Length`, `Trailer`, `Connection`, `Accept-Encoding`, the other
 * forbidden request headers of the Fetch standard, any `Sec-` or `Proxy-` header, and a method override naming
 * `CONNECT`, `TRACE` or `TRACK`. The request keeps the browser's value, and the routes below see that value too. A
 * continued request's `Cookie` is the context's cookies as they are when it goes, so a cookie the route set through
 * `page.context.cookies` is sent (on Firefox, see Gotchas); to send other cookies, set them there.
 *
 * A request header the change sets or removes carries to each later hop of the request's redirects, applied to the
 * headers the browser sends that hop. The headers the change leaves alone follow the browser's redirect rules: a
 * POST that a 303 turns into a GET drops its body's headers, unless the change set one. A route that matches a later
 * hop sees the change and changes on top of it. While a request carries a change, its page pauses every request,
 * until the request finishes or fails or the page closes; on Firefox, also until Strider's bounded request history
 * lets it go. Chromium can go on with a `keepalive` fetch its page reports as failed, as when the document that sent
 * it is replaced, and the change stays with it: there the page pauses every request until Chromium is done with the
 * fetch and the page makes another request. On Chromium, where the request is one of the first an iframe's document
 * makes as the iframe moves from another site to the page's own, every page pauses every request until that request
 * is answered or ends.
 *
 * **Gotchas**
 *
 * A new URL with another scheme than the request's, such as `file:` for an `http:` request, isn't sent: the decision
 * fails, is logged, and the request continues unchanged, on every backend. A change the backend can't apply fails the
 * decision with `Unsupported`, and the default applies: Firefox sends a new URL only for a navigation that keeps its
 * scheme and host (`interception.continueUrl`), and WebKit can't change a response it paused
 * (`interception.responseHeaders`). WebKit pauses only a redirect's first hop, so a header change reaches only that hop
 * (`interception.redirects`). On Firefox, a 301, 302, 303, 307 or 308 with a `Location` that a `redirect: "manual"`
 * fetch doesn't follow looks like one it follows, so after a header change on such a request the page keeps pausing
 * every request until it closes or the request history lets the request go.
 *
 * On Chromium, a header change doesn't reach the redirects of a `keepalive` fetch still in flight as its page closes,
 * or as the iframe from another site that sent it is replaced or removed: they go out without it.
 *
 * On Firefox, a request whose headers the change alters sends the cookies it had when it paused: a cookie set through
 * `page.context.cookies` while the route ran isn't sent with it.
 *
 * On Chromium, a response whose `Set-Cookie` the change adds or replaces is delivered whole: it reaches the page only
 * once its whole body has arrived, since the browser stores the cookie only with the whole response. The route's
 * budget covers that wait. A response whose body outruns the budget is logged as a route that took too long, its
 * cookie isn't stored, and the page still waits for the server to finish the body, so an open-ended stream, such as
 * server-sent events, never reaches the page. A redirect, a response to a `HEAD` request, and a status without a body
 * (1xx, 204, 205, 304) don't wait. Other response changes reach the page as the body arrives.
 *
 * **Example** (Adding a header to API calls)
 *
 * ```ts import.meta.vitest
 * import { Page, Route } from "@usestrider/browser"
 * import { Effect } from "effect"
 * import { HttpClientRequest } from "effect/http"
 *
 * const tagApiCalls = Effect.fn("tagApiCalls")(function*(page: Page.Page) {
 *   yield* page.route(
 *     "https://shop.example.com/api/**",
 *     () => Route.continueWith(HttpClientRequest.setHeader("x-test", "1"))
 *   )
 * })
 * ```
 *
 * **Example** (Letting a response be cached)
 *
 * ```ts import.meta.vitest
 * import { Page, Route } from "@usestrider/browser"
 * import { Effect } from "effect"
 * import { Headers } from "effect/http"
 *
 * const cacheable = Effect.fn("cacheable")(function*(page: Page.Page) {
 *   yield* page.route(
 *     "https://shop.example.com/static/**",
 *     ({ response }) =>
 *       Route.continueWith({
 *         headers: Headers.set(response.headers, "cache-control", "max-age=60")
 *       }),
 *     { phase: "response" }
 *   )
 * })
 * ```
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/http/HttpClientRequest`
 * @stability unstable
 * @category constructors
 * @since 0.1.0
 */
export const continueWith: {
  (
    change: (request: HttpClientRequest.HttpClientRequest) => HttpClientRequest.HttpClientRequest
  ): Effect.Effect<Decision<"request">>
  (change: ResponseChange): Effect.Effect<Decision<"response">>
} = ((
  change: ((request: HttpClientRequest.HttpClientRequest) => HttpClientRequest.HttpClientRequest) | ResponseChange
) =>
  typeof change === "function"
    ? Effect.succeed(RouteDecision.make({ _tag: "ContinueWith", change }))
    : Effect.succeed(RouteDecision.make({
      _tag: "ContinueResponse",
      status: change.status,
      headers: change.headers === undefined ? undefined : Headers.fromInput(change.headers)
    }))) as never

/**
 * Answers the request with a response, without contacting the server; at the `response` phase, replaces the
 * server's.
 *
 * **Details**
 *
 * The response is read whole, with its cookies as `Set-Cookie` headers. When it has no `Content-Length` and its
 * body isn't empty, it is sent with one of the body's byte length. A `Content-Length` the response gives, `0`
 * included, is kept, and an empty body gets none added; Effect's own rules still apply, so a 204 or 205
 * response has no body and no `Content-Length`. The response to a `HEAD` request keeps the `Content-Length` of
 * its body, given or measured, and is sent without the body. A fulfilled cross-origin response needs CORS
 * headers, as the server's would.
 *
 * A `Content-Encoding` header says the body is encoded: the page receives the decoded content, with the headers as
 * given, on every backend. Chromium and stock WebKit deliver a fulfilled body as it is, so on those Strider decodes
 * `gzip`, `x-gzip`, `deflate`, `br`, and `zstd` (where the program's Node.js has it) before answering, several in
 * the reverse of the order they are listed; a body whose codings include any other goes to the page as given. A
 * body that doesn't decode fails the page's request, as it does on Firefox, except at the `response` phase on stock
 * WebKit, which can't fail a request there, so the page receives the body as given. A response without a body,
 * an empty one or one whose status has none (1xx, 204, 304), has nothing to decode and goes as given.
 *
 * The page reads the response's status text as given. Without one, it reads the status's standard reason phrase
 * (`Unprocessable Content` for 422), or `Unknown` for a status with none, such as 430. Any status from 100 to
 * 599 can be fulfilled, an informational one such as 100 included.
 *
 * **Gotchas**
 *
 * Firefox can't fulfill at the `response` phase (`interception.responseFulfill`).
 *
 * Stock WebKit takes a fulfilled response's type from `Content-Type` without its parameters, so a `charset` there is
 * ignored and the body decodes in the page's default encoding unless it declares its own, as with `<meta charset>`
 * (`interception.fulfillCharset`). A response with no `Content-Type` is `text/plain` there, so an HTML body shows as
 * text, where Chromium and Firefox read the type from the body.
 *
 * Stock WebKit doesn't follow a redirect a route fulfills (`interception.redirects`), so it never requests the
 * `Location` target. A document navigation can fail with `Frame load interrupted`, and a redirected script's
 * target doesn't load.
 *
 * Stock WebKit exposes the fulfilled response's `Set-Cookie` headers in response events and skips the cookie
 * store (`interception.fulfillSetCookie`). To set a cookie explicitly, call `page.context.cookies.set` in
 * the route handler before returning `Route.fulfill`.
 *
 * **Example** (Stubbing an API response)
 *
 * ```ts import.meta.vitest
 * import { Page, Route } from "@usestrider/browser"
 * import { Effect } from "effect"
 * import { HttpServerResponse } from "effect/http"
 *
 * const stubUser = Effect.fn("stubUser")(function*(page: Page.Page) {
 *   yield* page.route(
 *     "https://shop.example.com/api/user",
 *     () => Route.fulfill(HttpServerResponse.jsonUnsafe({ name: "Ada" }))
 *   )
 * })
 * ```
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/http/HttpServerResponse`
 * @stability unstable
 * @category constructors
 * @since 0.1.0
 */
export const fulfill = (
  response: HttpServerResponse.HttpServerResponse
): Effect.Effect<Decision<"request" | "response">> => Effect.succeed(RouteDecision.make({ _tag: "Fulfill", response }))

/**
 * A network error code to fail a request with.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type AbortReason =
  | "failed"
  | "aborted"
  | "timedOut"
  | "accessDenied"
  | "connectionClosed"
  | "connectionReset"
  | "connectionRefused"
  | "connectionAborted"
  | "connectionFailed"
  | "nameNotResolved"
  | "internetDisconnected"
  | "addressUnreachable"
  | "blockedByClient"
  | "blockedByResponse"

/**
 * Fails the request with a network error; `"failed"` unless a reason is given.
 *
 * **Gotchas**
 *
 * A reason other than `"failed"` is CDP's alone (`interception.abortReason`): Firefox and WebKit report the same
 * failure for every reason, so on them the decision fails with `Unsupported`, and the default applies.
 *
 * **Example** (Blocking images)
 *
 * ```ts import.meta.vitest
 * import { Page, Route } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const blockImages = Effect.fn("blockImages")(function*(page: Page.Page) {
 *   yield* page.route(
 *     "https://shop.example.com/images/**",
 *     () => Route.abort()
 *   )
 *   yield* page.goto("https://shop.example.com")
 * })
 * ```
 *
 * @stability unstable
 * @category constructors
 * @since 0.1.0
 */
export const abort = (reason?: AbortReason | undefined): Effect.Effect<Decision<"request" | "response">> =>
  Effect.succeed(RouteDecision.make({ _tag: "Abort", reason: reason ?? "failed" }))

/**
 * Passes the request to the next matching route, or lets the default decide when there is none.
 *
 * **Example** (Stubbing only the cart's POST requests)
 *
 * ```ts import.meta.vitest
 * import { Page, Route } from "@usestrider/browser"
 * import { Effect } from "effect"
 * import { HttpServerResponse } from "effect/http"
 *
 * const stubAddToCart = Effect.fn("stubAddToCart")(function*(page: Page.Page) {
 *   yield* page.route(
 *     "https://shop.example.com/api/cart",
 *     ({ request }) =>
 *       request.method === "POST"
 *         ? Route.fulfill(HttpServerResponse.empty())
 *         : Route.fallthrough
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category constructors
 * @since 0.1.0
 */
export const fallthrough: Effect.Effect<Decision<Phase>> = Effect.succeed(RouteDecision.make({ _tag: "Fallthrough" }))

/**
 * Passes the request, changed by `change`, to the next matching route, or lets the default decide when there is
 * none.
 *
 * **Details**
 *
 * - The routes below see the changed URL, method, headers and body, and are matched against the changed URL, so a
 *   new URL can reach a route registered for it. Each route's changes apply on top of the ones before.
 * - `Route.continue`, and the default when no route is left or a route fails, send the request with every change
 *   made. `continueWith` applies its own change on top. Only what differs from the request the browser paused is
 *   sent. `fulfill` and `abort` leave the changes unsent.
 * - To remove a header, use `HttpClientRequest.removeHeader`. A header the browser owns, such as `Cookie` or
 *   `Origin`, keeps the browser's value, as with `continueWith`.
 *
 * **Gotchas**
 *
 * A new URL with another scheme than the request's, such as `file:` for an `http:` request, reaches the routes below,
 * and one of them can fulfill or abort it, but it is never continued to: `Route.continue` and the default send the
 * request on unchanged, on every backend. A change the backend can't send makes the request continue unchanged too:
 * Firefox sends a new URL only for a navigation that keeps its scheme and host (`interception.continueUrl`).
 *
 * **Example** (Tagging requests for the routes below)
 *
 * ```ts import.meta.vitest
 * import { Page, Route } from "@usestrider/browser"
 * import { Effect } from "effect"
 * import { HttpClientRequest, HttpServerResponse } from "effect/http"
 *
 * const tagThenStub = Effect.fn("tagThenStub")(function*(page: Page.Page) {
 *   yield* page.route(
 *     "https://shop.example.com/api/**",
 *     ({ request }) =>
 *       request.headers["x-test"] === "1"
 *         ? Route.fulfill(HttpServerResponse.text("stubbed"))
 *         : Route.continue
 *   )
 *   yield* page.route(
 *     "https://shop.example.com/api/**",
 *     () =>
 *       Route.fallthroughWith((request) =>
 *         request.pipe(
 *           HttpClientRequest.setHeader("x-test", "1"),
 *           HttpClientRequest.removeHeader("x-debug")
 *         )
 *       )
 *   )
 * })
 * ```
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/http/HttpClientRequest`
 * @stability unstable
 * @category constructors
 * @since 0.1.0
 */
export const fallthroughWith = (
  change: (request: HttpClientRequest.HttpClientRequest) => HttpClientRequest.HttpClientRequest
): Effect.Effect<Decision<"request">> => Effect.succeed(RouteDecision.make({ _tag: "FallthroughWith", change }))

/**
 * Settings for `fromHar`.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface FromHarOptions {
  /**
   * What happens to a request that no entry matches: it fails with a network error, or passes to the next
   * matching route.
   *
   * @default "abort"
   */
  readonly notFound?: "abort" | "fallthrough" | undefined
}

/**
 * Reads a recorded HAR and gives a route handler that answers requests from it.
 *
 * **Details**
 *
 * - `path` names a HAR, or a zip such as `Har.record` writes with `content: "attach"`, told apart by its contents,
 *   not its extension. A zip's HAR is its one entry whose name ends in `.har`, in any case, such as `har.har` or
 *   `Recording.HAR`; a zip with no such entry, or more than one, fails with `InvalidInput`, naming what it holds.
 * - A plain HAR's bodies in files, which its entries name by `_file`, are read relative to its directory as the
 *   handler is made. One outside that directory, by its name or a symbolic link, fails with `InvalidInput`, and
 *   one that can't be read with `ReadFailed`, naming the file. They are checked as they are then, not guarded
 *   against a change to the directory while they are read.
 * - An entry matches a request by method and URL, and by body where both have one. Bodies match byte for byte,
 *   except that two `multipart/form-data` bodies are compared with each one's own boundary delimiters removed,
 *   as a browser picks a new boundary each time it submits a form. Every byte of their fields and files still
 *   matches exactly. The recorded boundary is read from the entry's
 *   `Content-Type` request header, or else its body's MIME type. Among the entries that match, the one whose
 *   recorded request headers the request sent most of wins, names compared in any case and values exactly, and
 *   of those the latest.
 * - Its response is fulfilled as recorded, a redirect as a redirect. The body is replayed decoded, so the headers
 *   that describe its encoding or length are dropped, as is a `Set-Cookie` whose value the export redacted.
 * - An entry that failed without a response fails the request.
 * - An entry answered 101, a WebSocket's handshake, answers no request, as a route can't switch protocols.
 * - A request no entry matches is aborted, or falls through with `notFound: "fallthrough"`.
 * - The route's pattern decides which requests the HAR answers.
 *
 * **Gotchas**
 *
 * Bodies are matched only where the HAR has them: an export writes requests' bodies when it includes
 * `"requestBodies"`. A response recorded with `content: "omit"` is replayed with an empty body.
 *
 * Replay fulfills redirects as recorded. Stock WebKit doesn't follow those redirects (`interception.redirects`),
 * so it never requests the `Location` target. A document navigation can fail with `Frame load interrupted`, and a
 * redirected script's target doesn't load from the HAR.
 *
 * Stock WebKit skips the cookie store for replayed `Set-Cookie` headers (`interception.fulfillSetCookie`).
 * Use `page.context.cookies.set` to seed any cookies the replay needs before starting requests that depend on them.
 *
 * **Example** (Answering a page's API calls from a recording)
 *
 * ```ts import.meta.vitest
 * import { Page, Route } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const offline = Effect.fn("offline")(function*(page: Page.Page) {
 *   yield* page.route("https://shop.example.com/api/**", yield* Route.fromHar("api.har"))
 *   yield* page.goto("https://shop.example.com/cart")
 * })
 * ```
 *
 * @stability unstable
 * @category constructors
 * @since 0.1.0
 */
export const fromHar: (
  path: FilePath.Local | string,
  options?: FromHarOptions | undefined
) => Effect.Effect<Handler<never, never, "request">, Har.HarError, FileSystem.FileSystem> = HarReplay.fromHar

/**
 * Answers an authentication challenge.
 *
 * **Gotchas**
 *
 * - An `auth` route fails with `Unsupported` on WebKit, which answers challenges only from credentials set in
 *   advance (`interception.auth`).
 * - The credentials are submitted once across a request and its redirect chain. A later challenge on that chain,
 *   as when the server rejects them, still runs the matching `auth` routes, which count it in `hits` and `times`,
 *   but credentials they answer with aren't sent: the page gets the server's response, such as its `401` page. This
 *   holds after the route that answered first has run out of uses or been removed.
 * - Without an `auth` route, a challenge in a context Strider created gets the server's response, such as its `401`
 *   page, on Firefox. On Chromium a navigation fails with `net::ERR_INVALID_AUTH_CREDENTIALS` instead, unless the
 *   context was created with `cancelChallenges: true`; then a document's challenge gets the server's response,
 *   while a `fetch`'s or an image's waits on the browser's prompt until it times out (`network.challenges`).
 *
 * **Example** (Signing in to a page behind HTTP authentication)
 *
 * ```ts import.meta.vitest
 * import { Page, Route } from "@usestrider/browser"
 * import { Effect, Redacted } from "effect"
 *
 * const openAdmin = Effect.fn("openAdmin")(function*(page: Page.Page) {
 *   yield* page.route(
 *     "https://app.example.com/**",
 *     () =>
 *       Route.provideCredentials({
 *         username: "ada",
 *         password: Redacted.make("hunter2")
 *       }),
 *     { phase: "auth" }
 *   )
 *   yield* page.goto("https://app.example.com/admin")
 * })
 * ```
 *
 * @stability unstable
 * @category constructors
 * @since 0.1.0
 */
export const provideCredentials = (credentials: {
  readonly username: string
  readonly password: Redacted.Redacted<string>
}): Effect.Effect<Decision<"auth">> =>
  Effect.succeed(RouteDecision.make({ _tag: "ProvideCredentials", ...credentials }))

/**
 * The handle `route` returns.
 *
 * **Details**
 *
 * `remove` stops the route matching new requests at once. A handler already running for a request finishes within
 * its budget, and what it returns applies, so a `fallthrough` reaches the routes below; the route's interception
 * ends once those requests are decided. Closing the scope the route was registered in instead interrupts a handler
 * still running, and its request falls through to the routes below.
 *
 * **Example** (Removing a route without cutting off its handler)
 *
 * ```ts import.meta.vitest
 * import { Page, Route } from "@usestrider/browser"
 * import { Effect } from "effect"
 * import { HttpServerResponse } from "effect/http"
 *
 * const slowThenLive = Effect.fn("slowThenLive")(function*(page: Page.Page) {
 *   // Asked last: answers whatever the slow route passes on
 *   yield* page.route(
 *     "https://shop.example.com/api/**",
 *     () => Route.fulfill(HttpServerResponse.jsonUnsafe({ stock: 3 }))
 *   )
 *   const slow = yield* page.route(
 *     "https://shop.example.com/api/**",
 *     () => Effect.sleep("2 seconds").pipe(Effect.andThen(Route.fallthrough))
 *   )
 *   yield* page.goto("https://shop.example.com")
 *   // Requests still waiting on the slow handler finish it, then reach the route below
 *   yield* slow.remove
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Registration extends Declaration.Registration {
  /**
   * How many requests this route was asked about.
   *
   * **Example** (Waiting until a stub has answered)
   *
   * ```ts import.meta.vitest
   * import { Page, Route } from "@usestrider/browser"
   * import { Effect } from "effect"
   * import { HttpServerResponse } from "effect/http"
   *
   * const stubProducts = Effect.fn("stubProducts")(function*(page: Page.Page) {
   *   const stub = yield* page.route(
   *     "https://shop.example.com/api/products",
   *     () => Route.fulfill(HttpServerResponse.jsonUnsafe([]))
   *   )
   *   yield* page.goto("https://shop.example.com")
   *   yield* stub.hits.waitFor((hits) => hits > 0)
   * })
   * ```
   */
  readonly hits: Watchable.Watchable<number>
}

/**
 * Schema for the reasons a route can fail.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const RouteErrorReason = Schema.Union([
  Reason.InvalidInput,
  Reason.NotPermitted,
  Reason.Unsupported,
  Reason.BackendFailure
])

/**
 * The reasons a route can fail.
 *
 * @see [Open output](https://usestrider.dev/docs/versioning#open-outputs)
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type RouteErrorReason = typeof RouteErrorReason.Type

const RouteErrorTypeId = "~@usestrider/browser/Route/RouteError"

/**
 * Error from registering a route, reading an intercepted body, or preparing or redirecting a host fetch.
 *
 * **Details**
 *
 * `pattern`, pattern-validation `InvalidInput` hints, and the `browser.route.pattern` span and trace attribute follow
 * `Diagnostics.CurrentPreset`—read at registration time for registration failures and spans, at body-read time when
 * `requestBody`, `responseBody` or `fetch` fails, and at `exportTrace` time for exported traces. Under `"strict"`, credentials,
 * query values, fragments, `data:` payloads, unparseable strings, non-hierarchical `URLPattern` objects, and `RegExp`
 * patterns are redacted or withheld.
 *
 * @stability unstable
 * @category errors
 * @since 0.1.0
 */
export class RouteError extends Schema.TaggedError<RouteError>(RouteErrorTypeId)("RouteError", {
  pattern: Url.Pattern,
  reason: RouteErrorReason,
  diagnostics: Diagnostics.Diagnostics
}) {
  readonly [RouteErrorTypeId] = RouteErrorTypeId
  override get message(): string {
    return `${this.pattern}: ${this.reason.message}`
  }
  override get cause(): unknown {
    return ReasonCause.of(this.reason)
  }
}

/**
 * Checks whether a value is a `RouteError`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isRouteError = (u: unknown): u is RouteError => Predicate.hasProperty(u, RouteErrorTypeId)
