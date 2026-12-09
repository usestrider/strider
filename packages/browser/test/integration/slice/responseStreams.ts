/** Response bodies read as a stream of chunks through the public API. */
import { assert, describe, layer } from "@effect/vitest"
import { type Browser, NetworkResponse, type Page } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import * as http from "node:http"
import { fullySupports, status, supports } from "./capabilities.ts"
import * as SharedContext from "./sharedContext.ts"

const timeout = 60_000
/** Text bodies whose bytes don't survive a decode to a string and back as UTF-8. */
const textBodies = {
  "/invalid-utf8": { type: "text/plain", bytes: [0x61, 0xff, 0xfe, 0x80, 0x62] },
  "/windows-1252": { type: "text/plain; charset=windows-1252", bytes: [0x63, 0x61, 0x66, 0xe9] }
} as const
const site = Effect.gen(function*() {
  const releases = new Map<string, () => void>()
  const writes = new Map<string, (text: string) => void>()
  const server = http.createServer((request, response) => {
    if (request.url === "/held" || request.url === "/broken") {
      response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" })
      response.write("first")
      writes.set(request.url, (text) => {
        response.write(text)
      })
      releases.set(request.url, request.url === "/broken" ? () => response.destroy() : () => response.end("last"))
    } else if (request.url !== undefined && request.url in textBodies) {
      const body = textBodies[request.url as keyof typeof textBodies]
      response.writeHead(200, { "content-type": body.type, "cache-control": "no-store" })
      response.end(Buffer.from(body.bytes))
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
  yield* Effect.promise(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)))
  const address = server.address()
  assert(address !== null && typeof address !== "string")
  return {
    origin: `http://127.0.0.1:${address.port}`,
    write: (path: string, text: string) => {
      const write = writes.get(path)
      assert(write !== undefined)
      write(text)
    },
    release: (path: string) => {
      const release = releases.get(path)
      assert(release !== undefined, `${path} was requested`)
      release()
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

export const responseStreams = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} response streams`, () => {
    layer(SharedContext.layer(backend), { excludeTestServices: true, timeout })((raw) => {
      const it = SharedContext.guard(raw)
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
        "delivers on arrival, and gives chunks before the response ends where the browser reports them",
        () =>
          Effect.gen(function*() {
            const { page, served } = yield* open()
            const next = yield* NetworkResponse.next(page, { url: "**/held", body: "stream" })
            yield* request(page, "/held")
            // Delivered while the server still holds the rest of the body back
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
    })
  })
