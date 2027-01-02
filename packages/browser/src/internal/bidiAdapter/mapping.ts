/**
 * BiDi's values as L1's, and L1's as BiDi's: resource types, headers and bytes, keys and buttons, URL patterns,
 * and Firefox's error pages.
 */
import type * as Effect from "effect/Effect"
import type * as Headers from "effect/http/Headers"
import type * as Network from "../../bidi-protocol/Network.ts"
import type * as NetworkRequest from "../../NetworkRequest.ts"
import type * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as HeaderFields from "../headerFields.ts"
import * as Urls from "../urls.ts"

const destinations: Readonly<Record<string, NetworkRequest.ResourceType>> = {
  document: "document",
  iframe: "document",
  frame: "document",
  style: "stylesheet",
  script: "script",
  worker: "script",
  sharedworker: "script",
  serviceworker: "script",
  image: "image",
  font: "font",
  audio: "media",
  video: "media",
  track: "media",
  manifest: "manifest"
}

const hasHeader = (request: Network.RequestData, name: string, value: string): boolean =>
  request.headers.some((header) =>
    header.name.toLowerCase() === name && header.value.type === "string" && header.value.value === value
  )

// An EventSource's request has no destination or initiator type; the browser sets this Accept header on it
const acceptsEventStream = (request: Network.RequestData): boolean => hasHeader(request, "accept", "text/event-stream")

// A WebSocket's handshake has no destination or initiator type. Firefox sends `Sec-Fetch-Mode: websocket` only to a
// trustworthy host, but this key with every handshake. Extra headers can put the key on any request, so the rest
// have to hold too
const isHandshake = (request: Network.RequestData): boolean =>
  request.destination === "" && request.initiatorType === null && !acceptsEventStream(request) &&
  request.headers.some((header) => header.name.toLowerCase() === "sec-websocket-key")

/**
 * The URL of a request, or of its response, as Strider reports it: a WebSocket's handshake by the socket's `ws:` or
 * `wss:` URL, where Firefox names it by the `http:` or `https:` one it sends it to.
 */
export const reportedUrl = (request: Network.RequestData, url: string = request.url): string =>
  isHandshake(request) ? url.replace(/^http(s?):/i, "ws$1:") : url

export const resourceType = (request: Network.RequestData): NetworkRequest.ResourceType => {
  const known = destinations[request.destination]
  if (known !== undefined) return known
  if (isHandshake(request)) return "webSocket"
  switch (request.initiatorType) {
    case "fetch":
      return "fetch"
    case "xmlhttprequest":
      return "xhr"
    case "beacon":
      return "ping"
    // A fetch() that accepts an event stream keeps its own initiator type, so it is classified above
    default:
      return acceptsEventStream(request) ? "eventSource" : "other"
  }
}

/**
 * Bytes BiDi sent as text, in the fold, which can't fail: base64 that doesn't decode reads as empty, as a header
 * with no value would.
 */
export const bytesText = (value: Network.BytesValue): string =>
  value.type === "string" ? value.value : new TextDecoder().decode(Kit.tryDecodeBase64(value.value) ?? new Uint8Array())

/** Bytes BiDi sent; `method` names what carried them, for the failure when base64 doesn't decode. */
export const bytesOf = (value: Network.BytesValue, method: string): Effect.Effect<Uint8Array, Adapter.AdapterError> =>
  Kit.bodyBytes(value.value, value.type === "base64", method)

/** The header fields of BiDi's list of them, in its order. */
export const fieldsOf = (headers: ReadonlyArray<Network.Header>): Array<NetworkRequest.HeaderField> =>
  HeaderFields.fieldsOfList(headers.map((header) => ({ name: header.name, value: bytesText(header.value) })))

/** The headers of BiDi's list of them, a name's repeats joined. */
export const headersOf = (headers: ReadonlyArray<Network.Header>): Headers.Headers =>
  HeaderFields.headersOf(fieldsOf(headers))

// Several cookies come as one value, a line each (routes.ts)
export const bidiHeaders = (headers: Readonly<Record<string, string>>): Array<Network.Header> =>
  Object.entries(headers).flatMap(([name, value]) =>
    (name.toLowerCase() === "set-cookie" ? value.split("\n") : [value]).map((each): Network.Header => ({
      name,
      value: { type: "string", value: each }
    }))
  )

// WebDriver's codes for keys whose value isn't the text they type.
const webdriverKeys: Readonly<Record<string, string>> = {
  Cancel: "",
  Help: "",
  Backspace: "",
  Tab: "",
  Clear: "",
  // WebDriver's Return; its Enter (U+E007) is the numpad's, which Firefox reports as `NumpadEnter`
  Enter: "",
  Shift: "",
  Control: "",
  Alt: "",
  Pause: "",
  Escape: "",
  PageUp: "",
  PageDown: "",
  End: "",
  Home: "",
  ArrowLeft: "",
  ArrowUp: "",
  ArrowRight: "",
  ArrowDown: "",
  Insert: "",
  Delete: "",
  F1: "",
  F2: "",
  F3: "",
  F4: "",
  F5: "",
  F6: "",
  F7: "",
  F8: "",
  F9: "",
  F10: "",
  F11: "",
  F12: "",
  Meta: ""
}

// WebDriver's codes for the keys a code tells apart from their key: the right-hand modifiers and the numeric keypad,
// which WebDriver types with Num Lock on
const webdriverCodes: Readonly<Record<string, string>> = {
  ShiftRight: "\uE050",
  ControlRight: "\uE051",
  AltRight: "\uE052",
  MetaRight: "\uE053",
  ...Object.fromEntries(
    Array.from({ length: 10 }, (_, digit) => [`Numpad${digit}`, String.fromCharCode(0xE01A + digit)])
  ),
  NumpadMultiply: "\uE024",
  NumpadAdd: "\uE025",
  NumpadSubtract: "\uE027",
  NumpadDecimal: "\uE028",
  NumpadDivide: "\uE029",
  NumpadEnter: "\uE007"
}

/** The value WebDriver sends for a key at `code`: by its code where that tells it apart, else by its key. */
export const keyValue = (key: string, code: string): string => webdriverCodes[code] ?? webdriverKeys[key] ?? key

export const buttons: Readonly<Record<string, number>> = { none: 0, left: 0, middle: 1, right: 2, back: 3, forward: 4 }

/**
 * The BiDi pattern that covers a glob: its scheme, host and port when the glob spells them out with no
 * wildcard, or every URL.
 */
export const coveringPattern = (glob: string): Network.UrlPattern | undefined => {
  // Firefox matches a handshake by the URL it sends it to
  const match = /^([a-z][a-z0-9+.-]*):\/\/([^/*:]+)(?::(\d+))?\//i.exec(Urls.httpScheme(glob))
  if (match === null) return undefined
  return {
    type: "pattern",
    protocol: match[1]!,
    hostname: match[2]!,
    ...(match[3] === undefined ? {} : { port: match[3] })
  }
}

export const errorPage = (url: string) => url.startsWith("about:neterror") || url.startsWith("about:certerror")

/**
 * Where a navigation was going: an error page's `u` parameter, since Firefox starts a navigation it refuses at
 * once (a port browsers don't use, say) as its error page.
 */
export const intended = (url: string) => {
  if (!errorPage(url)) return url
  return URL.parse(url)?.searchParams.get("u") ?? url
}

export const originOf = (url: string) => {
  return URL.parse(url)?.origin ?? "null"
}

/** An error page's error, its `e` parameter. */
export const errorText = (url: string) => {
  return URL.parse(url)?.searchParams.get("e") ?? "error page"
}

/**
 * The schemes Firefox loads itself, as the pinned Firefox registers them. A URL of any other scheme it hands to
 * another program, or to a site registered for it.
 */
export const ownSchemes: ReadonlySet<string> = new Set([
  "about",
  "blob",
  "cached-favicon",
  "chrome",
  "data",
  "file",
  "http",
  "https",
  "indexeddb",
  "jar",
  "javascript",
  "moz",
  "moz-cached-ohttp",
  "moz-extension",
  "moz-icon",
  "moz-newtab-remote-renderer",
  "moz-newtab-wallpaper",
  "moz-page-thumb",
  "moz-remote-image",
  "moz-safe-about",
  "moz-src",
  "page-icon",
  "resource",
  "view-source",
  "ws",
  "wss"
])

/** The scheme of a URL Firefox doesn't load itself; `undefined` for one it does, and for a URL with no scheme. */
export const handedOffScheme = (url: string) => {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase()
  return scheme === undefined || ownSchemes.has(scheme) ? undefined : scheme
}

/**
 * Whether Firefox lets a page send its own tab to a `data:` URL of this media type, whatever its parameters, such as a
 * charset. By default it blocks the others there, though not in an iframe; a preference turns that off.
 */
export const opensDataType = (type: string) => {
  const essence = type.split(";", 1)[0]!.trim().toLowerCase()
  return (essence.startsWith("image/") && essence !== "image/svg+xml") ||
    essence === "application/json" || essence === "text/json" || essence === "application/pdf"
}
