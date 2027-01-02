/**
 * A `goto` the page's own navigation or `window.stop()` overtakes, which Firefox answers with an error, and a `goto`
 * or `reload` that interrupts a load as its response arrives, or follows one of the same URL.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Deadline, Page } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import { assertPinned, firefox } from "../browsers.ts"

const backend = Firefox.layer({ executablePath: firefox.executable }).pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))
)

/**
 * A server whose `/slow-page` answers after half a second. `/held` is answered only once the page fetches `/busy`, and
 * `/asked` says whether `/held` has been requested. `/soon` answers after 40 ms, and `asked` counts its requests,
 * and those of `/numbered`, whose answers say which they were, at once or after 40 ms with `?slow`.
 */
const server = Effect.acquireRelease(
  Effect.callback<{ readonly origin: string; readonly asked: () => number; readonly close: () => void }>((resume) => {
    let asked = 0
    let held: (() => void) | undefined
    const server = http.createServer((request, response) => {
      const answer = (title: string) => {
        response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
        response.end(`<title>${title}</title>`)
      }
      if (request.url === "/soon") {
        asked++
        return void setTimeout(() => answer("Soon"), 40)
      }
      if (request.url?.startsWith("/numbered")) {
        const number = String(++asked)
        const send = () => {
          response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store", "x-answer": number })
          response.end("<title>Numbered</title>")
        }
        return void (request.url.endsWith("?slow") ? setTimeout(send, 40) : send())
      }
      if (request.url === "/slow-page") return void setTimeout(() => answer("Slow"), 500)
      if (request.url === "/held") return void (held = () => answer("Held"))
      if (request.url === "/asked") return answer(held === undefined ? "no" : "yes")
      if (request.url === "/busy") {
        answer("Busy")
        return void held?.()
      }
      answer(request.url === "/arrived" ? "Arrived" : "Start")
    })
    server.listen(0, "127.0.0.1", () =>
      resume(Effect.succeed({
        origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        asked: () => asked,
        close: () => server.close()
      })))
  }),
  (site) => Effect.sync(site.close)
)

/**
 * Has the page act once the server has the request for `/held`, so it acts while that navigation is in flight: it
 * stops the load, or keeps itself busy as the response arrives and then navigates. It polls, since Firefox would
 * cancel a request left waiting as the navigation starts.
 */
const onceHeldIsRequested = (page: Page.Page, act: "stop" | "navigate while busy") =>
  page.evaluateInMainWorld((act: string) => {
    const run = () => {
      if (act === "stop") return window.stop()
      // Sent as the page turns busy, and answered along with `/held`
      void fetch("/busy")
      const until = Date.now() + 500
      while (Date.now() < until);
      location.href = "/slow-page"
    }
    const poll = (): void =>
      void fetch("/asked").then((response) => response.text()).then(
        (asked) => asked.includes("yes") ? run() : setTimeout(poll, 10),
        () => setTimeout(poll, 10)
      )
    poll()
  }, act)

describe("Firefox navigation overtaken by the page's own", () => {
  layer(backend, { excludeTestServices: true, timeout: 60_000 })((it) => {
    // Firefox starts the goto, fails it as the page's load starts, then usually starts the goto again and loads it, and
    // now and then drops it instead: either way the goto says which page it left
    it.effect("loads a goto that Firefox fails and then restarts, or reports the one it drops as superseded", () =>
      Effect.scoped(Effect.gen(function*() {
        assertPinned("Firefox", (yield* Browser.Browser).info.version, firefox.version)
        const { origin } = yield* server
        const page = yield* Browser.newPage()
        yield* page.goto(`${origin}/`, { waitUntil: "load" })
        // Not awaited, so the goto is sent while the page's timer is still to run
        const navigating = yield* page.evaluateInMainWorld(() => {
          setTimeout(() => location.href = "/slow-page", 0)
        }).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
        const exit = yield* Effect.exit(page.goto(`${origin}/arrived`, { waitUntil: "load" }))
        yield* Fiber.join(navigating)
        if (Exit.isSuccess(exit)) {
          assert(exit.value._tag === "Committed", exit.value._tag)
          assert.strictEqual(Option.getOrThrow(exit.value.response).url, `${origin}/arrived`)
          assert.strictEqual(yield* page.evaluate(() => document.title), "Arrived")
        } else {
          const error = Cause.squash(exit.cause)
          assert(Page.isPageError(error) && error.reason._tag === "NavigationSuperseded", String(error))
          yield* page.url.waitFor((url) => url === `${origin}/slow-page`)
        }
      })))

    // Firefox starts the goto, fails it, and goes on with the navigation the page started as it was unloading
    it.effect("supersedes a goto that Firefox drops for the page's own navigation", () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* server
        const page = yield* Browser.newPage()
        yield* page.goto(`${origin}/`, { waitUntil: "load" })
        yield* page.evaluateInMainWorld(() => {
          addEventListener("beforeunload", () => {
            setTimeout(() => location.href = "/slow-page", 0)
          }, { once: true })
        })
        const error = yield* page.goto(`${origin}/arrived`).pipe(Effect.flip)
        assert(Page.isPageError(error) && error.reason._tag === "NavigationSuperseded", String(error))
      })))

    // Firefox usually finds no page to take the response when the busy page navigates. If the page navigates
    // before the response arrives, Firefox aborts the request instead. Either way, the page supersedes the goto.
    it.effect("supersedes a goto whose response arrives as the busy page is about to navigate", () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* server
        const page = yield* Browser.newPage()
        yield* page.goto(`${origin}/`, { waitUntil: "load" })
        yield* onceHeldIsRequested(page, "navigate while busy")
        const error = yield* page.goto(`${origin}/held`).pipe(Effect.flip)
        assert(Page.isPageError(error) && error.reason._tag === "NavigationSuperseded", String(error))
        yield* page.url.waitFor((url) => url === `${origin}/slow-page`)
      })))

    // As the old response arrives, Firefox can commit that document after the command was sent, and drop the
    // command's load for it. Which happens depends on timing, so the command is sent at a spread of moments.
    it.effect("never leaves a goto or reload that interrupts a load waiting, or returns it the old page", () =>
      Effect.gen(function*() {
        const { asked, origin } = yield* server
        const page = yield* Browser.newPage()
        for (let attempt = 0; attempt < 16; attempt++) {
          const by = attempt % 2 === 0 ? "command" : "page"
          const reload = attempt % 4 >= 2
          yield* page.goto(`${origin}/`, { waitUntil: "load" })
          const before = asked()
          const load = by === "command"
            ? page.goto(`${origin}/soon`, { waitUntil: "load" })
            : page.evaluateInMainWorld(() => {
              setTimeout(() => location.href = "/soon", 0)
            })
          const loading = yield* Effect.forkChild(Effect.asVoid(load), { startImmediately: true })
          while (asked() === before) yield* Effect.sleep("1 millis")
          yield* Effect.sleep(`${34 + attempt % 8} millis`)
          if (by === "command") yield* Fiber.interrupt(loading)
          const command = reload ? page.reload() : page.goto(`${origin}/arrived`)
          const exit = yield* Effect.exit(command.pipe(Deadline.within("5 seconds")))
          if (Exit.isSuccess(exit)) {
            // A reload reloads the document the page has when it gets there, which the load's can already be
            assert.include(
              reload ? [`${origin}/`, `${origin}/soon`] : [`${origin}/arrived`],
              yield* page.url,
              `attempt ${attempt}`
            )
            if (!reload) {
              assert(exit.value._tag === "Committed", `attempt ${attempt}: ${exit.value._tag}`)
              assert.strictEqual(Option.getOrThrow(exit.value.response).url, `${origin}/arrived`, `attempt ${attempt}`)
            }
          } else {
            const error = Cause.squash(exit.cause)
            assert(
              Page.isPageError(error) && error.reason._tag === "NavigationSuperseded",
              `attempt ${attempt}: ${String(error)}`
            )
          }
          yield* Fiber.interrupt(loading)
        }
      }).pipe(Effect.scoped))

    // Firefox's events can be read up to 40 ms late, so the page's load can start, and commit, as if the reload were
    // under way
    it.effect("returns a reload's own document while the page is loading the same URL", () =>
      Effect.gen(function*() {
        const { asked, origin } = yield* server
        const page = yield* Browser.newPage()
        for (let attempt = 0; attempt < 8; attempt++) {
          yield* page.goto(`${origin}/numbered${attempt % 2 === 0 ? "" : "?slow"}`, { waitUntil: "load" })
          const before = asked()
          const loading = yield* page.evaluateInMainWorld(() => {
            setTimeout(() => location.href = String(location), 0)
          }).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
          while (asked() === before) yield* Effect.sleep("1 millis")
          yield* Effect.sleep(`${[0, 10, 20, 36][attempt >> 1]!} millis`)
          const result = yield* page.reload().pipe(Deadline.within("5 seconds"))
          assert(result._tag === "Committed", `attempt ${attempt}: ${result._tag}`)
          // The reload's request is the last one
          assert.strictEqual(
            Option.getOrThrow(result.response).headers["x-answer"],
            String(asked()),
            `attempt ${attempt}`
          )
          yield* Fiber.join(loading)
        }
      }).pipe(Effect.scoped))

    // Firefox answers the goto with an error, drops its request and sends nothing more for it
    it.effect("fails a goto the page stops before its response", () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* server
        const page = yield* Browser.newPage()
        yield* page.goto(`${origin}/`, { waitUntil: "load" })
        yield* onceHeldIsRequested(page, "stop")
        const error = yield* page.goto(`${origin}/held`).pipe(Effect.flip)
        assert(Page.isPageError(error) && error.reason._tag === "NavigationFailed", String(error))
        assert.include(String(error), "NS_BINDING_ABORTED")
      })))
  })
})
