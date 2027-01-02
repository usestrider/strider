/** HTTP routes, and WebSocket routes and observations, in a page restored from the back/forward cache, one case per rule. */
import { assert, describe, layer } from "@effect/vitest"
import { type Browser, NetworkConnection, type Page, Route, type WebSocketRoute } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import { site } from "../adapter/harness.ts"
import { framed } from "./framed.ts"
import { backFromPage, leaveFromPage } from "./leaveFromPage.ts"
import * as SharedContext from "./sharedContext.ts"
import { newPage } from "./sharedContext.ts"

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
const consent = { implementation: "script", timing: "bestEffort" } as const

/**
 * Opens a socket at `path`, sends `ping`, and gives the first thing heard, once the socket has closed. A routed socket
 * still closing as its page is left can keep Chromium from restoring the page.
 */
const ask = (path: string) =>
  new Promise<string>((resolve) => {
    const socket = new WebSocket(`ws://${location.host}${path}`)
    socket.onopen = () => socket.send("ping")
    let heard: string | undefined
    socket.onmessage = (event) => (heard = `got ${event.data}`, socket.close())
    socket.onclose = (event) => resolve(heard ?? `closed ${event.code}`)
    setTimeout(resolve, 2000, "no answer")
  })

/** Answers each message with `data`. */
const answering = (data: string) => (connection: WebSocketRoute.Connection) =>
  connection.open({ fromPage: (_, endpoint) => endpoint.send({ _tag: "Text", data }) })

const fulfilling = (text: string) => () => Route.fulfill(HttpServerResponse.text(text))

/** Starts a dedicated worker that fetches what it's sent and answers with the text. */
const startWorker = () =>
  new Promise<string>((resolve) => {
    const code = `onmessage = ({ data }) => fetch(data).then((response) => response.text()).then(postMessage)
      postMessage("up")`
    const worker = new Worker(URL.createObjectURL(new Blob([code])))
    worker.onmessage = () => resolve("up")
    Reflect.set(window, "worker", worker)
  })

/** What the document and its worker each get for `path` over HTTP. */
const askHttp = (path: string) => {
  const url = location.origin + path
  const worker: Worker = Reflect.get(window, "worker")
  const inWorker = new Promise<string>((resolve) => {
    worker.onmessage = (event) => resolve(event.data)
    worker.postMessage(url)
  })
  return Promise.all([fetch(url).then((response) => response.text()), inWorker]).then((answers) =>
    // The server's own page, which no route answered
    answers.map((answer) => answer.startsWith("<title>") ? "server" : answer).join(", ")
  )
}

const back = Effect.fnUntraced(function*(page: Page.Page) {
  assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
})

/** Arms a wait for the script's report of the socket at `path`. */
const reportOf = (page: Page.Page, path: string) =>
  NetworkConnection.next(
    page,
    { kind: "webSocket", url: `**${path}` },
    (connection) => Effect.succeed(connection.observedBy === "script")
  )

export const webSocketRestore = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} WebSockets in a restored page`, () => {
    layer(SharedContext.layer(backend), { excludeTestServices: true, timeout: 60_000 })((suite) => {
      const it = SharedContext.guard(suite)

      if (name === "Chromium") {
        it.effect("leaving a page with a cross-site frame keeps the next observation live", () =>
          Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            const page = yield* newPage
            yield* page.observeWebSockets(consent)
            yield* framed(page, origin, crossSite)
            const seen = yield* reportOf(page, "/ws")
            yield* leaveFromPage(page, fixtureUrl(origin, "other"))
            assert.strictEqual(yield* page.evaluateInMainWorld(ask, "/ws"), "got ping")
            yield* seen
          }).pipe(Effect.scoped))
      }

      it.effect("keeps both a route and an observation through two restores", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* newPage
          yield* page.goto(fixtureUrl(origin, "one"), { waitUntil: "load" })
          yield* page.routeWebSocket("**/ws-routed", answering("routed"), consent)
          yield* page.observeWebSockets(consent)
          for (const path of ["/ws-first", "/ws-second"]) {
            // Both were registered after the load, and nothing the console kept is what brings them back
            yield* page.evaluateInMainWorld(() => console.clear())
            yield* leaveFromPage(page, fixtureUrl(origin, "other"))
            yield* back(page)
            assert.strictEqual(yield* page.evaluateInMainWorld(ask, "/ws-routed"), "got routed")
            const observed = yield* reportOf(page, path)
            assert.strictEqual(yield* page.evaluateInMainWorld(ask, path), "got ping")
            yield* observed
          }
        }).pipe(Effect.scoped))

      it.effect("a same-origin frame reset before leaving loses a route removed while cached", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* newPage
          const route = yield* page.routeWebSocket("**/ws", answering("routed"), consent)
          const url = fixtureUrl(origin, "same")
          yield* page.goto(fixtureUrl(origin, `<iframe src="${url}"></iframe>`), { waitUntil: "load" })
          // A socket open before the reset, which drops the window's listeners, with no socket or command after it
          yield* (yield* page.frame(page.locator("iframe")).resolve).evaluateInMainWorld(() =>
            new Promise<void>((resolve) => {
              const global = window as any
              global.log = []
              global.socket = new WebSocket(`ws://${location.host}/ws`)
              global.socket.onopen = () => resolve()
              global.socket.onerror = () => global.log.push("error")
              global.socket.onclose = (event: CloseEvent) => global.log.push(`close ${event.code}`)
            })
          )
          yield* page.evaluateInMainWorld(() => {
            const doc = document.querySelector("iframe")!.contentDocument!
            doc.open()
            doc.write("<p>replacement</p>")
            doc.close()
          })
          // The restored frame's own `pageshow` opens a socket before Strider reaches it
          yield* (yield* page.frame(page.locator("iframe")).resolve).evaluateInMainWorld(() => {
            addEventListener("pageshow", () => {
              const global = window as any
              global.early = new Promise<string>((resolve) => {
                const socket = new WebSocket(`ws://${location.host}/ws`)
                socket.onclose = (event) => resolve(`closed ${event.code}`)
                setTimeout(resolve, 2000, "no answer")
              })
            })
          })
          yield* leaveFromPage(page, fixtureUrl(origin, "other"))
          yield* route.remove
          yield* back(page)
          const frame = yield* page.frame(page.locator("iframe")).resolve
          assert.deepStrictEqual(
            yield* frame.evaluateInMainWorld(() => [(window as any).socket.readyState, ...(window as any).log]),
            [3, "error", "close 1006"]
          )
          // Still waiting for its handler as the route went, so closed as a removed route's socket is
          assert.strictEqual(
            yield* frame.evaluateInMainWorld(() => (window as any).early as Promise<string>),
            "closed 1000"
          )
          assert.strictEqual(yield* frame.evaluateInMainWorld(ask, "/ws"), "got ping")
        }).pipe(Effect.scoped))

      it.effect("a restored page, its iframes, and their workers have the HTTP and WebSocket routes registered when it comes back", () =>
        Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          const page = yield* newPage
          const dropped = yield* page.route("**/removed", fulfilling("removed"))
          // One before the documents load, for the context, and one into documents already loaded, for the page
          yield* page.context.routeWebSocket("**/ws-kept", answering("kept"), consent)
          const inEach = yield* framed(page, origin, crossSite)
          yield* inEach(startWorker)
          const removed = yield* page.routeWebSocket("**/ws-removed", answering("removed"), consent)
          yield* leaveFromPage(page, fixtureUrl(origin, "other"))
          yield* removed.remove
          yield* dropped.remove
          yield* page.route("**/added", fulfilling("added"))
          const added = yield* page.routeWebSocket("**/ws-added", answering("added"), consent)
          yield* back(page)
          for (const [path, expected] of [["/added", "added, added"], ["/removed", "server, server"]]) {
            assert.deepStrictEqual(yield* inEach(askHttp, path!), [expected, expected, expected], path)
          }
          for (
            const [path, expected] of [
              ["/ws-kept", "got kept"],
              ["/ws-removed", "got ping"],
              ["/ws-added", "got added"]
            ]
          ) {
            const got = yield* inEach(ask, path!)
            assert.deepStrictEqual(got, [expected, expected, expected], path)
          }
          // Again, restored by the page's own `history.back()`
          yield* leaveFromPage(page, fixtureUrl(origin, "other"))
          yield* added.remove
          yield* page.routeWebSocket("**/ws-later", answering("later"), consent)
          yield* page.route("**/later", fulfilling("later"))
          yield* backFromPage(page)
          for (const [path, expected] of [["/ws-added", "got ping"], ["/ws-later", "got later"]]) {
            const got = yield* inEach(ask, path!)
            assert.deepStrictEqual(got, [expected, expected, expected], path)
          }
          // Chromium's HTTP routes catch up only some time after the restore
          if (name === "Firefox") {
            const expected = "later, later"
            assert.deepStrictEqual(yield* inEach(askHttp, "/later"), [expected, expected, expected])
          }
        }).pipe(Effect.scoped))

      for (const when of ["kept", "added"] as const) {
        it.effect(`an observation ${when} across a restore reports the sockets of the page and its iframes`, () =>
          Effect.gen(function*() {
            const { crossSite, origin } = yield* site
            const page = yield* newPage
            const observe = page.observeWebSockets(consent)
            const inEach = yield* framed(page, origin, crossSite)
            if (when === "kept") yield* observe
            yield* leaveFromPage(page, fixtureUrl(origin, "other"))
            if (when === "added") yield* observe
            yield* (when === "added" ? backFromPage(page) : back(page))
            const reports = yield* Effect.forEach(["top", "same", "cross"], (each) => reportOf(page, `/ws-${each}`))
            // Each document asks at a path of its own: an iframe's text, and `top` for the page, which has none
            yield* inEach(() =>
              new Promise<string>((resolve) => {
                const socket = new WebSocket(`ws://${location.host}/ws-${document.body.textContent || "top"}`)
                socket.onopen = () => (resolve("opened"), socket.close())
              })
            )
            yield* Effect.all(reports)
          }).pipe(Effect.scoped))
      }

      it.effect("a restored page and its iframes lose an observation removed while the page was cached", () =>
        Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          const page = yield* newPage
          const registration = yield* page.observeWebSockets(consent)
          const inEach = yield* framed(page, origin, crossSite)
          yield* leaveFromPage(page, fixtureUrl(origin, "other"))
          yield* registration.remove
          yield* back(page)
          assert.deepStrictEqual(
            yield* inEach(() => String(String(WebSocket).includes("[native code]"))),
            ["true", "true", "true"]
          )
        }).pipe(Effect.scoped))

      it.effect("a routed socket left open fails on restore, whether its route was kept or removed while cached", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* newPage
          yield* page.routeWebSocket("**/ws-kept", answering("kept"), consent)
          const removed = yield* page.routeWebSocket("**/ws-removed", answering("removed"), consent)
          yield* page.goto(fixtureUrl(origin, "one"), { waitUntil: "load" })
          yield* page.evaluateInMainWorld(() =>
            Promise.all(["/ws-kept", "/ws-removed"].map((path) =>
              new Promise<void>((resolve) => {
                const global = window as any
                const log: Array<string> = []
                const socket = new WebSocket(`ws://${location.host}${path}`)
                global[path] = { socket, log }
                socket.onopen = () => resolve()
                socket.onerror = () => log.push("error")
                socket.onclose = (event) => log.push(`close ${event.code}`)
              })
            ))
          )
          yield* leaveFromPage(page, fixtureUrl(origin, "other"))
          yield* removed.remove
          yield* back(page)
          for (const path of ["/ws-kept", "/ws-removed"]) {
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld((path) => {
                const { socket, log } = (window as any)[path]
                return [socket.readyState, ...log]
              }, path),
              [3, "error", "close 1006"],
              path
            )
          }
        }).pipe(Effect.scoped))

      it.effect("routes a socket a restored page opens as it shows", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* newPage
          yield* page.routeWebSocket("**/ws", answering("routed"), consent)
          yield* page.goto(fixtureUrl(origin, "one"), { waitUntil: "load" })
          // Chromium also delivers an unrouted socket opened here to a kept observation.
          const observe = name === "Chromium"
          if (observe) yield* page.observeWebSockets(consent)
          yield* page.evaluateInMainWorld((observe) => {
            addEventListener("pageshow", () => {
              if (observe) {
                const watched = new WebSocket(`ws://${location.host}/ws-early`)
                ;(window as any).watched = new Promise<WebSocket>((resolve) => {
                  watched.onopen = () => resolve(watched)
                  watched.onmessage = () => watched.close()
                })
              }
              ;(window as any).early = new Promise<string>((resolve) => {
                const socket = new WebSocket(`ws://${location.host}/ws`)
                socket.onopen = () => socket.send("ping")
                socket.onmessage = (event) => resolve(`got ${event.data}`)
                setTimeout(resolve, 2000, "no answer")
              })
            })
          }, observe)
          yield* leaveFromPage(page, fixtureUrl(origin, "other"))
          const observed = observe ? yield* reportOf(page, "/ws-early") : undefined
          yield* back(page)
          if (observed !== undefined) {
            const frames = yield* (yield* observed).frames
            yield* page.evaluateInMainWorld(async () => {
              const socket: WebSocket = await (window as any).watched
              socket.send("ping")
            })
            assert.deepStrictEqual((yield* Stream.runCollect(frames)).map((frame) => frame.direction), [
              "sent",
              "received"
            ])
          }
          assert.strictEqual(
            yield* page.evaluateInMainWorld(() => (window as any).early as Promise<string>),
            "got routed"
          )
        }).pipe(Effect.scoped))

      // Only Chromium runs an init script in workers
      if (name === "Chromium") {
        it.effect("a restored worker and its child stay native when neither started with a route", () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* newPage
            yield* page.routeWebSocket("**/ws", answering("page"), consent)
            yield* page.goto(fixtureUrl(origin, "one"), { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() =>
              new Promise<void>((resolve) => {
                const child = URL.createObjectURL(new Blob(["postMessage('ready')"]))
                const code = `self.child = new Worker(${
                  JSON.stringify(child)
                }); child.onmessage = () => postMessage("ready")`
                const parent = new Worker(URL.createObjectURL(new Blob([code])))
                ;(window as any).parentWorker = parent
                parent.onmessage = () => resolve()
              })
            )
            yield* leaveFromPage(page, fixtureUrl(origin, "other"))
            yield* page.context.routeWebSocket("**/ws", answering("late"), { ...consent, workers: true })
            yield* back(page)
            const workers = yield* page.workers
            assert.strictEqual(workers.length, 2)
            for (const worker of workers) {
              assert.deepStrictEqual(
                yield* worker.evaluate(() => [
                  String(WebSocket).includes("[native code]"),
                  Object.getOwnPropertyNames(globalThis).filter((name) => name.startsWith("__strider_ws_")).length
                ]),
                [true, 0]
              )
            }
          }).pipe(Effect.scoped))

        it.effect("a restored dedicated worker loses its old sockets and a route removed while cached", () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* newPage
            yield* page.routeWebSocket("**/ws-kept", answering("kept"), { ...consent, workers: true })
            const registration = yield* page.routeWebSocket("**/ws", answering("routed"), {
              ...consent,
              workers: true
            })
            yield* page.observeWebSockets({ ...consent, workers: true })
            yield* page.goto(fixtureUrl(origin, "one"), { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              const code = `let kept
              const events = []
              onmessage = ({ data }) => {
                if (data === "clear") {
                  console.clear()
                  return postMessage("cleared")
                }
                if (data === "status") {
                  const channels = Object.getOwnPropertyNames(self).filter(name => name.startsWith("__strider_ws_"))
                  return postMessage([channels.length, kept.readyState, ...events])
                }
                const socket = new WebSocket("ws://${location.host}" + data)
                if (data === "/ws-kept") {
                  kept = socket
                  socket.onerror = () => events.push("error")
                  socket.onclose = event => events.push("close " + event.code)
                }
                socket.onopen = () => socket.send("ping")
                socket.onmessage = (event) => postMessage("got " + event.data)
              }`
              ;(window as any).worker = new Worker(URL.createObjectURL(new Blob([code])))
            })
            const askWorker = (path: string) =>
              page.evaluateInMainWorld((path) =>
                new Promise<string | Array<string | number>>((resolve) => {
                  const { worker } = window as any
                  worker.onmessage = (event: MessageEvent) => resolve(event.data)
                  worker.postMessage(path)
                  setTimeout(resolve, 2000, "no answer")
                }), path)
            assert.strictEqual(yield* askWorker("/ws-kept"), "got kept")
            assert.strictEqual(yield* askWorker("/ws"), "got routed")
            assert.deepStrictEqual(yield* askWorker("status"), [0, 1])
            assert.strictEqual(yield* askWorker("clear"), "cleared")
            yield* leaveFromPage(page, fixtureUrl(origin, "other"))
            yield* registration.remove
            yield* back(page)
            const observed = yield* reportOf(page, "/ws-seen")
            assert.strictEqual(yield* askWorker("/ws-seen"), "got ping")
            yield* observed
            assert.strictEqual(yield* askWorker("/ws"), "got ping")
            assert.deepStrictEqual(yield* askWorker("status"), [0, 3, "error", "close 1006"])
          }).pipe(Effect.scoped))
      }
    })
  })
