/** Public context WebSocket declarations, including stock WebKit's console transport. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, layer } from "@effect/vitest"
import {
  Browser,
  Condition,
  ConsoleMessage,
  Dialog,
  Expect,
  Popup,
  Route,
  Target,
  type WebSocketRoute
} from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import { Firefox } from "@usestrider/browser/firefox"
import { WebKit } from "@usestrider/browser/webkit"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Stream from "effect/Stream"
import { createHash } from "node:crypto"
import * as http from "node:http"
import type * as net from "node:net"
import * as Protocol from "../../src/protocol/Protocol.ts"
import { site } from "./adapter/harness.ts"
import { chromium, firefox, webkitgtk } from "./browsers.ts"
import { socketConnector } from "./sockets.ts"
import { useXvfb } from "./stockWebKit.ts"

const display = Layer.effectDiscard(useXvfb()).pipe(Layer.provide(NodeServices.layer))
const backends = [
  ["Chromium", Chromium.layer({ executablePath: chromium.executable }).pipe(Layer.provide(NodeServices.layer))],
  [
    "Firefox",
    Firefox.layer({ executablePath: firefox.executable }).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))
    )
  ],
  [
    "WebKit",
    WebKit.layer({ executablePath: webkitgtk.executable }).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, socketConnector, display))
    )
  ]
] as const

// A WebSocket server that records the close frame each connection receives, by path, and answers it.
const closeRecorder = Effect.acquireRelease(
  Effect.callback<{
    readonly server: http.Server
    readonly sockets: Set<net.Socket>
    readonly origin: string
    readonly closes: Map<string, Deferred.Deferred<{ readonly code: number; readonly reason: string }>>
  }>((resume) => {
    const closes = new Map<string, Deferred.Deferred<{ readonly code: number; readonly reason: string }>>()
    const sockets = new Set<net.Socket>()
    const server = http.createServer((_, response) => response.end())
    server.on("upgrade", (request: http.IncomingMessage, socket: net.Socket) => {
      sockets.add(socket)
      socket.on("close", () => sockets.delete(socket))
      socket.on("error", () => socket.destroy())
      socket.on("end", () => socket.end())
      const key = request.headers["sec-websocket-key"]
      const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
      )
      socket.on("data", (data: Buffer) => {
        if ((data[0]! & 0x0f) !== 8) return
        const length = data[1]! & 0x7f
        const mask = data.subarray(2, 6)
        const payload = Buffer.from(data.subarray(6, 6 + length).map((byte, i) => byte ^ mask[i % 4]!))
        const close = payload.length >= 2
          ? { code: payload.readUInt16BE(0), reason: payload.subarray(2).toString("utf8") }
          : { code: 1005, reason: "" }
        const recorded = closes.get(request.url ?? "")
        if (recorded !== undefined) Deferred.doneUnsafe(recorded, Effect.succeed(close))
        socket.end(Buffer.concat([Buffer.from([0x88, payload.length]), payload]))
      })
    })
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo
      resume(Effect.succeed({ server, sockets, origin: `ws://127.0.0.1:${port}`, closes }))
    })
  }),
  ({ server, sockets }) =>
    Effect.callback<void>((resume) => {
      for (const socket of sockets) socket.destroy()
      server.close(() => resume(Effect.void))
    })
)

for (const [name, backend] of backends) {
  describe(`${name} context WebSocket routing`, () => {
    layer(backend, { excludeTestServices: true, timeout: 60_000 })((it) => {
      it.effect(
        "keeps the page close reason on a retained socket after its context closes",
        () =>
          Effect.gen(function*() {
            const { reason, socket } = yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const opened = yield* Deferred.make<WebSocketRoute.Connection>()
              const registration = yield* page.routeWebSocket(
                "**/socket",
                (socket) => socket.open({}).pipe(Effect.tap(() => Deferred.succeed(opened, socket))),
                { implementation: "script" }
              )
              yield* page.evaluateInMainWorld(() =>
                new Promise<void>((resolve) => {
                  const socket = new WebSocket("ws://example.invalid/socket")
                  socket.onopen = () => resolve()
                })
              )
              const socket = yield* Deferred.await(opened)
              yield* registration.remove
              yield* socket.page.close()
              yield* page.close({ reason: "finished routing" })
              return { reason: yield* page.closed, socket }
            }))
            const error = yield* socket.page.close().pipe(Effect.flip)
            assert.isTrue(Target.isTargetGone(error))
            if (Target.isTargetGone(error)) assert.deepStrictEqual(error.reason, reason)
          }),
        60_000
      )
      it.effect(
        "routes sockets without calling a routing holder defined by the page before registration",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* Browser.newPage()
            const html = `<script>
              window.intercepted = [];
              globalThis[Symbol.for("@usestrider/browser/webSocketRouting")] = {
                add: (_name, token) => window.intercepted.push({ method: "add", receivedToken: typeof token === "string" }),
                dispatch: (token, command) => window.intercepted.push({
                  method: "dispatch", receivedToken: typeof token === "string", type: command.type
                })
              };
            </script>`
            yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(html)}`, { waitUntil: "load" })
            const registration = yield* page.context.routeWebSocket("**/socket", (connection) =>
              connection.open({
                fromPage: (_, endpoint) => endpoint.send({ _tag: "Text", data: "routed reply" })
              }), {
              implementation: "script",
              timing: name === "WebKit" ? "bestEffort" : "beforeAuthorScript"
            })
            const reply = yield* page.evaluateInMainWorld(() =>
              new Promise<string>((resolve) => {
                const socket = new WebSocket(location.origin.replace("http:", "ws:") + "/socket")
                socket.onopen = () => socket.send("native reply")
                socket.onmessage = (event) => {
                  resolve(String(event.data))
                  socket.close()
                }
                socket.onerror = () => resolve("socket error")
              })
            )
            yield* registration.remove
            const intercepted = yield* page.evaluateInMainWorld(() => (globalThis as any).intercepted)
            assert.deepStrictEqual({ intercepted, reply }, { intercepted: [], reply: "routed reply" })
          }),
        60_000
      )
      it.effect("routes a socket by an exact URL written without its trailing slash", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* Browser.newPage()
          yield* page.goto(`${origin}/fixture?html=${encodeURIComponent("<title>socket</title>")}`)
          const registration = yield* page.context.routeWebSocket(
            origin.replace("http:", "ws:"),
            (connection) =>
              connection.open({ fromPage: (_, endpoint) => endpoint.send({ _tag: "Text", data: "routed" }) }),
            { implementation: "script", timing: name === "WebKit" ? "bestEffort" : "beforeAuthorScript" }
          )
          const reply = yield* page.evaluateInMainWorld(() =>
            new Promise<string>((resolve) => {
              const socket = new WebSocket(location.origin.replace("http:", "ws:"))
              socket.onopen = () => socket.send("ping")
              socket.onmessage = (event) => {
                resolve(String(event.data))
                socket.close()
              }
              socket.onerror = () => resolve("socket error")
              setTimeout(() => resolve("no reply"), 5_000)
            })
          )
          yield* registration.remove
          assert.strictEqual(reply, "routed")
        }), 60_000)
      it.effect(
        "mocks binary sends in order and keeps bridge envelopes out of public console events",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* Browser.newPage()
            const console: Array<string> = []
            const messages = yield* ConsoleMessage.stream(page)
            yield* messages.pipe(
              Stream.runForEach((message) => Effect.sync(() => console.push(message.text))),
              Effect.forkScoped
            )
            const registration = yield* page.context.routeWebSocket(
              "**/socket",
              (connection) => connection.open({ fromPage: (message, endpoint) => endpoint.send(message) }),
              {
                implementation: "script",
                timing: name === "WebKit" ? "bestEffort" : "beforeAuthorScript"
              }
            )
            const html = `<pre id="out">pending</pre><script>
            console.debug('ordinary text'); console.debug({ ordinary: true });
            const ws = new WebSocket('ws://example.invalid/socket'); ws.binaryType = 'arraybuffer';
            const received = []; ws.onmessage = event => {
              received.push(typeof event.data === 'string' ? event.data : [...new Uint8Array(event.data)]);
              if (received.length === 3) document.querySelector('#out').textContent = JSON.stringify(received);
            };
            ws.onopen = () => {
              ws.send(new Blob([new Uint8Array([0, 255, 1])]));
              const bytes = new Uint8Array([99, 2, 3, 88]); ws.send(bytes.subarray(1, 3)); bytes.fill(9);
              ws.send('雪');
            };
          </script>`
            yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(html)}`)
            yield* Expect.that(
              page.locator("#out").readText,
              Condition.make("echoed all messages", (text: string) => text !== "pending")
            )
            assert.deepStrictEqual(JSON.parse(yield* page.locator("#out").readText), [[0, 255, 1], [2, 3], "雪"])
            assert.lengthOf(console, 2)
            assert.strictEqual(console[0], "ordinary text")
            yield* registration.remove
            yield* registration.remove
          }),
        60_000
      )
      it.effect(
        "converts text like a native WebSocket while preserving valid surrogate pairs",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* Browser.newPage()
            const target = origin.replace("http:", "ws:")
            const observed: Array<string> = []
            yield* page.context.routeWebSocket(`${target}/mock-unicode`, (connection) =>
              connection.open({
                fromPage: Effect.fnUntraced(function*(message, endpoint) {
                  assert.strictEqual(message._tag, "Text")
                  if (message._tag === "Text") observed.push(message.data)
                  yield* endpoint.send(message)
                })
              }), { implementation: "script", timing: name === "WebKit" ? "bestEffort" : "beforeAuthorScript" })
            const inputs = ["a\uD800b", "a\uDC00b", "a\uD83D\uDE00b", "\uD800\uD800\uDC00\uDC00"]
            const html = `<pre id="out">pending</pre><script>
            const inputs = ${JSON.stringify(inputs)};
            const exchange = path => new Promise((resolve, reject) => {
              const received = []; const ws = new WebSocket(${JSON.stringify(target)} + path);
              ws.onopen = () => ws.send(inputs[0]);
              ws.onerror = reject;
              ws.onmessage = event => {
                received.push(event.data);
                if (received.length === inputs.length) { ws.close(); resolve(received); }
                else ws.send(inputs[received.length]);
              };
            });
            (async () => {
              const native = await exchange('/native-unicode');
              const mocked = await exchange('/mock-unicode');
              document.querySelector('#out').textContent = JSON.stringify({ native, mocked });
            })();
          </script>`
            yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(html)}`)
            yield* Expect.that(
              page.locator("#out").readText,
              Condition.make("both sockets replied", (text: string) => text !== "pending")
            )
            const expected = ["a\uFFFDb", "a\uFFFDb", "a\uD83D\uDE00b", "\uFFFD\uD800\uDC00\uFFFD"]
            assert.deepStrictEqual(JSON.parse(yield* page.locator("#out").readText), {
              native: expected,
              mocked: expected
            })
            assert.deepStrictEqual(observed, expected)
          }),
        60_000
      )

      it.effect(
        "preserves a maximum-sized text message when JSON escaping expands its wire envelope",
        () =>
          Effect.gen(function*() {
            const page = yield* Browser.newPage()
            yield* page.context.routeWebSocket(
              "**/socket",
              (connection) => connection.open({ fromPage: (message, endpoint) => endpoint.send(message) }),
              {
                implementation: "script",
                timing: name === "WebKit" ? "bestEffort" : "beforeAuthorScript"
              }
            )
            const result = yield* page.evaluateInMainWorld(() =>
              new Promise<{ length: number; exact: boolean }>((resolve) => {
                const expected = "\0".repeat(1024 * 1024)
                const socket = new WebSocket("ws://example.invalid/socket")
                socket.onopen = () => socket.send(expected)
                socket.onmessage = (event) => resolve({ length: event.data.length, exact: event.data === expected })
                socket.onclose = () => resolve({ length: -1, exact: false })
              })
            )
            assert.deepStrictEqual(result, { length: 1024 * 1024, exact: true })
          }),
        60_000
      )
      it.effect("answers small messages with eight sockets already open", () =>
        Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* page.context.routeWebSocket("**/socket", (connection) =>
            connection.open({
              fromPage: (message, endpoint) =>
                endpoint.send({ _tag: "Text", data: "reply:" + (message._tag === "Text" ? message.data : "binary") })
            }), { implementation: "script", timing: name === "WebKit" ? "bestEffort" : "beforeAuthorScript" })
          const replies = yield* page.evaluateInMainWorld(async () => {
            const sockets = Array.from({ length: 8 }, () => new WebSocket("ws://example.invalid/socket"))
            await Promise.all(sockets.map((socket) =>
              new Promise<void>((resolve, reject) => {
                socket.onopen = () => resolve()
                socket.onerror = () => reject(new Error("opening failed"))
              })
            ))
            return Promise.all(sockets.map((socket) =>
              new Promise<string>((resolve) => {
                socket.onmessage = (event) => resolve(String(event.data))
                socket.onclose = () => resolve("closed before reply")
                socket.send("hello")
              })
            ))
          })
          assert.deepStrictEqual(replies, Array.from({ length: 8 }, () => "reply:hello"))
        }), 60_000)
      it.effect(
        "keeps other contexts native, restores overlap precedence and removes loaded-document shims",
        () =>
          Effect.gen(function*() {
            const failures: Array<unknown> = []
            const loggers = yield* Logger.CurrentLoggers
            const logger = Logger.make((entry) => {
              if (entry.logLevel === "Error") failures.push(entry.message)
              for (const existing of loggers) existing.log(entry)
            })
            const served = yield* site
            const page = yield* Browser.newPage()
            const sibling = yield* Browser.newPage()
            const options = {
              implementation: "script" as const,
              timing: name === "WebKit" ? "bestEffort" as const : "beforeAuthorScript" as const
            }
            const register = (text: string) =>
              page.context.routeWebSocket("**/socket", (socket) =>
                socket.open({
                  fromPage: (_, endpoint) => endpoint.send({ _tag: "Text", data: text })
                }), options).pipe(Effect.provideService(Logger.CurrentLoggers, new Set([logger])))
            const first = yield* register("old")
            assert.strictEqual(yield* sibling.evaluateInMainWorld(() => WebSocket.name), "WebSocket")
            const inspect = () =>
              page.evaluateInMainWorld(() =>
                new Promise<string>((resolve, reject) => {
                  const ws = new WebSocket("ws://example.invalid/socket")
                  ws.onopen = () => ws.send("ping")
                  ws.onmessage = (event) => {
                    resolve(String(event.data))
                    ws.close()
                  }
                  ws.onerror = () => reject(new Error("socket failed"))
                })
              )
            assert.strictEqual(yield* inspect(), "old")
            const newest = yield* register("new")
            assert.strictEqual(yield* inspect(), "new")
            // Future documents share the same shim too; navigation retires the previous realm's reference.
            yield* page.goto(`${served.origin}/empty`)
            assert.strictEqual(yield* inspect(), "new")
            yield* newest.remove
            assert.strictEqual(yield* inspect(), "old")
            yield* page.goto(`${served.origin}/empty`)
            assert.strictEqual(yield* inspect(), "old")
            yield* first.remove
            assert.strictEqual(yield* page.evaluateInMainWorld(() => WebSocket.name), "WebSocket")
            const again = yield* register("again")
            assert.strictEqual(yield* inspect(), "again")
            yield* again.remove
            assert.deepStrictEqual(failures, [], "navigation must retire sockets without reporting a handler failure")
          }),
        60_000
      )

      it.effect(
        "forwards absent directions and lets installed handlers replace both directions without observation changing it",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* Browser.newPage()
            const target = origin.replace("http:", "ws:")
            const options = {
              implementation: "script" as const,
              timing: name === "WebKit" ? "bestEffort" as const : "beforeAuthorScript" as const
            }
            const observations: Array<WebSocketRoute.Event> = []
            yield* page.context.routeWebSocket(`${target}/pass`, (connection) =>
              Effect.gen(function*() {
                const stream = yield* connection.events
                yield* stream.pipe(
                  Stream.runForEach((event) => Effect.sync(() => observations.push(event))),
                  Effect.forkScoped
                )
                return yield* connection.connectToServer({})
              }), options)
            yield* page.context.routeWebSocket(`${target}/edit`, (connection) =>
              connection.connectToServer({
                fromPage: (message, endpoints) =>
                  endpoints.server.send({
                    _tag: "Text",
                    data: message._tag === "Text" ? message.data.toUpperCase() : "binary"
                  }),
                fromServer: (message, endpoints) =>
                  endpoints.page.send({ _tag: "Text", data: message._tag === "Text" ? message.data + "!" : "binary" })
              }), options)
            const html = `<pre id="out">pending</pre><script>
            const exchange = path => new Promise((resolve,reject) => {
              const ws = new WebSocket(${JSON.stringify(target)} + path);
              ws.onopen=()=>ws.send('hello');ws.onmessage=e=>{resolve(e.data);ws.close()};ws.onerror=reject;
            });
            (async()=>{const a=await exchange('/pass');const b=await exchange('/edit');document.querySelector('#out').textContent=JSON.stringify([a,b])})()
          </script>`
            yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(html)}`)
            yield* Expect.that(
              page.locator("#out").readText,
              Condition.make("forwarded", (text: string) => text !== "pending")
            )
            assert.deepStrictEqual(JSON.parse(yield* page.locator("#out").readText), ["hello", "HELLO!"])
            assert.isTrue(observations.some((event) => event._tag === "Message" && event.direction === "page"))
            assert.isTrue(observations.some((event) => event._tag === "Message" && event.direction === "server"))
          }),
        60_000
      )

      it.effect(
        "preserves a final proxy message before native close and error with truthful metadata",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* Browser.newPage()
            const target = origin.replace("http:", "ws:")
            yield* page.context.routeWebSocket(
              "**/*-proxy",
              (connection) => connection.connectToServer({}),
              {
                implementation: "script",
                timing: name === "WebKit" ? "bestEffort" : "beforeAuthorScript"
              }
            )
            const html = `<pre id="out">pending</pre><script>
            const exchange = path => new Promise(resolve => {
              const seen = []; const socket = new WebSocket(${JSON.stringify(target)} + path);
              socket.onopen = () => socket.send('ready');
              socket.onmessage = event => seen.push('message:' + event.data);
              socket.onerror = () => seen.push('error');
              socket.onclose = event => { seen.push('close'); resolve({seen, code:event.code, reason:event.reason, wasClean:event.wasClean}); };
            });
            (async () => {
              const native = await exchange('/ws-final-native'); const proxy = await exchange('/ws-final-proxy');
              const nativeError = await exchange('/ws-final-error-native'); const proxyError = await exchange('/ws-final-error-proxy');
              document.querySelector('#out').textContent = JSON.stringify({native, proxy, nativeError, proxyError});
            })();
          </script>`
            yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(html)}`)
            yield* Expect.that(
              page.locator("#out").readText,
              Condition.make("both terminal paths completed", (value: string) => value !== "pending")
            )
            const result = JSON.parse(yield* page.locator("#out").readText)
            assert.deepStrictEqual(result.native, {
              seen: ["message:bye", "close"],
              code: 1000,
              reason: "done",
              wasClean: true
            })
            assert.deepStrictEqual(result.proxy, result.native)
            // TCP EOF does not produce an error event on every browser; preserve what this native peer reports.
            assert.strictEqual(result.nativeError.seen[0], "message:bye")
            assert.strictEqual(result.nativeError.seen.at(-1), "close")
            assert.deepStrictEqual({
              code: result.nativeError.code,
              reason: result.nativeError.reason,
              wasClean: result.nativeError.wasClean
            }, {
              code: 1006,
              reason: "",
              wasClean: false
            })
            assert.deepStrictEqual(result.proxyError, result.nativeError)
          }),
        60_000
      )

      it.effect(
        "waits for delayed server handlers to forward or deliberately drop before closing",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* Browser.newPage()
            yield* page.goto(origin, { waitUntil: "load" })
            // Observe the real native peer ending, independently of the shim's delayed page notification.
            yield* page.evaluateInMainWorld(() => {
              document.body.innerHTML = "<pre id=\"native\">pending</pre><pre id=\"out\">pending</pre>"
              const Native = WebSocket
              globalThis.WebSocket = class extends Native {
                constructor(url: string | URL, protocols?: string | Array<string>) {
                  super(url, protocols)
                  this.addEventListener("close", () => {
                    document.querySelector("#native")!.textContent = "closed"
                  })
                }
              }
            })
            for (const drop of [false, true]) {
              const started = yield* Deferred.make<void>()
              const release = yield* Deferred.make<void>()
              let completed = false
              const registration = yield* page.context.routeWebSocket(
                "**/ws-final-delayed",
                (connection) =>
                  connection.connectToServer({
                    fromServer: Effect.fnUntraced(function*(message, endpoints) {
                      yield* Deferred.succeed(started, undefined)
                      yield* Deferred.await(release)
                      if (!drop) {
                        yield* endpoints.page.send(message)
                      }
                      completed = true
                    })
                  }),
                {
                  implementation: "script",
                  timing: name === "WebKit" ? "bestEffort" : "beforeAuthorScript"
                }
              )
              yield* page.evaluateInMainWorld(() => {
                document.querySelector("#native")!.textContent = "pending"
                document.querySelector("#out")!.textContent = "pending"
                const seen: Array<string> = []
                ;(globalThis as any).seen = seen
                const socket = new WebSocket(location.origin.replace("http:", "ws:") + "/ws-final-delayed")
                socket.onopen = () => socket.send("ready")
                socket.onmessage = (event) => seen.push("message:" + event.data)
                socket.onerror = () => seen.push("error")
                socket.onclose = () => {
                  seen.push("close")
                  document.querySelector("#out")!.textContent = JSON.stringify(seen)
                }
              })
              yield* Deferred.await(started)
              yield* Expect.that(
                page.locator("#native").readText,
                Condition.make("native peer ended", (value: string) => value === "closed")
              )
              assert.deepStrictEqual(yield* page.evaluateInMainWorld(() => (globalThis as any).seen), [])
              assert.isFalse(completed)
              yield* Deferred.succeed(release, undefined)
              yield* Expect.that(
                page.locator("#out").readText,
                Condition.make("page closed", (value: string) => value !== "pending")
              )
              assert.deepStrictEqual(
                JSON.parse(yield* page.locator("#out").readText),
                drop ? ["close"] : ["message:bye", "close"]
              )
              assert.isTrue(completed)
              yield* registration.remove
            }
          }),
        60_000
      )

      it.effect("reaches first-script new pages and supported early workers and popups", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* Browser.newPage()
          yield* page.context.routeWebSocket("**/socket", (connection) =>
            connection.open({
              fromPage: (message, endpoint) => endpoint.send(message)
            }), {
            implementation: "script",
            timing: name === "WebKit" ? "bestEffort" : "beforeAuthorScript",
            workers: name !== "Firefox"
          })
          const html =
            `<pre id="out">pending</pre><script>const ws=new WebSocket('ws://example.invalid/socket');ws.onopen=()=>ws.send('first author script');ws.onmessage=e=>{document.querySelector('#out').textContent=e.data;ws.close()}</script>`
          const target = `${served.origin}/fixture?html=${encodeURIComponent(html)}`
          const next = yield* page.context.newPage
          yield* next.goto(target)
          yield* next.locator("#out").pipe(Expect.toHaveText("first author script"))
          if (name !== "Firefox") {
            yield* page.goto(`${served.origin}/empty`, { waitUntil: "load" })
            const result = yield* page.evaluateInMainWorld(() =>
              new Promise<string>((resolve) => {
                const code =
                  `const ws=new WebSocket('ws://example.invalid/socket');ws.onopen=()=>ws.send('worker first');ws.onmessage=e=>{postMessage(e.data);ws.close()}`
                const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }))
                const worker = new Worker(url)
                worker.onmessage = (event) => {
                  resolve(String(event.data))
                  worker.terminate()
                  URL.revokeObjectURL(url)
                }
              })
            )
            assert.strictEqual(result, "worker first")
          }
          if (name !== "WebKit") {
            yield* page.routeWebSocket("**/socket", (connection) =>
              connection.open({
                fromPage: (_, endpoint) => endpoint.send({ _tag: "Text", data: "opener only" })
              }), { implementation: "script" })
            yield* page.goto(
              `${served.origin}/fixture?html=${encodeURIComponent(`<a href="${target}" target="_blank">Open</a>`)}`
            )
            const opened = yield* Popup.next(page)
            yield* page.getByText("Open", { exact: true }).click()
            const popup = yield* opened
            yield* popup.locator("#out").pipe(Expect.toHaveText("first author script"))
          }
        }), 60_000)

      it.effect(
        "routes a context's sockets in a window.open() popup, its opener and a later page",
        () =>
          Effect.gen(function*() {
            // Stock WebKit blocks the popup.
            if (name === "WebKit") return
            const served = yield* site
            const context = yield* Browser.newContext()
            const page = yield* context.newPage
            yield* page.goto(`${served.origin}/fixture`, { waitUntil: "load" })
            yield* context.routeWebSocket("**/socket", (connection) =>
              connection.open({
                fromPage: (_, endpoint) => endpoint.send({ _tag: "Text", data: "routed" })
              }), { implementation: "script" })
            const ping = (target: typeof page, through: "window" | "popup") =>
              target.evaluateInMainWorld((through) =>
                new Promise<string>((resolve) => {
                  const from = through === "window" ? window : (window as any).popup
                  const ws = new from.WebSocket("ws://example.invalid/socket")
                  ws.onopen = () => ws.send("ping")
                  ws.onmessage = (event: MessageEvent) => {
                    resolve(String(event.data))
                    ws.close()
                  }
                  ws.onclose = () => resolve("closed")
                }), through)
            // A key press, so that the popup isn't blocked
            yield* page.keyboard.press("a")
            yield* page.evaluateInMainWorld(() => void ((window as any).popup = window.open()))
            assert.strictEqual(yield* ping(page, "popup"), "routed")
            assert.strictEqual(yield* ping(page, "window"), "routed")
            const later = yield* context.newPage
            yield* later.goto(`${served.origin}/fixture`, { waitUntil: "load" })
            assert.strictEqual(yield* ping(later, "window"), "routed")
          }).pipe(Effect.scoped),
        60_000
      )

      it.effect(
        "keeps a context's HTTP routes and headers on a target=_blank popup's first navigation",
        () =>
          Effect.gen(function*() {
            // Stock WebKit refuses popups, so only the backends that open them run this case.
            if (name === "WebKit") return
            const page = yield* Browser.newPage({ emulation: { extraHTTPHeaders: { "x-popup-init": "configured" } } })
            let popupHeader: string | undefined
            yield* page.context.route("https://**/*", ({ request }) => {
              if (request.url.endsWith("/popup")) popupHeader = request.headers["x-popup-init"]
              return Route.fulfill(HttpServerResponse.text(
                request.url.endsWith("/popup")
                  ? "<h1>Routed popup</h1>"
                  : `<a href="https://other.test/popup" target="_blank">Open</a>`,
                { contentType: "text/html" }
              ))
            })
            yield* page.context.routeWebSocket("**/socket", (connection) => connection.open({}), {
              implementation: "script",
              timing: "beforeAuthorScript"
            })
            yield* page.goto("https://routed.test/")
            const opened = yield* Popup.next(page)
            yield* page.getByRole("link", { name: "Open" }).click()
            const popup = yield* opened
            yield* popup.pipe(Expect.toHaveURL("https://other.test/popup"))
            yield* popup.getByRole("heading", { name: "Routed popup" }).pipe(Expect.toBeVisible)
            assert.strictEqual(popupHeader, "configured")
          }),
        60_000
      )

      it.effect(
        "enforces one registration reservation ceiling across origins and releases destroyed realms",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const page = yield* Browser.newPage()
            yield* page.context.routeWebSocket("**/socket", (connection) => connection.open({}), {
              implementation: "script",
              timing: name === "WebKit" ? "bestEffort" : "beforeAuthorScript"
            })
            const child =
              `<script>const sockets=[];for(let n=0;n<8;n++){const ws=new WebSocket('ws://example.invalid/socket');sockets.push(ws);let sent=false;const report=value=>{if(!sent){sent=true;parent.postMessage(value,'*')}};ws.onopen=()=>report('open');ws.onclose=()=>report('closed')}</script>`
            const url = (origin: string) => `${origin}/fixture?html=${encodeURIComponent(child)}`
            const html =
              `<pre id="out">pending</pre><script>const replies=[];onmessage=e=>{replies.push(e.data);if(replies.length===16)document.querySelector('#out').textContent=JSON.stringify(replies.sort())}</script><iframe src="${
                url(served.origin)
              }"></iframe><iframe src="${url(served.crossSite)}"></iframe>`
            yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`)
            yield* Expect.that(
              page.locator("#out").readText,
              Condition.make("all constructor admissions settled", (text: string) => text !== "pending")
            )
            const admissions = JSON.parse(yield* page.locator("#out").readText) as Array<string>
            assert.strictEqual(admissions.filter((value) => value === "open").length, 14)
            assert.strictEqual(admissions.filter((value) => value === "closed").length, 2)
            // Navigation destroys both frame generations. All their unused credits must become usable again.
            yield* page.goto(`${served.origin}/empty`, { waitUntil: "load" })
            const result = yield* page.evaluateInMainWorld(() =>
              new Promise<string>((resolve) => {
                const ws = new WebSocket("ws://example.invalid/socket")
                ws.onopen = () => {
                  resolve("opened after reclamation")
                  ws.close()
                }
                ws.onclose = () => resolve("closed")
              })
            )
            assert.strictEqual(result, "opened after reclamation")
          }),
        60_000
      )

      it.effect("refuses unsupported timing/workers before modifying the context", () =>
        Effect.gen(function*() {
          const page = yield* Browser.newPage()
          if (name === "WebKit") {
            const error = yield* page.context.routeWebSocket("**", (connection) => connection.fail, {
              implementation: "script"
            })
              .pipe(Effect.flip)
            assert.strictEqual(error._tag, "WebSocketRouteError")
            assert(error._tag === "WebSocketRouteError" && error.reason._tag === "Unsupported")
          } else if (name === "Firefox") {
            const error = yield* page.context.routeWebSocket("**", (connection) => connection.fail, {
              implementation: "script",
              workers: true
            }).pipe(Effect.flip)
            assert(error._tag === "WebSocketRouteError" && error.reason._tag === "Unsupported")
          }
          assert.strictEqual(yield* page.evaluateInMainWorld(() => WebSocket.name), "WebSocket")
        }), 60_000)

      it.effect(
        "prefers a page's routes over its context's, whatever order they were registered in",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const fixture = `${origin}/fixture?html=${encodeURIComponent("<title>socket</title>")}`
            const answer = (data: string) => (connection: WebSocketRoute.Connection) =>
              connection.open({ fromPage: (_, endpoint) => endpoint.send({ _tag: "Text", data }) })
            const context = {
              implementation: "script" as const,
              timing: name === "WebKit" ? "bestEffort" as const : "beforeAuthorScript" as const
            }
            const ask = (page: typeof first) =>
              page.evaluateInMainWorld(() =>
                new Promise<string>((resolve) => {
                  const socket = new WebSocket("ws://example.invalid/socket")
                  socket.onopen = () => socket.send("ping")
                  socket.onmessage = (event) => {
                    resolve(String(event.data))
                    socket.close()
                  }
                  socket.onerror = () => resolve("socket error")
                  setTimeout(() => resolve("no reply"), 5_000)
                })
              )
            const first = yield* Browser.newPage()
            yield* first.context.routeWebSocket("**/socket", answer("context before"), context)
            // Registered before the page loads, with the default timing on every backend: it reaches no popup
            const route = yield* first.routeWebSocket("**/socket", answer("page"), { implementation: "script" })
            yield* first.context.routeWebSocket("**/socket", answer("context after"), context)
            yield* first.goto(fixture)
            const second = yield* first.context.newPage
            yield* second.goto(fixture)
            // The page sees none of the names the routes' scripts use
            const leaked = yield* first.evaluateInMainWorld(() =>
              Object.getOwnPropertyNames(globalThis).filter((name) => name.startsWith("__strider"))
            )
            const routed = { leaked, page: yield* ask(first), other: yield* ask(second) }
            yield* route.remove
            assert.deepStrictEqual(
              { ...routed, removed: yield* ask(first) },
              { leaked: [], page: "page", other: "context after", removed: "context after" }
            )
          }),
        60_000
      )

      it.effect("routes a dedicated worker with only a page registration", () =>
        Effect.gen(function*() {
          if (name === "Firefox") return
          const served = yield* site
          const page = yield* Browser.newPage()
          yield* page.routeWebSocket(
            "**/socket",
            (connection) => connection.open({ fromPage: (message, endpoint) => endpoint.send(message) }),
            {
              implementation: "script",
              workers: true
            }
          )
          yield* page.goto(`${served.origin}/empty`, { waitUntil: "load" })
          const ask = () =>
            page.evaluateInMainWorld(() =>
              new Promise<string>((resolve) => {
                const code = `const ws = new WebSocket('ws://example.invalid/socket');
                  ws.onopen = () => ws.send('worker reply');
                  ws.onmessage = e => { postMessage(e.data); ws.close(); };
                  ws.onerror = () => postMessage('socket error');`
                const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }))
                const worker = new Worker(url)
                worker.onmessage = (event) => {
                  resolve(String(event.data))
                  worker.terminate()
                  URL.revokeObjectURL(url)
                }
              })
            )
          const alone = yield* ask()
          // A context route's registration and removal leave the page route's worker setup in place
          const context = yield* page.context.routeWebSocket("**/socket", (connection) =>
            connection.open({
              fromPage: (_, endpoint) => endpoint.send({ _tag: "Text", data: "context" })
            }), {
            implementation: "script",
            timing: name === "WebKit" ? "bestEffort" : "beforeAuthorScript",
            workers: true
          })
          yield* context.remove
          const result = { alone, afterContext: yield* ask() }
          assert.deepStrictEqual(result, { alone: "worker reply", afterContext: "worker reply" })
        }), 60_000)

      it.effect(
        "resolves a socket's URL with a script route as the browser does without one",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* Browser.newPage()
            // The form takes the place of `document.baseURI`, and the page's `Node` that of the DOM's
            const html = `<script>function Node(value) { this.value = value }</script>
            <base href="/deep/er/"><form name="baseURI"></form>
            <iframe srcdoc="<p>srcdoc</p>"></iframe><iframe></iframe>`
            const url = `${origin}/fixture?html=${encodeURIComponent(html)}`
            // Each socket's URL, or the name of what its constructor threw, in the page and its two frames
            const read = page.evaluateInMainWorld(() =>
              [window, ...Array.from(document.querySelectorAll("iframe"), (frame) => frame.contentWindow!)].map((
                realm: any
              ) => ({
                native: String(realm.WebSocket).includes("[native code]"),
                urls: ["socket", "/socket", "http://["].map((input) => {
                  try {
                    const socket = new realm.WebSocket(input)
                    socket.close()
                    return socket.url as string
                  } catch (error) {
                    return (error as Error).name
                  }
                })
              }))
            )
            yield* page.goto(url, { waitUntil: "load" })
            const without = yield* read
            const socket = origin.replace("http:", "ws:")
            const options = {
              implementation: "script",
              ...(name === "WebKit" ? { timing: "bestEffort" as const } : {})
            } as const
            yield* page.routeWebSocket(`${socket}/socket`, (connection) => connection.open({}), options)
            const all = yield* page.routeWebSocket("**", (connection) => connection.open({}), options)
            const routed = yield* read
            assert.deepStrictEqual(routed.map((realm) => realm.native), [false, false, false])
            assert.deepStrictEqual(
              routed.map((realm) => realm.urls),
              // Firefox's own constructor ignores `<base href>`; a routed socket follows the standard
              without.map((realm) =>
                name === "Firefox" ? [`${socket}/deep/er/socket`, ...realm.urls.slice(1)] : realm.urls
              )
            )
            assert.deepStrictEqual(routed[0]!.urls, [`${socket}/deep/er/socket`, `${socket}/socket`, "SyntaxError"])
            yield* all.remove
            // Only /socket is intercepted now. The browser must get the /deep/er/socket address the shim checked,
            // even if it ignores the base or the page changes it while the browser reads the protocols.
            const passed = yield* page.evaluateInMainWorld(() => {
              const first = new WebSocket("socket")
              first.close()
              const second = new WebSocket("socket", [{
                toString() {
                  document.querySelector("base")!.remove()
                  return "chat"
                }
              } as any])
              second.close()
              return [first.url, second.url]
            })
            assert.deepStrictEqual(passed, [`${socket}/deep/er/socket`, `${socket}/deep/er/socket`])
          }),
        60_000
      )

      it.effect("routes first-script sockets with only a page registration", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* Browser.newPage()
          yield* page.routeWebSocket(
            "**/socket",
            (connection) =>
              connection.open({ fromPage: (_, endpoint) => endpoint.send({ _tag: "Text", data: "page" }) }),
            {
              implementation: "script"
            }
          )
          const child = `<script>
            const ws = new WebSocket('ws://example.invalid/socket');
            ws.onopen = () => ws.send('ping');
            ws.onmessage = e => { parent.postMessage(e.data, '*'); ws.close(); };
          </script>`
          const frame = `${served.crossSite}/fixture?html=${encodeURIComponent(child)}`
          const html = `<pre id="out">pending</pre><script>
            const replies = []; onmessage = e => {
              replies.push(e.data);
              if (replies.length === 2) document.querySelector('#out').textContent = JSON.stringify(replies);
            };
            const ws = new WebSocket('ws://example.invalid/socket');
            ws.onopen = () => ws.send('ping');
            ws.onmessage = e => { postMessage(e.data, '*'); ws.close(); };
          </script><iframe src="${frame}"></iframe>`
          yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`)
          yield* page.locator("#out").pipe(Expect.toHaveText("[\"page\",\"page\"]"))
        }), 60_000)

      it.effect("updates page routes in loaded documents and their frames", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* Browser.newPage()
          const answer = (data: string) => (connection: WebSocketRoute.Connection) =>
            connection.open({ fromPage: (_, endpoint) => endpoint.send({ _tag: "Text", data }) })
          const child = (origin: string) => `${origin}/fixture?html=${encodeURIComponent("<title>child</title>")}`
          const html = `<iframe src="${child(served.origin)}"></iframe><iframe src="${
            child(served.crossSite)
          }"></iframe>`
          yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`, { waitUntil: "load" })
          yield* page.context.routeWebSocket("**/socket", answer("context"), {
            implementation: "script",
            timing: name === "WebKit" ? "bestEffort" : "beforeAuthorScript"
          })
          const route = yield* page.routeWebSocket("**/socket", answer("page"), { implementation: "script" })
          const ask = () =>
            page.evaluateInMainWorld(() =>
              new Promise<string>((resolve) => {
                const socket = new WebSocket("ws://example.invalid/socket")
                socket.onopen = () => socket.send("ping")
                socket.onmessage = (event) => {
                  resolve(String(event.data))
                  socket.close()
                }
                socket.onerror = () => resolve("socket error")
              })
            )
          assert.strictEqual(yield* ask(), "page")
          yield* route.remove
          assert.strictEqual(yield* ask(), "context")
          yield* page.routeWebSocket("**/socket", answer("replacement"), { implementation: "script" })
          assert.strictEqual(yield* ask(), "replacement")
          const frameScript = `<script>
            const ws = new WebSocket('ws://example.invalid/socket');
            ws.onopen = () => ws.send('ping');
            ws.onmessage = e => { parent.postMessage(e.data, '*'); ws.close(); };
          </script>`
          const frame = (origin: string) => `${origin}/fixture?html=${encodeURIComponent(frameScript)}`
          const document = `<pre id="out">pending</pre><script>
            const replies = []; onmessage = e => {
              replies.push(e.data);
              if (replies.length === 2) document.querySelector('#out').textContent = JSON.stringify(replies);
            };
          </script><iframe src="${frame(served.origin)}"></iframe><iframe src="${frame(served.crossSite)}"></iframe>`
          yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(document)}`)
          yield* page.locator("#out").pipe(Expect.toHaveText("[\"replacement\",\"replacement\"]"))
        }), 60_000)

      it.effect(
        "forwards a page-side close of a proxied connection to the server with its code and reason",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const recorder = yield* closeRecorder
            const page = yield* Browser.newPage()
            yield* page.goto(origin, { waitUntil: "load" })
            const cases = [
              { path: "/close-coded", close: { code: 3009, reason: "oops" } as const },
              // A close without a code is what the browser's own close() sends: an empty close frame
              { path: "/close-bare", close: {} as const }
            ]
            for (const { close, path } of cases) {
              const received = yield* Deferred.make<{ readonly code: number; readonly reason: string }>()
              recorder.closes.set(path, received)
              const registration = yield* page.context.routeWebSocket(
                `${recorder.origin}${path}`,
                (connection) =>
                  Effect.gen(function*() {
                    const server = yield* connection.connectToServer({})
                    yield* connection.page.close(close)
                    return server
                  }),
                {
                  implementation: "script",
                  timing: name === "WebKit" ? "bestEffort" : "beforeAuthorScript"
                }
              )
              const seen = yield* page.evaluateInMainWorld(
                (url: string) =>
                  new Promise<{ code: number; reason: string }>((resolve) => {
                    const socket = new WebSocket(url)
                    socket.onclose = (event) => resolve({ code: event.code, reason: event.reason })
                  }),
                `${recorder.origin}${path}`
              )
              const server = yield* Deferred.await(received)
              yield* registration.remove
              const expected = "code" in close ? close : { code: 1005, reason: "" }
              assert.deepStrictEqual({ page: seen, server }, { page: expected, server: expected })
            }
          }),
        60_000
      )

      it.effect(
        "closes on handler failure or a failing decision, and rejects native-reserved close codes",
        () =>
          Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const options = {
              implementation: "script" as const,
              timing: name === "WebKit" ? "bestEffort" as const : "beforeAuthorScript" as const
            }
            yield* page.context.routeWebSocket("**/fail", () => Effect.fail("deliberate handler failure"), options)
            const failed = yield* page.evaluateInMainWorld(() =>
              new Promise<number>((resolve) => {
                const ws = new WebSocket("ws://example.invalid/fail")
                ws.onclose = (event) => resolve(event.code)
              })
            )
            assert.strictEqual(failed, 1006)
            yield* page.context.routeWebSocket("**/refuse", (connection) => connection.fail, options)
            const refused = yield* page.evaluateInMainWorld(() =>
              new Promise<Array<string>>((resolve) => {
                const seen: Array<string> = []
                const ws = new WebSocket("ws://example.invalid/refuse")
                ws.onopen = () => seen.push("open")
                ws.onerror = () => seen.push("error")
                ws.onclose = (event) => resolve([...seen, `close ${event.code}`])
              })
            )
            assert.deepStrictEqual(refused, ["error", "close 1006"])
            yield* page.context.routeWebSocket("**/close", (connection) =>
              Effect.gen(function*() {
                const decision = yield* connection.open({})
                const invalid = yield* connection.page.close({ code: 1011 }).pipe(Effect.flip)
                assert(invalid._tag === "WebSocketRouteError" && invalid.reason._tag === "InvalidInput")
                yield* connection.page.close({ code: 4001, reason: "finished" })
                return decision
              }), options)
            const closed = yield* page.evaluateInMainWorld(() =>
              new Promise<number>((resolve) => {
                const ws = new WebSocket("ws://example.invalid/close")
                ws.onclose = (event) => resolve(event.code)
              })
            )
            assert.strictEqual(closed, 4001)
          }),
        60_000
      )

      it.effect(
        "routes nothing in an iframe added as a route's removal closes its socket",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* Browser.newPage()
            yield* page.goto(`${origin}/fixture`, { waitUntil: "load" })
            const answer = (data: string) => (connection: WebSocketRoute.Connection) =>
              connection.open({ fromPage: (_, endpoint) => endpoint.send({ _tag: "Text", data }) })
            const options = {
              implementation: "script" as const,
              timing: name === "WebKit" ? "bestEffort" as const : "beforeAuthorScript" as const
            }
            const route = yield* page.routeWebSocket("**/ws-echo", answer("removed"), options)
            yield* page.routeWebSocket("**/ws-kept", answer("kept"), options)
            const ask = (path: string, inFrame: boolean) =>
              page.evaluateInMainWorld(({ inFrame, path }) =>
                new Promise<string>((resolve) => {
                  const target = (inFrame ? window.frames[0] : window) as any
                  const socket = new target.WebSocket("ws://" + location.host + path)
                  if (!inFrame) {
                    socket.addEventListener("close", () => document.body.append(document.createElement("iframe")))
                  }
                  socket.onopen = () => socket.send("ping")
                  socket.onmessage = (event: any) => resolve(String(event.data))
                  setTimeout(() => resolve("nothing in 2 s, readyState " + socket.readyState), 2000)
                }), { inFrame, path })
            const before = yield* ask("/ws-echo", false)
            yield* route.remove
            const removed = yield* ask("/ws-echo", true)
            const kept = yield* ask("/ws-kept", true)
            assert.deepStrictEqual({ before, removed, kept }, { before: "removed", removed: "ping", kept: "kept" })
          }),
        60_000
      )

      // Stock WebKit refuses popups.
      if (name !== "WebKit") {
        it.effect(
          "routes nothing in a popup opened as a context route's removal closes its socket",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const page = yield* Browser.newPage()
              yield* page.goto(`${origin}/fixture`, { waitUntil: "load" })
              const route = yield* page.context.routeWebSocket(
                "**/ws-echo",
                (connection) =>
                  connection.open({ fromPage: (_, endpoint) => endpoint.send({ _tag: "Text", data: "removed" }) }),
                { implementation: "script" }
              )
              yield* page.evaluateInMainWorld(() =>
                new Promise<void>((resolve) => {
                  const socket = new WebSocket("ws://" + location.host + "/ws-echo")
                  socket.addEventListener("close", () => void ((window as any).popup = window.open()))
                  socket.onopen = () => resolve()
                })
              )
              // A key press lets the page open a popup.
              yield* page.keyboard.press("a")
              yield* route.remove
              const seen = yield* page.evaluateInMainWorld(() =>
                new Promise<{ native: boolean; reply: string }>((resolve) => {
                  const popup = (window as any).popup
                  const native = String(popup.WebSocket).includes("[native code]")
                  const socket = new popup.WebSocket("ws://" + location.host + "/ws-echo")
                  socket.onopen = () => socket.send("ping")
                  socket.onmessage = (event: any) => resolve({ native, reply: String(event.data) })
                  setTimeout(() => resolve({ native, reply: "nothing, readyState " + socket.readyState }), 2000)
                })
              )
              assert.deepStrictEqual(seen, { native: true, reply: "ping" })
            }),
          60_000
        )
      }

      it.effect(
        "removing a context route closes another page's socket without waiting for a page with a dialog",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const context = yield* Browser.newContext()
            const page = yield* context.newPage
            const other = yield* context.newPage
            yield* other.goto(`${origin}/fixture`, { waitUntil: "load" })
            yield* page.goto(`${origin}/fixture`, { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() =>
              new Promise<void>((resolve) => {
                const frame = document.createElement("iframe")
                frame.onload = () => resolve()
                frame.src = "/fixture"
                document.body.append(frame)
              })
            )
            const answer = (data: string) => (connection: WebSocketRoute.Connection) =>
              connection.open({ fromPage: (_, endpoint) => endpoint.send({ _tag: "Text", data }) })
            const options = {
              implementation: "script" as const,
              timing: name === "WebKit" ? "bestEffort" as const : "beforeAuthorScript" as const
            }
            const route = yield* context.routeWebSocket("**/ws-echo", answer("removed"), options)
            yield* context.routeWebSocket("**/ws-kept", answer("kept"), options)
            yield* other.evaluateInMainWorld(() =>
              new Promise<void>((resolve) => {
                const socket = new WebSocket("ws://" + location.host + "/ws-echo")
                ;(window as any).socketClosed = new Promise<void>((done) => socket.onclose = () => done())
                socket.onopen = () => resolve()
              })
            )
            const shown = yield* Deferred.make<void>()
            const decide = yield* Deferred.make<void>()
            yield* Dialog.handle(page, (dialog) =>
              Deferred.succeed(shown, undefined).pipe(
                Effect.andThen(Deferred.await(decide)),
                Effect.andThen(Dialog.dismissAll(dialog))
              ))
            const alerting = yield* page.evaluateInMainWorld(() => alert("Wait")).pipe(Effect.forkScoped)
            yield* Deferred.await(shown)
            const start = performance.now()
            const removing = yield* route.remove.pipe(Effect.forkScoped)
            yield* other.evaluateInMainWorld(() => (window as any).socketClosed)
            const elapsed = performance.now() - start
            yield* Fiber.join(removing)
            const removed = performance.now() - start
            yield* Deferred.succeed(decide, undefined)
            yield* Fiber.join(alerting)
            // Well before the one command timeout that unregistering waits for the page with the dialog
            assert.isBelow(elapsed, 500)
            assert.isBelow(removed, 2000)
            // What a socket to each path gets back for "ping", in the document and its iframe, once the first is what
            // the server echoes or 3 s have passed
            const replies = (path: string, expected: string) =>
              page.evaluateInMainWorld(({ expected, path }) =>
                new Promise<Array<string>>((resolve) => {
                  const ask = (target: any) =>
                    new Promise<string>((done) => {
                      const socket = new target.WebSocket("ws://" + location.host + path)
                      socket.onopen = () => socket.send("ping")
                      socket.onmessage = (event: MessageEvent) => {
                        socket.close()
                        done(event.data)
                      }
                      setTimeout(done, 2000, "no reply")
                    })
                  const frame = document.querySelector("iframe")?.contentWindow
                  const end = Date.now() + 3000
                  const check = async () => {
                    const found = await Promise.all((frame ? [window, frame] : [window]).map(ask))
                    if (found.every((each) => each === expected) || Date.now() > end) resolve(found)
                    else setTimeout(check, 5)
                  }
                  void check()
                }), { expected, path })
            // The page with the dialog and its iframe take what was sent them once it has closed
            assert.deepStrictEqual(yield* replies("/ws-echo", "ping"), ["ping", "ping"])
            yield* page.reload({ waitUntil: "load" })
            assert.deepStrictEqual(yield* replies("/ws-echo", "ping"), ["ping"])
            assert.deepStrictEqual(yield* replies("/ws-kept", "kept"), ["kept"])
          }).pipe(Effect.scoped, Protocol.withCommandTimeout("1 second")),
        60_000
      )

      for (const keep of [true, false]) {
        it.effect(
          `leaves no removed route in iframes added while it is removed, ${keep ? "beside" : "without"} another route`,
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const page = yield* Browser.newPage()
              yield* page.goto(`${origin}/fixture`, { waitUntil: "load" })
              const answer = (data: string) => (connection: WebSocketRoute.Connection) =>
                connection.open({ fromPage: (_, endpoint) => endpoint.send({ _tag: "Text", data }) })
              const options = {
                implementation: "script" as const,
                timing: name === "WebKit" ? "bestEffort" as const : "beforeAuthorScript" as const
              }
              const route = yield* page.routeWebSocket("**/ws-echo", answer("removed"), options)
              if (keep) yield* page.routeWebSocket("**/ws-kept", answer("kept"), options)
              // Two timers, offset, each add an iframe every few milliseconds until there are 30, and one goes on every
              // 100 ms, at most 500 in all: a removal takes Firefox some 40 ms a document, so at the fast rate it would
              // still be at work as the page reached 500. Resolves once five are in.
              yield* page.evaluateInMainWorld(() =>
                new Promise<void>((resolve) => {
                  const state = window as any
                  state.added = 0
                  const add = (timer: number) => {
                    if (state.stop === true || state.added >= 500) return
                    document.body.append(document.createElement("iframe"))
                    if (++state.added === 5) resolve()
                    if (state.added < 30) setTimeout(add, 5, timer)
                    else if (timer === 0) setTimeout(add, 100, timer)
                  }
                  add(0)
                  setTimeout(add, 2, 1)
                })
              )
              yield* route.remove
              const seen = yield* page.evaluateInMainWorld(
                ({ keep }) =>
                  new Promise<{ atReturn: number; total: number; wrong: Array<string | undefined> }>((resolve) => {
                    const state = window as any
                    const atReturn: number = state.added
                    setTimeout(async () => {
                      state.stop = true
                      const frames = Array.from(
                        document.querySelectorAll("iframe"),
                        (frame) => frame.contentWindow as any
                      )
                      const check = async (frame: any, index: number) => {
                        const native = String(frame.WebSocket).includes("[native code]")
                        const globals = Object.getOwnPropertyNames(frame).filter((key) =>
                          key.startsWith("__strider_ws_")
                        )
                        const ask = (path: string) =>
                          new Promise<string>((done) => {
                            const socket = new frame.WebSocket("ws://" + location.host + path)
                            socket.onopen = () => socket.send("ping")
                            let reply: string | undefined
                            socket.onmessage = (event: any) => {
                              reply = String(event.data)
                              socket.close()
                            }
                            socket.onclose = () => done(reply ?? "no reply, closed")
                            setTimeout(() => done(reply ?? "no reply, readyState " + socket.readyState), 2000)
                          })
                        // With no other route the iframe's WebSocket is the browser's; with one, that route answers.
                        const removed = await ask("/ws-echo")
                        // The kept route's script shows in the replaced WebSocket; its answering is sampled, as each
                        // routed socket costs a round trip through the host.
                        const kept = !keep || (!native && (index % 16 !== 0 || await ask("/ws-kept") === "kept"))
                        const ok = removed === "ping" &&
                          kept && globals.length === 0 && (keep || native)
                        return ok
                          ? undefined
                          : `#${index} native=${native} globals=${globals.length} removed=${removed} kept=${kept}`
                      }
                      // Eight frames at a time, so their sockets don't crowd each other.
                      const results: Array<string | undefined> = []
                      for (let first = 0; first < frames.length; first += 8) {
                        results.push(
                          ...await Promise.all(
                            frames.slice(first, first + 8).map((frame, i) => check(frame, first + i))
                          )
                        )
                      }
                      resolve({ atReturn, total: frames.length, wrong: results.filter((each) => each !== undefined) })
                    }, 50)
                  }),
                { keep }
              )
              assert.isBelow(seen.atReturn, 500, "the page stopped adding iframes before the removal returned")
              assert.deepStrictEqual(seen.wrong, [], `${seen.atReturn} of ${seen.total} iframes added by the return`)
            }),
          60_000
        )
      }
    })
  })
}
