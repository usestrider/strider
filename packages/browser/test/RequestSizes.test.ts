import { assert, describe, it } from "@effect/vitest"
import * as Option from "effect/Option"
import * as Sizes from "../src/internal/requestSizes.ts"

describe("native request sizes", () => {
  it("keeps unavailable, invalid and genuine zero counts distinct", () => {
    for (const n of [undefined, null, -1, NaN, Infinity, 1.5]) {
      assert.deepStrictEqual(Sizes.count(n), Option.none())
    }
    assert.deepStrictEqual(Sizes.count(0), Option.some(0))
    assert.deepStrictEqual(Sizes.count(65), Option.some(65))
    assert.deepStrictEqual(Sizes.webkit(undefined, {}), Sizes.empty())
  })
  it("keeps WebKit transferred bytes distinct from a body's own length", () => {
    const metrics = {
      protocol: "http/1.1",
      requestHeaderBytesSent: 414,
      requestBodyBytesSent: 0,
      responseHeaderBytesReceived: 205,
      responseBodyBytesReceived: 76,
      responseBodyDecodedSize: 4124
    }
    const result = Sizes.webkit(metrics, { "Content-Encoding": "gzip", "Content-Length": "76" })
    assert.deepStrictEqual(result.requestBodySize, Option.some(0))
    assert.deepStrictEqual(result.responseBodySize, Option.some(76))
    assert.deepStrictEqual(result.responseBodyEncodedSize, Option.none())
    assert.deepStrictEqual(result.responseBodyDecodedSize, Option.some(4124))
    assert.deepStrictEqual(result.responseTransferSize, Option.some(281))
    assert.deepStrictEqual(Sizes.webkit({ responseBodyBytesReceived: 76 }, {}).responseTransferSize, Option.none())
    assert.deepStrictEqual(
      Sizes.webkit({ responseHeaderBytesReceived: Number.MAX_SAFE_INTEGER, responseBodyBytesReceived: 1 }, {})
        .responseTransferSize,
      Option.none()
    )
  })
  it("counts a chunked WebKit body without its framing, or not at all where it is content-coded", () => {
    const metrics = { responseHeaderBytesReceived: 100, responseBodyBytesReceived: 4109, responseBodyDecodedSize: 4096 }
    const chunked = Sizes.webkit(metrics, { "transfer-encoding": "Chunked" })
    assert.deepStrictEqual(chunked.responseBodySize, Option.some(4096))
    assert.deepStrictEqual(chunked.responseTransferSize, Option.some(4209))
    assert.deepStrictEqual(
      Sizes.webkit(metrics, { "Transfer-Encoding": "chunked", "Content-Encoding": "identity" }).responseBodySize,
      Option.some(4096)
    )
    const coded = Sizes.webkit(metrics, { "Transfer-Encoding": "chunked", "Content-Encoding": "gzip" })
    assert.deepStrictEqual(coded.responseBodySize, Option.none())
    assert.deepStrictEqual(coded.responseTransferSize, Option.some(4209))
    assert.deepStrictEqual(Sizes.webkit(metrics, undefined).responseBodySize, Option.none())
  })
  it("counts a content-coded WebKit body only over HTTP/1.x, whose received count has no frames", () => {
    // A 38-byte gzip body over HTTP/2, whose received count includes its 9-byte DATA frame header
    const metrics = { responseHeaderBytesReceived: 59, responseBodyBytesReceived: 47, responseBodyDecodedSize: 4096 }
    const coded = { "content-encoding": "gzip" }
    assert.deepStrictEqual(Sizes.webkit({ ...metrics, protocol: "h2" }, coded).responseBodySize, Option.none())
    assert.deepStrictEqual(Sizes.webkit({ ...metrics, protocol: "h3" }, coded).responseBodySize, Option.none())
    assert.deepStrictEqual(Sizes.webkit(metrics, coded).responseBodySize, Option.none())
    assert.deepStrictEqual(Sizes.webkit({ ...metrics, protocol: "" }, coded).responseBodySize, Option.none())
    assert.deepStrictEqual(Sizes.webkit({ ...metrics, protocol: "h2" }, coded).responseTransferSize, Option.some(106))
    assert.deepStrictEqual(Sizes.webkit({ ...metrics, protocol: "HTTP/1.0" }, coded).responseBodySize, Option.some(47))
    // With no content coding the decoded size is the body, whatever the protocol says
    for (const protocol of ["h2", "h3", undefined]) {
      assert.deepStrictEqual(Sizes.webkit({ ...metrics, protocol }, {}).responseBodySize, Option.some(4096))
    }
  })
  it("takes Firefox's body length natively and never accepts its decoded zero", () => {
    const result = Sizes.bidi(
      {
        status: 200,
        fromCache: false,
        bytesReceived: 292,
        headersSize: 205,
        bodySize: 76,
        content: { size: 0 }
      },
      undefined,
      true
    )
    // 11 bytes of chunked framing are in the total, not in the body
    assert.deepStrictEqual(result.responseBodySize, Option.some(76))
    assert.deepStrictEqual(result.responseBodyEncodedSize, Option.some(76))
    assert.deepStrictEqual(result.responseTransferSize, Option.some(292))
    assert.deepStrictEqual(result.responseBodyDecodedSize, Option.none())
    assert.deepStrictEqual(result.requestHeadersSize, Option.none())
    assert.deepStrictEqual(
      Sizes.bidi({ status: 200, fromCache: false, bytesReceived: 4, headersSize: 205 }, 363, false).requestHeadersSize,
      Option.some(363)
    )
    assert.deepStrictEqual(
      Sizes.bidi({ status: 200, fromCache: false, bytesReceived: 4, headersSize: 205 }, undefined, true)
        .responseBodySize,
      Option.none()
    )
  })
  it("publishes no final body totals before completion or for ambiguous cache/redirect evidence", () => {
    const native = {
      status: 200,
      fromCache: false,
      bytesReceived: 281,
      headersSize: 205,
      bodySize: 65
    }
    assert.deepStrictEqual(Sizes.bidi(native, 363, false).responseTransferSize, Option.none())
    assert.deepStrictEqual(Sizes.bidi(native, 363, false).responseBodySize, Option.none())
    assert.deepStrictEqual(Sizes.bidi(native, 363, false).responseBodyEncodedSize, Option.none())
    assert.deepStrictEqual(Sizes.bidi({ ...native, fromCache: true }, 363, true), Sizes.empty())
    assert.deepStrictEqual(Sizes.bidi({ ...native, status: 304 }, 363, true), Sizes.empty())
    assert.deepStrictEqual(Sizes.cdp(281, 4124).responseTransferSize, Option.some(281))
    assert.deepStrictEqual(Sizes.cdp(281, 4124).responseBodyDecodedSize, Option.some(4124))
    assert.deepStrictEqual(Sizes.cdp(281, undefined).responseBodyDecodedSize, Option.none())
    assert.deepStrictEqual(Sizes.cdp(281, 0).responseBodyEncodedSize, Option.none())
  })
})
