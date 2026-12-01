/**
 * Watching WebSockets through a page script (`observeWebSockets`), through the public API: a watched socket's
 * messages both ways, its clean close, a refused handshake and an oversized message are reported as connections of
 * the page and its context. Where the backend reports connections itself (`networkConnections`), one socket is
 * reported twice, by the browser and by the script, with the same frames; where it can't, a subscription without a
 * registration is refused, with a hint that names `observeWebSockets`.
 */
import { assert, describe, layer } from "@effect/vitest"
import { Browser, NetworkConnection } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"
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
            yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(opener("/ws", "ping"))}`)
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
        "takes one reporter's connections with the observedBy filter, where the backend has it",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* Browser.newPage()
            yield* page.observeWebSockets({ implementation: "script" })
            yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(opener("/ws", "ping"))}`)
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

      it.effect("fails a watched socket whose handshake the server refuses", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* Browser.newPage()
          yield* page.observeWebSockets({ implementation: "script" })
          yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(opener("/ws-refused", "ping"))}`)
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
          yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(opener("/ws-sink", "ping"))}`)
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
            yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(opener("/ws", "ping"))}`)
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
            yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(opener("/ws", "ping"))}`)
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
