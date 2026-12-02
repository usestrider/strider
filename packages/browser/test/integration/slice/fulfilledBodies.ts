/** The bodies of responses a route fulfilled, read back through a response subscription. */
import { assert, describe, layer } from "@effect/vitest"
import { type Browser, NetworkResponse, Route } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import type * as Layer from "effect/Layer"
import * as http from "node:http"
import * as SharedContext from "./sharedContext.ts"

const timeout = 60_000
const site = Effect.gen(function*() {
  const server = http.createServer((request, response) => {
    if (request.url === "/styled") {
      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
      response.end(`<link rel="stylesheet" href="/missing.css">`)
    } else {
      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
      response.end(`<title>${request.url}</title>`)
    }
  })
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      server.closeAllConnections()
      server.close()
    })
  )
  yield* Effect.promise(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)))
  const address = server.address()
  assert(address !== null && typeof address !== "string")
  return `http://127.0.0.1:${address.port}`
})

export const fulfilledBodies = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} fulfilled bodies`, () => {
    layer(SharedContext.layer(backend), { excludeTestServices: true, timeout })((raw) => {
      const it = SharedContext.guard(raw)

      for (const status of [200, 404, 500]) {
        it.effect(
          `reads the body of a fetch a route fulfilled with status ${status}`,
          () =>
            Effect.gen(function*() {
              const origin = yield* site
              const page = yield* SharedContext.newPage
              yield* page.goto(`${origin}/start`, { waitUntil: "load" })
              yield* page.route(`${origin}/data`, () =>
                Route.fulfill(HttpServerResponse.text(`{"status":${status}}`, {
                  status,
                  contentType: "application/json"
                })))
              const responded = yield* NetworkResponse.next(page, {
                url: `${origin}/data`,
                body: (message) => message.text
              })
              const read = yield* page.evaluateInMainWorld(() => fetch("/data").then((r) => r.text()))
              assert.strictEqual(read, `{"status":${status}}`)
              const response = yield* responded
              assert.strictEqual(response.status, status)
              assert.strictEqual(response.body, `{"status":${status}}`)
            }),
          timeout
        )
      }

      it.effect(
        "reads the body of a document a route fulfilled",
        () =>
          Effect.gen(function*() {
            const origin = yield* site
            const page = yield* SharedContext.newPage
            yield* page.route(`${origin}/document`, () =>
              Route.fulfill(HttpServerResponse.text(`{"foo":"bar"}`, { contentType: "application/json" })))
            const responded = yield* NetworkResponse.next(page, {
              url: `${origin}/document`,
              body: (message) =>
                message.text
            })
            yield* page.goto(`${origin}/document`, { waitUntil: "load" })
            const response = yield* responded
            assert.strictEqual(response.status, 200)
            assert.strictEqual(response.body, `{"foo":"bar"}`)
          }),
        timeout
      )

      it.effect(
        "reads the body of a stylesheet a route fulfilled with status 404",
        () =>
          Effect.gen(function*() {
            const origin = yield* site
            const page = yield* SharedContext.newPage
            yield* page.route(`${origin}/missing.css`, () =>
              Route.fulfill(HttpServerResponse.text("fulfilled missing", { status: 404, contentType: "text/plain" })))
            const responded = yield* NetworkResponse.next(page, {
              url: `${origin}/missing.css`,
              body: (message) =>
                message.text
            })
            yield* page.goto(`${origin}/styled`, { waitUntil: "load" })
            const response = yield* responded
            assert.strictEqual(response.status, 404)
            assert.strictEqual(response.body, "fulfilled missing")
          }),
        timeout
      )
    })
  })
