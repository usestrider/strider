/** A `goto` the page's own navigation or `window.stop()` overtakes, which Firefox answers with an error. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, layer } from "@effect/vitest"
import { Browser, NetworkRequest, Page } from "@usestrider/browser"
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
 * `/asked` says whether `/held` has been requested.
 */
const server = Effect.acquireRelease(
  Effect.callback<{ readonly origin: string; readonly close: () => void }>((resume) => {
    let held: (() => void) | undefined
    const server = http.createServer((request, response) => {
      const answer = (title: string) => {
        response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
        response.end(`<title>${title}</title>`)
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

    // The page is busy from before the goto's response arrives until it navigates, so Firefox finds no page to take the
    // response
    it.effect("supersedes a goto whose response arrives as the busy page is about to navigate", () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* server
        const page = yield* Browser.newPage()
        yield* page.goto(`${origin}/`, { waitUntil: "load" })
        yield* onceHeldIsRequested(page, "navigate while busy")
        const sent = yield* NetworkRequest.next(page, { url: `${origin}/held` })
        const error = yield* page.goto(`${origin}/held`).pipe(Effect.flip)
        assert(Page.isPageError(error) && error.reason._tag === "NavigationSuperseded", String(error))
        yield* page.url.waitFor((url) => url === `${origin}/slow-page`)
        // A plain abort before the response also supersedes the goto, even if dropped responses are mishandled.
        const failure = Option.getOrThrow(yield* NetworkRequest.failure(page, yield* sent))
        assert.strictEqual(failure.errorText, "NS_ERROR_DOCUMENT_LOAD_LISTENER_NO_PARENT_CHANNEL")
      })))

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
