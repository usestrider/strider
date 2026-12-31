/**
 * The content codings of a fulfilled response, decoded on the host for backends whose fulfill command delivers
 * its body to the page as content. Firefox decodes a fulfilled body by its `Content-Encoding`, as it decodes one
 * from the network; Chromium's `Fetch.fulfillRequest` and WebKit's `interceptRequestWithResponse` don't, so they
 * get the decoded body, and the page reads the same content on every backend.
 *
 * @internal
 */
import * as zlib from "node:zlib"
import type * as Adapter from "./adapter.ts"

type Decoder = (body: Uint8Array) => Uint8Array

// HTTP's `deflate` is zlib-wrapped, but browsers also accept a raw deflate stream under that name
const inflate: Decoder = (body) => {
  try {
    return zlib.inflateSync(body)
  } catch {
    return zlib.inflateRawSync(body)
  }
}

const zstd = (zlib as { readonly zstdDecompressSync?: Decoder }).zstdDecompressSync

const decoders: ReadonlyMap<string, Decoder> = new Map<string, Decoder>([
  ["gzip", (body) => zlib.gunzipSync(body)],
  ["x-gzip", (body) => zlib.gunzipSync(body)],
  ["deflate", inflate],
  ["br", (body) => zlib.brotliDecompressSync(body)],
  ...(zstd === undefined ? [] : [["zstd", (body: Uint8Array) => zstd(body)] as const])
])

/** The codings the headers' `Content-Encoding` names, `identity` aside, in the order they are listed. */
export const named = (headers: Readonly<Record<string, string>>): ReadonlyArray<string> => {
  const found: Array<string> = []
  for (const name in headers) {
    if (name.length !== 16 || name.toLowerCase() !== "content-encoding") continue
    for (const token of headers[name]!.split(/[,\n]/)) {
      const coding = token.trim().toLowerCase()
      if (coding !== "" && coding !== "identity") found.push(coding)
    }
  }
  return found
}

/**
 * What the headers' `Content-Encoding` asks of a body: nothing, when they name no coding but `identity`, or a
 * coding the host can't decode, which goes to the page as given; otherwise the codings in the order they were
 * applied, which decode in reverse.
 */
export const codings = (headers: Readonly<Record<string, string>>): ReadonlyArray<string> | undefined => {
  const found = named(headers)
  if (found.length === 0 || found.some((coding) => !decoders.has(coding))) return undefined
  return found
}

/** A body as the page should receive it. */
export type Decoded =
  | { readonly _tag: "Unchanged" }
  | { readonly _tag: "Decoded"; readonly body: Uint8Array }
  | { readonly _tag: "Undecodable" }

/** Decodes a fulfilled body by its headers' content codings; an empty body is left as given. */
export const decode = (headers: Readonly<Record<string, string>>, body: Uint8Array): Decoded => {
  // An empty body has nothing to decode, and every decoder rejects zero bytes
  if (body.length === 0) return { _tag: "Unchanged" }
  const applied = codings(headers)
  if (applied === undefined) return { _tag: "Unchanged" }
  try {
    let decoded = body
    for (let i = applied.length - 1; i >= 0; i--) decoded = decoders.get(applied[i]!)!(decoded)
    return { _tag: "Decoded", body: decoded }
  } catch {
    return { _tag: "Undecodable" }
  }
}

const bodyless = (status: number): boolean => status < 200 || status === 204 || status === 304

/**
 * A decision as a backend that doesn't decode a fulfilled body should send it: a fulfillment with a content
 * coding carries its decoded body, and its headers as given. One whose body doesn't decode fails the request, as
 * the page's load fails on Firefox, where the backend can fail it (`failable`); where it can't, the body goes as
 * given. A fulfillment without a message body, an empty one or one whose status carries none (1xx, 204, 304),
 * goes as given: the browser drops such a body, so there is nothing to decode.
 */
export const forPage = (decision: Adapter.Decision, failable: boolean): Adapter.Decision => {
  if (decision._tag !== "Fulfill" || bodyless(decision.status)) return decision
  const decoded = decode(decision.headers, decision.body)
  switch (decoded._tag) {
    case "Unchanged":
      return decision
    case "Decoded":
      return { ...decision, body: decoded.body }
    case "Undecodable":
      return failable ? { _tag: "Fail", error: "failed" } : decision
  }
}

/**
 * The content of a fulfilled response as `forPage` sends it: its body decoded by the decision's own status and
 * headers, or as given where it doesn't decode. It is what the page reads from a backend that is sent the content.
 * Each call returns a copy of its own.
 */
export const contentOf = (fulfillment: Adapter.Fulfillment): Uint8Array => {
  const sent = forPage(fulfillment, false)
  // Not `slice`, which shares a Node `Buffer`'s bytes
  return new Uint8Array(sent._tag === "Fulfill" ? sent.body : fulfillment.body)
}
