/** A `goto` sent just as the page starts a navigation of its own, which Firefox answers with an error. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Page } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import { assertPinned, firefox } from "../browsers.ts"

const backend = Firefox.layer({ executablePath: firefox.executable }).pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))
)

/** A server whose `/slow-page` answers after half a second. */
const server = Effect.acquireRelease(
  Effect.callback<{ readonly origin: string; readonly close: () => void }>((resume) => {
    const server = http.createServer((request, response) => {
      const answer = (title: string) => {
        response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
        response.end(`<title>${title}</title>`)
      }
      if (request.url === "/slow-page") return void setTimeout(() => answer("Slow"), 500)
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

describe("Firefox navigation overtaken by the page's own", () => {
  layer(backend, { excludeTestServices: true, timeout: 60_000 })((it) => {
    // Firefox starts the goto, fails it as the page's load starts, then starts the goto again and loads it
    it.effect("loads a goto that Firefox fails and then restarts", () =>
      Effect.scoped(Effect.gen(function*() {
        assertPinned("Firefox", (yield* Browser.Browser).info.version, firefox.version)
        const { origin } = yield* server
        const page = yield* Browser.newPage()
        yield* page.goto(`${origin}/`)
        // Not awaited, so the goto is sent while the page's timer is still to run
        const navigating = yield* page.evaluateInMainWorld(() => {
          setTimeout(() => location.href = "/slow-page", 0)
        }).pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
        yield* page.goto(`${origin}/arrived`)
        yield* Fiber.join(navigating)
        assert.strictEqual(yield* page.evaluate(() => document.title), "Arrived")
      })))

    // Firefox starts the goto, fails it, and goes on with the navigation the page started as it was unloading
    it.effect("supersedes a goto that Firefox drops for the page's own navigation", () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* server
        const page = yield* Browser.newPage()
        yield* page.goto(`${origin}/`)
        yield* page.evaluateInMainWorld(() => {
          addEventListener("beforeunload", () => {
            setTimeout(() => location.href = "/slow-page", 0)
          }, { once: true })
        })
        const error = yield* page.goto(`${origin}/arrived`).pipe(Effect.flip)
        assert(Page.isPageError(error) && error.reason._tag === "NavigationSuperseded", String(error))
      })))
  })
})
