/**
 * A route declared on a live Chromium page is in force when its declaration returns, for the requests the page
 * starts on its own: a timer in the page keeps fetching while routes come and go, and every request it started after
 * a declaration returned must reach that route.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Dialog, type Page, Route } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import { assertPinned, chromium } from "../browsers.ts"
import { site } from "./harness.ts"

const backend = Chromium.layer({ executablePath: chromium.executable }).pipe(Layer.provide(NodeServices.layer))

const now = () => performance.timeOrigin + performance.now()

// The page's time origin and Node's are each converted to wall time once, so they differ by a few milliseconds: the
// offset is measured over the fastest of a few round trips, and its error is bounded by half
const clockOffset = Effect.fnUntraced(function*(page: Page.Page) {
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
  return { offset, slack }
})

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
          const { offset, slack } = yield* clockOffset(page)
          yield* page.evaluateInMainWorld(() => {
            const results: Array<{ at: number; text: string }> = []
            const started: Array<number> = []
            ;(globalThis as any).__paused = true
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
          for (let sample = 0; sample < 30; sample++) {
            yield* page.evaluateInMainWorld(() => {
              ;(globalThis as any).__paused = false
            })
            // The timer runs again before the route is declared
            yield* Effect.sleep("10 millis")
            const [declared, removing] = yield* Effect.scoped(Effect.gen(function*() {
              yield* page.route(`${origin}/json*`, () => Route.fulfill(HttpServerResponse.text("routed")))
              const declared = now()
              // Long enough for the timer to start several requests inside (declared + slack, removing - slack)
              yield* Effect.sleep(Duration.millis(Math.ceil(30 + 2 * slack)))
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
              return (globalThis as any).__results.splice(0) as Array<{ at: number; text: string }>
            })
            const inWindow = results.filter((result) =>
              result.at - offset > declared + slack && result.at - offset < removing - slack
            )
            const missed = inWindow.filter((result) => result.text !== "routed")
            assert.deepStrictEqual(missed, [], `sample ${sample}: requests started after the route was declared`)
            assert.isAbove(
              inWindow.length,
              0,
              `sample ${sample}: no request started under the route (window=${
                (removing - declared - 2 * slack).toFixed(1)
              }ms, slack=${slack.toFixed(1)}ms, results=${results.length})`
            )
          }
        })),
      60_000
    )

    it.effect(
      "returns while a navigation is held, and routes every request the old document starts after it",
      () =>
        Effect.scoped(Effect.gen(function*() {
          const site_ = yield* site
          const { origin } = site_
          const page = yield* Browser.newPage()
          yield* page.goto(`${origin}/hello`, { waitUntil: "load" })
          const { offset, slack } = yield* clockOffset(page)
          // The old document keeps fetching, each request stamped with the time it started, until the new one commits
          yield* page.evaluateInMainWorld(() => {
            setInterval(() => {
              // Keeps the main thread busy, so the browser's messages to the page wait in its queue beside the timer
              const until = performance.now() + 20
              while (performance.now() < until) { /* busy */ }
              void fetch(`/json?a&t=${performance.timeOrigin + performance.now()}`, { cache: "no-store" }).catch(
                () => {}
              )
            }, 2)
          })
          const release = yield* site_.hold("/hello?held")
          const navigating = yield* page.goto(`${origin}/hello?held`, { waitUntil: "commit" }).pipe(Effect.forkChild)
          yield* site_.requested("/hello?held")
          yield* Effect.sleep("30 millis")
          let routed = 0
          // Chromium answers no command on the page until the held navigation commits: the route returns before it
          yield* page.route(`${origin}/json*`, () =>
            Effect.sync(() => routed++).pipe(Effect.andThen(Route.fulfill(HttpServerResponse.text("routed")))))
          const declared = now()
          yield* Effect.sleep(Duration.millis(Math.ceil(300 + 2 * slack)))
          const releasing = now()
          yield* release
          yield* Fiber.join(navigating)
          const escaped = site_.served.filter((request) => {
            if (!request.path.startsWith("/json?a&")) {
              return false
            }
            const started = Number(new URLSearchParams(request.path.slice("/json?".length)).get("t")) - offset
            return started > declared + slack && started < releasing - slack
          })
          assert.deepStrictEqual(
            escaped.map((request) =>
              request.path
            ),
            [],
            "requests started after the route returned"
          )
          assert.isAbove(routed, 0, "no request reached the route while the navigation was held")
        })),
      60_000
    )

    // The browser may take in a committed document after it answers the route's `Fetch.enable`: that document keeps
    // the loaders its commit carried, so the route enables again. Hosted runners hit that window in a few samples of a
    // hundred; a fast machine seldom does
    it.effect(
      "routes the first request a document starts after a route declared as it commits, 100 samples",
      () =>
        Effect.scoped(Effect.gen(function*() {
          const site_ = yield* site
          const { origin } = site_
          const page = yield* Browser.newPage()
          const escaped: Array<number> = []
          for (let sample = 0; sample < 100; sample++) {
            yield* Effect.scoped(Effect.gen(function*() {
              yield* page.goto(`${origin}/hello?s=${sample}`, { waitUntil: "commit" })
              yield* page.route(`${origin}/json*`, () => Route.fulfill(HttpServerResponse.text("routed")))
              const text = yield* page.evaluateInMainWorld(
                (n) => fetch(`/json?s=${n}`, { cache: "no-store" }).then((response) => response.text()),
                sample
              )
              if (text !== "routed") escaped.push(sample)
            }))
            yield* page.goto("about:blank")
          }
          assert.deepStrictEqual(escaped, [], "samples whose request escaped the route")
        })),
      60_000
    )

    // Pins Chromium's ordering: the page's script resumes as a dialog returns before the interceptor reaches the page,
    // so a route added while a dialog is open, on a page with no route yet, misses the request that script starts
    it.effect(
      "returns while a dialog is open, and misses the request the page starts as the dialog returns",
      () =>
        Effect.scoped(Effect.gen(function*() {
          const site_ = yield* site
          const { origin } = site_
          const page = yield* Browser.newPage()
          yield* page.goto(`${origin}/hello`, { waitUntil: "load" })
          const opened = yield* Deferred.make<void>()
          const answer = yield* Deferred.make<void>()
          yield* Dialog.handle(page, (dialog) =>
            Deferred.succeed(opened, undefined).pipe(
              Effect.andThen(Deferred.await(answer)),
              Effect.andThen(Dialog.acceptAll(dialog))
            ))
          yield* page.evaluateInMainWorld(() => {
            setTimeout(() => {
              alert("held")
              void fetch("/json?dialog", { cache: "no-store" }).catch(() => {})
            }, 0)
          })
          yield* Deferred.await(opened)
          let routed = 0
          yield* page.route(
            `${origin}/json*`,
            () => Effect.sync(() => routed++).pipe(Effect.andThen(Route.fulfill(HttpServerResponse.text("routed"))))
          )
          yield* Deferred.succeed(answer, undefined)
          yield* site_.requested("/json?dialog")
          assert.strictEqual(routed, 0)
        })),
      60_000
    )
  })
})
