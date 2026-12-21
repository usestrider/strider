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
  })
  it("counts a Chromium response's headers as received over HTTP/1.x, and nowhere else", () => {
    // `encodedDataLength` as the headers end: a value's bytes count as sent, whatever their encoding
    const response = { protocol: "http/1.1", encodedDataLength: 66, headers: { "X-A": "\u00e9" } }
    assert.deepStrictEqual(Sizes.cdpFraming(response).headerBytes, Option.some(66))
    assert.deepStrictEqual(Sizes.cdpFraming({ ...response, protocol: "HTTP/1.0" }).headerBytes, Option.some(66))
    for (const protocol of ["h2", "h3", "", undefined]) {
      assert.deepStrictEqual(Sizes.cdpFraming({ ...response, protocol }).headerBytes, Option.none(), protocol)
    }
    assert.deepStrictEqual(Sizes.cdpFraming({ ...response, encodedDataLength: -1 }).headerBytes, Option.none())
    const sizes = Sizes.cdp(68, Sizes.cdpFraming(response), undefined)
    assert.deepStrictEqual(sizes.responseHeadersSize, Option.some(66))
    assert.deepStrictEqual(sizes.responseTransferSize, Option.some(68))
    assert.deepStrictEqual(Sizes.cdp(68, undefined, undefined).responseHeadersSize, Option.none())
  })
  it("counts a Chromium body without its framing, by its coding and protocol", () => {
    // The probe's responses: header bytes, then the transfer, which includes chunked framing
    const framing = (headers: Record<string, string>, protocol = "http/1.1", encodedDataLength = 146) =>
      Sizes.cdpFraming({ protocol, encodedDataLength, headers })
    const gzip = { "Content-Encoding": "gzip" }
    const chunked = { "Transfer-Encoding": "chunked" }
    // A content-coded body over HTTP/1.x without chunking is the rest of the transfer
    assert.deepStrictEqual(Sizes.cdp(184, framing(gzip), 4096).responseBodySize, Option.some(38))
    assert.deepStrictEqual(Sizes.cdp(184, framing(gzip), undefined).responseBodySize, Option.some(38))
    // Sent chunked or over HTTP/2 or HTTP/3, its count includes framing, so it has none
    assert.deepStrictEqual(
      Sizes.cdp(209, framing({ ...gzip, ...chunked }, "http/1.1", 154), 4096).responseBodySize,
      Option.none()
    )
    for (const protocol of ["h2", "h3"]) {
      assert.deepStrictEqual(Sizes.cdp(109, framing(gzip, protocol, 62), 4096).responseBodySize, Option.none())
    }
    // With no content coding, the decoded size, on any protocol
    assert.deepStrictEqual(Sizes.cdp(1149, framing(chunked, "http/1.1", 130), 1000).responseBodySize, Option.some(1000))
    assert.deepStrictEqual(Sizes.cdp(1040, framing({}, "h2", 40), 1000).responseBodySize, Option.some(1000))
    assert.deepStrictEqual(
      Sizes.cdp(1124, framing({ "content-encoding": "identity" }, "http/1.1", 124), 1000).responseBodySize,
      Option.some(1000)
    )
    // Uncounted, it is the rest of the transfer only where nothing frames it
    assert.deepStrictEqual(Sizes.cdp(1124, framing({}, "http/1.1", 124), undefined).responseBodySize, Option.some(1000))
    assert.deepStrictEqual(Sizes.cdp(121, framing({}, "http/1.1", 121), undefined).responseBodySize, Option.some(0))
    assert.deepStrictEqual(
      Sizes.cdp(1149, framing(chunked, "http/1.1", 130), undefined).responseBodySize,
      Option.none()
    )
    assert.deepStrictEqual(Sizes.cdp(1040, framing({}, "h2", 40), undefined).responseBodySize, Option.none())
    // A transfer short of its headers, or a response never seen, has no count
    assert.deepStrictEqual(Sizes.cdp(100, framing(gzip), undefined).responseBodySize, Option.none())
    assert.deepStrictEqual(Sizes.cdp(184, undefined, 4096).responseBodySize, Option.none())
    assert.deepStrictEqual(Sizes.cdp(184, undefined, 4096).responseBodyDecodedSize, Option.some(4096))
    assert.deepStrictEqual(Sizes.cdp(184, framing(gzip), 4096).responseBodyEncodedSize, Option.none())
  })
})
