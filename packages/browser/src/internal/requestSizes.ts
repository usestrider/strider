/**
 * Native HTTP accounting: a hop's `Sizes`, for contexts that opt into them, and the byte counts every finished hop
 * carries, by the same rules.
 */
import * as Option from "effect/Option"
import { Sizes } from "../NetworkRequest.ts"

export const count = (value: number | null | undefined): Option.Option<number> =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? Option.some(value) : Option.none()
export const empty = (): Sizes =>
  new Sizes({
    requestHeadersSize: Option.none(),
    requestBodySize: Option.none(),
    responseHeadersSize: Option.none(),
    responseBodySize: Option.none(),
    responseBodyEncodedSize: Option.none(),
    responseBodyDecodedSize: Option.none(),
    responseTransferSize: Option.none()
  })
const sum = (a: Option.Option<number>, b: Option.Option<number>) =>
  Option.isSome(a) && Option.isSome(b) ? count(a.value + b.value) : Option.none<number>()

interface Metrics {
  readonly protocol?: string | undefined
  readonly requestHeaderBytesSent?: number | undefined
  readonly requestBodyBytesSent?: number | undefined
  readonly responseHeaderBytesReceived?: number | undefined
  readonly responseBodyBytesReceived?: number | undefined
  readonly responseBodyDecodedSize?: number | undefined
}
/** A received header's comma-separated tokens, lowercased, from a header record of any name casing. */
const tokens = (headers: { readonly [name: string]: unknown }, name: string): ReadonlyArray<string> =>
  Object.entries(headers)
    .filter(([key]) => key.toLowerCase() === name)
    .flatMap(([, value]) => String(value).toLowerCase().split(/[,\n]/))
    .map((token) => token.trim())
    .filter((token) => token !== "")
/**
 * A body's own length, content-coded, without transfer framing, from WebKit's counts, chosen by the response's
 * received headers and native protocol. `responseBodyBytesReceived` counts the protocol's framing: HTTP/1.1's
 * chunks, and HTTP/2's and HTTP/3's frames. So a body with no content coding is its decoded size, on any protocol; a
 * content-coded one is the received count only over HTTP/1.x without chunking, and unknown otherwise, as WebKit
 * counts it no other way.
 */
const webkitBody = (native: Metrics, headers: { readonly [name: string]: unknown } | undefined) => {
  if (headers === undefined) return Option.none<number>()
  if (tokens(headers, "content-encoding").every((coding) => coding === "identity")) {
    return count(native.responseBodyDecodedSize)
  }
  return /^http\/1\.[01]$/i.test(native.protocol ?? "") && !tokens(headers, "transfer-encoding").includes("chunked")
    ? count(native.responseBodyBytesReceived)
    : Option.none<number>()
}
export const webkit = (
  native: Metrics | undefined,
  responseHeaders: { readonly [name: string]: unknown } | undefined
): Sizes => {
  if (native === undefined) return empty()
  const headers = count(native.responseHeaderBytesReceived)
  return new Sizes({
    ...empty(),
    requestHeadersSize: count(native.requestHeaderBytesSent),
    requestBodySize: count(native.requestBodyBytesSent),
    responseHeadersSize: headers,
    responseBodySize: webkitBody(native, responseHeaders),
    responseBodyDecodedSize: count(native.responseBodyDecodedSize),
    responseTransferSize: sum(headers, count(native.responseBodyBytesReceived))
  })
}
interface Response {
  readonly status: number
  readonly fromCache: boolean
  readonly bytesReceived: number
  readonly headersSize: number | null
  readonly bodySize?: number | null | undefined
  readonly content?: { readonly size: number } | undefined
}
/** Firefox's sizes from its response, and its request's header block as sent, which it counts exactly. */
export const bidi = (native: Response, requestHeaders: number | null | undefined, complete: boolean): Sizes => {
  if (native.fromCache || native.status === 304) return empty()
  // Firefox's `bodySize` is the content-coded body without transfer framing, which `bytesReceived` counts
  const body = complete ? count(native.bodySize) : Option.none<number>()
  return new Sizes({
    ...empty(),
    requestHeadersSize: count(requestHeaders),
    responseHeadersSize: count(native.headersSize),
    responseTransferSize: complete ? count(native.bytesReceived) : Option.none(),
    responseBodySize: body,
    responseBodyEncodedSize: body
    // Firefox reports content.size=0 even for nonempty bodies; it is deliberately never used.
  })
}
/**
 * What any hop's end says of its header blocks, by the same rules as its `Sizes`: `requestHeadersBytes` as sent
 * and `responseHeadersBytes` as received, whether the hop finished or failed; `None` where the backend doesn't
 * report them.
 */
export interface HeaderBytes {
  readonly requestHeadersBytes: Option.Option<number>
  readonly responseHeadersBytes: Option.Option<number>
}
export const noHeaders: HeaderBytes = { requestHeadersBytes: Option.none(), responseHeadersBytes: Option.none() }
export const headerBytes = (sizes: Sizes): HeaderBytes => ({
  requestHeadersBytes: sizes.requestHeadersSize,
  responseHeadersBytes: sizes.responseHeadersSize
})
/**
 * What a finished hop's end says of its bytes, by the same rules as its `Sizes`: its header blocks;
 * `transferBytes`, the response as transferred, headers and framing and all; and `bodyBytes`, its body's own
 * length, content-coded, without transfer framing; `None` where the backend doesn't report them.
 */
export interface Transferred extends HeaderBytes {
  readonly transferBytes: Option.Option<number>
  readonly bodyBytes: Option.Option<number>
}
export const unknown: Transferred = { ...noHeaders, transferBytes: Option.none(), bodyBytes: Option.none() }
export const transferred = (sizes: Sizes): Transferred => ({
  ...headerBytes(sizes),
  transferBytes: sizes.responseTransferSize,
  bodyBytes: sizes.responseBodySize
})
/**
 * What a Chromium response says of its bytes as it arrives, for the counts at its end: its headers' bytes on the
 * wire, which Chromium counts only over HTTP/1.x, whether it was sent without a content coding, and whether over
 * HTTP/1.x without chunking, where its body is the rest of the transfer.
 */
export interface CdpFraming {
  readonly headerBytes: Option.Option<number>
  readonly coded: boolean
  readonly unframed: boolean
}
/**
 * A response's framing from `Network.responseReceived`. Its `encodedDataLength` is the bytes received up to the
 * end of the headers, as they came over the wire; `responseReceivedExtraInfo`'s `headersText` isn't, as Chromium
 * drops a header's bytes that aren't UTF-8 from it. Over HTTP/2 and HTTP/3 it counts compressed header frames, so
 * the count is kept only over HTTP/1.x.
 */
export const cdpFraming = (response: {
  readonly protocol?: string | undefined
  readonly encodedDataLength: number
  readonly headers: { readonly [name: string]: unknown }
}): CdpFraming => {
  const http1 = /^http\/1\.[01]$/i.test(response.protocol ?? "")
  return {
    headerBytes: http1 ? count(response.encodedDataLength) : Option.none(),
    coded: !tokens(response.headers, "content-encoding").every((coding) => coding === "identity"),
    unframed: http1 && !tokens(response.headers, "transfer-encoding").includes("chunked")
  }
}
/**
 * A Chromium hop's sizes from `Network.loadingFinished`'s `encodedDataLength`, everything received for it, and the
 * decoded bytes of its `Network.dataReceived` chunks where they were counted. A body with no content coding is its
 * decoded size, on any protocol, or the transfer less its headers over HTTP/1.x without chunking; a content-coded
 * one is only the latter, as Chromium's received counts include the framing of chunks and HTTP/2 and HTTP/3 frames.
 */
export const cdp = (total: number, framing: CdpFraming | undefined, decoded: number | undefined): Sizes => {
  const transfer = count(total)
  const headers = framing === undefined ? Option.none<number>() : framing.headerBytes
  const rest = Option.isSome(transfer) && Option.isSome(headers)
    ? count(transfer.value - headers.value)
    : Option.none<number>()
  const body = framing === undefined
    ? Option.none<number>()
    : !framing.coded && decoded !== undefined
    ? count(decoded)
    : framing.unframed
    ? rest
    : Option.none<number>()
  return new Sizes({
    ...empty(),
    responseHeadersSize: headers,
    responseBodySize: body,
    responseBodyDecodedSize: count(decoded),
    responseTransferSize: transfer
  })
}

/**
 * A failed Chromium hop's sizes: only its response's header bytes, which `Network.responseReceived` counted over
 * HTTP/1.x, as nothing at its failure says what the transfer or the body came to.
 */
export const cdpFailed = (framing: CdpFraming | undefined): Sizes =>
  new Sizes({ ...empty(), responseHeadersSize: framing === undefined ? Option.none() : framing.headerBytes })

/** At most 1000 active collectors per opted-in context; no request entries are retained. */
export interface Collector {
  readonly owner: string
  decoded: number | undefined
}
export const keep = (store: Map<string, Collector>, hop: string, owner: string): void => {
  store.set(hop, { owner, decoded: 0 })
  if (store.size > 1000) store.delete(store.keys().next().value!)
}
