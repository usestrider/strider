/**
 * The public `Url`, minted from what a browser or the model holds as a plain string.
 *
 * `Url.Url` checks what it holds, so a string becomes one here and nowhere by a cast.
 */
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Diagnostics from "../Diagnostics.ts"
import * as Url from "../Url.ts"
import * as Redaction from "./redaction.ts"
import * as Spans from "./spans.ts"

/**
 * A URL a browser reported, as a `Url.Url`.
 *
 * A browser names a document it hasn't navigated by `about:blank` or, before its first commit, by an empty string,
 * which some Chromium builds write as `":"` for a popup's first frame (#207). The model treats them as one
 * placeholder, and so does this: `""` and `":"` are `about:blank`. Other strings that are not absolute URLs also
 * become `about:blank`, with a warning and a `browser.url.malformed` event on its own short-lived span unless tracing is suppressed.
 * Both diagnostics carry `browser.url.reported`: `REDACTED` under the default strict preset, or the exact string
 * under local. The span naming and suppression settings see `browser.url.malformed` as a browser target.
 */
export const reported = (url: string): Url.Url => {
  if (url === "" || url === ":") return blank
  const parsed = reportedOption(url)
  if (Option.isSome(parsed)) return parsed.value
  // Event folds are synchronous inside the ingestion fiber. Keep its logger, annotations and parent span;
  // a fresh default runtime would silently send these diagnostics somewhere else.
  const diagnostic = Effect.gen(function*() {
    const attributes = { "browser.url.reported": Redaction.url(url, yield* Diagnostics.CurrentPreset) }
    yield* Effect.logWarning("Malformed browser-reported URL; using about:blank").pipe(Effect.annotateLogs(attributes))
    yield* Spans.event("browser.url.malformed", attributes)
  })
  const fiber = Fiber.getCurrent()
  if (fiber === undefined) Effect.runSync(diagnostic)
  else Effect.runSyncWith(fiber.context)(diagnostic)
  return blank
}

const blank = Url.Url.make("about:blank")

/**
 * The URL a request was sent to: a request URL a browser reported, without its fragment, which is never sent.
 * Chromium reports a request's URL so and its fragment apart; Firefox and stock WebKit report a navigation's request
 * with the fragment of the URL navigated to. Routes match this URL, and requests and responses report it, so both
 * see the same one on every backend. Frames and navigations keep their fragments.
 */
export const sent = (url: string): string => {
  const fragment = url.indexOf("#")
  return fragment === -1 ? url : url.slice(0, fragment)
}

/**
 * A `ws:` or `wss:` URL, or pattern, with the scheme its handshake request is sent by; any other as it is. Firefox
 * reports and matches a WebSocket's handshake by it.
 */
export const httpScheme = (url: string): string => url.replace(/^ws(s?):/i, "http$1:")

/** A request or response URL a browser reported, without its fragment (`sent`), as a `Url.Url`. */
export const reportedSent = (url: string): Url.Url => reported(sent(url))

/**
 * A URL a browser reported where a URL is optional, such as a stack frame's script: `None` for one that isn't a URL,
 * as the name of a script run from a string is not.
 */
export const reportedOption = (url: string): Option.Option<Url.Url> => Schema.decodeUnknownOption(Url.Url)(url)

/**
 * Whether the browser answers a URL itself, from the URL or from memory, so that loading it is no network request:
 * `data:`, `blob:`, and `about:` URLs. The model reports no request, response or route for one, on any backend, though
 * Chromium and stock WebKit report `data:` and `blob:`, Firefox reports `data:`, and stock WebKit reports
 * `about:srcdoc` and `about:blank` error-page loads through `Network.requestWillBeSent`. Nor does it report the
 * browser's own ask for a site's icon (`siteIcon`).
 */
export const answeredLocally = (url: string): boolean => /^(?:data|blob|about):/i.test(url)

/**
 * Whether a request is for `/favicon.ico` at the origin of the document it was made for: the URL Chromium and Firefox
 * ask for a site's icon at on their own, after a document that declares none loads. The model reports no request,
 * response or route for the browser's own ask, as it reports none for a URL the browser answers. The URL alone doesn't
 * tell that ask from the page's own `fetch` or `<img>` of the same URL, which are the page's requests, so each adapter
 * checks it with the mark the browser puts on its own: Chromium's `Other` type and initiator, and Firefox's image
 * destination with no initiator type and no navigation. Stock WebKit doesn't ask.
 */
export const siteIcon = (url: string, documentUrl: string | undefined): boolean => {
  const requested = URL.parse(url)
  if (requested === null || !iconPath(requested)) return false
  const document = documentUrl === undefined ? null : URL.parse(documentUrl)
  return document !== null && document.origin !== "null" && document.origin === requested.origin
}

/** Whether a URL has the path a browser asks for a site's icon at, `/favicon.ico`, at any origin (`siteIcon`). */
export const iconPath = (url: string | URL): boolean => {
  const parsed = typeof url === "string" ? URL.parse(url) : url
  return parsed !== null && parsed.pathname === "/favicon.ico" && parsed.search === ""
}

/** RFC 6265's default path: the URL's path up to its last `/`. */
export const defaultCookiePath = (pathname: string) => {
  if (!pathname.startsWith("/")) return "/"
  const last = pathname.lastIndexOf("/")
  return last <= 0 ? "/" : pathname.slice(0, last)
}

/**
 * Whether a URL is a secure context's, to which browsers send `Secure` cookies: an `https:` or `wss:` URL, or any URL
 * to a local host, which is `localhost`, a host under `localhost`, either written with a final dot, 127.0.0.0/8 or
 * `[::1]`.
 */
export const isSecureCookieUrl = (url: URL) => {
  if (url.protocol === "https:" || url.protocol === "wss:") return true
  const host = url.hostname.endsWith(".") ? url.hostname.slice(0, -1) : url.hostname
  return host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host)
}
