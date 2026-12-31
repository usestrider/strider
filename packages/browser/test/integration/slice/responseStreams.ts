/** Response bodies read as a stream of chunks through the public API. */
import { assert, describe, layer } from "@effect/vitest"
import { type Browser, Expect, NetworkRequest, NetworkResponse, type Page } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Stream from "effect/Stream"
import * as http from "node:http"
import { site as frames } from "../adapter/harness.ts"
import { fullySupports, keepsCachedResponseBody, status, supports } from "./capabilities.ts"
import * as SharedContext from "./sharedContext.ts"

const timeout = 60_000
const documentPrefix = `<!doctype html><!--${" ".repeat(4096)}--><p>first</p>`
/** Text bodies whose bytes don't survive a decode to a string and back as UTF-8. */
const textBodies = {
  "/invalid-utf8": { type: "text/plain", bytes: [0x61, 0xff, 0xfe, 0x80, 0x62] },
  "/windows-1252": { type: "text/plain; charset=windows-1252", bytes: [0x63, 0x61, 0x66, 0xe9] }
} as const
const site = Effect.gen(function*() {
  const releases = new Map<string, () => void>()
  const writes = new Map<string, (text: string) => void>()
  const pending = yield* Deferred.make<void>()
  let stylesheets = 0
  const server = http.createServer((request, response) => {
    if (request.url === "/document-empty") {
      response.writeHead(204)
      response.end()
    } else if (request.url === "/document-download") {
      response.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-disposition": "attachment; filename=\"body.bin\""
      })
      response.end("download")
    } else if (request.url === "/document-failure") {
      response.destroy()
    } else if (request.url?.startsWith("/redirect?")) {
      response.writeHead(302, { location: new URL(request.url, "http://localhost").searchParams.get("to")! })
      response.end()
    } else if (request.url === "/document-held" || request.url === "/document-broken") {
      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
      response.write(documentPrefix)
      releases.set(
        request.url,
        request.url === "/document-broken" ? () => response.destroy() : () => response.end("last")
      )
    } else if (request.url === "/held.css") {
      response.writeHead(200, { "content-type": "text/css", "cache-control": "no-store" })
      response.write("body { color: red }")
      releases.set(request.url, () => response.end(" p { color: blue }"))
    } else if (request.url === "/held" || request.url === "/broken") {
      response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" })
      response.write("first")
      writes.set(request.url, (text) => {
        response.write(text)
      })
      releases.set(request.url, request.url === "/broken" ? () => response.destroy() : () => response.end("last"))
    } else if (request.url === "/styled") {
      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
      response.end(`<link rel="stylesheet" href="/cached.css"><title>styled</title>`)
    } else if (request.url === "/cached.css") {
      // Cacheable, so a reload serves it from the browser's cache
      stylesheets++
      response.writeHead(200, { "content-type": "text/css", "cache-control": "public, max-age=10031518" })
      response.end("body { color: red }")
    } else if (request.url !== undefined && request.url in textBodies) {
      const body = textBodies[request.url as keyof typeof textBodies]
      response.writeHead(200, { "content-type": body.type, "cache-control": "no-store" })
      response.end(Buffer.from(body.bytes))
    } else if (request.url === "/pending") {
      releases.set(request.url, () => {
        response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" })
        response.end("firstlast")
      })
      Deferred.doneUnsafe(pending, Effect.void)
    } else if (request.url === "/whole") {
      response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" })
      response.end("whole body")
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
  yield* Effect.promise(() => new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve)))
  const address = server.address()
  assert(address !== null && typeof address !== "string")
  return {
    origin: `http://127.0.0.1:${address.port}`,
    pending: Deferred.await(pending),
    stylesheets: () => stylesheets,
    write: (path: string, text: string) => {
      const write = writes.get(path)
      assert(write !== undefined)
      write(text)
    },
    release: (path: string, required = true) => {
      const release = releases.get(path)
      if (required) assert(release !== undefined, `${path} was requested`)
      releases.delete(path)
      writes.delete(path)
      release?.()
    }
  }
})

const open = Effect.fnUntraced(function*() {
  const served = yield* site
  const page = yield* SharedContext.newPage
  yield* page.goto(`${served.origin}/start`, { waitUntil: "load" })
  return { page, served }
})

/** Starts a fetch in the page without waiting for it; its text, or the failure, lands on `globalThis.read`. */
const request = (page: Page.Page, path: string) =>
  page.evaluateInMainWorld((path) => {
    ;(globalThis as { read?: Promise<string> }).read = fetch(path).then((r) => r.text()).catch((e) => `failed: ${e}`)
  }, path)
const read = (page: Page.Page) =>
  page.evaluateInMainWorld(() => (globalThis as unknown as { read: Promise<string> }).read)

const decode = (chunks: Iterable<Uint8Array>) => {
  const decoder = new TextDecoder()
  let text = ""
  for (const chunk of chunks) text += decoder.decode(chunk, { stream: true })
  return text + decoder.decode()
}

/** Keeps the server's last bytes held until a streaming backend has delivered the first bytes. */
const streamHeld = Effect.fnUntraced(function*(page: Page.Page, served: Effect.Success<typeof site>) {
  const next = yield* NetworkResponse.next(page, { url: "**/held", body: "stream" })
  yield* request(page, "/held")
  const response = yield* next.pipe(Effect.timeout("5 seconds"))
  if (yield* supports("network.bodyChunks")) {
    const first = yield* Stream.runHead(response.body).pipe(Effect.timeout("5 seconds"))
    assert.strictEqual(decode(Option.toArray(first)), "first")
    served.release("/held")
  } else {
    const all = yield* Stream.runCollect(response.body).pipe(Effect.forkScoped)
    served.release("/held")
    const chunks = yield* Fiber.join(all)
    assert.strictEqual(chunks.length, 1)
    assert.strictEqual(decode(chunks), "firstlast")
  }
  assert.strictEqual(yield* read(page), "firstlast")
})

export const responseStreams = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} response streams`, () => {
    layer(SharedContext.layer(backend), { excludeTestServices: true, timeout })((raw) => {
      const it = SharedContext.guard(raw)
      it.effect("reads a pending fetch after the first decoded subscription closes", () =>
        Effect.gen(function*() {
          if (!(yield* supports("network.bodyChunks"))) return
          const { page, served } = yield* open()
          yield* request(page, "/pending")
          yield* served.pending
          yield* Effect.scoped(
            Effect.asVoid(NetworkResponse.next(page, { url: "**/whole", body: (message) => message.text }))
          )
          const next = yield* NetworkResponse.next(page, { url: "**/pending", body: (message) => message.text })
          served.release("/pending")
          assert.strictEqual(yield* read(page), "firstlast")
          assert.strictEqual((yield* next).body, "firstlast")
        }), timeout)

      it.effect(
        "reads a pending fetch up to a later decoded subscription's larger limit",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("network.bodyChunks"))) return
            const { page, served } = yield* open()
            yield* request(page, "/pending")
            yield* served.pending
            yield* NetworkResponse.next(page, { url: "**/whole", body: (message) => message.text }).pipe(
              NetworkResponse.withBodyLimit(6),
              Effect.asVoid
            )
            const next = yield* NetworkResponse.next(page, { url: "**/pending", body: (message) => message.text }).pipe(
              NetworkResponse.withBodyLimit(10)
            )
            served.release("/pending")
            assert.strictEqual(yield* read(page), "firstlast")
            assert.strictEqual((yield* next).body, "firstlast")
          }),
        timeout
      )

      it.effect("reads a stream past a smaller decoded subscription's limit", () =>
        Effect.gen(function*() {
          if (!(yield* supports("network.bodyChunks"))) return
          const { page, served } = yield* open()
          const next = yield* NetworkResponse.next(page, { url: "**/held", body: "stream" }).pipe(
            NetworkResponse.withBodyLimit(10)
          )
          yield* request(page, "/held")
          const response = yield* next
          yield* NetworkResponse.next(page, { url: "**/whole", body: (message) => message.text }).pipe(
            NetworkResponse.withBodyLimit(6),
            Effect.asVoid
          )
          served.release("/held")
          assert.strictEqual(yield* read(page), "firstlast")
          assert.strictEqual(decode(yield* Stream.runCollect(response.body)), "firstlast")
        }), timeout)

      it.effect("reads a stream again after decoded collection starts between chunks", () =>
        Effect.gen(function*() {
          if (!(yield* supports("network.bodyChunks"))) return
          const { page, served } = yield* open()
          const next = yield* NetworkResponse.next(page, { url: "**/held", body: "stream" })
          yield* request(page, "/held")
          const response = yield* next
          const first = yield* Stream.runHead(response.body).pipe(Effect.timeout("5 seconds"))
          assert.strictEqual(decode(Option.toArray(first)), "first")
          yield* Effect.asVoid(NetworkResponse.next(page, { url: "**/whole", body: (message) => message.text }))
          served.release("/held")
          assert.strictEqual(yield* read(page), "firstlast")
          assert.strictEqual(decode(yield* Stream.runCollect(response.body)), "firstlast")
        }), timeout)

      it.effect(
        "streams a body that has finished loading whole",
        () =>
          Effect.gen(function*() {
            const { page } = yield* open()
            const next = yield* NetworkResponse.next(page, { url: "**/whole", body: "stream" })
            yield* request(page, "/whole")
            assert.strictEqual(yield* read(page), "whole body")
            const response = yield* next
            assert.strictEqual(response.status, 200)
            assert.strictEqual(decode(yield* Stream.runCollect(response.body)), "whole body")
          }),
        timeout
      )

      for (const [path, served] of Object.entries(textBodies)) {
        it.effect(
          `reads a text body as the bytes served: ${path}`,
          () =>
            Effect.gen(function*() {
              // Where the browser hands over a textual body as decoded text, the bytes are gone before Strider sees them.
              if (!(yield* fullySupports("network.responseBody.textBytes"))) {
                assert.strictEqual(yield* status("network.responseBody.textBytes"), "unsupported")
                return
              }
              const { page } = yield* open()
              const whole = yield* NetworkResponse.next(page, {
                url: `**${path}`,
                body: (message) => message.arrayBuffer
              })
              const streamed = yield* NetworkResponse.next(page, { url: `**${path}`, body: "stream" })
              yield* request(page, path)
              yield* read(page)
              assert.deepStrictEqual([...new Uint8Array((yield* whole).body)], [...served.bytes])
              const chunks = yield* Stream.runCollect((yield* streamed).body)
              assert.deepStrictEqual(chunks.flatMap((chunk) => [...chunk]), [...served.bytes])
            }),
          timeout
        )
      }

      it.effect(
        "reads the body of a stylesheet a reload serves from the browser's cache, or refuses it where none is kept",
        () =>
          Effect.gen(function*() {
            const { page, served } = yield* open()
            yield* page.goto(`${served.origin}/styled`, { waitUntil: "load" })
            const next = yield* NetworkResponse.next(page, { url: "**/cached.css", body: (message) => message.text })
            yield* page.reload({ waitUntil: "load" })
            const response = yield* Effect.result(next)
            assert.strictEqual(served.stylesheets(), 1, "the reload took the stylesheet from the cache")
            if (keepsCachedResponseBody[name as keyof typeof keepsCachedResponseBody]) {
              assert(Result.isSuccess(response), `read the body: ${Result.isFailure(response) ? response.failure : ""}`)
              assert.strictEqual(response.success.status, 200)
              assert.strictEqual(response.success.body, "body { color: red }")
            } else {
              // Nothing was evicted: the browser kept no body for a response its cache served
              assert(Result.isFailure(response), "the body of a cached response is refused")
              assert.instanceOf(response.failure, NetworkResponse.ResponseError)
              assert.deepInclude(response.failure.reason, { _tag: "BodyUnavailable", why: "notCollected" })
              assert.notInclude(response.failure.message, "service worker", "service-worker bodies can be collected")
            }
          }),
        timeout
      )

      it.effect(
        "delivers on arrival, and gives chunks before the response ends where the browser reports them",
        () =>
          Effect.gen(function*() {
            const { page, served } = yield* open()
            yield* streamHeld(page, served)
          }),
        timeout
      )

      it.effect(
        "resumes incremental streaming after cancelling a decoded subscription mid-transfer",
        () =>
          Effect.gen(function*() {
            const { page, served } = yield* open()
            yield* Effect.scoped(Effect.gen(function*() {
              const headers = yield* NetworkResponse.next(page, { url: "**/held" })
              const decoded = yield* NetworkResponse.next(page, { url: "**/held", body: (message) => message.text })
              const waiting = yield* decoded.pipe(Effect.forkChild({ startImmediately: true }))
              yield* request(page, "/held")
              assert.strictEqual((yield* headers).status, 200)
              assert.isUndefined(waiting.pollUnsafe())
              yield* Fiber.interrupt(waiting)
            }))
            served.release("/held")
            assert.strictEqual(yield* read(page), "firstlast")
            yield* streamHeld(page, served)
          }),
        timeout
      )

      it.effect(
        "streams a body whole where a decoded subscription keeps the page's bodies too",
        () =>
          Effect.gen(function*() {
            const { page, served } = yield* open()
            yield* Effect.asVoid(NetworkResponse.next(page, { url: "**/whole", body: (message) => message.text }))
            const next = yield* NetworkResponse.next(page, { url: "**/held", body: "stream" })
            yield* request(page, "/held")
            const response = yield* next.pipe(Effect.timeout("5 seconds"))
            const all = yield* Stream.runCollect(response.body).pipe(Effect.forkScoped)
            served.release("/held")
            assert.strictEqual(decode(yield* Fiber.join(all)), "firstlast")
            assert.strictEqual(yield* read(page), "firstlast")
          }),
        timeout
      )

      it.effect(
        "keeps every byte when decoded collection starts during a body stream",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("network.bodyChunks"))) return
            const { page, served } = yield* open()
            const next = yield* NetworkResponse.next(page, { url: "**/held", body: "stream" })
            yield* request(page, "/held")
            const response = yield* next
            const first = yield* Deferred.make<void>()
            const all = yield* response.body.pipe(
              Stream.tap(() => Deferred.succeed(first, undefined)),
              Stream.runCollect,
              Effect.forkScoped
            )
            yield* Deferred.await(first).pipe(Effect.timeout("5 seconds"))
            yield* Effect.asVoid(NetworkResponse.next(page, { url: "**/whole", body: (message) => message.text }))
            served.release("/held")
            assert.strictEqual(decode(yield* Fiber.join(all).pipe(Effect.timeout("5 seconds"))), "firstlast")
            assert.strictEqual(yield* read(page), "firstlast")
          }),
        timeout
      )

      it.effect(
        "keeps every byte when decoded collection starts before a body stream is read",
        () =>
          Effect.gen(function*() {
            const { page, served } = yield* open()
            const next = yield* NetworkResponse.next(page, { url: "**/held", body: "stream" })
            yield* request(page, "/held")
            const response = yield* next
            // The first chunk has come with the headers before the decoded subscription starts
            yield* Effect.sleep("300 millis")
            yield* Effect.asVoid(NetworkResponse.next(page, { url: "**/whole", body: (message) => message.text }))
            served.release("/held")
            assert.strictEqual(yield* read(page), "firstlast")
            assert.strictEqual(
              decode(yield* Stream.runCollect(response.body).pipe(Effect.timeout("5 seconds"))),
              "firstlast"
            )
          }),
        timeout
      )

      it.effect(
        "keeps every byte when decoded collection starts and ends before a body stream is read",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("network.bodyChunks"))) return
            const { page, served } = yield* open()
            const next = yield* NetworkResponse.next(page, { url: "**/held", body: "stream" })
            yield* request(page, "/held")
            const response = yield* next
            yield* Effect.sleep("300 millis")
            yield* Effect.scoped(Effect.gen(function*() {
              yield* Effect.asVoid(NetworkResponse.next(page, { url: "**/whole", body: (message) => message.text }))
              served.write("/held", "middle")
              yield* Effect.sleep("300 millis")
            }))
            served.release("/held")
            assert.strictEqual(yield* read(page), "firstmiddlelast")
            assert.strictEqual(
              decode(yield* Stream.runCollect(response.body).pipe(Effect.timeout("5 seconds"))),
              "firstmiddlelast"
            )
          }),
        timeout
      )

      it.effect(
        "keeps every byte of a stylesheet partly received as decoded collection starts",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("network.bodyChunks"))) return
            const { page, served } = yield* open()
            const next = yield* NetworkResponse.next(page, { url: "**/held.css", body: "stream" })
            yield* page.evaluateInMainWorld(() => {
              const link = document.createElement("link")
              link.rel = "stylesheet"
              link.href = "/held.css"
              document.head.append(link)
            })
            const response = yield* next
            yield* Effect.sleep("300 millis")
            yield* Effect.asVoid(NetworkResponse.next(page, { url: "**/whole", body: (message) => message.text }))
            served.release("/held.css")
            assert.strictEqual(
              decode(yield* Stream.runCollect(response.body).pipe(Effect.timeout("5 seconds"))),
              "body { color: red } p { color: blue }"
            )
          }),
        timeout
      )

      it.effect(
        "keeps every byte of a document that goes on past its commit as decoded collection starts",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("network.bodyChunks"))) return
            const { page, served } = yield* open()
            const next = yield* NetworkResponse.next(page, { url: "**/document-held", body: "stream" })
            yield* page.goto(`${served.origin}/document-held`, { waitUntil: "commit" })
            const response = yield* next
            yield* Effect.sleep("300 millis")
            yield* Effect.asVoid(NetworkResponse.next(page, { url: "**/whole", body: (message) => message.text }))
            served.release("/document-held")
            assert.strictEqual(
              decode(yield* Stream.runCollect(response.body).pipe(Effect.timeout("5 seconds"))),
              `${documentPrefix}last`
            )
          }),
        timeout
      )

      it.effect(
        "keeps every byte when decoded collection ends and starts again before a body stream is read",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("network.bodyChunks"))) return
            const { page, served } = yield* open()
            const next = yield* NetworkResponse.next(page, { url: "**/held", body: "stream" })
            const response = yield* Effect.scoped(Effect.gen(function*() {
              yield* Effect.asVoid(NetworkResponse.next(page, { url: "**/whole", body: (message) => message.text }))
              yield* request(page, "/held")
              const response = yield* next
              served.write("/held", "middle")
              yield* Effect.sleep("300 millis")
              return response
            }))
            served.write("/held", "after")
            yield* Effect.sleep("300 millis")
            yield* Effect.asVoid(NetworkResponse.next(page, { url: "**/whole", body: (message) => message.text }))
            served.release("/held")
            assert.strictEqual(yield* read(page), "firstmiddleafterlast")
            assert.strictEqual(
              decode(yield* Stream.runCollect(response.body).pipe(Effect.timeout("5 seconds"))),
              "firstmiddleafterlast"
            )
          }),
        timeout
      )

      it.effect(
        "keeps every byte for two streamed subscriptions to the same response",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("network.bodyChunks"))) return
            const { page, served } = yield* open()
            const one = yield* NetworkResponse.next(page, { url: "**/held", body: "stream" })
            const two = yield* NetworkResponse.next(page, { url: "**/held", body: "stream" })
            yield* request(page, "/held")
            const first = yield* Deferred.make<void>()
            const second = yield* Deferred.make<void>()
            const a = yield* (yield* one).body.pipe(
              Stream.tap(() => Deferred.succeed(first, undefined)),
              Stream.runCollect,
              Effect.forkScoped
            )
            yield* Deferred.await(first).pipe(Effect.timeout("5 seconds"))
            const b = yield* (yield* two).body.pipe(
              Stream.tap(() => Deferred.succeed(second, undefined)),
              Stream.runCollect,
              Effect.forkScoped
            )
            yield* Deferred.await(second).pipe(
              Effect.raceFirst(Fiber.join(b).pipe(Effect.asVoid)),
              Effect.timeout("5 seconds")
            )
            served.release("/held")
            assert.strictEqual(decode(yield* Fiber.join(a).pipe(Effect.timeout("5 seconds"))), "firstlast")
            assert.strictEqual(decode(yield* Fiber.join(b).pipe(Effect.timeout("5 seconds"))), "firstlast")
          }),
        timeout
      )

      it.effect(
        "keeps the prefix for a later reader and lets it end independently",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("network.bodyChunks"))) return
            const { page, served } = yield* open()
            const one = yield* NetworkResponse.next(page, { url: "**/held", body: "stream" })
            const two = yield* NetworkResponse.next(page, { url: "**/held", body: "stream" })
            yield* request(page, "/held")
            const first = yield* Deferred.make<void>()
            const middle = yield* Deferred.make<void>()
            let received = ""
            const a = yield* (yield* one).body.pipe(
              Stream.tap((chunk) => {
                received += decode([chunk])
                return Deferred.succeed(received === "first" ? first : middle, undefined)
              }),
              Stream.runCollect,
              Effect.forkScoped
            )
            yield* Deferred.await(first).pipe(Effect.timeout("5 seconds"))
            served.write("/held", "middle")
            yield* Deferred.await(middle).pipe(Effect.timeout("5 seconds"))
            const prefix = yield* (yield* two).body.pipe(Stream.runHead, Effect.timeout("5 seconds"))
            assert.strictEqual(decode(Option.toArray(prefix)), "firstmiddle")
            served.release("/held")
            assert.strictEqual(decode(yield* Fiber.join(a).pipe(Effect.timeout("5 seconds"))), "firstmiddlelast")
            assert.strictEqual(yield* read(page), "firstmiddlelast")
          }),
        timeout
      )

      it.effect(
        "fails the stream with BodyUnavailable when the load fails mid-body",
        () =>
          Effect.gen(function*() {
            const { page, served } = yield* open()
            const next = yield* NetworkResponse.next(page, { url: "**/broken", body: "stream" })
            yield* request(page, "/broken")
            const response = yield* next.pipe(Effect.timeout("5 seconds"))
            const all = yield* Stream.runCollect(response.body).pipe(Effect.flip, Effect.forkScoped)
            served.release("/broken")
            const error = yield* Fiber.join(all).pipe(Effect.timeout("5 seconds"))
            assert.strictEqual(error._tag, "ResponseError")
            assert.deepInclude(error.reason, { _tag: "BodyUnavailable", why: "failed" })
            assert.match(yield* read(page), /^failed: /)
          }),
        timeout
      )

      it.effect(
        "stops reading when the stream ends early, and the page's response still finishes",
        () =>
          Effect.gen(function*() {
            const { page, served } = yield* open()
            const next = yield* NetworkResponse.next(page, { url: "**/held", body: "stream" })
            yield* request(page, "/held")
            const response = yield* next.pipe(Effect.timeout("5 seconds"))
            const reading = yield* Stream.runCollect(response.body).pipe(Effect.forkScoped)
            yield* Fiber.interrupt(reading)
            served.release("/held")
            assert.strictEqual(yield* read(page), "firstlast")
          }),
        timeout
      )

      it.effect(
        "reads a body after the page navigated away from it, or fails with a readable BodyUnavailable",
        () =>
          Effect.gen(function*() {
            const { page, served } = yield* open()
            const next = yield* NetworkResponse.next(page, { url: "**/whole", body: "stream" })
            yield* request(page, "/whole")
            assert.strictEqual(yield* read(page), "whole body")
            const response = yield* next
            yield* page.goto(`${served.origin}/elsewhere`, { waitUntil: "load" })
            const exit = yield* Stream.runCollect(response.body).pipe(Effect.timeout("5 seconds"), Effect.exit)
            if (Exit.isSuccess(exit)) {
              console.log(`${name} streamed a body after navigating away: read whole`)
              assert.strictEqual(decode(exit.value), "whole body")
            } else {
              const error = yield* Effect.flip(exit)
              console.log(`${name} streamed a body after navigating away: ${String(error)}`)
              assert.strictEqual(error._tag, "ResponseError")
              if (error._tag === "ResponseError") {
                assert.deepInclude(error.reason, { _tag: "BodyUnavailable", why: "evicted" })
              }
            }
          }),
        timeout
      )

      if (name === "Chromium") {
        for (const destination of ["other site", "parent", "redirect to parent"] as const) {
          it.effect(`decodes an iframe document after handover to ${destination}`, () =>
            Effect.gen(function*() {
              const { page, served } = yield* open()
              const child = served.origin.replace("127.0.0.1", "localhost")
              const initial = yield* NetworkResponse.next(page, { url: `${child}/initial`, body: (m) => m.text })
              yield* page.evaluateInMainWorld((url) => {
                const frame = document.createElement("iframe")
                frame.src = url
                document.body.append(frame)
              }, `${child}/initial`)
              yield* initial
              // A third site on loopback: Chromium resolves `*.localhost` itself, and macOS answers on no 127/8 address
              // but 127.0.0.1
              const final = destination === "other site"
                ? `${served.origin.replace("127.0.0.1", "other.localhost")}/final`
                : `${served.origin}/final`
              const next = yield* NetworkResponse.next(page, { url: final, body: (m) => m.text })
              yield* page.evaluateInMainWorld((url) => {
                document.querySelector("iframe")!.src = url
              }, destination === "redirect to parent" ? `${child}/redirect?to=${encodeURIComponent(final)}` : final)
              assert.include((yield* next).body, "<title>/final</title>")
            }), timeout)
        }

        for (const path of ["document-empty", "document-download", "document-failure"] as const) {
          it.effect(`ends an iframe request without a commit (${path})`, () =>
            Effect.gen(function*() {
              const { page, served } = yield* open()
              const url = served.origin.replace("127.0.0.1", "localhost") + "/" + path
              const next = yield* NetworkRequest.next(page, { url })
              yield* page.evaluateInMainWorld((url) => {
                const frame = document.createElement("iframe")
                frame.src = url
                document.body.append(frame)
              }, url)
              const end = yield* NetworkRequest.end(page, yield* next)
              assert.strictEqual((yield* end)._tag, "Failed")
            }), timeout)
        }

        it.effect("ends an iframe body stream when its frame is removed on response", () =>
          Effect.gen(function*() {
            const { page, served } = yield* open()
            const url = served.origin.replace("127.0.0.1", "localhost") + "/document-held"
            const next = yield* NetworkResponse.next(page, { url, body: "stream" })
            yield* page.evaluateInMainWorld((url) => {
              const frame = document.createElement("iframe")
              frame.src = url
              document.body.append(frame)
            }, url)
            const response = yield* next
            yield* Effect.addFinalizer(() => Effect.sync(() => served.release("/document-held", false)))
            const reading = yield* response.body.pipe(Stream.runCollect, Effect.exit, Effect.forkScoped)
            yield* page.evaluateInMainWorld(() => document.querySelector("iframe")!.remove())
            const exit = yield* Fiber.join(reading).pipe(Effect.timeout("5 seconds"))
            assert.isTrue(Exit.isFailure(exit))
          }), timeout)

        it.effect("streams an iframe document immediately on its response", () =>
          Effect.gen(function*() {
            const { page, served } = yield* open()
            const url = served.origin.replace("127.0.0.1", "localhost") + "/document-held"
            const next = yield* NetworkResponse.next(page, { url, body: "stream" })
            yield* page.evaluateInMainWorld((url) => {
              const frame = document.createElement("iframe")
              frame.src = url
              document.body.append(frame)
            }, url)
            const response = yield* next
            yield* Effect.addFinalizer(() => Effect.sync(() => served.release("/document-held", false)))
            const first = yield* Deferred.make<void>()
            const reading = yield* response.body.pipe(
              Stream.tap(() => Deferred.succeed(first, undefined)),
              Stream.runCollect,
              Effect.forkScoped
            )
            yield* Deferred.await(first).pipe(
              Effect.raceFirst(Fiber.join(reading).pipe(Effect.asVoid)),
              Effect.timeout("5 seconds")
            )
            served.release("/document-held")
            assert.strictEqual(decode(yield* Fiber.join(reading)), documentPrefix + "last")
          }), timeout)

        it.effect("reports a failed iframe document body after handover", () =>
          Effect.gen(function*() {
            const { page, served } = yield* open()
            const url = served.origin.replace("127.0.0.1", "localhost") + "/document-broken"
            const next = yield* NetworkResponse.next(page, { url, body: (m) => m.text })
            yield* page.evaluateInMainWorld((url) => {
              const frame = document.createElement("iframe")
              frame.src = url
              document.body.append(frame)
            }, url)
            yield* Effect.addFinalizer(() => Effect.sync(() => served.release("/document-broken", false)))
            // Reading the child document proves that it committed in its own process before the connection fails.
            yield* page.frame(page.locator("iframe")).locator("p").pipe(Expect.toHaveText("first"))
            served.release("/document-broken")
            const error = yield* next.pipe(Effect.flip)
            assert(NetworkResponse.isResponseError(error))
            assert.deepInclude(error.reason, { _tag: "BodyUnavailable", why: "failed" })
          }), timeout)
      }

      it.effect(
        "decodes the body of a cross-site iframe's document",
        () =>
          Effect.gen(function*() {
            // `/frames` holds a same-site `/child` and a cross-site one, which Chromium runs out of process
            const { crossSite, origin } = yield* frames
            const page = yield* SharedContext.newPage
            const next = yield* NetworkResponse.next(page, {
              url: `${crossSite}/child`,
              body: (message) => message.text
            })
            yield* page.goto(`${origin}/frames`, { waitUntil: "load" })
            const response = yield* next
            assert.strictEqual(response.status, 200)
            assert.include(response.body, `child of ${new URL(crossSite).host}`)
          }),
        timeout
      )
    })
  })
