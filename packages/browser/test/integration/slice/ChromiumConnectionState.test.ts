/** The browser's connection state on Chromium (`connectionState.ts`): launched, and attached to a started browser. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, it } from "@effect/vitest"
import { Browser } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as http from "node:http"
import type * as net from "node:net"
import { chromium } from "../browsers.ts"
import { chromiumStartable, connectionState } from "./connectionState.ts"

const startable = chromiumStartable((endpoint) => Chromium.layerConnect(endpoint))

connectionState(
  "Chromium",
  Chromium.layer({ executablePath: chromium.executable }).pipe(Layer.provide(NodeServices.layer)),
  startable
)

/** A server on 127.0.0.1 with a page and a service worker that takes control at once; its origin. */
const serve = Effect.acquireRelease(
  Effect.callback<http.Server>((resume) => {
    const server = http.createServer((request, response) => {
      const sw = request.url === "/sw.js"
      response.writeHead(200, { "content-type": sw ? "text/javascript" : "text/html", "cache-control": "no-store" })
      response.end(
        sw
          ? "self.addEventListener('install', () => self.skipWaiting()); self.addEventListener('message', e => { e.source.postMessage('busy'); while (true) {} })"
          : "<title>worker</title>"
      )
    })
    server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)))
  }),
  (server) =>
    Effect.callback<void>((resume) => {
      server.closeAllConnections()
      server.close(() => resume(Effect.void))
    })
).pipe(Effect.map((server) => `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`))

/**
 * Sends CDP commands over the browser's own WebSocket, outside Strider, in order; one marked `session` goes to the
 * session an earlier `attachToTarget` gave, and one with `until` waits for that event after its reply. Their results.
 */
const raw = (
  endpoint: string,
  commands: ReadonlyArray<{ method: string; params?: object; session?: boolean; until?: string }>
) =>
  Effect.promise(async () => {
    const version = await fetch(`${endpoint}/json/version`).then((r) => r.json())
    const ws = new WebSocket(version.webSocketDebuggerUrl)
    await new Promise((resolve) => (ws.onopen = resolve))
    const waiting = new Map<number | string, (result: any) => void>()
    ws.onmessage = (m) => {
      const message = JSON.parse(String(m.data))
      waiting.get(message.id ?? message.method)?.(message.result ?? message.error)
    }
    const results: Array<any> = []
    let sessionId: string | undefined
    for (const [index, command] of commands.entries()) {
      const event = command.until === undefined
        ? undefined
        : new Promise((resolve) => waiting.set(command.until!, resolve))
      const result = await new Promise<any>((resolve) => {
        waiting.set(index, resolve)
        ws.send(
          JSON.stringify({
            id: index,
            method: command.method,
            params: command.params ?? {},
            ...(command.session ? { sessionId } : {})
          })
        )
      })
      await event
      if (result?.sessionId !== undefined) sessionId = result.sessionId
      results.push(result)
    }
    ws.close()
    return results
  })

describe("connecting to a Chromium that has a service worker", () => {
  // A service worker registered before Strider connects, with no other client attached, is the default context's
  // as soon as the connection is made
  for (const busy of [false, true]) {
    it.live(
      busy
        ? "connecting completes when an existing service worker is busy"
        : "a connection lists the default context's service worker at once",
      () =>
        Effect.gen(function*() {
          const origin = yield* serve
          const { endpoint } = yield* startable.start
          const created = yield* raw(endpoint, [{ method: "Target.createTarget", params: { url: "about:blank" } }])
          const registered = yield* raw(endpoint, [
            { method: "Target.attachToTarget", params: { targetId: created[0].targetId, flatten: true } },
            { method: "Page.enable", session: true },
            { method: "Page.navigate", params: { url: origin }, session: true, until: "Page.loadEventFired" },
            {
              method: "Runtime.evaluate",
              params: {
                expression:
                  "navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(() => 'ready')",
                awaitPromise: true
              },
              session: true
            }
          ])
          assert.strictEqual(registered[3].result.value, "ready", "the service worker is active")
          if (busy) {
            const started = yield* raw(endpoint, [
              { method: "Target.attachToTarget", params: { targetId: created[0].targetId, flatten: true } },
              {
                method: "Runtime.evaluate",
                params: {
                  expression:
                    "new Promise(resolve => { navigator.serviceWorker.addEventListener('message', () => resolve('busy'), { once: true }); navigator.serviceWorker.ready.then(r => r.active.postMessage('start')) })",
                  awaitPromise: true
                },
                session: true
              }
            ])
            assert.strictEqual(started[1].result.value, "busy", "the worker entered its busy handler")
          }
          const attached = Chromium.layerConnect(endpoint).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))
          const browser = Context.get(yield* Layer.build(attached).pipe(Effect.timeout("3 seconds")), Browser.Browser)
          const workers = yield* browser.defaultContext.workers
          assert.lengthOf(workers, 1, "the connection lists it")
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      60_000
    )
  }

  it.live(
    "a service worker a page of the connection registers activates",
    () =>
      Effect.gen(function*() {
        const origin = yield* serve
        const { endpoint } = yield* startable.start
        const attached = Chromium.layerConnect(endpoint).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))
        const browser = Context.get(yield* Layer.build(attached).pipe(Effect.timeout("3 seconds")), Browser.Browser)
        const context = yield* browser.defaultContext.control
        const page = yield* context.newPage
        yield* page.goto(origin, { waitUntil: "load" })
        const ready = yield* page.evaluateInMainWorld(() =>
          navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready).then(() => "ready")
        ).pipe(Effect.timeoutOption("5 seconds"))
        assert.deepStrictEqual(ready, Option.some("ready"), "the service worker never activated")
        const workers = yield* context.workers
        assert.lengthOf(workers, 1, "the connection lists it")
        const unregistered = yield* page.evaluateInMainWorld(() =>
          navigator.serviceWorker.getRegistration().then((registration) => registration!.unregister())
        )
        assert.isTrue(unregistered, "the service worker was unregistered")
        assert(
          Option.isSome(yield* workers[0]!.closed.pipe(Effect.timeoutOption("5 seconds"))),
          "the unregistered service worker registered by a page of the connection is still running"
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "ends an already-running service worker attached at connect once unregistered",
    () =>
      Effect.gen(function*() {
        const origin = yield* serve
        const { endpoint } = yield* startable.start
        const created = yield* raw(endpoint, [{ method: "Target.createTarget", params: { url: "about:blank" } }])
        const registered = yield* raw(endpoint, [
          { method: "Target.attachToTarget", params: { targetId: created[0].targetId, flatten: true } },
          { method: "Page.enable", session: true },
          { method: "Page.navigate", params: { url: origin }, session: true, until: "Page.loadEventFired" },
          {
            method: "Runtime.evaluate",
            params: {
              expression:
                "navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(() => 'ready')",
              awaitPromise: true
            },
            session: true
          }
        ])
        assert.strictEqual(registered[3].result.value, "ready", "the service worker is active")
        const attached = Chromium.layerConnect(endpoint).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))
        const browser = Context.get(yield* Layer.build(attached).pipe(Effect.timeout("3 seconds")), Browser.Browser)
        const workers = yield* browser.defaultContext.workers
        assert.lengthOf(workers, 1, "the connection lists it")
        const unregistered = yield* raw(endpoint, [
          { method: "Target.attachToTarget", params: { targetId: created[0].targetId, flatten: true } },
          {
            method: "Runtime.evaluate",
            params: {
              expression: "navigator.serviceWorker.getRegistration().then(r => r.unregister())",
              awaitPromise: true
            },
            session: true
          }
        ])
        assert.strictEqual(unregistered[1].result.value, true, "the service worker was unregistered")
        assert(
          Option.isSome(yield* workers[0]!.closed.pipe(Effect.timeoutOption("5 seconds"))),
          "the unregistered service worker attached at connect is still running"
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )
})
