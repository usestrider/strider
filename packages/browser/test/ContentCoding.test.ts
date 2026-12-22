import { assert, describe, it } from "@effect/vitest"
import * as zlib from "node:zlib"
import * as ContentCoding from "../src/internal/contentCoding.ts"

const text = new TextEncoder().encode("decoded content")
const read = (decoded: ContentCoding.Decoded) =>
  decoded._tag === "Decoded" ? new TextDecoder().decode(decoded.body) : decoded._tag

describe("ContentCoding", () => {
  it("decodes a known coding, by any header case and token case", () => {
    assert.deepStrictEqual(ContentCoding.codings({ "Content-Encoding": " GZip " }), ["gzip"])
    assert.strictEqual(
      read(ContentCoding.decode({ "content-encoding": "gzip" }, zlib.gzipSync(text))),
      "decoded content"
    )
    assert.strictEqual(
      read(ContentCoding.decode({ "content-encoding": "x-gzip" }, zlib.gzipSync(text))),
      "decoded content"
    )
    assert.strictEqual(
      read(ContentCoding.decode({ "content-encoding": "br" }, zlib.brotliCompressSync(text))),
      "decoded content"
    )
    assert.strictEqual(
      read(ContentCoding.decode({ "content-encoding": "deflate" }, zlib.deflateSync(text))),
      "decoded content"
    )
    assert.strictEqual(
      read(ContentCoding.decode({ "content-encoding": "deflate" }, zlib.deflateRawSync(text))),
      "decoded content"
    )
  })

  it("decodes several codings in reverse of the order they were applied, identity skipped", () => {
    const body = zlib.brotliCompressSync(zlib.gzipSync(text))
    assert.deepStrictEqual(ContentCoding.codings({ "content-encoding": "gzip, identity, br" }), ["gzip", "br"])
    assert.strictEqual(
      read(ContentCoding.decode({ "content-encoding": "gzip, identity, br" }, body)),
      "decoded content"
    )
    assert.strictEqual(read(ContentCoding.decode({ "content-encoding": "gzip\nbr" }, body)), "decoded content")
  })

  it("leaves a body whose codings include one it doesn't know as given", () => {
    assert.isUndefined(ContentCoding.codings({ "content-encoding": "gzip, compress" }))
    assert.strictEqual(read(ContentCoding.decode({ "content-encoding": "compress" }, text)), "Unchanged")
  })

  it("leaves a body without a coding as given", () => {
    assert.isUndefined(ContentCoding.codings({ "content-type": "text/plain" }))
    assert.isUndefined(ContentCoding.codings({ "content-encoding": "identity" }))
    assert.strictEqual(read(ContentCoding.decode({}, text)), "Unchanged")
  })

  it("reports a body that doesn't decode, and fails its fulfillment only where the backend can", () => {
    const fulfill = { _tag: "Fulfill", status: 200, headers: { "content-encoding": "gzip" }, body: text } as const
    assert.strictEqual(read(ContentCoding.decode(fulfill.headers, text)), "Undecodable")
    assert.deepStrictEqual(ContentCoding.forPage(fulfill, true), { _tag: "Fail", error: "failed" })
    assert.strictEqual(ContentCoding.forPage(fulfill, false), fulfill)
    const decoded = ContentCoding.forPage({ ...fulfill, body: zlib.gzipSync(text) }, true)
    assert(decoded._tag === "Fulfill")
    assert.deepStrictEqual(decoded.headers, fulfill.headers)
    assert.strictEqual(new TextDecoder().decode(decoded.body), "decoded content")
  })

  it("leaves a fulfillment without a message body as given", () => {
    const empty = {
      _tag: "Fulfill",
      status: 200,
      headers: { "content-encoding": "gzip" },
      body: new Uint8Array(0)
    } as const
    assert.strictEqual(read(ContentCoding.decode(empty.headers, empty.body)), "Unchanged")
    assert.strictEqual(ContentCoding.forPage(empty, true), empty)
    for (const status of [103, 204, 304]) {
      const bodyless = { _tag: "Fulfill", status, headers: { "Content-Encoding": "gzip" }, body: text } as const
      assert.strictEqual(ContentCoding.forPage(bodyless, true), bodyless)
    }
  })

  it("decodes a fulfillment whose Content-Encoding key is in mixed case", () => {
    const decoded = ContentCoding.forPage(
      { _tag: "Fulfill", status: 200, headers: { "CoNtEnT-EnCoDiNg": "gzip" }, body: zlib.gzipSync(text) },
      true
    )
    assert(decoded._tag === "Fulfill")
    assert.strictEqual(new TextDecoder().decode(decoded.body), "decoded content")
  })
})
