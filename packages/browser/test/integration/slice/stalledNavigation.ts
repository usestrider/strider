/**
 * Input and navigation while a navigation is stalled: a server that never answers, or that drops the connection a
 * second after the request. A click returns once its input is sent, whatever its navigation does, and a `goto` whose
 * connection is reset fails as a navigation failure once it is, not at its deadline.
 */
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Deadline } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import type * as Layer from "effect/Layer"
import * as http from "node:http"
import type * as net from "node:net"

const timeout = 60_000

/**
 * A server whose `/fixture?html=…` answers, and whose every other path is held until the test resets it: its socket is
 * destroyed then, and so is that of every later request for it, such as a browser's retry on a new connection.
 */
const stallingServer = Effect.acquireRelease(
  Effect.promise(() =>
    new Promise<{ server: http.Server; held: Map<string, http.IncomingMessage>; reset: Map<string, number> }>(
      (resolve, reject) => {
        const held = new Map<string, http.IncomingMessage>()
        // The paths reset, with how many requests for each arrived after
        const reset = new Map<string, number>()
        const server = http.createServer((request, response) => {
          const url = new URL(request.url ?? "/", "http://localhost")
          if (url.pathname === "/fixture") {
            response.setHeader("Content-Type", "text/html")
            response.end(url.searchParams.get("html") ?? "")
            return
          }
          const retries = reset.get(url.pathname)
          if (retries !== undefined) {
            reset.set(url.pathname, retries + 1)
            request.socket.destroy()
            return
          }
          held.set(url.pathname, request)
        })
        server.once("error", reject)
        server.listen(0, "127.0.0.1", () => {
          server.removeListener("error", reject)
          resolve({ server, held, reset })
        })
      }
    )
  ),
  ({ server }) =>
    Effect.promise(() =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    )
).pipe(Effect.map(({ held, reset, server }) => {
  const origin = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`
  return {
    origin,
    fixture: (html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`,
    /** Resolves once the browser has requested the path. */
    requested: (path: string) =>
      Effect.promise(async () => {
        while (!held.has(path)) await new Promise((resolve) => setTimeout(resolve, 10))
      }),
    destroy: (path: string) =>
      Effect.sync(() => {
        reset.set(path, 0)
        held.get(path)?.socket.destroy()
      }),
    /** How many requests for the path arrived after it was reset. */
    retries: (path: string) => reset.get(path) ?? 0
  }
}))

/** How long an effect took, in milliseconds, with its exit. */
const timed = Effect.fnUntraced(function*<A, E, R>(effect: Effect.Effect<A, E, R>) {
  const started = performance.now()
  const exit = yield* Effect.exit(effect)
  return { exit, elapsed: Math.round(performance.now() - started) }
})

export const stalledNavigation = <E>(name: string, backend: Layer.Layer<Browser.Browser, E>) =>
  describe(`${name} stalled navigation`, () => {
    layer(backend, { excludeTestServices: true, timeout })((it) => {
      it.effect(
        "returns from a click on a link whose server never answers once its input is sent",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const page = yield* Browser.newPage()
            yield* page.goto(served.fixture(`<a href="/never">never</a>`), { waitUntil: "load" })
            const { elapsed, exit } = yield* timed(page.getByRole("link").click().pipe(Deadline.within("1 second")))
            assert.isTrue(exit._tag === "Success", `click: ${String(exit)} after ${elapsed} ms`)
            yield* served.requested("/never")
          })),
        timeout
      )

      it.effect(
        "does not acknowledge a covered click when pointer movement starts an unrelated navigation",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const page = yield* Browser.newPage()
            yield* page.goto(
              served.fixture(`
              <button id="target" onclick="window.clicked = true"
                onmousemove="document.getElementById('cover').style.display = 'block'; location.href = '/unrelated'">
                Target
              </button>
              <div id="cover" style="display:none;position:fixed;inset:0;z-index:1">Cover</div>
            `),
              { waitUntil: "load" }
            )
            const { elapsed, exit } = yield* timed(page.locator("#target").click().pipe(Deadline.within("1 second")))
            assert.isTrue(exit._tag === "Failure", `covered click: ${String(exit)} after ${elapsed} ms`)
          })),
        timeout
      )

      it.effect(
        "returns from a link in a cross-site iframe without exposing the guard binding to the page",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const page = yield* Browser.newPage()
            const inner = served.fixture(
              `<a href="/frame-never">never</a><script>document.querySelector("a").dataset.binding = typeof globalThis.__striderGuardVerdict</script>`
            ).replace("127.0.0.1", "localhost")
            yield* page.goto(served.fixture(`<iframe src="${inner}"></iframe>`), { waitUntil: "load" })
            const frame = page.frame(page.locator("iframe"))
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => typeof (globalThis as any).__striderGuardVerdict),
              "undefined"
            )
            assert.strictEqual(
              yield* frame.getByRole("link").readAttribute("data-binding").pipe(
                Effect.map((value) => value._tag === "Some" ? value.value : "missing")
              ),
              "undefined"
            )
            const { elapsed, exit } = yield* timed(frame.getByRole("link").click().pipe(Deadline.within("1 second")))
            assert.isTrue(exit._tag === "Success", `iframe click: ${String(exit)} after ${elapsed} ms`)
            yield* served.requested("/frame-never")
          })),
        timeout
      )

      it.effect(
        "does not acknowledge a click when document.open removes its guard before the press",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const page = yield* Browser.newPage()
            yield* page.goto(
              served.fixture(`
              <button id="target" onmousemove="document.open(); document.write('<div style=position:fixed;inset:0>replacement</div>'); document.close()">Target</button>
            `),
              { waitUntil: "load" }
            )
            const { elapsed, exit } = yield* timed(page.locator("#target").click().pipe(Deadline.within("1 second")))
            assert.isTrue(exit._tag === "Failure", `click without a guard verdict: ${String(exit)} after ${elapsed} ms`)
          })),
        timeout
      )

      it.effect(
        "fails a goto at once as a navigation failure when its server resets the connection",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const page = yield* Browser.newPage()
            yield* page.goto(served.fixture("<p>start</p>"), { waitUntil: "load" })
            const going = yield* Effect.forkChild(
              timed(
                page.goto(`${served.origin}/stall`, { waitUntil: "load" }).pipe(
                  Deadline.within("5 seconds"),
                  Effect.flip
                )
              ),
              { startImmediately: true }
            )
            yield* served.requested("/stall")
            yield* Effect.sleep("1 second")
            const destroyed = performance.now()
            yield* served.destroy("/stall")
            const { elapsed, exit } = yield* Fiber.join(going)
            const afterReset = Math.round(performance.now() - destroyed)
            assert(exit._tag === "Success", `goto succeeded after ${elapsed} ms`)
            const failed = exit.value
            assert(
              failed._tag === "PageError",
              `goto after ${elapsed} ms, ${afterReset} ms after the reset, ${
                served.retries("/stall")
              } retries: ${failed}`
            )
            assert.strictEqual(failed.reason._tag, "NavigationFailed", String(failed))
            assert.isBelow(afterReset, 1000, `goto ended ${afterReset} ms after the reset`)
          })),
        timeout
      )

      it.effect(
        "returns from a click issued while a goto is stalled once its input is sent",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const page = yield* Browser.newPage()
            yield* page.goto(served.fixture("<p>start</p>"), { waitUntil: "load" })
            yield* Effect.forkChild(
              page.goto(`${served.origin}/stall`, { waitUntil: "load" }).pipe(Effect.ignore),
              { startImmediately: true }
            )
            yield* served.requested("/stall")
            const clicking = yield* Effect.forkChild(
              timed(page.locator("body").click().pipe(Deadline.within("1 second"))),
              { startImmediately: true }
            )
            // The connection resets after a second, as the click may still be in flight
            yield* Effect.sleep("1 second")
            yield* served.destroy("/stall")
            const { elapsed, exit } = yield* Fiber.join(clicking)
            assert.isTrue(exit._tag === "Success", `click: ${String(exit)} after ${elapsed} ms`)
          })),
        timeout
      )
    })
  })
