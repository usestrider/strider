/** Firefox's sent headers against the headers a server received, for a request that is answered and one that fails. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Deadline, NetworkRequest } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import { assertPinned, firefox } from "../browsers.ts"

const backend = Firefox.layer({ executablePath: firefox.executable }).pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))
)

/** A server that keeps the headers of each request it is sent: `/drop` closes the connection without answering. */
const server = Effect.acquireRelease(
  Effect.callback<{
    readonly origin: string
    readonly received: Map<string, http.IncomingHttpHeaders>
    readonly close: () => void
  }>((resume) => {
    const received = new Map<string, http.IncomingHttpHeaders>()
    const server = http.createServer((request, response) => {
      received.set(request.url ?? "", request.headers)
      if (request.url === "/drop") return request.socket.destroy()
      response.writeHead(200, { "content-type": "text/html" })
      response.end("<title>headers</title>")
    })
    server.listen(0, "127.0.0.1", () =>
      resume(Effect.succeed({
        origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        received,
        close: () => server.close()
      })))
  }),
  (site) => Effect.sync(site.close)
)

describe("Firefox sent headers", () => {
  layer(backend, { excludeTestServices: true, timeout: 60_000 })((it) => {
    it.effect("headersSent is every header the server received, for a response and for a failure", () =>
      Effect.scoped(Effect.gen(function*() {
        assertPinned("Firefox", (yield* Browser.Browser).info.version, firefox.version)
        const { origin, received } = yield* server
        const page = yield* Browser.newPage()
        yield* page.goto(`${origin}/`)

        const answered = yield* NetworkRequest.next(page, { url: `${origin}/answered` })
        yield* page.evaluateInMainWorld(async () => (await fetch("/answered")).status)
        const answeredSent = yield* NetworkRequest.headersSent(page, yield* answered).pipe(Deadline.within("1 second"))
        assert.deepStrictEqual({ ...answeredSent }, { ...received.get("/answered") })

        const dropped = yield* NetworkRequest.next(page, { url: `${origin}/drop` })
        yield* page.evaluateInMainWorld(async () => fetch("/drop").then(() => "answered", () => "failed"))
        const droppedSent = yield* NetworkRequest.headersSent(page, yield* dropped).pipe(Deadline.within("1 second"))
        assert.deepStrictEqual({ ...droppedSent }, { ...received.get("/drop") })
      })))
  })
})
