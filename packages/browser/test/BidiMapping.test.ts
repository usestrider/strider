/** How the BiDi adapter reads a request's resource type from what Firefox sends in `network.beforeRequestSent`. */
import { assert, describe, it } from "@effect/vitest"
import type * as Network from "../src/bidi-protocol/Network.ts"
import { resourceType } from "../src/internal/bidiAdapter/mapping.ts"

const request = (
  destination: string,
  initiatorType: string | null,
  headers: Readonly<Record<string, string>>
): Network.RequestData => ({
  request: "request-1" as Network.Request,
  url: "http://localhost/events",
  method: "GET",
  headers: Object.entries(headers).map(([name, value]) => ({ name, value: { type: "string", value } })),
  cookies: [],
  headersSize: 0,
  bodySize: null,
  destination,
  initiatorType,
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

describe("BiDi resource types", () => {
  it("reads a request with no destination or initiator type that accepts an event stream as an EventSource's", () => {
    assert.strictEqual(resourceType(request("", null, { Accept: "text/event-stream" })), "eventSource")
  })

  it("keeps a fetch that accepts an event stream a fetch", () => {
    assert.strictEqual(resourceType(request("", "fetch", { Accept: "text/event-stream" })), "fetch")
  })

  it("reads a request with no destination or initiator type and another Accept header as other", () => {
    assert.strictEqual(resourceType(request("", null, { Accept: "*/*" })), "other")
  })
})
