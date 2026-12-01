/**
 * A route declared on a live Chromium page is in force when its declaration returns, for the requests the page
 * starts on its own: a timer in the page keeps fetching while routes come and go, and every request it started after
 * a declaration returned must reach that route.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Route } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import * as Effect from "effect/Effect"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import { assertPinned, chromium } from "../browsers.ts"
import { site } from "./harness.ts"

const backend = Chromium.layer({ executablePath: chromium.executable }).pipe(Layer.provide(NodeServices.layer))

const now = () => performance.timeOrigin + performance.now()

describe("Chromium route activation", () => {
  layer(backend, { excludeTestServices: true, timeout: 60_000 })((it) => {
    it.effect(
      "routes every request a page's timer starts after the route is declared, 30 samples",
      () =>
        Effect.scoped(Effect.gen(function*() {
          assertPinned("Chromium", (yield* Browser.Browser).info.version, chromium.version)
          const { origin } = yield* site
          const page = yield* Browser.newPage()
          yield* page.goto(`${origin}/hello`, { waitUntil: "load" })
          yield* page.evaluateInMainWorld(() => {
            const results: Array<{ at: number; text: string }> = []
            const started: Array<number> = []
            ;(globalThis as any).__results = results
            ;(globalThis as any).__started = started // Pauses the timer, and says whether every request started before a time has its result
            ;(globalThis as any).__settled = (before: number) => {
              ;(globalThis as any).__paused = true
              return started.every((at) => at >= before || results.some((result) => result.at === at))
            }
            let n = 0
            setInterval(() => {
              if ((globalThis as any).__paused) return
              // Keeps the main thread busy, so the browser's messages to the page wait in its queue beside the timer
              const until = performance.now() + 3
              while (performance.now() < until) { /* busy */ }
              const at = performance.timeOrigin + performance.now()
              started.push(at)
              fetch(`/json?n=${n++}`, { cache: "no-store" }).then((r) => r.text()).then(
                (text) => results.push({ at, text }),
                (error) => results.push({ at, text: `failed: ${error}` })
              )
            }, 2)
          })
          // The page's time origin and Node's are each converted to wall time once, so they differ by a few
          // milliseconds: the offset is measured over the fastest of a few round trips, and its error is bounded by half
          let offset = 0
          let slack = Infinity
          for (let n = 0; n < 10; n++) {
            const before = now()
            const stamp = yield* page.evaluateInMainWorld(() => performance.timeOrigin + performance.now())
            const after = now()
            if ((after - before) / 2 < slack) {
              slack = (after - before) / 2
              offset = stamp - (before + after) / 2
            }
          }
          for (let sample = 0; sample < 30; sample++) {
            yield* page.evaluateInMainWorld(() => {
              ;(globalThis as any).__paused = false
            })
            // The timer runs again before the route is declared
            yield* Effect.sleep("10 millis")
            const [declared, removing] = yield* Effect.scoped(Effect.gen(function*() {
              yield* page.route(`${origin}/json*`, () => Route.fulfill(HttpServerResponse.text("routed")))
              const declared = now()
              // Long enough for the timer to start several requests under the route
              yield* Effect.sleep("30 millis")
              const removing = now()
              // A request the route paused but hasn't decided goes on when the route is removed, so the route stays
              // until every request started under it has its result
              let settled = false
              for (let n = 0; n < 200 && !settled; n++) {
                settled = yield* page.evaluateInMainWorld(
                  (before) => (globalThis as any).__settled(before) as boolean,
                  removing + offset
                )
                if (!settled) yield* Effect.sleep("5 millis")
              }
              assert.isTrue(settled, `sample ${sample}: requests started under the route never finished`)
              return [declared, removing] as const
            }))
            yield* Effect.sleep("30 millis")
            const results = yield* page.evaluateInMainWorld(() => {
              ;(globalThis as any).__started.length = 0
              return (globalThis as any).__results.splice(0)
            })
            const missed = (results as Array<{ at: number; text: string }>).filter((result) =>
              result.at - offset > declared + slack && result.at - offset < removing - slack && result.text !== "routed"
            )
            assert.deepStrictEqual(missed, [], `sample ${sample}: requests started after the route was declared`)
            assert.isTrue(
              (results as Array<{ at: number; text: string }>).some((result) =>
                result.at - offset > declared + slack && result.at - offset < removing - slack
              ),
              `sample ${sample}: no request started under the route`
            )
          }
        })),
      60_000
    )
  })
})
