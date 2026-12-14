/**
 * Connecting to a browser this program didn't start. An endpoint is resolved to the
 * browser's WebSocket and the adapter connects as attached: it adopts what is open, and leaves it open.
 *
 * - **Chromium** takes its WebSocket URL, or its HTTP endpoint, whose `/json/version` names the WebSocket.
 * - **Firefox** takes its remote agent's WebSocket; `/session` is added when the URL has no path.
 * - **Any WebDriver BiDi endpoint** is taken as given.
 * - **Stock WebKit** takes its inspector server's HTTP endpoint, whose list names a WebSocket per page.
 *
 * The headers go with the WebSocket handshake, and with Chromium's and WebKit's HTTP requests.
 *
 * An endpoint's userinfo and query can carry the credential that lets a program in, so errors show it, and any URL in
 * the message of the error beneath them, as the diagnostics preset shows a URL. They name the variable an endpoint came
 * from instead, when there is one (`endpointSource.ts`).
 */
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpUrl from "effect/http/Url"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Socket from "effect/socket/Socket"
import * as Browser from "../Browser.ts"
import * as Diagnostics from "../Diagnostics.ts"
import * as Transport from "../protocol/Transport.ts"
import * as Reason from "../Reason.ts"
import * as EndpointSource from "./endpointSource.ts"
import * as EndpointUrl from "./endpointUrl.ts"
import * as Launch from "./launch.ts"
import * as Redaction from "./redaction.ts"
import * as Spans from "./spans.ts"
import * as WebKitStockTransport from "./webkitStockTransport.ts"

const invalid = (expected: string, hint: string) =>
  Launch.fail(new Reason.InvalidInput({ input: "endpoint", expected, hint }), "check the endpoint")

/** The connection failed, with the URLs its hint names as the preset shows them. */
const refused = (hint: string) =>
  Effect.flatMap(
    Diagnostics.CurrentPreset,
    (preset) =>
      Launch.fail(new Browser.ConnectionFailed({ stage: "refused", hint: Redaction.text(hint, preset) }), "connect")
  )

/**
 * The endpoint, parsed, with its scheme one of `schemes`. Under `"strict"` an error repeats nothing of one that
 * doesn't parse, and names a scheme only when `//` follows it: what's before the colon in `user:password@host` isn't
 * one.
 */
const parse = Effect.fnUntraced(function*(endpoint: string, schemes: ReadonlyArray<string>, expected: string) {
  const preset = yield* Diagnostics.CurrentPreset
  const variable = yield* EndpointSource.Variable
  const parsed = HttpUrl.fromString(endpoint)
  if (Result.isFailure(parsed)) {
    const shown = variable !== undefined
      ? EndpointSource.named(variable)
      : preset === "local"
      ? JSON.stringify(endpoint)
      : "the endpoint"
    return yield* invalid(expected, `${shown} doesn't parse`)
  }
  const url = parsed.success
  if (schemes.includes(url.protocol)) return url
  const scheme = variable !== undefined
    ? `the scheme of ${EndpointSource.named(variable)}`
    : preset === "local" || Redaction.hasAuthority(url)
    ? url.protocol
    : "the scheme"
  return yield* invalid(expected, `${scheme} isn't one of ${schemes.join(", ")}`)
})

const plainHeaders = (headers: Browser.ConnectOptions["headers"]) =>
  Object.fromEntries(
    Object.entries(headers ?? {}).map((
      [name, value]
    ) => [name, Redacted.isRedacted(value) ? Redacted.value(value) : value])
  )

const Version = Schema.Struct({ webSocketDebuggerUrl: Schema.String })

/**
 * Chromium's browser WebSocket: the URL given, or the one its HTTP endpoint's `/json/version` names, asked
 * through the `HttpClient` in context.
 */
export const chromiumWebSocket = (
  endpoint: string,
  options: Browser.ConnectOptions | undefined
): Effect.Effect<string, Browser.BrowserError, HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const url = yield* parse(
      endpoint,
      ["ws:", "wss:", "http:", "https:"],
      "a Chromium browser's WebSocket URL (ws://…/devtools/browser/…) or its HTTP endpoint (http://host:port)"
    )
    if (url.protocol === "ws:" || url.protocol === "wss:") return url.href
    const version = EndpointUrl.under(url, "json/version")
    const preset = yield* Diagnostics.CurrentPreset
    const variable = yield* EndpointSource.Variable
    const answer = yield* Effect.flatMap(
      HttpClient.HttpClient,
      (client) =>
        client.pipe(HttpClient.filterStatusOk).execute(
          HttpClientRequest.get(version.href).pipe(HttpClientRequest.setHeaders(plainHeaders(options?.headers)))
        )
    ).pipe(
      Effect.flatMap((response) => response.json),
      EndpointUrl.requesting(preset),
      Effect.flatMap(Schema.decodeUnknownEffect(Version)),
      Effect.catch((error) =>
        refused(
          variable === undefined
            ? `${version.href} named no browser WebSocket: ${error.message}`
            : `${EndpointSource.named(variable)} named no browser WebSocket${EndpointSource.detail(error)}`
        )
      )
    )
    return answer.webSocketDebuggerUrl
  }).pipe(Spans.operation("Chromium.resolveEndpoint", { attributes: { "browser.endpoint": endpoint } }))

/** Firefox's session endpoint: its remote agent's WebSocket, with `/session` when the URL has no path. */
export const firefoxWebSocket = (endpoint: string) =>
  Effect.map(
    parse(endpoint, ["ws:", "wss:"], "Firefox's remote agent WebSocket, such as ws://127.0.0.1:9222"),
    (url) => url.pathname === "/" || url.pathname === "" ? EndpointUrl.under(url, "session").href : url.href
  )

/** A BiDi endpoint, as given. */
export const bidiWebSocket = (endpoint: string) =>
  Effect.map(parse(endpoint, ["ws:", "wss:"], "a WebDriver BiDi WebSocket URL"), (url) => url.href)

/** The WebSocket to a browser's endpoint, with the connect options' headers. */
export const webSocket = (
  url: string,
  options: Browser.ConnectOptions | undefined
): Effect.Effect<Transport.Transport, Browser.BrowserError, Scope.Scope | Socket.WebSocketConstructor> =>
  Effect.gen(function*() {
    const variable = yield* EndpointSource.Variable
    return yield* Transport.webSocket(url, options?.headers === undefined ? {} : { headers: options.headers }).pipe(
      Effect.catch((error) =>
        refused(`${variable === undefined ? url : EndpointSource.named(variable)}: ${error.message}`)
      )
    )
  }).pipe(
    Spans.operation("Browser.connect", { attributes: { "browser.endpoint": url } })
  )

/**
 * Stock WebKit's inspector server at its HTTP endpoint, as one transport: its pages, read from its list through the
 * `HttpClient` in context.
 */
export const webkitInspector = (
  endpoint: string,
  options: Browser.ConnectOptions | undefined
): Effect.Effect<
  Transport.Transport,
  Browser.BrowserError,
  Scope.Scope | Socket.WebSocketConstructor | HttpClient.HttpClient
> =>
  Effect.gen(function*() {
    const url = yield* parse(
      endpoint,
      ["http:", "https:"],
      "a WebKit inspector server's HTTP endpoint (http://host:port), as WEBKIT_INSPECTOR_HTTP_SERVER names it"
    )
    return yield* WebKitStockTransport.connect(url, { headers: plainHeaders(options?.headers), poll: "250 millis" })
      .pipe(
        Effect.catch((error) => refused(error.message))
      )
  }).pipe(Spans.operation("Browser.connect", { attributes: { "browser.endpoint": endpoint } }))
