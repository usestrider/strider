/**
 * Watching WebSockets through a page script (`observeWebSockets`), through the public API: a watched socket's
 * messages both ways, its clean close, a refused handshake and an oversized message are reported as connections of
 * the page and its context. Where the backend reports connections itself (`networkConnections`), one socket is
 * reported twice, by the browser and by the script, with the same frames; where it can't, a subscription without a
 * registration is refused, with a hint that names `observeWebSockets`.
 */
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Dialog, Har, NetworkConnection, type Page, Trace } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Zip from "effect/encoding/Zip"
import * as Fiber from "effect/Fiber"
import type * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as Protocol from "../../../src/protocol/Protocol.ts"
import { site } from "../adapter/harness.ts"
import { supports } from "./capabilities.ts"

const timeout = 60_000

/** A page that opens a socket to `path` once told to, and sends `message` once it is open and released. */
const opener = (path: string, message: string) =>
  `<title>socket</title><script>
    window.released = new Promise((resolve) => { window.release = resolve });
    window.closed = new Promise((resolve) => { window.markClosed = resolve });
    window.connect = (size) => {
      const socket = new WebSocket("ws://" + location.host + "${path}");
      socket.onopen = async () => {
        await window.released;
        socket.send(size === undefined ? "${message}" : "x".repeat(size));
      };
      socket.onmessage = () => socket.close();
      socket.onclose = () => window.markClosed();
    };
  </script>`

const directory = () => fs.mkdtempSync(path.join(os.tmpdir(), "strider-websocket-"))

/** A zip's entries, as text. */
const unzip = (file: string) =>
  Stream.make(new Uint8Array(fs.readFileSync(file))).pipe(
    Stream.pipeThroughChannel(Zip.decode()),
    Stream.mapEffect((entry) =>
      Stream.runCollect(entry.body).pipe(
        Effect.map((chunks) => [entry.header.path, Buffer.concat(Array.from(chunks)).toString("utf8")] as const)
      )
    ),
    Stream.runCollect,
    Effect.map((entries) => new Map(entries))
  )

/** The WebSocket handshakes of a HAR's entries: where each was observed from, and its messages. */
const handshakes = (entries: ReadonlyArray<any>) =>
  entries.filter((entry) => entry._resourceType === "webSocket").map((entry) => ({
    observedBy: entry._observedBy,
    messages: (entry._webSocketMessages ?? []).map((message: any) => [message.type, message.data])
  }))

const pingPong = [["send", "ping"], ["receive", "ping"]]

/**
 * Opens the page's socket, lets it send, and waits for its close, as the page script reports it: its reports can
 * reach Strider after the page saw the close, as on WebKit.
 */
const exchange = Effect.fnUntraced(function*(page: Page.Page) {
  const watched = yield* NetworkConnection.next(
    page,
    { kind: "webSocket" },
    (connection) => Effect.succeed(connection.observedBy === "script")
  )
  yield* page.evaluateInMainWorld(() => (window as any).connect())
  yield* page.evaluateInMainWorld(() => (window as any).release())
  yield* page.evaluateInMainWorld(() => (window as any).closed)
  yield* (yield* watched).closed
})

/** How many connections one socket gives while a script watches it: the browser's own report too, where it has one. */
const reports = Effect.map(supports("networkConnections"), (native) => (native ? 2 : 1))

export const webSocketObservation = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} WebSocket observation`, () => {
    layer(backend, { excludeTestServices: true, timeout })((it) => {
      it.effect(
        "reports a watched socket's messages both ways and its clean close, once per reporter",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* Browser.newPage()
            yield* page.observeWebSockets({ implementation: "script" })
            yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(opener("/ws", "ping"))}`, {
              waitUntil: "load"
            })
            const count = yield* reports
            const connections = yield* NetworkConnection.stream(page, { kind: "webSocket" })
            yield* page.evaluateInMainWorld(() => (window as any).connect())
            const seen = yield* connections.pipe(
              Stream.take(count),
              Stream.mapEffect((connection) => Effect.map(connection.frames, (frames) => ({ connection, frames }))),
              Stream.runCollect
            )
            yield* page.evaluateInMainWorld(() => (window as any).release())
            const each = yield* Effect.forEach(seen, ({ connection, frames }) =>
              Effect.gen(function*() {
                const crossed = yield* frames.pipe(Stream.take(2), Stream.runCollect)
                const reason = yield* connection.closed
                return {
                  observedBy: connection.observedBy,
                  url: String(connection.url),
                  frames: crossed.map((frame) => [frame.direction, frame.payload]),
                  closed: reason._tag as string
                }
              }))
            const expected = {
              url: `${origin.replace("http:", "ws:")}/ws`,
              frames: [["sent", { _tag: "Text", text: "ping" }], ["received", { _tag: "Text", text: "ping" }]],
              closed: "NetworkConnectionClosed"
            }
            const sources: ReadonlyArray<NetworkConnection.ObservedBy> = count === 2
              ? ["browser", "script"]
              : ["script"]
            assert.deepStrictEqual(
              [...each].sort((a, b) => a.observedBy.localeCompare(b.observedBy)) as Array<unknown>,
              sources.map((observedBy) => ({ observedBy, ...expected }))
            )
          }),
        timeout
      )

      it.effect(
        "removes observation from a surviving iframe when another detaches during removal",
        () =>
          Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const registration = yield* page.observeWebSockets({ implementation: "script", timing: "bestEffort" })
            yield* page.evaluateInMainWorld(() => {
              const first = document.body.appendChild(document.createElement("iframe"))
              document.body.appendChild(document.createElement("iframe"))
              const child = first.contentWindow as any
              let current = child.WebSocket
              Object.defineProperty(child, "WebSocket", {
                configurable: true,
                get: () => current,
                set: (value) => {
                  current = value
                  first.remove()
                }
              })
            })
            yield* registration.remove
            assert.isTrue(
              yield* page.evaluateInMainWorld(() =>
                String((window.frames[0] as any).WebSocket).includes("[native code]")
              )
            )
          }),
        timeout
      )

      it.effect(
        "leaves WebSocket native in an iframe added as the observation is removed",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* Browser.newPage()
            yield* page.goto(`${origin}/fixture?html=<title>socket</title>`, { waitUntil: "load" })
            const registration = yield* page.observeWebSockets({ implementation: "script", timing: "bestEffort" })
            // The removal puts the native constructor back, which is when the page adds its iframe.
            yield* page.evaluateInMainWorld(() => {
              let current = window.WebSocket
              Object.defineProperty(window, "WebSocket", {
                configurable: true,
                get: () => current,
                set: (value) => {
                  current = value
                  document.body.append(document.createElement("iframe"))
                }
              })
            })
            yield* registration.remove
            const seen = yield* page.evaluateInMainWorld(() =>
              new Promise<{ frames: number; native: boolean; later: boolean; reply: string }>((resolve) => {
                const frame = window.frames[0] as any
                const frames = window.frames.length
                const native = String(frame.WebSocket).includes("[native code]")
                // One added now, after the removal returned, for comparison.
                const after = document.body.appendChild(document.createElement("iframe")).contentWindow as any
                const later = String(after.WebSocket).includes("[native code]")
                const socket = new frame.WebSocket("ws://" + location.host + "/ws")
                socket.onopen = () => socket.send("ping")
                socket.onmessage = (event: any) => {
                  socket.close()
                  resolve({ frames, native, later, reply: String(event.data) })
                }
                setTimeout(
                  () => resolve({ frames, native, later, reply: "no reply, readyState " + socket.readyState }),
                  2000
                )
              })
            )
            assert.deepStrictEqual(seen, { frames: 1, native: true, later: true, reply: "ping" })
          }),
        timeout
      )

      it.effect(
        "removing a context observation restores another page's WebSocket without waiting for a page with a dialog",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const context = yield* Browser.newContext()
            const page = yield* context.newPage
            const other = yield* context.newPage
            yield* other.goto(`${origin}/fixture?html=<title>socket</title>`, { waitUntil: "load" })
            yield* page.goto(`${origin}/fixture`, { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() =>
              new Promise<void>((resolve) => {
                const frame = document.createElement("iframe")
                frame.onload = () => resolve()
                frame.src = "/fixture"
                document.body.append(frame)
              })
            )
            const registration = yield* context.observeWebSockets({ implementation: "script", timing: "bestEffort" })
            // A binding rather than a second observation, which would keep WebSocket replaced
            yield* context.exposeBinding(
              "kept",
              { arguments: Schema.Tuple([Schema.Number]), result: Schema.Number },
              ([value]) => Effect.succeed(value)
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
            const removing = yield* registration.remove.pipe(Effect.forkScoped)
            yield* other.evaluateInMainWorld(() =>
              new Promise<void>((resolve) => {
                const check = () =>
                  String(window.WebSocket).includes("[native code]") ? resolve() : void setTimeout(check, 5)
                check()
              })
            )
            const elapsed = performance.now() - start
            yield* Fiber.join(removing)
            const removed = performance.now() - start
            yield* Deferred.succeed(decide, undefined)
            yield* Fiber.join(alerting)
            // Well before the one command timeout that unregistering waits for the page with the dialog
            assert.isBelow(elapsed, 500)
            assert.isBelow(removed, 2000)
            // The page with the dialog and its iframe take what was sent them once it has closed
            const native = yield* page.evaluateInMainWorld(() =>
              new Promise<Array<boolean>>((resolve) => {
                const frame = document.querySelector("iframe")!.contentWindow as any
                const end = Date.now() + 3000
                const check = () => {
                  const found = [window, frame].map((each) => String(each.WebSocket).includes("[native code]"))
                  if (found.every(Boolean) || Date.now() > end) resolve(found)
                  else setTimeout(check, 5)
                }
                check()
              })
            )
            assert.deepStrictEqual(native, [true, true])
            yield* page.reload({ waitUntil: "load" })
            assert.isTrue(yield* page.evaluateInMainWorld(() => String(window.WebSocket).includes("[native code]")))
            assert.strictEqual(yield* page.evaluateInMainWorld(() => (window as any).kept(3) as Promise<number>), 3)
          }).pipe(Effect.scoped, Protocol.withCommandTimeout("1 second")),
        timeout
      )

      it.effect("preserves native send coercion while observing", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* Browser.newPage()
          yield* page.observeWebSockets({ implementation: "script" })
          yield* page.goto(`${origin}/fixture?html=<title>socket</title>`, { waitUntil: "load" })
          const result = yield* page.evaluateInMainWorld(() =>
            new Promise((resolve) => {
              const socket = new WebSocket("ws://" + location.host + "/ws")
              let calls = 0
              let error: string | undefined
              socket.onopen = () => {
                try {
                  socket.send({
                    toString() {
                      if (++calls > 1) throw new Error("converted twice")
                      return "ping"
                    }
                  } as any)
                } catch (caught) {
                  error = String(caught)
                }
              }
              socket.onmessage = (event) => {
                socket.close()
                resolve({ calls, error: error ?? null, received: event.data })
              }
            })
          )
          assert.deepStrictEqual(result, { calls: 1, error: null, received: "ping" })
        }), timeout)

      it.effect("preserves binary sends from another window", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* Browser.newPage()
          yield* page.observeWebSockets({ implementation: "script" })
          yield* page.goto(`${origin}/fixture?html=<title>socket</title>`, { waitUntil: "load" })
          const received = yield* page.evaluateInMainWorld(() =>
            new Promise((resolve) => {
              const frame = document.createElement("iframe")
              document.body.append(frame)
              const bytes = new (frame.contentWindow as any).Uint8Array([1, 2, 3])
              const socket = new WebSocket("ws://" + location.host + "/ws")
              socket.binaryType = "arraybuffer"
              socket.onopen = () => socket.send(bytes.buffer)
              socket.onmessage = (event) => {
                socket.close()
                frame.remove()
                resolve(typeof event.data === "string" ? event.data : Array.from(new Uint8Array(event.data)))
              }
            })
          )
          // The fixture echoes the payload bytes in a text frame.
          assert.strictEqual(received, String.fromCharCode(1, 2, 3))
        }), timeout)

      it.effect("preserves native rejection of symbol sends", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* Browser.newPage()
          yield* page.observeWebSockets({ implementation: "script" })
          yield* page.goto(`${origin}/fixture?html=<title>socket</title>`, { waitUntil: "load" })
          const result = yield* page.evaluateInMainWorld(() =>
            new Promise((resolve) => {
              const socket = new WebSocket("ws://" + location.host + "/ws")
              socket.onopen = () => {
                let error: string | null = null
                try {
                  socket.send(Symbol("payload") as any)
                } catch (caught) {
                  error = (caught as Error).name
                }
                socket.close()
                resolve(error)
              }
            })
          )
          assert.strictEqual(result, "TypeError")
        }), timeout)

      it.effect("accepts context HAR script registration with best-effort timing", () =>
        Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* Har.record(page.context, {
            content: "omit",
            webSocketFrames: { implementation: "script", timing: "bestEffort" }
          })
        }), timeout)

      it.effect(
        "ends a reported connection as unobserved when its observation is removed while it is open",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* Browser.newPage()
            const registration = yield* page.observeWebSockets({ implementation: "script" })
            yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(opener("/ws", "ping"))}`, {
              waitUntil: "load"
            })
            const opened = yield* NetworkConnection.next(page, { observedBy: "script" })
            yield* page.evaluateInMainWorld(() => (window as any).connect())
            const connection = yield* opened
            const frames = yield* Effect.forkChild(Stream.runCollect(yield* connection.frames))
            yield* registration.remove
            // The socket is still open: its frames end, and its close says it was unobserved, not closed
            yield* Fiber.join(frames)
            assert.strictEqual((yield* connection.closed)._tag, "NetworkConnectionUnobserved")
            yield* page.evaluateInMainWorld(() => (window as any).release())
          }),
        timeout
      )

      it.effect(
        "takes one reporter's connections with the observedBy filter, where the backend has it",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* Browser.newPage()
            yield* page.observeWebSockets({ implementation: "script" })
            yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(opener("/ws", "ping"))}`, {
              waitUntil: "load"
            })
            const native = yield* supports("networkConnections")
            const fromScript = yield* NetworkConnection.stream(page, { kind: "webSocket", observedBy: "script" })
            const fromBrowser = native
              ? yield* NetworkConnection.stream(page, { kind: "webSocket", observedBy: "browser" })
              : undefined
            if (fromBrowser === undefined) {
              const error = yield* Effect.flip(NetworkConnection.stream(page, { observedBy: "browser" }))
              assert.strictEqual(error.reason._tag, "Unsupported")
            }
            yield* page.evaluateInMainWorld(() => (window as any).connect())
            const script = yield* fromScript.pipe(Stream.take(1), Stream.runCollect)
            const browser = fromBrowser === undefined ? [] : yield* fromBrowser.pipe(Stream.take(1), Stream.runCollect)
            yield* page.evaluateInMainWorld(() => (window as any).release())
            const seen = yield* NetworkConnection.history(page, { observedBy: "script" })
            assert.deepStrictEqual(
              [script, browser, seen.entries].map((each) => [...each].map((connection) => connection.observedBy)),
              [["script"], native ? ["browser"] : [], ["script"]]
            )
          }),
        timeout
      )

      it.effect(
        "records a HAR's WebSocket frames from the page script, and one source's alone",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* Browser.newPage()
            const native = yield* supports("webSocketFrames")
            if (!native) {
              const error = yield* Effect.flip(Har.record(page, { content: "embed", webSocketFrames: true }))
              assert.strictEqual(error._tag === "HarError" ? error.reason._tag : error._tag, "Unsupported")
            }
            const script = yield* Har.record(page, { content: "embed", webSocketFrames: { implementation: "script" } })
            const browser = native ? yield* Har.record(page, { content: "embed", webSocketFrames: true }) : undefined
            yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(opener("/ws", "ping"))}`, {
              waitUntil: "load"
            })
            yield* exchange(page)
            const out = directory()
            const read = Effect.fnUntraced(function*(recording: Har.Recording, fileName: string) {
              const file = path.join(out, fileName)
              yield* recording.exportHar(file)
              return handshakes(JSON.parse(fs.readFileSync(file, "utf8")).log.entries)
            })
            const once = (observedBy: "script" | undefined) => [{ observedBy, messages: pingPong }]
            assert.deepStrictEqual(yield* read(script, "script.har"), once("script"))
            if (browser !== undefined) assert.deepStrictEqual(yield* read(browser, "browser.har"), once(undefined))
          }),
        timeout
      )

      it.effect(
        "records WebSocket frames when event history is disabled",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const context = yield* Browser.newContext({ eventLog: 0 })
            const page = yield* context.newPage
            const native = yield* supports("webSocketFrames")
            if (!native) {
              const error = yield* Effect.flip(Har.record(page, { content: "embed", webSocketFrames: true }))
              assert.strictEqual(error._tag === "HarError" ? error.reason._tag : error._tag, "Unsupported")
            }
            const script = yield* Har.record(page, { content: "embed", webSocketFrames: { implementation: "script" } })
            const browser = native ? yield* Har.record(page, { content: "embed", webSocketFrames: true }) : undefined
            const watched = yield* NetworkConnection.next(page, { kind: "webSocket", observedBy: "script" })
            const html = opener("/ws", "ping") + "<script>window.connect(); window.release()</script>"
            yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(html)}`)
            yield* (yield* watched).closed
            const out = directory()
            const read = Effect.fnUntraced(function*(recording: Har.Recording, fileName: string) {
              const file = path.join(out, fileName)
              yield* recording.exportHar(file)
              return handshakes(JSON.parse(fs.readFileSync(file, "utf8")).log.entries)
            })
            const once = (observedBy: "script" | undefined) => [{ observedBy, messages: pingPong }]
            assert.deepStrictEqual(yield* read(script, "script.har"), once("script"))
            if (browser !== undefined) assert.deepStrictEqual(yield* read(browser, "browser.har"), once(undefined))
          }),
        timeout
      )

      it.effect(
        "records an iframe WebSocket in both script and native HARs",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* Browser.newPage()
            const native = yield* supports("webSocketFrames")
            if (!native) {
              const error = yield* Effect.flip(Har.record(page, { content: "embed", webSocketFrames: true }))
              assert.strictEqual(error._tag === "HarError" ? error.reason._tag : error._tag, "Unsupported")
            }
            const script = yield* Har.record(page, { content: "embed", webSocketFrames: { implementation: "script" } })
            const browser = native ? yield* Har.record(page, { content: "embed", webSocketFrames: true }) : undefined
            const child = `${origin}/fixture?html=${encodeURIComponent(opener("/ws", "ping"))}`
            // The frame's document, not its initial blank one, defines the socket's functions
            yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(`<iframe src="${child}"></iframe>`)}`, {
              waitUntil: "load"
            })
            yield* page.evaluateInMainWorld(() => {
              const child = document.querySelector("iframe")!.contentWindow as any
              ;(window as any).connect = () => child.connect()
              ;(window as any).release = () => child.release()
              ;(window as any).closed = child.closed
            })
            yield* exchange(page)
            const out = directory()
            const read = Effect.fnUntraced(function*(recording: Har.Recording, fileName: string) {
              const file = path.join(out, fileName)
              yield* recording.exportHar(file)
              return handshakes(JSON.parse(fs.readFileSync(file, "utf8")).log.entries)
            })
            const once = (observedBy: "script" | undefined) => [{ observedBy, messages: pingPong }]
            if (browser !== undefined) assert.deepStrictEqual(yield* read(browser, "browser.har"), once(undefined))
            assert.deepStrictEqual(yield* read(script, "script.har"), once("script"))
          }),
        timeout
      )

      it.effect(
        "records a context HAR's WebSocket frames from the page script with the timing it asks for",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* Browser.newPage()
            // A context's script isn't guaranteed to run before the page's own scripts on WebKit or an attached Chromium
            const recording = yield* Har.record(page.context, {
              content: "embed",
              webSocketFrames: { implementation: "script", timing: "bestEffort" }
            })
            yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(opener("/ws", "ping"))}`, {
              waitUntil: "load"
            })
            yield* exchange(page)
            const file = path.join(directory(), "context.har")
            yield* recording.exportHar(file)
            const log = JSON.parse(fs.readFileSync(file, "utf8")).log
            assert.deepStrictEqual(
              handshakes(log.entries),
              [{ observedBy: "script", messages: pingPong }]
            )
            assert.deepStrictEqual(
              log.entries.filter((entry: any) => entry._resourceType === "webSocket").map((entry: any) =>
                entry.pageref
              ),
              [log.pages[0].id]
            )
          }),
        timeout
      )

      it.effect(
        "records a trace's WebSocket frames from the page script where the browser has none",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* Browser.newPage()
            const native = yield* supports("webSocketFrames")
            yield* page.observeWebSockets({ implementation: "script" })
            const trace = yield* Trace.record(page, { network: true })
            yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(opener("/ws", "ping"))}`, {
              waitUntil: "load"
            })
            yield* exchange(page)
            const file = path.join(directory(), "trace.zip")
            yield* trace.exportTrace(file)
            const files = yield* unzip(file)
            const entries = (files.get("trace.network") ?? "").split("\n").filter((line) => line !== "")
              .map((line) => JSON.parse(line).snapshot)
            // Attached, as a trace's bodies are: the frames are a file of one message a line
            const recorded = entries.filter((entry) => entry._resourceType === "webSocket").map((entry) => ({
              observedBy: entry._observedBy,
              messages: (files.get(entry.response.content._file) ?? "").split("\n").filter((line) => line !== "")
                .map((line) => JSON.parse(line)).map((message: any) => [message.type, message.data])
            }))
            assert.deepStrictEqual(
              recorded,
              [{ observedBy: native ? undefined : "script", messages: pingPong }]
            )
            assert.deepStrictEqual(
              entries.filter((entry) => entry._resourceType === "webSocket").map((entry) => entry.pageref),
              [page.id]
            )
          }),
        timeout
      )

      it.effect("fails a watched socket whose handshake the server refuses", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* Browser.newPage()
          yield* page.observeWebSockets({ implementation: "script" })
          yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(opener("/ws-refused", "ping"))}`, {
            waitUntil: "load"
          })
          const count = yield* reports
          const connections = yield* NetworkConnection.stream(page, { kind: "webSocket" })
          yield* page.evaluateInMainWorld(() => (window as any).connect())
          const reasons = yield* connections.pipe(
            Stream.take(count),
            Stream.mapEffect((connection) => connection.closed),
            Stream.runCollect
          )
          assert.deepStrictEqual(
            reasons.map((reason) => reason._tag),
            Array.from({ length: count }, () => "NetworkConnectionFailed")
          )
        }), timeout)

      it.effect("reports a message over 1 MiB as omitted, with its size", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* Browser.newPage()
          yield* page.observeWebSockets({ implementation: "script" })
          yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(opener("/ws-sink", "ping"))}`, {
            waitUntil: "load"
          })
          // Only the script's report omits it; the browser's carries it whole
          const opened = yield* NetworkConnection.next(page, { kind: "webSocket" }, (connection) =>
            Effect.succeed(connection.observedBy === "script"))
          const size = 1024 * 1024 + 1
          yield* page.evaluateInMainWorld((size) =>
            (window as any).connect(size), size)
          const connection = yield* opened
          const frames = yield* connection.frames
          yield* page.evaluateInMainWorld(() =>
            (window as any).release()
          )
          const [frame] = yield* frames.pipe(Stream.take(1), Stream.runCollect)
          assert.deepStrictEqual([frame!.direction, frame!.payload], ["sent", { _tag: "Omitted", size }])
        }), timeout)

      it.effect(
        "reports a page's sockets to its subscription while its context watches them",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* Browser.newPage()
            yield* page.context.observeWebSockets({ implementation: "script", timing: "bestEffort" })
            yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(opener("/ws", "ping"))}`, {
              waitUntil: "load"
            })
            const count = yield* reports
            const connections = yield* NetworkConnection.stream(page, { kind: "webSocket" })
            yield* page.evaluateInMainWorld(() => (window as any).connect())
            const urls = yield* connections.pipe(
              Stream.take(count),
              Stream.map((connection) => String(connection.url)),
              Stream.runCollect
            )
            assert.deepStrictEqual(urls, Array.from({ length: count }, () => `${origin.replace("http:", "ws:")}/ws`))
          }),
        timeout
      )

      it.effect(
        "reports nothing without a registration, and refuses where the browser can't report sockets",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* Browser.newPage()
            yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(opener("/ws", "ping"))}`, {
              waitUntil: "load"
            })
            if (!(yield* supports("networkConnections"))) {
              const error = yield* Effect.flip(NetworkConnection.stream(page, { kind: "webSocket" }))
              assert.strictEqual(error.reason._tag, "Unsupported")
              assert.include(error.reason._tag === "Unsupported" ? error.reason.hint : "", "observeWebSockets")
              return
            }
            yield* page.evaluateInMainWorld(() => (window as any).connect())
            yield* page.evaluateInMainWorld(() => (window as any).release())
            yield* page.evaluateInMainWorld(() => (window as any).closed)
            const seen = yield* NetworkConnection.history(page, { kind: "webSocket" })
            // The browser's own report, and no script's
            assert.deepStrictEqual(seen.entries.map((connection) => connection.observedBy), ["browser"])
          }),
        timeout
      )
    })
  })
