/**
 * The URLs Strider asks at a browser's endpoint keep the endpoint's path and query: Chromium's discovery, the CLI's
 * attach probe, Firefox's session, and stock WebKit's page list and page WebSockets.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Socket from "effect/socket/Socket"
import * as Attach from "../src/internal/cli/attach.ts"
import * as Connect from "../src/internal/connect.ts"
import * as Envelope from "../src/internal/webkitEnvelope.ts"
import * as WebKitStockTransport from "../src/internal/webkitStockTransport.ts"
import * as WebKitWire from "../src/internal/webkitWire.ts"

/** An HTTP client that records each URL it's asked and answers each with `body()`. */
const recording = (body: () => Response) => {
  const requests: Array<string> = []
  const client = HttpClient.make((request, url) => {
    requests.push(url.href)
    return Effect.succeed(HttpClientResponse.fromWeb(request, body()))
  })
  return { requests, client }
}

const discovery = () =>
  new Response(
    JSON.stringify({
      Browser: "Chrome/155",
      "Protocol-Version": "1.3",
      webSocketDebuggerUrl: "ws://localhost:9222/devtools/browser/one"
    })
  )

const cases: ReadonlyArray<readonly [string, string, string]> = [
  ["a bare origin", "http://localhost:9222", "http://localhost:9222/json/version"],
  ["a path prefix", "http://localhost:9222/browser", "http://localhost:9222/browser/json/version"],
  [
    "a path prefix with a trailing slash",
    "http://localhost:9222/browser/",
    "http://localhost:9222/browser/json/version"
  ],
  ["a query", "http://localhost:9222/browser?foo=bar", "http://localhost:9222/browser/json/version?foo=bar"]
]

describe("Chromium's discovery URL", () => {
  for (const [name, endpoint, expected] of cases) {
    it.effect(`keeps ${name}`, () =>
      Effect.gen(function*() {
        const { client, requests } = recording(discovery)
        yield* Connect.chromiumWebSocket(endpoint, undefined).pipe(Effect.provideService(HttpClient.HttpClient, client))
        assert.deepStrictEqual(requests, [expected])
      }))
  }
})

describe("the CLI's attach probe", () => {
  for (const [name, endpoint, expected] of cases) {
    it.effect(`keeps ${name}`, () =>
      Effect.gen(function*() {
        const { client, requests } = recording(discovery)
        yield* Attach.detect(endpoint).pipe(Effect.provideService(HttpClient.HttpClient, client))
        assert.deepStrictEqual(requests, [expected])
      }))
  }
})

describe("Firefox's session URL", () => {
  it.effect("adds /session to a bare host, keeping its query, and keeps a path as given", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* Connect.firefoxWebSocket("ws://localhost:9222"), "ws://localhost:9222/session")
      assert.strictEqual(
        yield* Connect.firefoxWebSocket("ws://localhost:9222/?token=t"),
        "ws://localhost:9222/session?token=t"
      )
      assert.strictEqual(
        yield* Connect.firefoxWebSocket("ws://localhost:9222/proxy/session?token=t"),
        "ws://localhost:9222/proxy/session?token=t"
      )
    }))
})

describe("stock WebKit's inspector URLs", () => {
  const list = () =>
    new Response(
      `<table><tbody><tr><td class="input"><input type="button" value="Inspect" onclick="window.open('Main.html?ws=' + window.location.host + '/socket/1/1/WebPage', '_blank');"></td></tr></tbody></table>`
    )
  for (
    const [name, endpoint, listed, page] of [
      ["a bare origin", "http://localhost:9222", "http://localhost:9222/", "ws://localhost:9222/socket/1/1/WebPage"],
      [
        "a path prefix",
        "http://localhost:9222/inspector",
        "http://localhost:9222/inspector/",
        "ws://localhost:9222/inspector/socket/1/1/WebPage"
      ],
      [
        "a query",
        "https://localhost:9222/inspector/?foo=bar",
        "https://localhost:9222/inspector/?foo=bar",
        "wss://localhost:9222/inspector/socket/1/1/WebPage?foo=bar"
      ]
    ] as const
  ) {
    it.effect(`keep ${name}`, () =>
      Effect.gen(function*() {
        const { client, requests } = recording(list)
        const sockets: Array<string> = []
        const transport = yield* WebKitStockTransport.connect(new URL(endpoint), { poll: "1 hour" }).pipe(
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.provideService(Socket.WebSocketConstructor, (url) => {
            sockets.push(url)
            throw new Error("no page here")
          })
        )
        yield* transport.send(WebKitWire.encode(1, Envelope.enable.method, undefined, undefined))
        assert.deepStrictEqual(new Set(requests), new Set([listed]))
        assert.deepStrictEqual(sockets, [page])
      }).pipe(Effect.scoped))
  }
})
