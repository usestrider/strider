/**
 * The bodies of responses a route fulfilled, read back through a response subscription, and of a server's body that
 * doesn't decode.
 */
import { assert, describe, layer } from "@effect/vitest"
import { type Browser, NetworkResponse, Route } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import type * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"
import * as http from "node:http"
import { gzipSync } from "node:zlib"
import { fullySupports } from "./capabilities.ts"
import * as SharedContext from "./sharedContext.ts"

const timeout = 60_000
/** Serves the cases' pages. `/late` hands `late` what answers it, as it arrives. */
const serve = Effect.fnUntraced(function*(late?: Deferred.Deferred<() => void>) {
  const server = http.createServer((request, response) => {
    if (request.url === "/styled") {
      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
      response.end(`<link rel="stylesheet" href="/missing.css">`)
    } else if (request.url === "/late") {
      assert(late !== undefined)
      Deferred.doneUnsafe(
        late,
        Effect.succeed(() => {
          response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" })
          response.end("late")
        })
      )
    } else if (request.url === "/undecodable") {
      // Says gzip and isn't, and is cacheable, so a browser can answer a second fetch from its cache
      response.writeHead(200, {
        "content-type": "text/plain",
        "content-encoding": "gzip",
        "cache-control": "max-age=600"
      })
      response.end("not gzip")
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

const site = serve()

export const fulfilledBodies = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} fulfilled bodies`, () => {
    layer(SharedContext.layer(backend), { excludeTestServices: true, timeout })((raw) => {
      const it = SharedContext.guard(raw)

      it.effect(
        "reads the fulfilled final hop after a fulfilled redirect",
        () =>
          Effect.gen(function*() {
            if (!(yield* fullySupports("interception.redirects"))) return
            const origin = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(`${origin}/start`, { waitUntil: "load" })
            yield* page.route(`${origin}/redirect`, () =>
              Route.fulfill(HttpServerResponse.text("redirect body", {
                status: 302,
                headers: { location: `${origin}/final` }
              })))
            yield* page.route(`${origin}/final`, () => Route.fulfill(HttpServerResponse.text("final body")))
            const responded = yield* NetworkResponse.next(page, {
              url: `${origin}/final`,
              body: (message) => message.text
            })
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => fetch("/redirect").then((r) => r.text())),
              "final body"
            )
            assert.strictEqual((yield* responded).body, "final body")
          }),
        timeout
      )

      it.effect(
        "streams a response-phase fulfill or the server body when fulfillment is refused",
        () =>
          Effect.gen(function*() {
            const origin = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(`${origin}/start`, { waitUntil: "load" })
            yield* page.route(`${origin}/data`, () => Route.fulfill(HttpServerResponse.text("route body")), {
              phase: "response"
            })
            const responded = yield* NetworkResponse.next(page, { url: `${origin}/data`, body: "stream" })
            const reading = yield* responded.pipe(
              Effect.flatMap((response) => response.body.pipe(Stream.decodeText(), Stream.mkString)),
              Effect.forkChild
            )
            const expected = (yield* fullySupports("interception.responseFulfill"))
              ? "route body"
              : "<title>/data</title>"
            assert.strictEqual(yield* page.evaluateInMainWorld(() => fetch("/data").then((r) => r.text())), expected)
            assert.strictEqual(yield* Fiber.join(reading), expected)
          }),
        timeout
      )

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
        "reads the body of a fetch a route fulfilled gzip-encoded, decoded",
        () =>
          Effect.gen(function*() {
            const origin = yield* site
            const page = yield* SharedContext.newPage
            const text = "compressed text ".repeat(8)
            yield* page.goto(`${origin}/start`, { waitUntil: "load" })
            yield* page.route(`${origin}/data`, () =>
              Route.fulfill(HttpServerResponse.uint8Array(gzipSync(text), {
                contentType: "text/plain",
                headers: { "content-encoding": "gzip" }
              })))
            const responded = yield* NetworkResponse.next(page, {
              url: `${origin}/data`,
              body: (message) => message.text
            })
            assert.strictEqual(yield* page.evaluateInMainWorld(() => fetch("/data").then((r) => r.text())), text)
            assert.strictEqual((yield* responded).body, text)
          }),
        timeout
      )

      it.effect(
        "holds a fulfilled gzip body to BodyLimit and reports overLimit when it exceeds it",
        () =>
          Effect.gen(function*() {
            const origin = yield* site
            const page = yield* SharedContext.newPage
            const url = `${origin}/large`
            const text = "x".repeat(4096)
            yield* page.goto(`${origin}/start`, { waitUntil: "load" })
            yield* page.route(url, () =>
              Route.fulfill(HttpServerResponse.uint8Array(gzipSync(text), {
                contentType: "text/plain",
                headers: { "content-encoding": "gzip" }
              })))
            const read = Effect.fnUntraced(function*(limit: number) {
              const responded = yield* NetworkResponse.next(page, {
                url,
                body: (message) => message.text
              }).pipe(NetworkResponse.withBodyLimit(limit))
              assert.strictEqual(yield* page.evaluateInMainWorld((url) => fetch(url).then((r) => r.text()), url), text)
              return yield* responded.pipe(Effect.match({
                onSuccess: (response) => response.body.length,
                onFailure: (error) => {
                  assert(NetworkResponse.isResponseError(error), String(error))
                  assert(error.reason._tag === "BodyUnavailable", String(error))
                  return error.reason.why
                }
              }))
            })
            // The route gives 38 bytes. Where the browser counts the encoded body, it fits the second limit.
            const encoded = yield* fullySupports("network.sizes.encoded")
            assert.deepStrictEqual(
              [yield* Effect.scoped(read(12)), yield* Effect.scoped(read(1000))],
              ["overLimit", encoded ? text.length : "overLimit"]
            )
          }),
        timeout
      )

      it.effect(
        "reads the body of a document a route fulfilled",
        () =>
          Effect.gen(function*() {
            const origin = yield* site
            const page = yield* SharedContext.newPage
            yield* page.route(
              `${origin}/document`,
              () => Route.fulfill(HttpServerResponse.text(`{"foo":"bar"}`, { contentType: "application/json" }))
            )
            const responded = yield* NetworkResponse.next(page, {
              url: `${origin}/document`,
              body: (message) => message.text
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
            yield* page.route(
              `${origin}/missing.css`,
              () =>
                Route.fulfill(HttpServerResponse.text("fulfilled missing", { status: 404, contentType: "text/plain" }))
            )
            const responded = yield* NetworkResponse.next(page, {
              url: `${origin}/missing.css`,
              body: (message) => message.text
            })
            yield* page.goto(`${origin}/styled`, { waitUntil: "load" })
            const response = yield* responded
            assert.strictEqual(response.status, 404)
            assert.strictEqual(response.body, "fulfilled missing")
          }),
        timeout
      )

      it.effect(
        "reads the body of a request already under way",
        () =>
          Effect.gen(function*() {
            const late = yield* Deferred.make<() => void>()
            const origin = yield* serve(late)
            const page = yield* SharedContext.newPage
            yield* page.goto(`${origin}/start`, { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              ;(globalThis as any).late = fetch("/late").then((r) => r.text())
            })
            const release = yield* Deferred.await(late)
            const responded = yield* NetworkResponse.next(page, {
              url: `${origin}/late`,
              body: (message) => message.text
            })
            release()
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => (globalThis as any).late as Promise<string>),
              "late"
            )
            assert.strictEqual((yield* responded).body, "late")
          }),
        timeout
      )

      it.effect(
        "fails a server's body that doesn't decode as failed, fetched and then cached",
        () =>
          Effect.gen(function*() {
            const origin = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(`${origin}/start`, { waitUntil: "load" })
            for (let fetched = 0; fetched < 2; fetched++) {
              const responded = yield* NetworkResponse.next(page, {
                url: `${origin}/undecodable`,
                body: (message) => message.text
              })
              const read = yield* page.evaluateInMainWorld(() =>
                fetch("/undecodable").then((r) => r.text()).catch(() => null)
              )
              // A browser that hands the page the bytes as they are hands the subscription the same
              if (read !== null) {
                assert.strictEqual((yield* responded).body, read)
                continue
              }
              const error = yield* Effect.flip(responded)
              assert(NetworkResponse.isResponseError(error))
              assert.deepInclude(error.reason, { _tag: "BodyUnavailable", why: "failed" })
            }
          }),
        timeout
      )
    })
  })
