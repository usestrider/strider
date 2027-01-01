/** The browser's connection state on Chromium (`connectionState.ts`): launched, and attached to a started browser. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, it } from "@effect/vitest"
import { Browser, Deadline, Dialog, Route } from "@usestrider/browser"
import { Debugger, Runtime, Target } from "@usestrider/browser/cdp"
import { Chromium } from "@usestrider/browser/chromium"
import { CdpConnection, Protocol, Transport } from "@usestrider/browser/protocol"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Socket from "effect/socket/Socket"
import * as Stream from "effect/Stream"
import * as http from "node:http"
import type * as net from "node:net"
import { vi } from "vitest"
import { chromium } from "../browsers.ts"
import { chromiumStartable, connectionState } from "./connectionState.ts"

const startable = chromiumStartable((endpoint) => Chromium.layerConnect(endpoint))

connectionState(
  "Chromium",
  Chromium.layer({ executablePath: chromium.executable }).pipe(Layer.provide(NodeServices.layer)),
  startable
)

/** The requests to `/pending`, for the test that made them to answer. */
const unanswered: Array<http.ServerResponse> = []

const dedicatedWorkerFixture = (url: string, port: number): string | undefined => {
  switch (url) {
    case "/sync-worker":
      return "<script>window.w = new Worker('/sync.js'); w.onmessage = () => { document.title = 'ready' }</script>"
    case "/sync.js":
      return "postMessage('ready'); const xhr = new XMLHttpRequest(); xhr.open('GET', '/pending', false); xhr.send()"
    case "/dialog-worker":
      return "<script>new Worker('/inner.js').onmessage = () => setTimeout(() => alert('x'), 100)</script>"
    case "/dialog-frame-worker-page":
      return `<iframe src="http://localhost:${port}/dialog-worker"></iframe>`
    // Leaves itself once its worker runs, so it's cached with no client attached
    case "/cached-worker":
      return "<script>onload = () => new Worker('/inner.js').onmessage = () => setTimeout(() => { location.href = '/plain' }, 100)</script>"
    case "/clock-worker":
      return "<script>new Worker('/inner.js').onmessage = () => { document.title = 'ready' }</script>"
    case "/nested-workers":
      return "<script>new Worker('/outer.js').onmessage = () => { document.title = 'ready' }</script>"
    case "/other-worker":
      return "<script>new Worker('/other.js').onmessage = () => { document.title = 'ready' }</script>"
    case "/other.js":
      // A script can name its own scheduler without changing the browser's.
      return "const scheduler = {}; postMessage('ready')"
    case "/outer.js":
      return "new Worker('/inner.js').onmessage = () => postMessage('ready')"
    case "/inner.js":
      return "postMessage('ready')"
    case "/cross-site-frame-worker":
      return `<script>onmessage = () => { document.title = 'ready' }</script><iframe src="http://localhost:${port}/frame-worker"></iframe>`
    case "/frame-worker":
      return "<script>new Worker('/inner.js').onmessage = () => parent.postMessage('ready', '*')</script>"
    default:
      return undefined
  }
}

/** A server on 127.0.0.1 with a page and a service worker that takes control at once; its origin. */
const serve = Effect.acquireRelease(
  Effect.callback<http.Server>((resume) => {
    const server = http.createServer((request, response) => {
      if (request.url === "/empty-sw.js") {
        response.writeHead(200, { "content-type": "text/javascript" })
        response.end()
        return
      }
      // Only a declaration at its top level, so it has nowhere there to pause before
      if (request.url === "/declarations-sw.js") {
        response.writeHead(200, { "content-type": "text/javascript" })
        response.end("function declared() {}")
        return
      }
      if (request.url === "/null-version.js") {
        response.writeHead(200, { "content-type": "text/javascript" })
        response.end("function serviceWorker() {}\nserviceWorker = null")
        return
      }
      if (request.url === "/named-entry.js") {
        response.writeHead(200, { "content-type": "text/javascript" })
        response.end("debugger;\n//# sourceURL=worker-bundle.js")
        return
      }
      if (request.url === "/shared.js") {
        response.writeHead(200, { "content-type": "text/javascript" })
        response.end("onconnect = event => event.ports[0].postMessage('ready')")
        return
      }
      // Keeps a worker in its synchronous request until the test answers it
      if (request.url === "/pending") {
        unanswered.push(response)
        return
      }
      // Pages with dedicated workers; each is titled "ready" once every worker it has has answered
      const dedicated = dedicatedWorkerFixture(request.url!, request.socket.localPort!)
      if (dedicated !== undefined) {
        response.writeHead(200, { "content-type": request.url!.endsWith(".js") ? "text/javascript" : "text/html" })
        response.end(dedicated)
        return
      }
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

const browserSocket = async (endpoint: string): Promise<string> => {
  const version = await fetch(`${endpoint}/json/version`).then((response) => response.json())
  return version.webSocketDebuggerUrl
}

/**
 * Sends CDP commands over the browser's own WebSocket, outside Strider, in order; one marked `session` goes to the
 * session an earlier `attachToTarget` gave, and one with `until` waits for that event after its reply. Their results.
 */
const raw = (
  endpoint: string,
  commands: ReadonlyArray<{ method: string; params?: object; session?: boolean; until?: string }>
) =>
  Effect.promise(async () => {
    const ws = new WebSocket(await browserSocket(endpoint))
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

/**
 * A WebSocket constructor for Strider's connection that holds back each service worker's attach under a page's,
 * frame's or worker's session (an attach whose outer message has a session) until the browser session's detach of
 * that worker's own session arrives, then delivers the attach just after it. An attach that comes after that detach
 * passes straight through. Chromium may report the second attach as Strider releases the worker; this makes it
 * arrive once the browser session's entry has ended. Every other message passes through in order.
 */
const holdingNestedWorkerAttach: Socket.WebSocketConstructor["Service"] = (url, options) => {
  const socket = new globalThis.WebSocket(url, options as string | Array<string> | undefined)
  // The browser session's service worker sessions, by target; the nested attaches held, by target
  const browserSessions = new Map<string, string>()
  const held = new Map<string, Array<MessageEvent>>()
  // The service workers whose browser session has already detached
  const detached = new Set<string>()
  const listen = socket.addEventListener.bind(socket) as (
    type: string,
    listener: (event: MessageEvent) => void,
    options?: boolean | AddEventListenerOptions
  ) => void
  socket.addEventListener = ((type: string, listener: (event: MessageEvent) => void, options?: unknown) => {
    if (type !== "message") return listen(type, listener, options as AddEventListenerOptions)
    listen("message", (event) => {
      const message = JSON.parse(String(event.data))
      if (message.method === "Target.attachedToTarget" && message.params.targetInfo.type === "service_worker") {
        const targetId: string = message.params.targetInfo.targetId
        if (message.sessionId === undefined) browserSessions.set(targetId, message.params.sessionId)
        else if (!detached.has(targetId)) {
          held.set(targetId, [...(held.get(targetId) ?? []), event])
          return
        }
      }
      if (message.method === "Target.detachedFromTarget" && message.sessionId === undefined) {
        for (const [targetId, session] of browserSessions) {
          if (session !== message.params.sessionId) continue
          browserSessions.delete(targetId)
          detached.add(targetId)
          const attaches = held.get(targetId) ?? []
          held.delete(targetId)
          listener(event)
          for (const attach of attaches) listener(attach)
          return
        }
      }
      listener(event)
    }, options as AddEventListenerOptions)
  }) as typeof socket.addEventListener
  return socket
}

it("delivers a nested worker attach when the browser detach already arrived", () => {
  vi.stubGlobal("WebSocket", EventTarget)
  try {
    const socket = holdingNestedWorkerAttach("ws://localhost") as WebSocket
    const received: Array<object> = []
    socket.addEventListener("message", (event) => received.push(JSON.parse(String(event.data))))
    const targetInfo = { targetId: "worker", type: "service_worker" }
    const messages = [
      { method: "Target.attachedToTarget", params: { sessionId: "browser-worker", targetInfo } },
      { method: "Target.detachedFromTarget", params: { sessionId: "browser-worker" } },
      { method: "Target.attachedToTarget", sessionId: "page", params: { sessionId: "page-worker", targetInfo } },
      { id: 1, result: {} }
    ]
    for (const message of messages) socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }))
    assert.deepStrictEqual(received, messages)
  } finally {
    vi.unstubAllGlobals()
  }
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
    "a shared worker a page of the connection starts waits for its other debugging client to resume it",
    () =>
      Effect.gen(function*() {
        const origin = yield* serve
        const { endpoint } = yield* startable.start
        const client = yield* CdpConnection.make(
          yield* Transport.webSocket(yield* Effect.promise(() => browserSocket(endpoint)))
        )
        const attaches = yield* client.browser.subscribe(Target.attachedToTarget)
        yield* Target.setAutoAttach({
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
          filter: [{ type: "shared_worker" }, { exclude: true }]
        }).pipe(Protocol.on(client.browser))
        const attached = Chromium.layerConnect(endpoint)
        const browser = Context.get(yield* Layer.build(attached), Browser.Browser)
        const page = yield* (yield* browser.defaultContext.control).newPage
        yield* page.goto(origin, { waitUntil: "load" })
        yield* page.evaluateInMainWorld(() => {
          const worker = new SharedWorker("/shared.js")
          Reflect.set(
            window,
            "workerReply",
            new Promise<string>((resolve) => {
              worker.port.onmessage = (event) => resolve(event.data)
            })
          )
        })
        const event = Option.getOrThrow(yield* Stream.runHead(attaches).pipe(Effect.timeout("5 seconds")))
        assert.isTrue(event.waitingForDebugger)
        const ready = page.evaluateInMainWorld(() => Reflect.get(window, "workerReply") as Promise<string>)
        const beforeResume = yield* ready.pipe(Effect.timeoutOption("1 second"))
        yield* Runtime.runIfWaitingForDebugger().pipe(Protocol.on(yield* client.session(event.sessionId)))
        assert.strictEqual(yield* ready.pipe(Effect.timeout("5 seconds")), "ready")
        assert.deepStrictEqual(beforeResume, Option.none(), "the worker ran before the waiting client resumed it")
      }).pipe(
        Effect.scoped,
        Effect.provide(NodeSocket.layerWebSocketConstructor),
        Effect.provide(NodeServices.layer)
      ),
    60_000
  )

  // Strider's page sessions place no hold on a service worker that exists before Strider connects, so connecting
  // leaves another client's hold on it alone. Once the holder resumes it, the worker starts,
  // and Strider still lets go of it once it's unregistered. The second client names a setup script with the worker's
  // own URL during the hold, on a worker whose script is only a declaration.
  for (
    const [index, [workerScript, holderDebugger, setup, title]] of ([
      [
        "/sw.js",
        true,
        "unnamed",
        "connecting leaves a service worker another debugging client holds waiting for that client"
      ],
      [
        "/declarations-sw.js",
        true,
        "workerUrl",
        "connecting leaves a held service worker waiting for a client that names its setup script with the worker URL"
      ],
      [
        "/named-entry.js",
        false,
        "unnamed",
        "a held worker whose entry script sets sourceURL runs past debugger when the holder has no debugger enabled"
      ],
      [
        "/sw.js",
        false,
        "debuggerStatement",
        "a held worker activates after its client evaluates a debugger statement with its debugger disabled"
      ]
    ] as const).entries()
  ) {
    // The timed check that the worker still waits before its resume runs once; the other cases share its rule
    const first = index === 0
    it.live(
      title,
      () =>
        Effect.gen(function*() {
          const origin = yield* serve
          const { endpoint } = yield* startable.start
          const client = yield* CdpConnection.make(
            yield* Transport.webSocket(yield* Effect.promise(() => browserSocket(endpoint)))
          )
          const attaches = yield* client.browser.subscribe(Target.attachedToTarget)
          yield* Target.setAutoAttach({
            autoAttach: true,
            waitForDebuggerOnStart: true,
            flatten: true,
            filter: [{ type: "service_worker" }, { exclude: true }]
          }).pipe(Protocol.on(client.browser))
          const created = yield* raw(endpoint, [{ method: "Target.createTarget", params: { url: "about:blank" } }])
          const inPage = (expression: string) =>
            raw(endpoint, [
              { method: "Target.attachToTarget", params: { targetId: created[0].targetId, flatten: true } },
              { method: "Runtime.evaluate", params: { expression, awaitPromise: true }, session: true }
            ]).pipe(Effect.map((results) => results[1].result.value))
          yield* raw(endpoint, [
            { method: "Target.attachToTarget", params: { targetId: created[0].targetId, flatten: true } },
            { method: "Page.enable", session: true },
            { method: "Page.navigate", params: { url: origin }, session: true, until: "Page.loadEventFired" },
            {
              method: "Runtime.evaluate",
              params: {
                expression: `void navigator.serviceWorker.register('${workerScript}')`
              },
              session: true
            }
          ])
          const event = Option.getOrThrow(yield* Stream.runHead(attaches).pipe(Effect.timeout("5 seconds")))
          assert.isTrue(event.waitingForDebugger)
          const workerSession = yield* client.session(event.sessionId)
          // Strider's own traffic: the sessions service workers attached on at the browser level and under a page,
          // the sessions it detached, and the sessions it resumed
          const browserLevel = new Set<string>()
          const pageLevel = new Set<string>()
          const detached = new Set<string>()
          const resumed: Array<string> = []
          // Strider's page sessions auto-attach service workers so Chromium reports a new worker's script request,
          // so Chromium also attaches this existing worker under the page whose URL its scope covers. Strider detaches
          // that attach and keeps the browser-level one as the worker's entry. It can arrive after connecting
          // returns, so the case waits for it and for its detach.
          let attachedUnderPage!: () => void
          const underPage = new Promise<void>((resolve) => (attachedUnderPage = resolve))
          let checkDetached!: () => void
          const pageAttachesDetached = new Promise<void>((resolve) => {
            checkDetached = () => {
              if (pageLevel.size > 0 && [...pageLevel].every((session) => detached.has(session))) resolve()
            }
          })
          const recording: Socket.WebSocketConstructor["Service"] = (url, options) => {
            const socket = new globalThis.WebSocket(url, options as string | Array<string> | undefined)
            socket.addEventListener("message", (message) => {
              const incoming = JSON.parse(String(message.data))
              if (
                incoming.method === "Target.attachedToTarget" && incoming.params.targetInfo.type === "service_worker"
              ) {
                if (incoming.sessionId === undefined) {
                  browserLevel.add(incoming.params.sessionId)
                } else {
                  pageLevel.add(incoming.params.sessionId)
                  attachedUnderPage()
                  checkDetached()
                }
              }
            })
            const send = socket.send.bind(socket)
            socket.send = (data) => {
              const outgoing = JSON.parse(String(data))
              if (outgoing.method === "Runtime.runIfWaitingForDebugger") resumed.push(outgoing.sessionId)
              if (outgoing.method === "Target.detachFromTarget" && outgoing.params?.sessionId !== undefined) {
                detached.add(outgoing.params.sessionId)
                checkDetached()
              }
              send(data)
            }
            return socket
          }
          const browser = Context.get(
            yield* Layer.build(Chromium.layerConnect(endpoint)).pipe(
              Effect.provideService(Socket.WebSocketConstructor, recording),
              Effect.timeout("5 seconds")
            ),
            Browser.Browser
          )
          const workers = yield* browser.defaultContext.workers
          assert.lengthOf(workers, 1, "the connection lists it")
          yield* Effect.promise(() => underPage).pipe(Effect.timeout("5 seconds"))
          assert.strictEqual(browserLevel.size, 1, "Strider attached the service worker at the browser level")
          yield* Effect.promise(() => pageAttachesDetached).pipe(Effect.timeout("5 seconds"))
          assert.deepStrictEqual(
            resumed.filter((session) => browserLevel.has(session) || pageLevel.has(session)),
            [],
            "connecting resumed the worker its other client holds"
          )
          if (first) {
            const ready = yield* inPage(
              "Promise.race([navigator.serviceWorker.ready.then(() => 'ready'), new Promise(r => setTimeout(() => r('waiting'), 1000))])"
            )
            assert.strictEqual(ready, "waiting", "connecting ran the worker its other client holds")
          }
          if (holderDebugger) yield* Debugger.enable({}).pipe(Protocol.on(workerSession))
          // DevTools clients can name their setup script for the Sources panel before allowing startup
          const expressions = {
            unnamed: "self.setupComplete = () => true",
            debuggerStatement: "debugger; self.setupComplete = () => true",
            workerUrl: `self.setupComplete = () => true\n//# sourceURL=${event.targetInfo.url}`
          }
          const prepared = yield* Runtime.evaluate({ expression: expressions[setup] }).pipe(
            Protocol.on(workerSession),
            Effect.timeout("2 seconds")
          )
          assert.isUndefined(prepared.exceptionDetails)
          yield* Runtime.runIfWaitingForDebugger().pipe(Protocol.on(workerSession))
          const afterResume = yield* inPage(
            "Promise.race([navigator.serviceWorker.ready.then(() => 'ready'), new Promise(r => setTimeout(() => r('waiting'), 5000))])"
          )
          assert.strictEqual(
            afterResume,
            "ready",
            "the service worker never activated once its other client resumed it"
          )
          // Chromium keeps a worker any session is attached to, so the other client lets go first
          yield* Target.detachFromTarget({ sessionId: event.sessionId }).pipe(Protocol.on(client.browser))
          assert.isTrue(
            yield* inPage("navigator.serviceWorker.getRegistration().then(r => r.unregister())"),
            "the service worker was unregistered"
          )
          assert(
            Option.isSome(yield* workers[0]!.closed.pipe(Effect.timeoutOption("5 seconds"))),
            "the unregistered service worker its other client held is still running"
          )
        }).pipe(
          Effect.scoped,
          Effect.provide(NodeSocket.layerWebSocketConstructor),
          Effect.provide(NodeServices.layer)
        ),
      60_000
    )
  }

  for (
    const [script, title] of [
      ["/sw.js", "ends an already-running service worker attached at connect once unregistered"],
      ["/empty-sw.js", "ends an unregistered worker when Chromium collected its script before connect"],
      [
        "/null-version.js",
        "warns that an existing worker has no redundancy watch if its version is null after its script loaded"
      ]
    ] as const
  ) {
    it.live(
      title,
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
                  `navigator.serviceWorker.register('${script}').then(() => navigator.serviceWorker.ready).then(() => 'ready')`,
                awaitPromise: true
              },
              session: true
            }
          ])
          assert.strictEqual(registered[3].result.value, "ready", "the service worker is active")
          if (script === "/empty-sw.js") {
            // Nothing retains the empty script. Collect it before the connection evaluates the watch in this worker.
            const [{ targetInfos }] = yield* raw(endpoint, [{ method: "Target.getTargets" }])
            const target = targetInfos.find((info: { url: string }) => info.url === `${origin}/empty-sw.js`)
            assert.isDefined(target)
            const [, collected] = yield* raw(endpoint, [
              { method: "Target.attachToTarget", params: { targetId: target.targetId, flatten: true } },
              { method: "HeapProfiler.collectGarbage", session: true }
            ])
            assert.deepStrictEqual(collected, {})
          }
          // An unregistered worker's second attach arrives once Strider has released it and its entry has ended
          const attached = Chromium.layerConnect(endpoint).pipe(
            Layer.provide(
              script === "/null-version.js"
                ? NodeSocket.layerWebSocketConstructor
                : Layer.succeed(Socket.WebSocketConstructor, holdingNestedWorkerAttach)
            )
          )
          const warning = yield* Deferred.make<void>()
          const loggers = yield* Logger.CurrentLoggers
          const logger = Logger.make((entry) => {
            if (
              entry.logLevel === "Warn" &&
              /has no redundancy watch: its global has no version after its script loaded/.test(String(entry.message))
            ) {
              Deferred.doneUnsafe(warning, Effect.void)
            }
          })
          const browser = Context.get(
            yield* Layer.build(attached).pipe(
              Effect.provideService(Logger.CurrentLoggers, new Set([...loggers, logger])),
              Effect.timeout("3 seconds")
            ),
            Browser.Browser
          )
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
          // The fixture's version stays null, so nothing reports it redundant: the warning is the only outcome
          const outcome = script === "/null-version.js" ? Deferred.await(warning) : workers[0]!.closed
          assert(
            Option.isSome(yield* outcome.pipe(Effect.timeoutOption("5 seconds"))),
            script === "/null-version.js"
              ? "Strider never warned that the worker's version was still null after its script loaded"
              : "the unregistered service worker attached at connect is still running"
          )
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      60_000
    )
  }
})

/** Another client of a browser already running, connected until its scope closes. */
const client = (endpoint: string) =>
  Layer.build(
    Chromium.layerConnect(endpoint).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))
  ).pipe(Effect.map(Context.get(Browser.Browser)), Effect.timeout("3 seconds"))

/** Opens a page with no client attached, then connects once its workers have run. */
const connectedTo = Effect.fnUntraced(function*(path: string) {
  const origin = yield* serve
  const { endpoint } = yield* startable.start
  const targets = yield* Effect.promise(async () => {
    await fetch(`${endpoint}/json/new?${encodeURIComponent(origin + path)}`, { method: "PUT" })
    for (;;) {
      const targets = await fetch(`${endpoint}/json/list`).then((response) => response.json())
      if (targets.some((target: { title: string }) => target.title === "ready")) {
        return targets as ReadonlyArray<{ type: string }>
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }).pipe(Effect.timeout("10 seconds"))
  const browser = yield* client(endpoint)
  return { context: yield* browser.defaultContext.control, targets }
})

describe("connecting to a Chromium that has a dedicated worker", () => {
  // Pages opened with no other client attached, whose workers are running before Strider connects
  for (
    const [path, expected, title] of [
      ["/nested-workers", ["/inner.js", "/outer.js"], "a page lists its worker and that worker's worker at once"],
      ["/cross-site-frame-worker", ["/inner.js"], "a page lists its cross-site iframe's worker at once"]
    ] as const
  ) {
    it.live(
      title,
      () =>
        Effect.gen(function*() {
          const { context, targets } = yield* connectedTo(path)
          assert.strictEqual(
            targets.some((target) => target.type === "iframe"),
            path === "/cross-site-frame-worker",
            "a cross-site iframe has a process of its own"
          )
          // Nothing between connecting and this read waits for a page, as reading its URL would
          const workers = yield* Effect.forEach(yield* context.pages, (page) => page.workers)
          assert.deepStrictEqual(
            workers.flat().map((worker) => new URL(String(worker.url)).pathname).sort(),
            [...expected]
          )
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      60_000
    )
  }

  it.live(
    "a page reads its workers without one in a synchronous request, and lists it once that is answered",
    () =>
      Effect.gen(function*() {
        const { context } = yield* connectedTo("/sync-worker").pipe(Protocol.withCommandTimeout("1 second"))
        const pages = yield* Effect.forEach(yield* context.pages, (page) => page.control)
        const titles = yield* Effect.forEach(pages, (page) => page.evaluateInMainWorld(() => document.title))
        const page = pages[titles.indexOf("ready")]!
        assert.deepStrictEqual(yield* page.workers.pipe(Effect.timeout("2 seconds")), [])
        for (const response of unanswered.splice(0)) response.end()
        const workers = yield* page.workers.waitFor((workers) => workers.length === 1).pipe(
          Deadline.within("5 seconds")
        )
        assert.deepStrictEqual(workers.map((worker) => new URL(String(worker.url)).pathname), ["/sync.js"])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "a clock installed at once reaches the worker a page already had",
    () =>
      Effect.gen(function*() {
        const { context } = yield* connectedTo("/clock-worker")
        yield* context.clock.install({ mode: "fixed", at: "2020-01-01T00:00:00Z" }, { workers: true })
        const pages = yield* Effect.forEach(yield* context.pages, (page) => page.control)
        const worker = yield* Effect.raceAll(
          pages.map((page) => page.workers.waitFor((workers) => workers.length === 1))
        ).pipe(Effect.map((workers) => workers[0]!), Deadline.within("3 seconds"))
        assert.strictEqual(yield* worker.evaluate(() => new Date().getUTCFullYear()), 2020)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "a page with a dialog open and a worker connects at once, and lists the worker once the dialog closes",
    () =>
      Effect.gen(function*() {
        const origin = yield* serve
        const { endpoint } = yield* startable.start
        const first = yield* client(endpoint)
        const loaded = yield* (yield* first.defaultContext.control).newPage
        const opened = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        yield* Dialog.handle(loaded, (dialog) =>
          Deferred.succeed(opened, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(Dialog.acceptAll(dialog))
          ))
        yield* loaded.goto(`${origin}/dialog-worker`, { waitUntil: "load" })
        yield* Deferred.await(opened).pipe(Effect.timeout("5 seconds"))
        const context = yield* (yield* client(endpoint)).defaultContext.control
        // The blank startup tab has no worker and reads at once
        const pages = yield* Effect.forEach(yield* context.pages, (page) => page.control)
        const errors = yield* Effect.forEach(pages, (page) =>
          page.workers.waitFor((workers) =>
            workers.length === 1
          ).pipe(Deadline.within("1 second"), Effect.flip), { concurrency: "unbounded" })
        assert.isTrue(
          errors.some((error) =>
            /dialog/.test(error.message)
          ),
          errors.map(String).join("\n")
        )
        yield* Deferred.succeed(release, undefined)
        const listed = yield* Effect.forEach(pages, (page) => page.workers.pipe(Deadline.within("5 seconds")))
        assert.deepStrictEqual(listed.flat().map((worker) => new URL(String(worker.url)).pathname), ["/inner.js"])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "a clock with workers times out where a cross-site iframe with a worker has a dialog open",
    () =>
      Effect.gen(function*() {
        const origin = yield* serve
        const { endpoint } = yield* startable.start
        const first = yield* client(endpoint)
        const loaded = yield* (yield* first.defaultContext.control).newPage
        const opened = yield* Deferred.make<void>()
        yield* Dialog.handle(loaded, () => Deferred.succeed(opened, undefined).pipe(Effect.andThen(Effect.never)))
        yield* loaded.goto(`${origin}/dialog-frame-worker-page`, { waitUntil: "commit" })
        yield* Deferred.await(opened).pipe(Effect.timeout("5 seconds"))
        // The blank startup tab is the healthy page beside it
        const context = yield* (yield* client(endpoint)).defaultContext.control
        const error = yield* context.clock.install({ mode: "fixed", at: "2020-01-01T00:00:00Z" }, { workers: true })
          .pipe(Deadline.within("2 seconds"), Effect.flip)
        assert.strictEqual(error._tag, "Timeout")
        assert.match(error.message, /dialog/)
        const pages = yield* Effect.forEach(yield* context.pages, (page) => page.control)
        const urls = yield* Effect.forEach(pages, (page) => page.url)
        const healthy = pages[urls.findIndex((url) => String(url) === "about:blank")]!
        assert.notStrictEqual(yield* healthy.evaluateInMainWorld(() => new Date().getUTCFullYear()), 2020)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "a page whose worker belongs to a document in the back/forward cache lists none",
    () =>
      Effect.gen(function*() {
        const origin = yield* serve
        const { endpoint } = yield* startable.start
        yield* Effect.promise(async () => {
          await fetch(`${endpoint}/json/new?${encodeURIComponent(`${origin}/cached-worker`)}`, { method: "PUT" })
          for (;;) {
            const targets = await fetch(`${endpoint}/json/list`).then((response) => response.json())
            if (targets.some((target: { url: string }) => target.url === `${origin}/plain`)) return
            await new Promise((resolve) => setTimeout(resolve, 20))
          }
        }).pipe(Effect.timeout("10 seconds"))
        const [{ targetInfos }] = yield* raw(endpoint, [{ method: "Target.getTargets", params: { filter: [{}] } }])
        assert.isTrue(
          targetInfos.some((target: { type: string }) => target.type === "worker"),
          "the cached document keeps its worker"
        )
        const context = yield* (yield* client(endpoint)).defaultContext.control
        const pages = yield* Effect.forEach(yield* context.pages, (page) => page.control)
        const listed = yield* Effect.forEach(pages, (page) => page.workers.pipe(Deadline.within("3 seconds")))
        assert.deepStrictEqual(listed.flat(), [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "a page lists only the workers of the document it shows, as others are in the back/forward cache",
    () =>
      Effect.gen(function*() {
        const origin = yield* serve
        const { endpoint } = yield* startable.start
        const first = yield* client(endpoint)
        const opened = yield* (yield* first.defaultContext.control).newPage
        // Each document is marked, so that going back to it shows whether it was restored from the cache
        for (const path of ["/nested-workers", "/other-worker"]) {
          yield* opened.goto(origin + path, { waitUntil: "load" })
          yield* opened.evaluateInMainWorld((marked) =>
            new Promise<void>((resolve) => {
              Reflect.set(window, "marked", marked)
              const ready = () => document.title === "ready" ? resolve() : setTimeout(ready, 10)
              ready()
            }), path)
        }
        yield* opened.goto(`${origin}/plain`, { waitUntil: "load" })

        /** The one page a new client finds at `path`, its workers' paths, and the read of them. */
        const connected = Effect.fnUntraced(function*(path: string) {
          const context = yield* (yield* client(endpoint)).defaultContext.control
          const pages = yield* Effect.forEach(yield* context.pages, (page) => page.control)
          const urls = yield* Effect.forEach(pages, (page) => page.url)
          const page = pages[urls.findIndex((url) => String(url) === origin + path)]!
          const workers = page.workers.pipe(
            Deadline.within("5 seconds"),
            Effect.map((workers) => workers.map((worker) => new URL(String(worker.url)).pathname).sort())
          )
          return { page, workers }
        })
        const { page, workers } = yield* connected("/plain")
        assert.deepStrictEqual(yield* workers, [], "on the page with none")
        const marked = page.evaluateInMainWorld(() => Reflect.get(window, "marked") as string | undefined)
        yield* page.back()
        assert.strictEqual(yield* marked, "/other-worker", "restored")
        assert.deepStrictEqual(yield* workers, ["/other.js"])
        yield* page.back()
        assert.strictEqual(yield* marked, "/nested-workers", "restored")
        assert.deepStrictEqual(yield* workers, ["/inner.js", "/outer.js"])
        yield* page.forward()
        assert.strictEqual(yield* marked, "/other-worker", "restored")
        assert.deepStrictEqual(yield* workers, ["/other.js"])
        assert.deepStrictEqual(yield* (yield* connected("/other-worker")).workers, ["/other.js"])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  /** Control of just the page on a second connection, with a worker in the back/forward cache. */
  const pageWithCachedWorker = Effect.gen(function*() {
    const origin = yield* serve
    const { endpoint } = yield* startable.start
    const first = yield* client(endpoint)
    const opened = yield* (yield* first.defaultContext.control).newPage
    yield* opened.goto(origin + "/clock-worker", { waitUntil: "load" })
    yield* opened.evaluateInMainWorld(() =>
      new Promise<void>((resolve) => {
        Reflect.set(window, "marked", true)
        const ready = () => document.title === "ready" ? resolve() : setTimeout(ready, 10)
        ready()
      })
    )
    yield* opened.goto(origin + "/plain", { waitUntil: "load" })

    const second = yield* client(endpoint)
    const pages = yield* second.defaultContext.pages
    const urls = yield* Effect.forEach(pages, (page) => page.url)
    const page = yield* pages[urls.findIndex((url) => String(url) === origin + "/plain")]!.control
    return { page, origin }
  })

  it.live(
    "a clock installed with control of just the page reaches its workers when going back",
    () =>
      Effect.gen(function*() {
        const { page } = yield* pageWithCachedWorker
        const year = page.evaluateInMainWorld(() => new Date().getUTCFullYear())
        yield* page.clock.install({ mode: "fixed", at: "2020-01-01T00:00:00Z" }, { workers: true })
        assert.strictEqual(yield* year, 2020)
        yield* page.back()
        assert.isTrue(yield* page.evaluateInMainWorld(() => Reflect.get(window, "marked") === true))
        const workers = yield* page.workers
        assert.lengthOf(workers, 1)
        assert.deepStrictEqual([yield* year, yield* workers[0]!.evaluate(() => new Date().getUTCFullYear())], [
          2020,
          2020
        ])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )

  it.live(
    "a route added on a second connection reaches the restored page and its worker",
    () =>
      Effect.gen(function*() {
        const { page, origin } = yield* pageWithCachedWorker
        yield* page.route(origin + "/probe", () => Route.fulfill(HttpServerResponse.text("routed")))
        const request = page.evaluateInMainWorld(() => fetch("/probe").then((response) => response.text()))
        assert.strictEqual(yield* request, "routed")
        yield* page.back()
        assert.isTrue(yield* page.evaluateInMainWorld(() => Reflect.get(window, "marked") === true))
        const workers = yield* page.workers
        assert.lengthOf(workers, 1)
        const fromWorker = yield* workers[0]!.evaluate(() => fetch("/probe").then((response) => response.text()))
        assert.deepStrictEqual([yield* request, fromWorker], ["routed", "routed"])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000
  )
})
