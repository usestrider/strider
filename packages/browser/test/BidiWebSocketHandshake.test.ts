/**
 * How the BiDi adapter reports a WebSocket's handshake, which Firefox names by an `http:` URL, from the headers it
 * sends with it: with `Sec-Fetch-*` to a trustworthy host, and without to any other.
 */
import { assert, describe, it } from "@effect/vitest"
import type * as Network from "../src/bidi-protocol/Network.ts"
import { coveringPattern, reportedUrl, resourceType } from "../src/internal/bidiAdapter/mapping.ts"

const handshake = (url: string, fetchMetadata: boolean): Network.RequestData => ({
  request: "request-1" as Network.Request,
  url,
  method: "GET",
  headers: Object.entries({
    "Sec-WebSocket-Version": "13",
    "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
    ...(fetchMetadata ? { "Sec-Fetch-Dest": "empty", "Sec-Fetch-Mode": "websocket" } : {})
  }).map(([name, value]) => ({ name, value: { type: "string", value } })),
  cookies: [],
  headersSize: 0,
  bodySize: 0,
  destination: "",
  initiatorType: null,
  timings: {
    timeOrigin: 0,
    requestTime: 0,
    redirectStart: 0,
    redirectEnd: 0,
    fetchStart: 0,
    dnsStart: 0,
    dnsEnd: 0,
    connectStart: 0,
    connectEnd: 0,
    tlsStart: 0,
    requestStart: 0,
    responseStart: 0,
    responseEnd: 0
  }
})

describe("BiDi WebSocket handshakes", () => {
  for (const fetchMetadata of [true, false]) {
    it(`is a webSocket request ${fetchMetadata ? "with" : "without"} Sec-Fetch headers`, () => {
      assert.strictEqual(resourceType(handshake("http://strider.test/ws", fetchMetadata)), "webSocket")
    })
  }

  it("keeps an EventSource's request one, though extra headers give it a handshake's key", () => {
    const request = handshake("http://strider.test/events", false)
    const eventSource = {
      ...request,
      headers: [...request.headers, { name: "Accept", value: { type: "string" as const, value: "text/event-stream" } }]
    }
    assert.strictEqual(resourceType(eventSource), "eventSource")
    assert.strictEqual(reportedUrl(eventSource), "http://strider.test/events")
  })

  it("covers a ws: or wss: glob's host by the http: pattern Firefox matches the handshake by", () => {
    assert.deepStrictEqual(coveringPattern("ws://strider.test:81/**"), {
      type: "pattern",
      protocol: "http",
      hostname: "strider.test",
      port: "81"
    })
    assert.deepStrictEqual(coveringPattern("wss://strider.test/**"), {
      type: "pattern",
      protocol: "https",
      hostname: "strider.test"
    })
  })
})
