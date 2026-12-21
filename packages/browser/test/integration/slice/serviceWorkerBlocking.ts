/**
 * Blocking service workers (`serviceWorkers: "block"`), through every backend: a document loaded under it can't
 * register one, a frame of another origin or a popup's method included, and its requests and navigations reach the
 * network. Where the backend can send a page's requests past a worker already registered, a declaration made at run
 * time does, until its scope closes; where it can't, the declaration is refused, and where it can't keep every
 * document of a new context from registering, the context's option is refused too.
 */
import { assert, describe, layer } from "@effect/vitest"
import { Browser, type Page } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import * as http from "node:http"
import type * as net from "node:net"
import { supports } from "./capabilities.ts"

const timeout = 60_000

/** A worker that takes control at once and answers `/data` and `/doc` itself, so a reply says who answered. */
const serviceWorker = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  const path = new URL(event.request.url).pathname;
  if (path === '/data') event.respondWith(new Response('worker'));
  if (path === '/doc') {
    event.respondWith(new Response('<title>worker</title>', { headers: { 'content-type': 'text/html' } }));
  }
});`

/** A frame that tries to register the worker and tells its parent how that went. */
const frame = `<script>
navigator.serviceWorker.register('/sw.js').then(
  () => parent.postMessage('registered', '*'),
  (error) => parent.postMessage('failed:' + error.name, '*'));
</script>`

const handler: http.RequestListener = (request, response) => {
  const send = (type: string, body: string) => {
    response.writeHead(200, { "content-type": type, "cache-control": "no-store" })
    response.end(body)
  }
  if (request.url === "/sw.js") send("text/javascript", serviceWorker)
  else if (request.url === "/data") send("text/plain", "network")
  else if (request.url === "/doc") send("text/html", "<title>network</title>")
  else if (request.url === "/frame") send("text/html", frame)
  else send("text/html", "<title>service worker blocking</title>")
}

/** A server of the case's own; its port, reachable as 127.0.0.1 and as localhost, two origins. */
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
).pipe(Effect.map((server) => (server.address() as net.AddressInfo).port))

/** How a registration of `/sw.js` from the page's document went: `registered`, or `failed:` and the error's name. */
const register = (page: Page.Page) =>
  page.evaluateInMainWorld(async () => {
    try {
      await navigator.serviceWorker.register("/sw.js")
      await navigator.serviceWorker.ready
      return "registered"
    } catch (error) {
      return `failed:${(error as Error).name}`
    }
  })

/** What answers the page: a fetch of `/data`, then a navigation to `/doc`. */
const answers = Effect.fnUntraced(function*(page: Page.Page, origin: string) {
  const data = yield* page.evaluateInMainWorld(() => fetch("/data").then((response) => response.text()))
  yield* page.goto(`${origin}/doc`, { waitUntil: "load" })
  const doc = yield* page.evaluateInMainWorld(() => document.title)
  return { data, doc }
})

export const serviceWorkerBlocking = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} service worker blocking`, () => {
    layer(backend, { excludeTestServices: true, timeout })((it) => {
      it.effect(
        "refuses a blocked context's registrations and sends its requests to the network",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("emulation.serviceWorkers"))) {
              const error = yield* Effect.flip(Browser.newContext({ emulation: { serviceWorkers: "block" } }))
              if (error._tag !== "UserContextError") return assert.fail(String(error))
              return assert.strictEqual(error.reason._tag, "Unsupported", String(error))
            }
            const origin = `http://127.0.0.1:${yield* serve}`
            const page = yield* Browser.newPage({ emulation: { serviceWorkers: "block" } })
            yield* page.goto(`${origin}/`, { waitUntil: "load" })
            assert.strictEqual(yield* register(page), "failed:SecurityError")
            assert.deepStrictEqual(yield* answers(page, origin), { data: "network", doc: "network" })
          }),
        timeout
      )

      it.effect(
        "refuses a registration from a blocked context's frame of another origin",
        () =>
          Effect.gen(function*() {
            // Refused where the block can't be complete, which the first case checks
            if (!(yield* supports("emulation.serviceWorkers"))) return
            const port = yield* serve
            const page = yield* Browser.newPage({ emulation: { serviceWorkers: "block" } })
            yield* page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "load" })
            const outcome = yield* page.evaluateInMainWorld((src) =>
              new Promise<string>((resolve) => {
                addEventListener("message", (event) => resolve(String(event.data)))
                const iframe = document.createElement("iframe")
                iframe.src = src
                document.body.append(iframe)
              }), `http://localhost:${port}/frame`)
            assert.strictEqual(outcome, "failed:SecurityError")
          }),
        timeout
      )

      it.effect(
        "cannot restore registration from a newly opened popup",
        () =>
          Effect.gen(function*() {
            // Refused where the block can't be complete, which the first case checks
            if (!(yield* supports("emulation.serviceWorkers"))) return
            const origin = `http://127.0.0.1:${yield* serve}`
            const page = yield* Browser.newPage({ emulation: { serviceWorkers: "block" } })
            yield* page.goto(`${origin}/`, { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              const button = document.createElement("button")
              button.textContent = "Open popup"
              button.onclick = () => {
                const result = (async () => {
                  const popup = window.open("about:blank")!
                  try {
                    const register = popup.navigator.serviceWorker.register
                    await register.call(navigator.serviceWorker, "/sw.js")
                    return "registered"
                  } catch (error) {
                    return `failed:${(error as Error).name}`
                  } finally {
                    popup.close()
                  }
                })()
                ;(window as unknown as { result: Promise<string> }).result = result
              }
              document.body.append(button)
            })
            yield* page.getByRole("button", { name: "Open popup" }).click()
            const outcome = yield* page.evaluateInMainWorld(() =>
              (window as unknown as { result: Promise<string> }).result
            )
            assert.strictEqual(outcome, "failed:SecurityError")
          }),
        timeout
      )

      it.effect(
        "sends a page's requests past its worker while declared at run time, or refuses it",
        () =>
          Effect.gen(function*() {
            const page = yield* Browser.newPage()
            if (!(yield* supports("emulation.serviceWorkers.existing"))) {
              const error = yield* Effect.flip(page.emulate({ serviceWorkers: "block" }))
              if (error._tag !== "DeclarationError") return assert.fail(String(error))
              return assert.strictEqual(error.reason._tag, "Unsupported", String(error))
            }
            const origin = `http://127.0.0.1:${yield* serve}`
            yield* page.goto(`${origin}/`, { waitUntil: "load" })
            assert.strictEqual(yield* register(page), "registered")
            yield* Effect.scoped(Effect.gen(function*() {
              yield* page.emulate({ serviceWorkers: "block" })
              assert.deepStrictEqual(yield* answers(page, origin), { data: "network", doc: "network" })
              // The document loaded under the declaration can't register
              assert.strictEqual(yield* register(page), "failed:SecurityError")
            }))
            yield* page.goto(`${origin}/`, { waitUntil: "load" })
            assert.deepStrictEqual(yield* answers(page, origin), { data: "worker", doc: "worker" })
          }),
        timeout
      )
    })
  })
