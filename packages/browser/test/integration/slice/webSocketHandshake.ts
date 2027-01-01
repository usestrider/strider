/**
 * What reads a WebSocket handshake's URL on Firefox, which reports the handshake as an `http:` request: routes,
 * `Route.fetch`, HAR replay, and origin-scoped credentials. Firefox alone pauses a handshake.
 */
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { assert, describe, layer } from "@effect/vitest"
import { Browser, NetworkRequest, NetworkResponse, Route } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import type * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as http from "node:http"
import type * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import * as SharedContext from "./sharedContext.ts"

const realm = "Basic realm=\"socket\""

/**
 * A server on 127.0.0.1, for the scope, that switches `/ws` and `/private` to WebSocket, `/private` only with
 * credentials, and answers a request for `/ws` that asks for no upgrade with 426.
 */
const serve = Effect.acquireRelease(
  Effect.callback<{ server: http.Server; sockets: Set<net.Socket>; routed: Array<unknown> }>((resume) => {
    const sockets = new Set<net.Socket>()
    const routed: Array<unknown> = []
    const server = http.createServer((request, response) => {
      response.writeHead(request.url === "/ws" ? 426 : 200, { "Content-Type": "text/html" })
      response.end("<title>handshake</title>")
    })
    server.on("connection", (socket) => {
      sockets.add(socket)
      socket.on("close", () => sockets.delete(socket))
    })
    server.on("upgrade", (request, socket) => {
      if (request.url === "/private" && request.headers.authorization === undefined) {
        socket.end(
          `HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: ${realm}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`
        )
        return
      }
      routed.push(request.headers["x-routed"])
      const accept = createHash("sha1")
        .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64")
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
      )
      socket.on("data", () => socket.end(Buffer.from([0x88, 0x00])))
    })
    server.listen(0, "127.0.0.1", () => resume(Effect.succeed({ server, sockets, routed })))
  }),
  ({ server, sockets }) =>
    Effect.callback<void>((resume) => {
      for (const socket of sockets) socket.destroy()
      server.close(() => resume(Effect.void))
    })
).pipe(Effect.map(({ server, routed }) => {
  const host = `127.0.0.1:${(server.address() as net.AddressInfo).port}`
  return { http: `http://${host}`, ws: `ws://${host}`, routed }
}))

/** Whether a socket to `url`, opened by the page, opens. */
const opens = (url: string) =>
  new Promise<boolean>((resolve) => {
    const socket = new WebSocket(url)
    socket.onopen = () => {
      socket.close()
      resolve(true)
    }
    socket.onerror = () => resolve(false)
  })

export const webSocketHandshake = (name: "Firefox", backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} WebSocket handshake URLs`, () => {
    layer(SharedContext.layer(backend), { excludeTestServices: true, timeout: 60_000 })((it) => {
      it.effect("keeps a document and a fetch over HTTP when emulation adds Sec-WebSocket-Key", () =>
        Effect.gen(function*() {
          const served = yield* serve
          const page = yield* SharedContext.newPage
          yield* page.emulate({ extraHTTPHeaders: { "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==" } })
          yield* page.goto(served.http, { waitUntil: "load" })
          yield* page.evaluateInMainWorld(async () => (await fetch("/ordinary")).status)
          const requests = (yield* NetworkRequest.history(page)).entries
          const responses = (yield* NetworkResponse.history(page)).entries
          const exchanges = requests.filter((request) => ["/", "/ordinary"].includes(new URL(request.url).pathname))
          assert.deepStrictEqual(
            exchanges.map((request) => [
              request.resourceType,
              String(request.url),
              String(responses.find((response) => response.hop === request.hop)?.url)
            ]),
            [
              ["document", `${served.http}/`, `${served.http}/`],
              ["fetch", `${served.http}/ordinary`, `${served.http}/ordinary`]
            ]
          )
        }).pipe(Effect.scoped))

      it.effect("pauses a handshake for a ws: route pattern, which Route.fetch requests over http:", () =>
        Effect.gen(function*() {
          const served = yield* serve
          const page = yield* SharedContext.newPage
          yield* page.goto(served.http, { waitUntil: "load" })
          const seen: Array<string> = []
          const fetched: Array<number> = []
          yield* page.route(`${served.ws}/ws`, (intercepted) =>
            Effect.gen(function*() {
              seen.push(String(intercepted.request.url))
              const response = yield* Route.fetch(intercepted)
              fetched.push(response.status)
              return yield* Route.continueWith(HttpClientRequest.setHeader("x-routed", "yes"))
            }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)))
          assert.isTrue(yield* page.evaluateInMainWorld(opens, `${served.ws}/ws`))
          assert.deepStrictEqual(seen, [`${served.ws}/ws`])
          assert.deepStrictEqual(fetched, [426])
          // The header-only change reached the handshake itself
          assert.deepStrictEqual(served.routed, ["yes"])
        }).pipe(Effect.scoped))

      it.effect("opens a socket past fromHar's fallthrough where the HAR's ws: entry was answered 101", () =>
        Effect.gen(function*() {
          const served = yield* serve
          const directory = yield* Effect.acquireRelease(
            Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "strider-handshake-"))),
            (directory) => Effect.sync(() => fs.rmSync(directory, { recursive: true, force: true }))
          )
          const har = path.join(directory, "socket.har")
          fs.writeFileSync(
            har,
            JSON.stringify({
              log: {
                version: "1.2",
                creator: { name: "test", version: "1" },
                entries: [{
                  startedDateTime: "2026-01-01T00:00:00.000Z",
                  time: 1,
                  request: {
                    method: "GET",
                    url: `${served.ws}/ws`,
                    httpVersion: "HTTP/1.1",
                    cookies: [],
                    headers: [],
                    queryString: [],
                    headersSize: -1,
                    bodySize: 0
                  },
                  response: {
                    status: 101,
                    statusText: "Switching Protocols",
                    httpVersion: "HTTP/1.1",
                    cookies: [],
                    headers: [],
                    content: { size: 0, mimeType: "" },
                    redirectURL: "",
                    headersSize: -1,
                    bodySize: 0
                  },
                  cache: {},
                  timings: { send: 0, wait: 1, receive: 0 }
                }]
              }
            })
          )
          const page = yield* SharedContext.newPage
          yield* page.goto(served.http, { waitUntil: "load" })
          yield* page.route(
            "**/ws",
            yield* Route.fromHar(har, { notFound: "fallthrough" }).pipe(Effect.provide(NodeFileSystem.layer))
          )
          assert.isTrue(yield* page.evaluateInMainWorld(opens, `${served.ws}/ws`))
          const requests = (yield* NetworkRequest.history(page)).entries
            .filter((request) => request.resourceType === "webSocket")
          assert.deepStrictEqual(requests.map((request) => String(request.url)), [`${served.ws}/ws`])
        }).pipe(Effect.scoped))

      it.effect("answers a handshake's challenge with credentials scoped to its http: origin", () =>
        Effect.gen(function*() {
          const served = yield* serve
          const context = yield* Browser.newContext({
            httpCredentials: { origin: served.http, username: "user", password: Redacted.make("password") }
          })
          const page = yield* context.newPage
          yield* page.goto(served.http, { waitUntil: "load" })
          assert.isTrue(yield* page.evaluateInMainWorld(opens, `${served.ws}/private`))
        }).pipe(Effect.scoped))
    })
  })
