/**
 * A context's declarations on the workers that have no page, a service worker and a shared worker, through every
 * backend: its routes, network emulation, extra headers and user agent apply to their requests, and its network
 * events report them, a service worker's script load included.
 */
import { assert, describe, layer } from "@effect/vitest"
import {
  Browser,
  BrowserWorker,
  ConsoleMessage,
  NetworkRequest,
  NetworkResponse,
  type Page,
  Route,
  type UserContext
} from "@usestrider/browser"
import { Protocol } from "@usestrider/browser/protocol"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import * as http from "node:http"
import type * as net from "node:net"
import { fullySupports, status, supports } from "./capabilities.ts"

const timeout = 60_000

/**
 * The service worker's script: it imports `/imported.js`, takes control at once, and answers a message on its port
 * with the outcome of a `fetch` it makes itself.
 */
const serviceWorker = `importScripts('/imported.js');
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('message', (event) => {
  const { path, init } = event.data;
  if (path === "/console") console.log("worker arguments", { value: 42 });
  fetch(path, init).then((r) => r.text()).then((text) => 'ok:' + text, (error) => 'failed:' + error.message)
    .then((outcome) => event.ports[0].postMessage(outcome));
});`

const sharedWorker = `self.onconnect = (event) => {
  const port = event.ports[0];
  port.onmessage = (message) => fetch(message.data).then((r) => r.text()).then((text) => 'ok:' + text,
    (error) => 'failed:' + error.message).then((outcome) => port.postMessage(outcome));
};`

/** The rest of each server's `/held` body, by its host, sent when the case releases it. */
const held = new Map<string, () => void>()

const handler: http.RequestListener = (request, response) => {
  const send = (type: string, body: string) => {
    response.writeHead(200, { "content-type": type, "cache-control": "no-store" })
    response.end(body)
  }
  if (request.url === "/sw.js") send("text/javascript", serviceWorker)
  // A service worker that controls no page, so nothing keeps it running once it is unregistered
  else if (request.url === "/idle-sw.js") send("text/javascript", "")
  else if (request.url === "/listening-sw.js") {
    send(
      "text/javascript",
      "self.serviceWorker.addEventListener('statechange', event => event.stopImmediatePropagation());"
    )
  } else if (request.url === "/wrapped-events-sw.js") {
    send(
      "text/javascript",
      "self.serviceWorker.removeEventListener = () => { throw new Error('event removal is disabled'); };"
    )
  } else if (request.url === "/imported.js") send("text/javascript", "self.imported = true;")
  else if (request.url === "/shared.js") send("text/javascript", sharedWorker)
  else if (request.url === "/data") send("text/plain", "network")
  else if (request.url === "/held") {
    response.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" })
    response.write("first")
    held.set(request.headers.host ?? "", () => response.end("last"))
  } else if (request.url === "/headers") send("application/json", JSON.stringify(request.headers))
  else if (request.url === "/framed") {
    // The same server under another site, which Chromium gives a process of its own
    const port = (request.headers.host ?? "").split(":")[1]
    send(
      "text/html",
      `<script>window.reply = new Promise((resolve) => addEventListener('message', (event) => resolve(event.data)))</script><iframe src="http://localhost:${port}/creates-worker"></iframe>`
    )
  } else if (request.url === "/creates-worker") {
    send(
      "text/html",
      `<script>const worker = new SharedWorker('/shared.js'); worker.port.onmessage = (event) => parent.postMessage(event.data, '*'); worker.port.postMessage('/data')</script>`
    )
  } else send("text/html", "<title>service workers</title>")
}

/** A server of its own on 127.0.0.1, so each case's worker scripts and requests are this file's; its origin. */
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

/** Registers `/sw.js` from the page and waits until it is active. */
const register = (page: Page.Page) =>
  page.evaluateInMainWorld(async () => {
    await navigator.serviceWorker.register("/sw.js")
    await navigator.serviceWorker.ready
  })

/** The outcome of a `fetch` the page's active service worker makes: `ok:` and the body, or `failed:` and why. */
const fromServiceWorker = (page: Page.Page, path: string, init?: { method: string; body: string }) =>
  page.evaluateInMainWorld(async (input) => {
    const registration = await navigator.serviceWorker.ready
    const channel = new MessageChannel()
    const reply = new Promise<string>((resolve) => {
      channel.port1.onmessage = (event) => resolve(event.data)
    })
    registration.active!.postMessage({ path: input.path, init: input.init }, [channel.port2])
    return await reply
  }, { path, init: init ?? null })

/** A fresh context with the options given, a page of it, and a server of the case's own. */
const open = Effect.fnUntraced(function*(options?: UserContext.Options) {
  const origin = yield* serve
  const context = yield* Browser.newContext(options)
  const page = yield* context.newPage
  return { origin, context, page }
})

/**
 * Whether a context's declarations and network events reach its service and shared workers. Where they don't, a
 * case checks that the worker's request went past them, to the network, as the capability table says.
 */
const reachesWorkers = Effect.map(status("network.serviceWorkers"), (found) => found !== "unsupported")

export const serviceWorkers = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} service and shared workers`, () => {
    layer(backend, { excludeTestServices: true, timeout })((it) => {
      it.effect("fulfills a service worker's fetch by its context's route", () =>
        Effect.gen(function*() {
          const { context, origin, page } = yield* open()
          yield* page.goto(`${origin}/`, { waitUntil: "load" })
          yield* register(page)
          yield* context.route(`${origin}/data`, () => Route.fulfill(HttpServerResponse.text("routed")))
          assert.strictEqual(
            yield* fromServiceWorker(page, "/data"),
            (yield* reachesWorkers) ? "ok:routed" : "ok:network"
          )
        }), timeout)

      it.effect("fails a service worker's fetch while its context is offline", () =>
        Effect.gen(function*() {
          const { context, origin, page } = yield* open()
          yield* page.goto(`${origin}/`, { waitUntil: "load" })
          yield* register(page)
          if (!(yield* supports("emulation.network.offline"))) {
            const error = yield* Effect.flip(context.emulate({ network: "offline" }))
            assert.strictEqual(error._tag, "DeclarationError", String(error))
            return
          }
          yield* context.emulate({ network: "offline" })
          assert.match(yield* fromServiceWorker(page, "/data"), (yield* reachesWorkers) ? /^failed:/ : /^ok:network$/)
        }), timeout)

      it.effect(
        "sends its context's extra headers and user agent on a service worker's fetch",
        () =>
          Effect.gen(function*() {
            const userAgent = yield* supports("emulation.userAgent")
            const { origin, page } = yield* open({
              emulation: {
                extraHTTPHeaders: { "x-strider-worker": "context" },
                ...(userAgent ? { userAgent: "Strider-ServiceWorker/1" } : {})
              }
            })
            yield* page.goto(`${origin}/`, { waitUntil: "load" })
            yield* register(page)
            const reply = yield* fromServiceWorker(page, "/headers")
            const headers = JSON.parse(reply.replace(/^ok:/, "")) as Record<string, string>
            if (!(yield* reachesWorkers)) return assert.isUndefined(headers["x-strider-worker"])
            assert.strictEqual(headers["x-strider-worker"], "context")
            if (userAgent) assert.strictEqual(headers["user-agent"], "Strider-ServiceWorker/1")
          }),
        timeout
      )

      it.effect(
        "reports a service worker's script load and its imports in its context's network events",
        () =>
          Effect.gen(function*() {
            const { context, origin, page } = yield* open()
            yield* page.goto(`${origin}/`, { waitUntil: "load" })
            if (!(yield* reachesWorkers)) return yield* register(page)
            // Chromium's support is partial for the script load alone, which it fetches before the worker starts
            const scriptReported = yield* fullySupports("network.serviceWorkers")
            const script = yield* NetworkRequest.next(context, { url: `${origin}/sw.js` })
            const imported = yield* NetworkRequest.next(context, { url: `${origin}/imported.js` })
            yield* register(page)
            assert.strictEqual((yield* imported).url, `${origin}/imported.js`)
            if (scriptReported) assert.strictEqual((yield* script).url, `${origin}/sw.js`)
          }),
        timeout
      )

      it.effect("reads a service worker's POST body through a body decoder", () =>
        Effect.gen(function*() {
          const { context, origin, page } = yield* open()
          yield* page.goto(`${origin}/`, { waitUntil: "load" })
          yield* register(page)
          // Unreported, the POST has no body to read
          if (!(yield* reachesWorkers)) {
            const sent = yield* fromServiceWorker(page, "/data", { method: "POST", body: "from the worker" })
            return assert.strictEqual(sent, "ok:network")
          }
          const posted = yield* NetworkRequest.next(context, {
            url: `${origin}/data`,
            body: (message) => message.text
          })
          yield* fromServiceWorker(page, "/data", { method: "POST", body: "from the worker" })
          assert.deepStrictEqual((yield* posted).body, Option.some("from the worker"))
        }), timeout)

      it.effect("keeps a service worker's console arguments for a context subscription", () =>
        Effect.gen(function*() {
          if (!(yield* reachesWorkers)) return
          const { context, origin, page } = yield* open()
          yield* page.goto(`${origin}/`, { waitUntil: "load" })
          yield* register(page)
          const logged = yield* ConsoleMessage.nextCall(context, { text: /worker arguments/ })
          yield* fromServiceWorker(page, "/console")
          const call = yield* logged
          assert.strictEqual(call.args.length, 2)
          assert.deepStrictEqual(yield* call.args[1]!.read, { value: 42 })
        }), timeout)

      it.effect("streams a service worker's response body to its context's subscriber", () =>
        Effect.gen(function*() {
          if (!(yield* reachesWorkers) || !(yield* supports("network.bodyChunks"))) return
          const { context, origin, page } = yield* open()
          yield* page.goto(`${origin}/`, { waitUntil: "load" })
          yield* register(page)
          const next = yield* NetworkResponse.next(context, { url: `${origin}/held`, body: "stream" })
          const reply = yield* fromServiceWorker(page, "/held").pipe(Effect.forkScoped)
          const response = yield* next
          const first = yield* Deferred.make<void>()
          const all = yield* response.body.pipe(
            Stream.tap(() => Deferred.succeed(first, undefined)),
            Stream.runCollect,
            Effect.forkScoped
          )
          // The rest comes only after the stream has its first chunk, so it arrives as a chunk of its own
          yield* Deferred.await(first)
          held.get(new URL(origin).host)!()
          const decoder = new TextDecoder()
          const text = [...(yield* Fiber.join(all))].map((chunk) => decoder.decode(chunk, { stream: true })).join("")
          assert.strictEqual(text, "firstlast")
          assert.strictEqual(yield* Fiber.join(reply), "ok:firstlast")
        }), timeout)

      it.effect("ends a service worker its page unregisters", () =>
        Effect.gen(function*() {
          if (!(yield* supports("workers.service"))) return
          const { context, origin, page } = yield* open()
          yield* page.goto(`${origin}/`, { waitUntil: "load" })
          const started = yield* BrowserWorker.next(context, { kind: "service" })
          yield* page.evaluateInMainWorld(async () => {
            const registration = await navigator.serviceWorker.register("/idle-sw.js")
            await navigator.serviceWorker.ready
            await registration.unregister()
          })
          const worker = yield* started
          const ended = yield* worker.closed.pipe(Effect.timeoutOption("5 seconds"))
          assert(Option.isSome(ended), "the unregistered service worker is still running")
        }), timeout)

      it.effect("ends an unregistered service worker with its own statechange listener", () =>
        Effect.gen(function*() {
          if (!(yield* supports("workers.service"))) return
          const { context, origin, page } = yield* open()
          yield* page.goto(`${origin}/`, { waitUntil: "load" })
          const started = yield* BrowserWorker.next(context, { kind: "service" })
          yield* page.evaluateInMainWorld(async () => {
            const registration = await navigator.serviceWorker.register("/listening-sw.js")
            await navigator.serviceWorker.ready
            await registration.unregister()
          })
          const worker = yield* started
          const ended = yield* worker.closed.pipe(Effect.timeoutOption("5 seconds"))
          assert(Option.isSome(ended), "the unregistered service worker is still running")
        }), timeout)

      it.effect(
        "ends an unregistered service worker after its script replaces event removal",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("workers.service"))) return
            const { context, origin, page } = yield* open()
            yield* page.goto(`${origin}/`, { waitUntil: "load" })
            const started = yield* BrowserWorker.next(context, { kind: "service" })
            yield* page.evaluateInMainWorld(async () => {
              const registration = await navigator.serviceWorker.register("/wrapped-events-sw.js")
              await navigator.serviceWorker.ready
              await registration.unregister()
            })
            const worker = yield* started
            const ended = yield* worker.closed.pipe(Effect.timeoutOption("5 seconds"))
            assert(Option.isSome(ended), "the unregistered service worker is still running")
          }),
        timeout
      )

      it.effect("ends a service worker unregistered after the protocol command timeout", () =>
        Effect.gen(function*() {
          if (!(yield* supports("workers.service"))) return
          const { context, origin, page } = yield* open()
          yield* page.goto(`${origin}/`, { waitUntil: "load" })
          const started = yield* BrowserWorker.next(context, { kind: "service" })
          yield* page.evaluateInMainWorld(async () => {
            await navigator.serviceWorker.register("/idle-sw.js")
            await navigator.serviceWorker.ready
          })
          const worker = yield* started
          // On a connection of its own, the worker outlives the protocol command timeout before it is unregistered
          yield* Effect.sleep("3 seconds")
          yield* page.evaluateInMainWorld(async () => {
            const registration = await navigator.serviceWorker.getRegistration()
            await registration!.unregister()
          })
          assert(
            Option.isSome(yield* worker.closed.pipe(Effect.timeoutOption("5 seconds"))),
            "the older unregistered service worker is still running"
          )
        }).pipe(Effect.provide(Layer.fresh(backend)), Protocol.withCommandTimeout("2 seconds")), timeout)

      it.effect("keeps an unregistered controlling worker until its page leaves", () =>
        Effect.gen(function*() {
          if (!(yield* supports("workers.service"))) return
          const { context, origin, page } = yield* open()
          yield* page.goto(`${origin}/`, { waitUntil: "load" })
          const started = yield* BrowserWorker.next(context, { kind: "service" })
          yield* register(page)
          yield* page.evaluateInMainWorld(async () => {
            if (!navigator.serviceWorker.controller) {
              await new Promise<void>((resolve) =>
                navigator.serviceWorker.addEventListener("controllerchange", () => resolve(), { once: true })
              )
            }
            await (await navigator.serviceWorker.ready).unregister()
          })
          const worker = yield* started
          assert.strictEqual(yield* worker.evaluate(() => 42), 42)
          yield* page.goto("about:blank")
          assert(
            Option.isSome(yield* worker.closed.pipe(Effect.timeoutOption("5 seconds"))),
            "the service worker survived its last controlled page"
          )
        }), timeout)

      it.effect("ends the old service worker when a newer version replaces it", () =>
        Effect.gen(function*() {
          if (!(yield* supports("workers.service"))) return
          const { context, origin, page } = yield* open()
          yield* page.goto(`${origin}/`, { waitUntil: "load" })
          const started = yield* BrowserWorker.next(context, { kind: "service" })
          yield* page.evaluateInMainWorld(async () => {
            await navigator.serviceWorker.register("/idle-sw.js")
            await navigator.serviceWorker.ready
          })
          const worker = yield* started
          yield* register(page)
          assert(
            Option.isSome(yield* worker.closed.pipe(Effect.timeoutOption("5 seconds"))),
            "the replaced service worker is still running"
          )
        }), timeout)

      it.effect("ends a shared worker after its last page closes", () =>
        Effect.gen(function*() {
          if (!(yield* supports("workers.shared"))) return
          const { context, origin, page } = yield* open()
          yield* page.goto(`${origin}/`, { waitUntil: "load" })
          const started = yield* BrowserWorker.next(context, { kind: "shared" })
          yield* page.evaluateInMainWorld(() =>
            new Promise<void>((resolve) => {
              const worker = new SharedWorker("/shared.js")
              Reflect.set(window, "worker", worker)
              worker.port.onmessage = () => resolve()
              worker.port.postMessage("/data")
            })
          )
          const worker = yield* started
          yield* page.close()
          assert(
            Option.isSome(yield* worker.closed.pipe(Effect.timeoutOption("5 seconds"))),
            "the shared worker survived its last page"
          )
        }), timeout)

      it.effect("fulfills a shared worker's fetch by its context's route", () =>
        Effect.gen(function*() {
          const { context, origin, page } = yield* open()
          yield* context.route(`${origin}/data`, () => Route.fulfill(HttpServerResponse.text("routed")))
          yield* page.goto(`${origin}/`, { waitUntil: "load" })
          const reply = yield* page.evaluateInMainWorld(() =>
            new Promise<string>((resolve) => {
              const worker = new SharedWorker("/shared.js")
              worker.port.onmessage = (event) => resolve(event.data)
              worker.port.postMessage("/data")
            })
          )
          assert.strictEqual(reply, (yield* reachesWorkers) ? "ok:routed" : "ok:network")
        }), timeout)

      // Chromium fetches a shared worker's script through the session of the frame that creates it, which for a
      // cross-site iframe is the iframe's own
      if (name === "Chromium") {
        it.effect(
          "fulfills the fetch of a shared worker a cross-site iframe creates by its context's route",
          () =>
            Effect.gen(function*() {
              const { context, origin, page } = yield* open()
              const crossSite = origin.replace("127.0.0.1", "localhost")
              yield* context.route(`${crossSite}/data`, () => Route.fulfill(HttpServerResponse.text("routed")))
              yield* page.goto(`${origin}/framed`, { waitUntil: "load" })
              const reply = yield* page.evaluateInMainWorld(() => Reflect.get(window, "reply") as Promise<string>)
              assert.strictEqual(reply, "ok:routed")
            }),
          timeout
        )
      }
    })
  })
