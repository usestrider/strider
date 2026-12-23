/**
 * A context's declarations on the workers that have no page, a service worker and a shared worker, through every
 * backend: its routes, network emulation, extra headers and user agent apply to their requests, and its network
 * events report them, a service worker's script load included; and its locale, user agent and time zone reach what
 * those workers and a dedicated worker read of them.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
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
import * as CdpServiceWorker from "@usestrider/browser/cdp/ServiceWorker"
import * as Target from "@usestrider/browser/cdp/Target"
import { Chromium } from "@usestrider/browser/chromium"
import { CdpConnection, Protocol, Transport } from "@usestrider/browser/protocol"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import * as http from "node:http"
import type * as net from "node:net"
import * as DevToolsActivePort from "../../../src/internal/devToolsActivePort.ts"
import { chromium } from "../browsers.ts"
import { fullySupports, status, supports } from "./capabilities.ts"

const timeout = 60_000

/**
 * The service worker's script: it imports `/imported.js`, takes control at once, and answers a message on its port
 * with the outcome of a `fetch` it makes itself, or for `/userAgentData`, with what its `navigator.userAgentData` says.
 */
const serviceWorker = `importScripts('/imported.js', '/probe.js');
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  if (new URL(event.request.url).pathname === '/worker-304') {
    event.respondWith(new Response(null, { status: 304, statusText: 'Not Modified' }));
  }
});
self.addEventListener('message', (event) => {
  const { path, init } = event.data;
  if (path === "/probe") return void probe().then((found) => event.ports[0].postMessage(found));
  if (path === "/console") console.log("worker arguments", { value: 42 });
  if (path === "/userAgentData") {
    const data = navigator.userAgentData;
    return event.ports[0].postMessage('ok:' + JSON.stringify(data && { platform: data.platform, mobile: data.mobile }));
  }
  fetch(path, init).then((r) => r.text()).then((text) => 'ok:' + text, (error) => 'failed:' + error.message)
    .then((outcome) => event.ports[0].postMessage(outcome));
});`

const sharedWorker = `importScripts('/probe.js');
self.onconnect = (event) => {
  const port = event.ports[0];
  port.onmessage = (message) => message.data === "/probe" ? probe().then((found) => port.postMessage(found)) : fetch(message.data).then((r) => r.text()).then((text) => 'ok:' + text,
    (error) => 'failed:' + error.message).then((outcome) => port.postMessage(outcome));
};`

/**
 * What a worker reads of its context's emulation, from `probe()`: its navigator's languages and user agent, its
 * `Intl` locale and time zone, and the headers of a `fetch` it makes itself.
 */
const probe = `self.probe = () => fetch('/headers').then((r) => r.json()).then((headers) => {
  const options = Intl.DateTimeFormat().resolvedOptions();
  return { languages: [...navigator.languages], language: navigator.language, userAgent: navigator.userAgent,
    locale: options.locale, timeZone: options.timeZone, userAgentHeader: headers['user-agent'] ?? null,
    acceptLanguageHeader: headers['accept-language'] ?? null };
});`

/** A dedicated worker's script, which answers any message with its `probe()`. */
const dedicatedWorker = `importScripts('/probe.js');
self.onmessage = () => probe().then((found) => postMessage(found));`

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
  else if (request.url === "/lexical-sw.js") send("text/javascript", "const { ServiceWorker } = globalThis;")
  else if (request.url === "/own-binding-sw.js") {
    send("text/javascript", "function __striderServiceWorkerRedundant() {}")
  } else if (request.url === "/strict-lexical-sw.js") {
    send(
      "text/javascript",
      "\"use strict\"; const { ServiceWorker } = globalThis; const self = 1, Object = 2, Reflect = 3, Function = 4, EventTarget = 5, serviceWorker = 6, __striderServiceWorkerRedundant = 7;"
    )
  } else if (request.url === "/hoisted-sw.js") {
    send(
      "text/javascript",
      "var serviceWorker; function ServiceWorker() {} function Object() {} function Reflect() {} function Function() {} function EventTarget() {} function self() {} function globalThis() {}"
    )
  } else if (request.url === "/module-sw.js") {
    send("text/javascript", "const { ServiceWorker } = globalThis;")
  } else if (request.url === "/listening-sw.js") {
    send(
      "text/javascript",
      "self.serviceWorker.addEventListener('statechange', event => event.stopImmediatePropagation());"
    )
  } else if (request.url === "/wrapped-events-sw.js") {
    send(
      "text/javascript",
      "self.serviceWorker.addEventListener('statechange', event => event.stopImmediatePropagation(), true);" +
        "self.serviceWorker.addEventListener('statechange', event => event.stopImmediatePropagation());" +
        "Function.prototype.call = () => { throw new Error('call is disabled'); };" +
        "Function.prototype.apply = () => { throw new Error('apply is disabled'); };" +
        "Function.prototype.bind = () => { throw new Error('bind is disabled'); };" +
        "Reflect.apply = () => { throw new Error('Reflect.apply is disabled'); };" +
        "Object.defineProperty(ServiceWorker.prototype, 'state', { configurable: true, get() { throw new Error('state is disabled'); } });" +
        "EventTarget.prototype.removeEventListener = () => { throw new Error('removeEventListener is disabled'); };" +
        "self.serviceWorker.removeEventListener = () => { throw new Error('event removal is disabled'); };"
    )
  } else if (request.url === "/imported.js") send("text/javascript", "self.imported = true;")
  else if (request.url === "/shared.js") send("text/javascript", sharedWorker)
  else if (request.url === "/probe.js") send("text/javascript", probe)
  else if (request.url === "/dedicated.js") send("text/javascript", dedicatedWorker)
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

/** What `probe()` reads in a page or a worker. */
interface Probed {
  readonly languages: ReadonlyArray<string>
  readonly language: string
  readonly userAgent: string
  readonly locale: string
  readonly timeZone: string
  readonly userAgentHeader: string | null
  readonly acceptLanguageHeader: string | null
}

/** What `probe()` reads in the page itself and in a worker of the kind given that the page starts. */
const probeIn = (page: Page.Page, kind: "dedicated" | "shared" | "service") =>
  page.evaluateInMainWorld(async (kind) => {
    const script = document.createElement("script")
    script.src = "/probe.js"
    await new Promise((resolve) => {
      script.onload = resolve
      document.head.append(script)
    })
    const own = await (Reflect.get(window, "probe") as () => Promise<unknown>)()
    const worker = await new Promise((resolve) => {
      if (kind === "dedicated") {
        const worker = new Worker("/dedicated.js")
        worker.onmessage = (event) => resolve(event.data)
        worker.postMessage("probe")
      } else if (kind === "shared") {
        const worker = new SharedWorker("/shared.js")
        worker.port.onmessage = (event) => resolve(event.data)
        worker.port.postMessage("/probe")
      } else {
        void navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready).then((ready) => {
          const channel = new MessageChannel()
          channel.port1.onmessage = (event) => resolve(event.data)
          ready.active!.postMessage({ path: "/probe", init: null }, [channel.port2])
        })
      }
    })
    return { page: own, worker }
  }, kind) as Effect.Effect<{ readonly page: Probed; readonly worker: Probed }, unknown>

/**
 * What `probe()` reads in the page and in its one dedicated worker, which the first call starts and later calls
 * ask again, so a case can read a worker that was running before a declaration.
 */
const probeRunning = (page: Page.Page) =>
  page.evaluateInMainWorld(async () => {
    const scope = window as unknown as { probe?: () => Promise<unknown>; probed?: Worker }
    if (scope.probe === undefined) {
      const script = document.createElement("script")
      script.src = "/probe.js"
      await new Promise((resolve) => {
        script.onload = resolve
        document.head.append(script)
      })
    }
    const worker = scope.probed ??= new Worker("/dedicated.js")
    const own = await scope.probe!()
    const found = await new Promise((resolve) => {
      worker.onmessage = (event) => resolve(event.data)
      worker.postMessage("probe")
    })
    return { page: own, worker: found }
  }) as Effect.Effect<{ readonly page: Probed; readonly worker: Probed }, unknown>

/** The browser's own user agent, read in a page of a context that emulates none. */
const browserUserAgent = Effect.gen(function*() {
  const context = yield* Browser.newContext()
  const page = yield* context.newPage
  return yield* page.evaluateInMainWorld(() => navigator.userAgent)
})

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
      it.effect("attributes a service worker's synthetic 304 to the worker", () =>
        Effect.gen(function*() {
          const { origin, page } = yield* open()
          yield* page.goto(origin, { waitUntil: "load" })
          yield* register(page)
          yield* page.evaluateInMainWorld(() =>
            navigator.serviceWorker.controller !== null
              ? Promise.resolve()
              : new Promise<void>((resolve) =>
                navigator.serviceWorker.addEventListener("controllerchange", () => resolve(), { once: true })
              )
          )
          const response = yield* NetworkResponse.next(page, { url: origin + "/worker-304" })
          assert.strictEqual(yield* page.evaluateInMainWorld(() => fetch("/worker-304").then((r) => r.status)), 304)
          const observed = yield* response
          assert.strictEqual(observed.status, 304)
          assert.strictEqual(
            observed.servedBy,
            (yield* fullySupports("network.servedBy")) ? "serviceWorker" : "cacheOrServiceWorker"
          )
        }), timeout)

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

      it.effect("runs the service worker script its context's route fulfills", () =>
        Effect.gen(function*() {
          const { context, origin, page } = yield* open()
          yield* context.route(`${origin}/sw.js`, () =>
            Route.fulfill(
              HttpServerResponse.text(
                "self.addEventListener('install', () => self.skipWaiting());" +
                  "self.addEventListener('message', (event) => event.ports[0].postMessage('routed script'));",
                { contentType: "text/javascript" }
              )
            ))
          yield* page.goto(`${origin}/`, { waitUntil: "load" })
          yield* register(page)
          // Where the backend doesn't reach workers, the route still decides a script load the context reports, as
          // stock WebKit's download of it. The server's own script answers with the outcome of a fetch of the path
          const reported = (yield* NetworkRequest.history(context)).entries.some((request) =>
            request.url === `${origin}/sw.js`
          )
          assert.strictEqual(
            yield* fromServiceWorker(page, "/data"),
            (yield* reachesWorkers) || reported ? "routed script" : "ok:network"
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
        "sends its context's extra headers and user agent on a service worker's fetch, and gives it the client hints",
        () =>
          Effect.gen(function*() {
            const userAgent = yield* supports("emulation.userAgent")
            const clientHints = userAgent && (yield* supports("emulation.clientHints"))
            const { origin, page } = yield* open({
              emulation: {
                extraHTTPHeaders: { "x-strider-worker": "context" },
                ...(userAgent ? { userAgent: "Strider-ServiceWorker/1" } : {}),
                ...(clientHints ? { clientHints: { platform: "Android", model: "Pixel 7", mobile: true } } : {})
              }
            })
            yield* page.goto(`${origin}/`, { waitUntil: "load" })
            yield* register(page)
            const reply = yield* fromServiceWorker(page, "/headers")
            const headers = JSON.parse(reply.replace(/^ok:/, "")) as Record<string, string>
            if (!(yield* reachesWorkers)) return assert.isUndefined(headers["x-strider-worker"])
            assert.strictEqual(headers["x-strider-worker"], "context")
            if (userAgent) assert.strictEqual(headers["user-agent"], "Strider-ServiceWorker/1")
            // Chromium sends no Sec-CH-UA headers on a service worker's fetch, emulated or not, so the worker's own
            // navigator.userAgentData is what shows its hints
            if (clientHints) {
              assert.strictEqual(
                yield* fromServiceWorker(page, "/userAgentData"),
                `ok:${JSON.stringify({ platform: "Android", mobile: true })}`
              )
            }
          }),
        timeout
      )

      // A worker reads its context's locale, user agent and time zone as its page does: in its navigator, its `Intl`
      // and the headers of its own requests
      const emulatesIn = (kind: "dedicated" | "shared" | "service") =>
        it.effect(
          `emulates its context's locale, user agent and time zone in a ${kind} worker`,
          () =>
            Effect.gen(function*() {
              if (kind !== "dedicated" && !(yield* reachesWorkers)) return
              const locale = yield* supports("emulation.locale")
              const userAgent = yield* supports("emulation.userAgent")
              const timezone = yield* supports("emulation.timezone")
              const { origin, page } = yield* open({
                emulation: {
                  ...(locale ? { locale: "ru-RU" } : {}),
                  ...(userAgent ? { userAgent: "Strider-Worker/1" } : {}),
                  ...(timezone ? { timezone: "Asia/Tokyo" } : {})
                }
              })
              yield* page.goto(`${origin}/`, { waitUntil: "load" })
              const probed = yield* probeIn(page, kind)
              const expected = {
                ...(locale ? { languages: ["ru-RU"], language: "ru-RU", locale: "ru-RU" } : {}),
                ...(locale ? { acceptLanguageHeader: probed.page.acceptLanguageHeader } : {}),
                ...(userAgent ? { userAgent: "Strider-Worker/1", userAgentHeader: "Strider-Worker/1" } : {}),
                ...(timezone ? { timeZone: "Asia/Tokyo" } : {})
              }
              // Chromium's shared and service workers keep the browser's own `navigator.userAgent`, and Firefox's
              // dedicated workers send the browser's own user-agent header
              const ownUserAgent = userAgent && kind !== "dedicated" &&
                !(yield* fullySupports("emulation.userAgent.sharedWorkers"))
              const ownHeader = userAgent && kind === "dedicated" &&
                !(yield* supports("emulation.userAgent.dedicatedWorkerRequests"))
              const { userAgentHeader: _, ...withoutHeader } = expected as typeof expected & {
                userAgentHeader?: string
              }
              const expectedInWorker = {
                ...(ownHeader ? withoutHeader : expected),
                ...(ownUserAgent ? { userAgent: yield* browserUserAgent } : {})
              }
              const pick = (found: Probed, keys: object) =>
                Object.fromEntries(Object.keys(keys).map((key) => [key, found[key as keyof Probed]]))
              assert.deepStrictEqual(pick(probed.page, expected), expected, "the page")
              assert.deepStrictEqual(
                pick(probed.worker, expectedInWorker),
                expectedInWorker,
                `the ${kind} worker`
              )
            }),
          timeout
        )
      emulatesIn("dedicated")
      emulatesIn("shared")
      emulatesIn("service")

      it.effect(
        "applies a locale and user agent declared and released while a dedicated worker runs",
        () =>
          Effect.gen(function*() {
            const locale = yield* supports("emulation.locale")
            const userAgent = yield* supports("emulation.userAgent")
            const { context, origin, page } = yield* open()
            if (!locale && !userAgent) {
              const error = yield* Effect.flip(context.emulate({ locale: "ru-RU", userAgent: "Strider-Worker/1" }))
              assert.strictEqual(error._tag, "DeclarationError", String(error))
              return
            }
            const header = yield* supports("emulation.userAgent.dedicatedWorkerRequests")
            yield* page.goto(`${origin}/`, { waitUntil: "load" })
            const before = yield* probeRunning(page)
            const registration = yield* context.emulate({
              ...(locale ? { locale: "ru-RU" } : {}),
              ...(userAgent ? { userAgent: "Strider-Worker/1" } : {})
            })
            const during = yield* probeRunning(page)
            if (locale) {
              assert.deepStrictEqual(during.worker.languages, ["ru-RU"])
              assert.strictEqual(during.worker.acceptLanguageHeader, during.page.acceptLanguageHeader)
            }
            // A running worker's `navigator.userAgent` is the one it started with; its requests take the new one
            if (userAgent && header) assert.strictEqual(during.worker.userAgentHeader, "Strider-Worker/1")
            yield* registration.remove
            const after = yield* probeRunning(page)
            assert.deepStrictEqual(after.worker.languages, before.worker.languages)
            assert.strictEqual(after.worker.acceptLanguageHeader, before.worker.acceptLanguageHeader)
            assert.strictEqual(after.worker.userAgentHeader, before.worker.userAgentHeader)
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
            const script = yield* NetworkRequest.next(context, { url: `${origin}/sw.js` })
            const imported = yield* NetworkRequest.next(context, { url: `${origin}/imported.js` })
            yield* register(page)
            assert.strictEqual((yield* script).url, `${origin}/sw.js`)
            assert.strictEqual((yield* imported).url, `${origin}/imported.js`)
          }),
        timeout
      )

      it.effect(
        "keeps a service worker's script load out of the page that registers it, and frameless in its context",
        () =>
          Effect.gen(function*() {
            const { context, origin, page } = yield* open()
            yield* page.goto(`${origin}/`, { waitUntil: "load" })
            yield* register(page)
            const script = (request: NetworkRequest.NetworkRequest) => request.url === `${origin}/sw.js`
            assert.deepStrictEqual((yield* NetworkRequest.history(page)).entries.filter(script), [])
            // Where the backend reports the script load at all, it is the context's, from no frame
            for (const request of (yield* NetworkRequest.history(context)).entries.filter(script)) {
              assert.deepStrictEqual(NetworkRequest.frame(request), Option.none())
            }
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

      it.effect(
        "collects timing and sizes for a service worker's fetch in a context that collects them",
        () =>
          Effect.gen(function*() {
            if (!(yield* reachesWorkers)) return
            const { context, origin, page } = yield* open({ requestTiming: true, requestSizes: true })
            yield* page.goto(`${origin}/`, { waitUntil: "load" })
            yield* register(page)
            const sent = yield* NetworkRequest.next(context, { url: `${origin}/data` })
            assert.strictEqual(yield* fromServiceWorker(page, "/data"), "ok:network")
            const request = yield* sent
            assert.strictEqual((yield* (yield* NetworkRequest.end(context, request)))._tag, "Finished")
            const timing = yield* NetworkRequest.timing(context, request)
            assert.isTrue(Option.isSome(timing.startTime), "startTime")
            assert.isTrue(Option.isSome(timing.responseEnd), "responseEnd")
            const sizes = yield* NetworkRequest.sizes(context, request)
            assert.isTrue(Option.isSome(sizes.responseBodySize), "responseBodySize")
          }),
        timeout
      )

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

      for (
        const [title, path] of [
          ["ends a service worker its page unregisters", "/idle-sw.js"],
          ["ends an unregistered service worker with a top-level ServiceWorker binding", "/lexical-sw.js"],
          ["ends an unregistered service worker that declares a function with the binding name", "/own-binding-sw.js"]
        ] as const
      ) {
        it.effect(title, () =>
          Effect.gen(function*() {
            if (!(yield* supports("workers.service"))) return
            const { context, origin, page } = yield* open()
            yield* page.goto(`${origin}/`, { waitUntil: "load" })
            const started = yield* BrowserWorker.next(context, { kind: "service" })
            const unregistered = yield* page.evaluateInMainWorld(async (path) => {
              const registration = await navigator.serviceWorker.register(path)
              await navigator.serviceWorker.ready
              return await registration.unregister()
            }, path)
            assert.isTrue(unregistered)
            const worker = yield* started
            const ended = yield* worker.closed.pipe(Effect.timeoutOption("5 seconds"))
            assert(Option.isSome(ended), "the unregistered service worker is still running")
          }), timeout)
      }

      it.effect(
        "ends unregistered service workers that shadow globals or run as modules",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("workers.service"))) return
            const { context, origin, page } = yield* open()
            yield* page.goto(`${origin}/`, { waitUntil: "load" })
            for (
              const [path, type] of [
                ["/strict-lexical-sw.js", "classic"],
                ["/hoisted-sw.js", "classic"],
                ["/module-sw.js", "module"]
              ] as const
            ) {
              const started = yield* BrowserWorker.next(context, { kind: "service" })
              const unregistered = yield* page.evaluateInMainWorld(async (input) => {
                const registration = await navigator.serviceWorker.register(input.path, { type: input.type })
                await navigator.serviceWorker.ready
                return await registration.unregister()
              }, { path, type })
              assert.isTrue(unregistered, path)
              const worker = yield* started
              const ended = yield* worker.closed.pipe(Effect.timeoutOption("5 seconds"))
              assert(Option.isSome(ended), `the unregistered service worker ${path} is still running`)
            }
          }),
        timeout
      )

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

        // A client of its own, on the browser's debugging port, stops the worker and starts it again: the restarted
        // worker reaches `running`, answers the page through the context's route, and is the context's one worker
        it.effect(
          "runs a service worker that another CDP client stops and starts again",
          () =>
            Effect.gen(function*() {
              const fs = yield* FileSystem.FileSystem
              const userDataDir = yield* fs.makeTempDirectoryScoped({ prefix: "strider-sw-restart-" })
              yield* Effect.gen(function*() {
                const origin = yield* serve
                const page = yield* Browser.newPage()
                yield* page.goto(`${origin}/`, { waitUntil: "load" })
                yield* register(page)

                const { browserPath, port } = yield* DevToolsActivePort.read(userDataDir)
                const cdp = yield* CdpConnection.make(
                  yield* Transport.webSocket(`ws://127.0.0.1:${port}${browserPath}`)
                )
                const { targetInfos } = yield* Target.getTargets({}).pipe(Protocol.on(cdp.browser))
                const pageTarget = targetInfos.find((info) => info.type === "page" && info.url === `${origin}/`)
                assert.isDefined(pageTarget, "no page target shows the origin")
                const { sessionId } = yield* Target.attachToTarget({ targetId: pageTarget!.targetId, flatten: true })
                  .pipe(Protocol.on(cdp.browser))
                const session = yield* cdp.session(sessionId)
                const scopeURL = `${origin}/`
                const reaches = (
                  events: Stream.Stream<CdpServiceWorker.WorkerVersionUpdatedParams, unknown>,
                  runningStatus: CdpServiceWorker.ServiceWorkerVersionRunningStatus
                ) =>
                  events.pipe(
                    Stream.filter(({ versions }) =>
                      versions.some((version) =>
                        version.scriptURL === `${origin}/sw.js` && version.runningStatus === runningStatus
                      )
                    ),
                    Stream.runHead,
                    Effect.timeoutOption("10 seconds")
                  )

                const versions = yield* session.subscribe(CdpServiceWorker.workerVersionUpdated)
                yield* CdpServiceWorker.enable().pipe(Protocol.on(session))
                const version = yield* versions.pipe(
                  Stream.flatMap(({ versions }) => Stream.fromIterable(versions)),
                  Stream.filter((version) => version.scriptURL === `${origin}/sw.js`),
                  Stream.runHead,
                  Effect.map(Option.getOrThrow),
                  Effect.timeout("10 seconds")
                )
                const versionId = version.versionId

                yield* page.context.route(`${origin}/routed`, () => Route.fulfill(HttpServerResponse.text("routed")))
                assert.strictEqual(yield* fromServiceWorker(page, "/routed"), "ok:routed")
                const stopped = yield* session.subscribe(CdpServiceWorker.workerVersionUpdated)
                yield* CdpServiceWorker.stopWorker({ versionId }).pipe(Protocol.on(session))
                assert.isTrue(Option.isSome(yield* reaches(stopped, "stopped")), "the worker never stopped")

                const running = yield* session.subscribe(CdpServiceWorker.workerVersionUpdated)
                yield* CdpServiceWorker.startWorker({ scopeURL }).pipe(Protocol.on(session))
                assert.isTrue(Option.isSome(yield* reaches(running, "running")), "the restarted worker never ran")
                assert.strictEqual(yield* fromServiceWorker(page, "/data"), "ok:network")
                assert.strictEqual(yield* fromServiceWorker(page, "/routed"), "ok:routed")
                // The stopped worker's realm went with it, and the restarted one evaluates
                const workers = yield* page.context.workers
                assert.strictEqual(workers.length, 1)
                assert.isTrue(yield* workers[0]!.evaluate(() => (self as unknown as { imported: boolean }).imported))
                // The restarted worker still ends once unregistered and no longer controlling a page
                yield* page.evaluateInMainWorld(async () => {
                  const registration = await navigator.serviceWorker.getRegistration()
                  await registration!.unregister()
                })
                yield* page.goto("about:blank")
                assert(
                  Option.isSome(yield* workers[0]!.closed.pipe(Effect.timeoutOption("5 seconds"))),
                  "the restarted unregistered service worker is still running"
                )
              }).pipe(
                Effect.provide(
                  Chromium.layer({
                    executablePath: chromium.executable,
                    userDataDir,
                    args: ["--remote-debugging-port=0"]
                  }).pipe(Layer.provide(NodeServices.layer))
                ),
                Effect.scoped
              )
            }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))),
          timeout
        )
      }
    })
  })
