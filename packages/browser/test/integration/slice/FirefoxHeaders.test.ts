/** Firefox's sent headers against the headers a server received: answered, failed, routed, fulfilled and redirected. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Deadline, NetworkRequest, NetworkResponse, Route } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import * as Effect from "effect/Effect"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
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

    it.effect("headersSent has a route's header change, and a fulfilled request's are its event's", () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin, received } = yield* server
        const page = yield* Browser.newPage()
        yield* page.goto(`${origin}/`)
        yield* page.route(`${origin}/routed`, () => Route.continueWith(HttpClientRequest.setHeader("x-routed", "yes")))
        yield* page.route(`${origin}/stubbed`, () => Route.fulfill(HttpServerResponse.text("stubbed")))

        const routed = yield* NetworkRequest.next(page, { url: `${origin}/routed` })
        yield* page.evaluateInMainWorld(async () => (await fetch("/routed")).status)
        const routedSent = yield* NetworkRequest.headersSent(page, yield* routed).pipe(Deadline.within("1 second"))
        assert.strictEqual(routedSent["x-routed"], "yes")
        assert.deepStrictEqual({ ...routedSent }, { ...received.get("/routed") })

        const stubbed = yield* NetworkRequest.next(page, { url: `${origin}/stubbed` })
        yield* page.evaluateInMainWorld(async () => (await fetch("/stubbed")).text())
        const request = yield* stubbed
        const stubbedSent = yield* NetworkRequest.headersSent(page, request).pipe(Deadline.within("1 second"))
        assert.isFalse(received.has("/stubbed"))
        assert.deepStrictEqual({ ...stubbedSent }, { ...request.headers })
      })))
    it.effect("headersSent includes network additions after a route fulfills a redirect", () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin, received } = yield* server
        const page = yield* Browser.newPage()
        yield* page.goto(`${origin}/`)
        yield* page.route(
          `${origin}/synthetic-redirect`,
          () =>
            Route.fulfill(HttpServerResponse.empty({ status: 302, headers: { location: `${origin}/after-fulfilled` } }))
        )
        const followed = yield* NetworkRequest.next(page, { url: `${origin}/after-fulfilled` })
        const response = yield* NetworkResponse.next(page, { url: `${origin}/after-fulfilled` })
        yield* page.evaluateInMainWorld(async () => (await fetch("/synthetic-redirect")).text())
        assert.strictEqual((yield* response).servedBy, "network")
        const sent = yield* NetworkRequest.headersSent(page, yield* followed).pipe(Deadline.within("1 second"))
        assert.isFalse(received.has("/synthetic-redirect"))
        assert.isTrue(received.has("/after-fulfilled"))
        assert.deepStrictEqual({ ...sent }, { ...received.get("/after-fulfilled") })
      })))
  })
})
