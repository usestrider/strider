/** Native size accounting and context isolation through the public API. */
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Har, NetworkRequest, NetworkResponse, type Page, Route } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as fs from "node:fs"
import * as http from "node:http"
import * as http2 from "node:http2"
import * as os from "node:os"
import * as path from "node:path"
import { gzipSync } from "node:zlib"
import * as Handles from "../../../src/internal/handles.ts"
import { countsResponseHeadersBeforeFailure, fullySupports, supports } from "./capabilities.ts"
import * as SharedContext from "./sharedContext.ts"

const text = "x".repeat(4096)
const compressed = gzipSync(text)
// What each path's body is without its transfer framing, and the bytes chunked framing adds to it on the wire:
// the chunk's hex size line, its CRLF, and the `0\r\n\r\n` terminator
const entity: Record<string, number> = {
  "/fixed": compressed.length,
  "/chunked": compressed.length,
  "/empty": 0,
  "/chunked-empty": 0
}
const framing: Record<string, number> = {
  "/fixed": 0,
  "/chunked": `${compressed.length.toString(16)}\r\n\r\n0\r\n\r\n`.length,
  "/empty": 0,
  "/chunked-empty": "0\r\n\r\n".length
}
const site = Effect.gen(function*() {
  let hits = 0
  let revalidated = 0
  const sent: Array<readonly [string, number]> = []
  let release: (() => void) | undefined
  const server = http.createServer((request, response) => {
    if (request.url === "/redirect") {
      response.writeHead(302, { location: "/stream" })
      response.end()
    } else if (request.url === "/stream" || request.url === "/broken") {
      response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" })
      response.write("first")
      release = request.url === "/broken" ? () => response.destroy() : () => response.end("last")
    } else if (request.url === "/fixed" || request.url === "/chunked") {
      response.writeHead(200, {
        "content-type": "text/plain",
        "content-encoding": "gzip",
        "cache-control": "no-store",
        ...(request.url === "/fixed" ? { "content-length": compressed.length } : {})
      })
      response.end(compressed)
    } else if (request.url === "/plain") {
      // A body the size of the limit the BodyLimit case sets, sent as it is, with headers beside it
      response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store", "content-length": 100 })
      response.end("y".repeat(100))
    } else if (request.url === "/empty") {
      response.writeHead(200, { "content-length": 0, "cache-control": "no-store" })
      response.end()
    } else if (request.url === "/chunked-empty") {
      // No Content-Length, so Node sends the empty body chunked: only the terminator
      response.writeHead(200, { "cache-control": "no-store" })
      response.end()
    } else if (request.url === "/revalidate-script") {
      if (request.headers["if-none-match"] === "\"v1\"") revalidated++
      sent.push(["script", request.headers["if-none-match"] === "\"v1\"" ? 304 : 200])
      response.writeHead(request.headers["if-none-match"] === "\"v1\"" ? 304 : 200, {
        "content-type": "text/javascript",
        "cache-control": "no-cache",
        etag: "\"v1\""
      })
      response.end(request.headers["if-none-match"] === "\"v1\"" ? undefined : "globalThis.revalidated = true")
    } else if (request.url === "/revalidate-page") {
      if (request.headers["if-none-match"] === "\"p1\"") revalidated++
      sent.push(["document", request.headers["if-none-match"] === "\"p1\"" ? 304 : 200])
      response.writeHead(request.headers["if-none-match"] === "\"p1\"" ? 304 : 200, {
        "content-type": "text/html",
        "cache-control": "no-cache",
        etag: "\"p1\""
      })
      response.end(request.headers["if-none-match"] === "\"p1\"" ? undefined : "<title>revalidated</title>")
    } else if (request.url === "/cache-script") {
      hits++
      response.writeHead(200, { "content-type": "text/javascript", "cache-control": "max-age=3600" })
      response.end("globalThis.cacheLoads = (globalThis.cacheLoads || 0) + 1")
    } else response.end("<title>sizes</title>")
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
  return {
    origin: `http://127.0.0.1:${address.port}`,
    hits: () => hits,
    revalidated: () => revalidated,
    sent: () => sent,
    release: () => {
      assert(release !== undefined)
      release()
    }
  }
})

// A test-only terminal fact barrier: sizes itself must remain an immediate read, and tests must
// not enable body capture to wait (stock WebKit does not retain content for empty responses).
const ended = (page: Page.ObservedPage, request: NetworkRequest.NetworkRequest) =>
  Deferred.await(Option.getOrThrow(Handles.page(page).runtime.model.hop(request.hop)).end).pipe(
    Effect.timeout("5 seconds")
  )

// Whether the backend counts a path's body. Every backend counts these HTTP/1.1 bodies where they have no content
// coding or no chunked framing; where it counts bodies only in part, it has no count of a content-coded one sent
// chunked or over HTTP/2 or HTTP/3
const bodyCounted = Effect.fnUntraced(function*(path: string) {
  assert.isTrue(yield* supports("network.sizes.responseHeaders"), "network.sizes.responseHeaders")
  assert.isTrue(yield* supports("network.sizes.responseBody"), "network.sizes.responseBody")
  return path !== "/chunked" || (yield* fullySupports("network.sizes.responseBody"))
})

export const requestSizes = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} request sizes`, () => {
    layer(SharedContext.layer(backend), { excludeTestServices: true, timeout: 60_000 })((suite) => {
      const it = SharedContext.guard(suite)
      it.effect("counts an HTTP/2 compressed body without frame bytes", () =>
        Effect.gen(function*() {
          const fixture = (name: string) =>
            fs.readFileSync(path.join(import.meta.dirname, "../../fixtures/client-certificates", name))
          const server = http2.createSecureServer({ key: fixture("server-key.pem"), cert: fixture("server.pem") })
          const sessions = new Set<http2.ServerHttp2Session>()
          server.on("session", (session) => {
            sessions.add(session)
            session.on("close", () => sessions.delete(session))
          })
          server.on("stream", (stream: http2.ServerHttp2Stream) => {
            stream.respond({
              ":status": 200,
              "content-type": "text/plain",
              "content-encoding": "gzip",
              "cache-control": "no-store"
            })
            stream.end(compressed)
          })
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              for (const session of sessions) session.destroy()
              server.close()
            })
          )
          yield* Effect.promise(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)))
          const address = server.address()
          assert(address !== null && typeof address !== "string")
          const url = `https://127.0.0.1:${address.port}/`
          const context = yield* Browser.newContext({ requestSizes: true, acceptInsecureCerts: true })
          const page = yield* context.newPage
          const sent = yield* NetworkRequest.next(page, { url })
          yield* page.goto(url, { waitUntil: "load" })
          const request = yield* sent
          yield* ended(page, request)
          const sizes = yield* NetworkRequest.sizes(page, request)
          if (yield* supports("network.sizes.responseBody")) {
            if (Option.isSome(sizes.responseBodySize)) {
              assert.strictEqual(sizes.responseBodySize.value, compressed.length)
            } else assert.isFalse(yield* fullySupports("network.sizes.responseBody"))
          }
        }).pipe(Effect.scoped), 60_000)

      it.effect(
        "distinguishes compressed entity, transferred and decoded bytes, including known empty bodies",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const context = yield* Browser.newContext({ requestSizes: true })
            const page = yield* context.newPage
            yield* page.goto(served.origin, { waitUntil: "load" })
            for (const path of Object.keys(entity)) {
              const sent = yield* NetworkRequest.next(page, { url: served.origin + path })
              yield* page.evaluateInMainWorld(
                (path) =>
                  fetch(path, path === "/fixed" ? { method: "POST", body: "€" } : undefined).then((r) => r.text()),
                path
              )
              const original = yield* sent
              yield* ended(page, original)
              const sizes = yield* NetworkRequest.sizes(context, original)
              assert.isTrue(Option.isSome(sizes.responseTransferSize))
              if (yield* supports("network.sizes.decoded")) {
                assert.deepStrictEqual(
                  sizes.responseBodyDecodedSize,
                  Option.some(entity[path]! === 0 ? 0 : text.length)
                )
              } else assert.deepStrictEqual(sizes.responseBodyDecodedSize, Option.none())
              if (yield* supports("network.sizes.encoded")) {
                assert.deepStrictEqual(
                  sizes.responseBodyEncodedSize,
                  Option.some(entity[path]!)
                )
              } else assert.deepStrictEqual(sizes.responseBodyEncodedSize, Option.none())
              if (yield* bodyCounted(path)) {
                // The body's own length, content-coded, without the chunked framing it was sent in
                const body = Option.getOrThrow(sizes.responseBodySize)
                assert.strictEqual(body, entity[path]!, path)
                // The transfer counts every byte received, framing included
                assert.strictEqual(
                  Option.getOrThrow(sizes.responseTransferSize),
                  Option.getOrThrow(sizes.responseHeadersSize) + body + framing[path]!,
                  path
                )
              } else assert.deepStrictEqual(sizes.responseBodySize, Option.none())
              if (yield* supports("network.sizes.request")) {
                assert.isTrue(Option.isSome(sizes.requestHeadersSize), path)
              } else assert.deepStrictEqual(sizes.requestHeadersSize, Option.none())
              // Firefox counts a request's headers but not its body
              if (yield* fullySupports("network.sizes.request")) {
                assert.deepStrictEqual(sizes.requestBodySize, Option.some(path === "/fixed" ? 3 : 0))
              } else assert.deepStrictEqual(sizes.requestBodySize, Option.none())
            }
          }).pipe(Effect.scoped),
        60_000
      )

      it.effect(
        "writes a HAR's response sizes as the request's sizes count them, with the bytes decoding saved",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const context = yield* Browser.newContext({ requestSizes: true })
            const page = yield* context.newPage
            yield* page.goto(served.origin, { waitUntil: "load" })
            const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "strider-har-sizes-")), "sizes.har")
            const sizes = new Map<string, NetworkRequest.Sizes>()
            yield* Effect.scoped(Effect.gen(function*() {
              const har = yield* Har.record(page, { content: "embed", inFlightAtStop: "wait" })
              for (const path of Object.keys(entity)) {
                const sent = yield* NetworkRequest.next(page, { url: served.origin + path })
                yield* page.evaluateInMainWorld((path) => fetch(path).then((r) => r.text()), path)
                const original = yield* sent
                yield* ended(page, original)
                sizes.set(path, yield* NetworkRequest.sizes(context, original))
              }
              yield* har.entries.waitFor((count) => count >= Object.keys(entity).length)
              yield* har.exportHar(out)
            }))
            const entries: ReadonlyArray<{
              readonly request: { readonly url: string; readonly headersSize: number }
              readonly response: {
                readonly headersSize: number
                readonly bodySize: number
                readonly _transferSize: number
                readonly content: { readonly size: number; readonly compression?: number }
              }
            }> = JSON.parse(fs.readFileSync(out, "utf8")).log.entries
            for (const [path, counted] of sizes) {
              const entry = entries.find((entry) => entry.request.url === served.origin + path)
              assert(entry !== undefined, path)
              const { bodySize, _transferSize, content } = entry.response
              // The body's own length without its chunked framing, or -1 where the backend doesn't count it, as HAR
              // has it
              assert.strictEqual(bodySize, Option.getOrElse(counted.responseBodySize, () => -1), path)
              assert.strictEqual(bodySize, (yield* bodyCounted(path)) ? entity[path]! : -1, path)
              assert.strictEqual(_transferSize, Option.getOrElse(counted.responseTransferSize, () => -1), path)
              // The header blocks as the backend counted them on the wire, or -1 where it doesn't
              assert.strictEqual(
                entry.request.headersSize,
                Option.getOrElse(counted.requestHeadersSize, () => -1),
                `${path} request`
              )
              assert.strictEqual(
                entry.response.headersSize,
                Option.getOrElse(counted.responseHeadersSize, () => -1),
                `${path} response`
              )
              // Every backend counts a response's headers over this server's HTTP/1.1
              if (yield* supports("network.sizes.responseHeaders")) {
                assert.isAbove(entry.response.headersSize, 0, `${path} response`)
              }
              // Stock WebKit keeps no content for an empty response, so the HAR has no body to measure
              if (entity[path]! === 0) assert.include([0, -1], content.size, path)
              else assert.strictEqual(content.size, text.length, path)
              assert.strictEqual(
                content.compression,
                bodySize < 0 || content.size < 0 ? undefined : content.size - bodySize,
                path
              )
            }
          }).pipe(Effect.scoped),
        60_000
      )

      it.effect(
        "holds a response's body to BodyLimit without its headers",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(served.origin, { waitUntil: "load" })
            const read = Effect.fnUntraced(function*(limit: number) {
              const response = yield* NetworkResponse.next(page, {
                url: `${served.origin}/plain`,
                body: (message) => message.text
              }).pipe(NetworkResponse.withBodyLimit(limit))
              yield* page.evaluateInMainWorld(() => fetch("/plain").then((r) => r.text()))
              return yield* response
            })
            // The body is 100 bytes, and the response, headers and all, more than 120
            assert.strictEqual((yield* read(120)).body, "y".repeat(100))
            const error = yield* Effect.flip(read(99))
            assert(NetworkResponse.isResponseError(error), String(error))
            assert.deepInclude(error.reason, { _tag: "BodyUnavailable", why: "overLimit" })
            // A gzip body is held to the limit as sent, 38 bytes, not as decoded, 4096
            const gzipped = yield* NetworkResponse.next(page, {
              url: `${served.origin}/fixed`,
              body: (message) => message.text
            }).pipe(NetworkResponse.withBodyLimit(1000))
            yield* page.evaluateInMainWorld(() => fetch("/fixed").then((r) => r.text()))
            assert.strictEqual((yield* gzipped).body, text)
          }).pipe(Effect.scoped),
        60_000
      )

      it.effect(
        "keeps redirect hops and in-progress snapshots separate and never finalizes failed bodies",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const context = yield* Browser.newContext({ requestSizes: true })
            const page = yield* context.newPage
            yield* page.goto(served.origin, { waitUntil: "load" })
            const directory = fs.mkdtempSync(path.join(os.tmpdir(), "strider-har-failed-sizes-"))
            yield* Effect.addFinalizer(() => Effect.sync(() => fs.rmSync(directory, { recursive: true, force: true })))
            const har = yield* Har.record(page, { content: "omit" })
            for (const failed of [false, true]) {
              const requestPath = failed ? "/broken" : "/redirect"
              const sent = yield* NetworkRequest.next(page, { url: served.origin + (failed ? "/broken" : "/stream") })
              const first = failed ? undefined : yield* NetworkRequest.next(page, { url: served.origin + "/redirect" })
              const headers = yield* NetworkResponse.next(page, {
                url: served.origin + (failed ? "/broken" : "/stream")
              })
              const fetched = yield* page.evaluateInMainWorld(
                (path) => fetch(path).then((r) => r.text()).catch(() => "failed"),
                requestPath
              ).pipe(Effect.forkScoped)
              const original = yield* sent
              yield* headers
              const before = yield* NetworkRequest.sizes(page, original)
              assert.deepStrictEqual(before.responseTransferSize, Option.none())
              served.release()
              assert.strictEqual(yield* Fiber.join(fetched), failed ? "failed" : "firstlast")
              yield* ended(page, original)
              const after = yield* NetworkRequest.sizes(page, original)
              assert.deepStrictEqual(before.responseTransferSize, Option.none())
              if (failed) {
                assert.deepStrictEqual(after.responseTransferSize, Option.none())
                assert.deepStrictEqual(after.responseBodyDecodedSize, Option.none())
                // The response's headers arrived before its body was cut off, over HTTP/1.1
                assert.strictEqual(
                  Option.isSome(after.responseHeadersSize),
                  countsResponseHeadersBeforeFailure[name as keyof typeof countsResponseHeadersBeforeFailure],
                  "failed hop keeps the response header bytes counted before the failure"
                )
                const out = path.join(directory, "failed.har")
                yield* har.exportHar(out)
                const entries: ReadonlyArray<{
                  readonly request: { readonly url: string; readonly headersSize: number }
                  readonly response: { readonly headersSize: number }
                }> = JSON.parse(fs.readFileSync(out, "utf8")).log.entries
                const entry = entries.find((entry) => entry.request.url === served.origin + "/broken")
                assert(entry !== undefined)
                assert.deepStrictEqual(
                  [entry.request.headersSize, entry.response.headersSize],
                  [
                    Option.getOrElse(after.requestHeadersSize, () => -1),
                    Option.getOrElse(after.responseHeadersSize, () => -1)
                  ],
                  "failed hop retains native request and response header evidence"
                )
              } else {
                assert.isTrue(Option.isSome(after.responseTransferSize))
                const earlier = yield* NetworkRequest.sizes(page, yield* first!)
                assert.notDeepEqual(earlier, after)
              }
            }
          }).pipe(Effect.scoped),
        60_000
      )

      it.effect(
        "isolates omitted and enabled contexts and keeps cached network counts unavailable",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const off = yield* Browser.newContext()
            const on = yield* Browser.newContext({ requestSizes: true })
            const other = yield* off.newPage
            const page = yield* on.newPage
            for (const current of [other, page]) {
              yield* current.goto(served.origin, { waitUntil: "load" })
              const load = () =>
                current.evaluateInMainWorld(async () => {
                  await new Promise<void>((resolve, reject) => {
                    const script = document.createElement("script")
                    script.src = "/cache-script"
                    script.onload = () => resolve()
                    script.onerror = () => reject(new Error("script failed"))
                    document.head.append(script)
                  })
                })
              const sent = yield* NetworkRequest.next(current, { url: served.origin + "/cache-script" })
              yield* load()
              const request = yield* sent
              yield* ended(current, request)
              if (current === other) {
                const error = yield* NetworkRequest.sizes(current, request).pipe(Effect.flip)
                assert.deepInclude(error.reason, { _tag: "RequestUnavailable", why: "sizesNotEnabled" })
              } else {
                assert.isTrue(Option.isSome((yield* NetworkRequest.sizes(current, request)).responseTransferSize))
                const hits = served.hits()
                yield* load()
                assert.strictEqual(served.hits(), hits, "cache reuse does not reach the local server")
                const history = yield* NetworkRequest.history(current, { url: served.origin + "/cache-script" })
                const observed = history.entries.filter((r) => r.hop !== request.hop)
                // Some memory caches omit a request event altogether. Neither absence nor source labels imply zero.
                for (const cached of observed) {
                  const end = yield* ended(current, cached)
                  assert.strictEqual(end._tag, "Finished")
                  if (end._tag === "Finished") {
                    assert.deepStrictEqual(end.transferBytes, Option.none(), "cached finish transfer")
                    assert.deepStrictEqual(end.bodyBytes, Option.none(), "cached finish body")
                  }
                  assert.deepStrictEqual(
                    (yield* NetworkRequest.sizes(current, cached)).responseTransferSize,
                    Option.none()
                  )
                }
              }
            }
          }).pipe(Effect.scoped),
        60_000
      )
      it.effect(
        "leaves route-fulfilled finish counts unavailable without size collection",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(served.origin)
            yield* page.route("**/fulfilled", () => Route.fulfill(HttpServerResponse.text("hello")))
            const sent = yield* NetworkRequest.next(page, { url: served.origin + "/fulfilled" })
            yield* page.evaluateInMainWorld(() => fetch("/fulfilled").then((r) => r.text()))
            const end = yield* ended(page, yield* sent)
            assert.strictEqual(end._tag, "Finished")
            if (end._tag === "Finished") {
              assert.deepStrictEqual(end.transferBytes, Option.none(), "route finish transfer")
              assert.deepStrictEqual(end.bodyBytes, Option.none(), "route finish body")
            }
          }).pipe(Effect.scoped),
        60_000
      )

      it.effect("leaves revalidated transfer accounting unavailable", () =>
        Effect.gen(function*() {
          const served = yield* site
          const context = yield* Browser.newContext({ requestSizes: true })
          const page = yield* context.newPage
          yield* page.goto(served.origin, { waitUntil: "load" })
          for (let i = 0; i < 2; i++) {
            const sent = yield* NetworkRequest.next(page, { url: served.origin + "/revalidate-script" })
            yield* page.evaluateInMainWorld(async () => {
              await new Promise<void>((resolve, reject) => {
                const script = document.createElement("script")
                script.src = "/revalidate-script"
                script.onload = () => resolve()
                script.onerror = () => reject(new Error("script failed"))
                document.head.append(script)
              })
            })
            const request = yield* sent
            yield* ended(page, request)
            if (i === 1) {
              assert.strictEqual(served.revalidated(), 1, "the server actually answered a conditional request with 304")
              assert.deepStrictEqual((yield* NetworkRequest.sizes(page, request)).responseTransferSize, Option.none())
              const end = yield* ended(page, request)
              assert.strictEqual(end._tag, "Finished")
              if (end._tag === "Finished") {
                assert.deepStrictEqual(end.transferBytes, Option.none(), "revalidated finish transfer")
                assert.deepStrictEqual(end.bodyBytes, Option.none(), "revalidated finish body")
              }
            }
          }
        }).pipe(Effect.scoped), 60_000)

      it.effect("reports the status the server sent for a revalidated response", () =>
        Effect.gen(function*() {
          const served = yield* site
          const context = yield* Browser.newContext()
          const page = yield* context.newPage
          const statuses: Array<readonly [string, number, NetworkResponse.ServedBy]> = []
          // A document loaded, then reloaded
          for (let i = 0; i < 2; i++) {
            const arrived = yield* NetworkResponse.next(page, { url: served.origin + "/revalidate-page" })
            if (i === 0) yield* page.goto(served.origin + "/revalidate-page", { waitUntil: "load" })
            else yield* page.reload({ waitUntil: "load" })
            const response = yield* arrived
            statuses.push(["document", response.status, response.servedBy])
          }
          // A script loaded again, which the browser revalidates
          for (let i = 0; i < 2; i++) {
            const arrived = yield* NetworkResponse.next(page, { url: served.origin + "/revalidate-script" })
            yield* page.evaluateInMainWorld(async () => {
              await new Promise<void>((resolve, reject) => {
                const script = document.createElement("script")
                script.src = "/revalidate-script"
                script.onload = () => resolve()
                script.onerror = () => reject(new Error("script failed"))
                document.head.append(script)
              })
            })
            const response = yield* arrived
            statuses.push(["script", response.status, response.servedBy])
          }
          // Chromium and Firefox revalidate the reloaded document; stock WebKit's reload fetches it again in full
          assert.deepStrictEqual(
            served.sent().slice(-1),
            [["script", 304]],
            "the server answered the script's conditional request with 304"
          )
          assert.deepStrictEqual(statuses, served.sent().map(([kind, status]) => [kind, status, "network"]))
        }).pipe(Effect.scoped), 60_000)

      it.effect(
        "accepts a route handler's request for timing, sizes, failure and redirect links",
        () =>
          Effect.gen(function*() {
            const server = http.createServer((request, response) => {
              if (request.url === "/routed-redirect") {
                response.writeHead(302, { location: "/routed-target", "cache-control": "no-store" })
                response.end()
              } else {
                response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" })
                response.end(request.url === "/routed-target" ? "routed" : "<title>routed</title>")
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
            const origin = `http://127.0.0.1:${address.port}`
            const context = yield* Browser.newContext({ requestTiming: true, requestSizes: true })
            const page = yield* context.newPage
            yield* page.goto(origin)
            const kept = yield* Deferred.make<NetworkRequest.NetworkRequest>()
            yield* page.route(
              `${origin}/routed-redirect`,
              ({ request }) => Deferred.succeed(kept, request).pipe(Effect.andThen(Route.continue))
            )
            const firstSent = yield* NetworkRequest.next(page, { url: `${origin}/routed-redirect` })
            const lastSent = yield* NetworkRequest.next(page, { url: `${origin}/routed-target` })
            const fetched = yield* page.evaluateInMainWorld(async () => (await fetch("/routed-redirect")).text())
            assert.strictEqual(fetched, "routed")
            const first = yield* firstSent
            const last = yield* lastSent
            yield* ended(page, first)
            yield* ended(page, last)
            const routed = yield* Deferred.await(kept)
            assert.strictEqual(routed.hop, first.hop)
            assert.deepStrictEqual(
              yield* NetworkRequest.timing(page, routed),
              yield* NetworkRequest.timing(page, first),
              "timing"
            )
            assert.deepStrictEqual(
              yield* NetworkRequest.sizes(page, routed),
              yield* NetworkRequest.sizes(page, first),
              "sizes"
            )
            assert.deepStrictEqual(yield* NetworkRequest.failure(page, routed), Option.none(), "failure")
            const links = yield* NetworkRequest.redirects(page)
            assert.deepStrictEqual(yield* links.from(routed), Option.none(), "from")
            assert.strictEqual(Option.getOrThrow(yield* links.to(routed)).hop, last.hop, "to")
            assert.strictEqual(Option.getOrThrow(yield* links.from(last)).hop, first.hop)
          }).pipe(Effect.scoped),
        60_000
      )
    })
  })
