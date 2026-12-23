/** A header field a response sends more than once, as each backend reports it and as a route fulfills it. */
import { assert, describe, layer } from "@effect/vitest"
import { Browser, NetworkResponse, Route } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import type * as Layer from "effect/Layer"
import * as http from "node:http"
import type * as net from "node:net"

const expires = "Expires=Wed, 21 Oct 2037 07:28:00 GMT"

// Node writes a flat list of names and values as it is: each repeat a field of its own, in the case given
const handler: http.RequestListener = (request, response) => {
  if (request.url === "/framing") {
    const port = (request.socket.localPort ?? 0).toString()
    response.writeHead(200, ["Content-Type", "text/html"])
    response.end(`<title>framing</title><iframe src="http://localhost:${port}/cookies"></iframe>`)
    return
  }
  if (request.url === "/cookies") {
    response.writeHead(200, ["Content-Type", "text/html", "Set-Cookie", `a=b; ${expires}`, "Set-Cookie", "c=d"])
  } else {
    response.writeHead(200, ["Content-Type", "text/html", "X-Dup", "v1", "x-dup", "v2", "X-DUP", "v3"])
  }
  response.end("<title>repeated</title>")
}

/** A plain HTTP server on 127.0.0.1 that sends repeated fields; its origin. */
const serve = Effect.acquireRelease(
  Effect.callback<http.Server>((resume) => {
    const server = http.createServer(handler)
    server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)))
  }),
  (server) =>
    Effect.callback<void>((resume) => {
      server.closeAllConnections()
      server.close(() => resume(Effect.void))
    })
).pipe(Effect.map((server) => `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`))

export const repeatedHeaders = (
  name: "Chromium" | "Firefox" | "WebKit",
  backend: Layer.Layer<Browser.Browser, unknown>
) =>
  describe(`${name} repeated header fields`, () => {
    layer(backend, { excludeTestServices: true, timeout: 60_000 })((it) => {
      it.effect("reads two Set-Cookie fields as one line each, a comma in a value kept", () =>
        Effect.gen(function*() {
          const origin = yield* serve
          const page = yield* Browser.newPage()
          const response = yield* NetworkResponse.next(page, { url: `${origin}/cookies` })
          yield* page.goto(`${origin}/cookies`)
          const received = yield* response
          assert.strictEqual(received.headers["set-cookie"], `a=b; ${expires}\nc=d`)
          assert.deepStrictEqual(
            received.headerFields.filter((field) => field.name.toLowerCase() === "set-cookie").map((field) =>
              field.value
            ),
            [`a=b; ${expires}`, "c=d"]
          )
        }).pipe(Effect.scoped))

      // A cross-site frame runs in a process of its own on Chromium, whose target attaches while its document loads
      it.effect("reads two Set-Cookie fields of a cross-site frame's document", () =>
        Effect.gen(function*() {
          const origin = yield* serve
          const crossSite = origin.replace("127.0.0.1", "localhost")
          const page = yield* Browser.newPage()
          const response = yield* NetworkResponse.next(page, { url: `${crossSite}/cookies` })
          yield* page.goto(`${origin}/framing`)
          const received = yield* response
          assert.strictEqual(received.headers["set-cookie"], `a=b; ${expires}\nc=d`)
          assert.deepStrictEqual(
            received.headerFields.filter((field) => field.name.toLowerCase() === "set-cookie").map((field) =>
              field.value
            ),
            [`a=b; ${expires}`, "c=d"]
          )
        }).pipe(Effect.scoped))

      it.effect("joins a field sent three times, in different cases, with commas in order", () =>
        Effect.gen(function*() {
          const origin = yield* serve
          const page = yield* Browser.newPage()
          const response = yield* NetworkResponse.next(page, { url: `${origin}/dup` })
          yield* page.goto(`${origin}/dup`)
          assert.strictEqual((yield* response).headers["x-dup"], "v1, v2, v3")
        }).pipe(Effect.scoped))

      it.effect("navigates to a routed response that sets two cookies", () =>
        Effect.gen(function*() {
          const origin = yield* serve
          const page = yield* Browser.newPage()
          yield* page.route(`${origin}/fulfilled`, () =>
            Route.fulfill(
              HttpServerResponse.text("<title>fulfilled</title>", { contentType: "text/html" }).pipe(
                HttpServerResponse.setCookieUnsafe("a", "b", { path: "/" }),
                HttpServerResponse.setCookieUnsafe("c", "d", { path: "/" })
              )
            ))
          yield* page.goto(`${origin}/fulfilled`, { waitUntil: "load" })
          assert.strictEqual(yield* page.evaluateInMainWorld(() => document.title), "fulfilled")
        }).pipe(Effect.scoped))
    })
  })
