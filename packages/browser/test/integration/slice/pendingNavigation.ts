/**
 * A `goto` issued while the page's own navigation is still waiting for its response, through every backend's public
 * API. The rule: the goto replaces that navigation at once, so its request is sent without waiting for the pending
 * navigation's response, also when a trace records the context, which captures the page's DOM before each action.
 *
 * Also a `reload` issued while another waits for its response. Chromium acknowledges it without starting a second
 * navigation. The rule: once its caller stops waiting, it leaves nothing that a later reload's start can match.
 */
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Deadline, Trace } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import type * as Layer from "effect/Layer"
import * as http from "node:http"
import { supports } from "./capabilities.ts"

const timeout = 60_000

/** `/c` answers after two seconds, after any initial visits skipped; requests and answers are logged in order. */
const site = Effect.fnUntraced(function*(skipPending = 0) {
  const log: Array<string> = []
  let arrived: () => void = () => {}
  const pending = new Promise<void>((resolve) => arrived = resolve)
  const timers = new Set<NodeJS.Timeout>()
  const server = http.createServer((request, response) => {
    const path = request.url ?? "/"
    log.push(`started ${path}`)
    const answer = () => {
      log.push(`finished ${path}`)
      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
      response.end(`<link rel="icon" href="data:,"><title>${path}</title>`)
    }
    if (path === "/c" && skipPending-- <= 0) {
      arrived()
      const timer = setTimeout(() => {
        timers.delete(timer)
        answer()
      }, 2_000)
      timers.add(timer)
    } else answer()
  })
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      timers.forEach(clearTimeout)
      server.closeAllConnections()
      server.close()
    })
  )
  yield* Effect.promise(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)))
  const address = server.address()
  assert(address !== null && typeof address !== "string")
  return { log, origin: `http://127.0.0.1:${address.port}`, pending }
})

/** A page whose response can be held: `hold` holds the next ones and waits for the first, `release` answers them. */
const heldSite = Effect.gen(function*() {
  let holding = false
  let arrived: () => void = () => {}
  const held: Array<http.ServerResponse> = []
  const answer = (response: http.ServerResponse) => {
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
    response.end(`<link rel="icon" href="data:,"><title>held</title>`)
  }
  const server = http.createServer((_, response) => {
    if (!holding) return answer(response)
    held.push(response)
    arrived()
  })
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      server.closeAllConnections()
      server.close()
    })
  )
  yield* Effect.promise(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)))
  const address = server.address()
  assert(address !== null && typeof address !== "string")
  return {
    url: `http://127.0.0.1:${address.port}/`,
    hold: () => {
      holding = true
      return new Promise<void>((resolve) => arrived = resolve)
    },
    release: () => {
      holding = false
      held.splice(0).forEach(answer)
    }
  }
})

export const pendingNavigation = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} goto during a pending navigation`, () => {
    layer(backend, { excludeTestServices: true, timeout })((it) => {
      it.effect(
        "settles a reload after one sent during a pending reload went unanswered",
        () =>
          Effect.gen(function*() {
            const served = yield* heldSite
            const page = yield* (yield* Browser.newContext()).newPage
            yield* page.goto(served.url)
            const requested = served.hold()
            const pending = yield* page.reload().pipe(Effect.forkScoped)
            yield* Effect.promise(() => requested)
            // Browsers differ on this one: it can replace the pending reload, or never start
            yield* page.reload().pipe(Deadline.within("1 second"), Effect.exit)
            served.release()
            yield* Fiber.await(pending)
            const navigation = yield* page.reload().pipe(Deadline.within("5 seconds"))
            assert.strictEqual(navigation._tag, "Committed")
          }),
        timeout
      )

      it.effect(
        "requests the goto's URL while a cross-document history traversal is pending and a trace records",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("navigation.traverse"))) return
            const served = yield* site(1)
            const context = yield* Browser.newContext()
            yield* Trace.record(context, { domSnapshots: true, network: true })
            const page = yield* context.newPage
            yield* page.goto(`${served.origin}/c`, { waitUntil: "load" })
            // Chromium caches `cache-control: no-store` documents in BFCache unless a `no-store` JS subrequest
            // disqualifies them before navigating away.
            yield* page.evaluateInMainWorld(() => fetch("/no-store").then((response) => response.text()))
            yield* page.goto(`${served.origin}/a`, { waitUntil: "load" })
            served.log.length = 0
            yield* page.evaluateInMainWorld(() => {
              setTimeout(() => history.back())
            })
            yield* Effect.promise(() => served.pending)
            yield* page.goto(`${served.origin}/b`)
            assert.deepStrictEqual(served.log.filter((entry) => !entry.endsWith("/favicon.ico")).slice(0, 2), [
              "started /c",
              "started /b"
            ])
          }).pipe(Effect.scoped),
        timeout
      )
      it.effect(
        "requests the goto's URL without waiting for the pending navigation's response, while a trace records",
        () =>
          Effect.gen(function*() {
            const served = yield* site()
            const context = yield* Browser.newContext()
            yield* Trace.record(context, { domSnapshots: true, network: true })
            const page = yield* context.newPage
            yield* page.goto(`${served.origin}/a`, { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              setTimeout(() => location.pathname = "/c")
            })
            yield* Effect.promise(() => served.pending)
            yield* page.goto(`${served.origin}/b`)
            assert.deepStrictEqual(served.log.filter((entry) => !entry.endsWith("/favicon.ico")).slice(0, 4), [
              "started /a",
              "finished /a",
              "started /c",
              "started /b"
            ])
            assert.strictEqual(yield* page.url, `${served.origin}/b`)
          }).pipe(Effect.scoped),
        timeout
      )
    })
  })
