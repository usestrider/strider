/**
 * Input, evaluation, and navigation while a navigation is stalled: a server that never answers, answers late, returns
 * 204, or resets the connection. A click that starts a stalled navigation returns once its input is sent; an action,
 * read, or evaluation issued while a cross-document navigation is already pending in its frame waits for that
 * navigation to end and names it (redacted) if the deadline passes first.
 */
import { assert, describe, layer } from "@effect/vitest"
import {
  Browser,
  Deadline,
  Dialog,
  NetworkRequest,
  Operation,
  type Page,
  PageNavigation,
  Route,
  Target,
  type WebSocketRoute
} from "@usestrider/browser"
import { BrowserToolkit, CapturePolicy } from "@usestrider/browser/ai"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import type * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as http from "node:http"
import type * as net from "node:net"
import { LocatorImpl } from "../../../src/internal/locator.ts"
import { supports } from "./capabilities.ts"

const timeout = 60_000

interface HeldRequest {
  readonly request: http.IncomingMessage
  readonly response: http.ServerResponse
}

/**
 * A server whose `/fixture?html=…` answers immediately, and whose every other path is held until the test responds
 * to it or destroys its socket (after which retries on that path are also destroyed).
 */
const stallingServer = Effect.acquireRelease(
  Effect.promise(() =>
    new Promise<{
      server: http.Server
      held: Map<string, HeldRequest>
      waiters: Map<string, Deferred.Deferred<void>>
      reset: Map<string, number>
    }>(
      (resolve, reject) => {
        const held = new Map<string, HeldRequest>()
        const waiters = new Map<string, Deferred.Deferred<void>>()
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
          held.set(url.pathname, { request, response })
          const waiter = waiters.get(url.pathname)
          if (waiter !== undefined) {
            waiters.delete(url.pathname)
            Deferred.doneUnsafe(waiter, Effect.void)
          }
        })
        server.once("error", reject)
        server.listen(0, "127.0.0.1", () => {
          server.removeListener("error", reject)
          resolve({ server, held, waiters, reset })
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
).pipe(Effect.map(({ held, reset, server, waiters }) => {
  const origin = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`
  return {
    origin,
    fixture: (html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`,
    /** Resolves once the browser has requested the path. */
    requested: (path: string) =>
      Effect.suspend(() => {
        if (held.has(path)) return Effect.void
        let waiter = waiters.get(path)
        if (waiter === undefined) {
          waiter = Deferred.makeUnsafe<void>()
          waiters.set(path, waiter)
        }
        return Deferred.await(waiter)
      }),
    /** Answers a held request with `status` and optional HTML body. */
    respond: (path: string, status: number, html?: string) =>
      Effect.sync(() => {
        const entry = held.get(path)
        if (entry === undefined) return
        held.delete(path)
        if (status === 204) {
          entry.response.writeHead(204)
          entry.response.end()
        } else {
          entry.response.writeHead(status, { "Content-Type": "text/html" })
          entry.response.end(html ?? "")
        }
      }),
    destroy: (path: string) =>
      Effect.sync(() => {
        reset.set(path, 0)
        const entry = held.get(path)
        held.delete(path)
        entry?.request.socket.destroy()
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

/** A goto's timeout, within 1 second, and its hint. */
const timedOut = Effect.fnUntraced(function*(page: Page.Page, url: string) {
  const error = yield* page.goto(url, { waitUntil: "load" }).pipe(Deadline.within("1 second"), Effect.flip)
  assert(Deadline.isTimeout(error), String(error))
  assert(Option.isSome(error.hint), String(error))
  return error.hint.value
})

export const stalledNavigation = <E>(name: string, backend: Layer.Layer<Browser.Browser, E>) =>
  describe(`${name} stalled navigation`, () => {
    layer(backend, { excludeTestServices: true, timeout })((it) => {
      it.effect(
        "keeps a replacement route when the previous route's release outlives its caller",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const page = yield* Browser.newPage()
            yield* page.goto(served.fixture("<p>start</p>"), { waitUntil: "load" })
            const closing = yield* Scope.fork(yield* Effect.scope)
            yield* page.route("**/fixture*", () => Route.abort()).pipe(Scope.provide(closing))
            const busy = yield* page.evaluateInMainWorld(() => {
              const until = Date.now() + 3_500
              while (Date.now() < until) {
                // Hold the reply to the removal until after its caller's deadline.
              }
            }).pipe(Deadline.within("500 millis"), Effect.flip)
            assert(Deadline.isTimeout(busy), String(busy))
            yield* Scope.close(closing, Exit.void).pipe(
              Operation.named("release routes"),
              Deadline.within("500 millis")
            )
            let hits = 0
            yield* page.route("**/fixture*", () => {
              hits++
              return Route.continue
            })
            yield* page.goto(served.fixture("<p>next</p>"), { waitUntil: "load" })
            assert.strictEqual(hits, 1)
          })),
        timeout
      )

      it.effect(
        "restores a page's viewport before the next finalizer while a separate page shows a dialog",
        () =>
          Effect.scoped(Effect.gen(function*() {
            if (!(yield* supports("emulation.viewport"))) return
            const served = yield* stallingServer
            const context = yield* Browser.newContext()
            const closing = yield* Scope.fork(yield* Effect.scope)
            const page = yield* context.newPage.pipe(Scope.provide(closing))
            const other = yield* context.newPage
            yield* page.goto(served.fixture("<p>first</p>"), { waitUntil: "load" })
            yield* other.goto(served.fixture("<p>other</p>"), { waitUntil: "load" })
            const width = page.evaluateInMainWorld(() => innerWidth)
            const original = yield* width
            const observed = yield* Deferred.make<number>()
            yield* Scope.addFinalizer(closing, Deferred.complete(observed, width.pipe(Effect.orDie)))
            yield* page.emulate({ viewport: { width: 512, height: 420 } }).pipe(Scope.provide(closing))
            assert.strictEqual(yield* width, 512)
            const asked = yield* Deferred.make<void>()
            yield* Dialog.handle(other, () => Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never)))
            yield* other.evaluateInMainWorld(() => {
              setTimeout(() => alert("hi"), 0)
            })
            yield* Deferred.await(asked)
            yield* Scope.close(closing, Exit.void)
            assert.strictEqual(yield* Deferred.await(observed), original)
          })),
        timeout
      )

      it.effect(
        "returns when a canceled beforeinput writes the text and navigates to a server that never answers",
        (context) =>
          Effect.scoped(Effect.gen(function*() {
            if (name !== "Chromium") context.skip("Requires native insertion")
            const served = yield* stallingServer
            const page = yield* Browser.newPage()
            yield* page.goto(
              served.fixture(
                `<input onbeforeinput="event.preventDefault(); this.value = event.data;
                  if (this.value === '123456') location.href = '/never'">`
              )
            )
            const result = yield* page.locator("input").fill("123456").pipe(Effect.timeout("1 second"), Effect.result)
            yield* served.requested("/never")
            assert(result._tag === "Success", result._tag === "Failure" ? String(result.failure) : "")
          })),
        timeout
      )

      it.effect(
        "returns from clearing an empty field whose key locks the field and navigates to a server that never answers",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const page = yield* Browser.newPage()
            yield* page.goto(
              served.fixture(
                `<input onkeydown="this.readOnly = true; location.href = '/never'">`
              )
            )
            const result = yield* page.locator("input").clear().pipe(Effect.timeout("1 second"), Effect.result)
            yield* served.requested("/never")
            assert(result._tag === "Success", result._tag === "Failure" ? String(result.failure) : "")
          })),
        timeout
      )

      it.effect(
        "returns from a clear whose canceled key locks the field and navigates to a server that never answers",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const page = yield* Browser.newPage()
            yield* page.goto(
              served.fixture(
                `<input value="old" onkeydown="event.preventDefault(); this.readOnly = true; location.href = '/never'">`
              )
            )
            const result = yield* page.locator("input").clear().pipe(Effect.timeout("1 second"), Effect.result)
            yield* served.requested("/never")
            assert(result._tag === "Success", result._tag === "Failure" ? String(result.failure) : "")
          })),
        timeout
      )

      it.effect(
        "returns from inserting a line break while a navigation to a server that never answers is pending",
        (context) =>
          Effect.scoped(Effect.gen(function*() {
            if (name !== "Chromium") context.skip("Requires native insertion")
            const served = yield* stallingServer
            const page = yield* Browser.newPage()
            yield* page.goto(served.fixture(`<input autofocus value="old">`), { waitUntil: "load" })
            yield* page.locator("input").focus()
            yield* page.evaluateInMainWorld(() => {
              location.href = "/never"
            })
            yield* served.requested("/never")
            const result = yield* page.keyboard.insertText("\n").pipe(Effect.timeout("1 second"), Effect.result)
            assert(result._tag === "Success", result._tag === "Failure" ? String(result.failure) : "")
          })),
        timeout
      )

      for (const step of ["focusedElement", "contentFrame"]) {
        it.effect(
          `returns from inserting a line break when navigation starts during the focused frame lookup at ${step}`,
          (context) =>
            Effect.scoped(Effect.gen(function*() {
              if (name !== "Chromium") context.skip("Requires native insertion")
              const served = yield* stallingServer
              const page = yield* Browser.newPage()
              yield* page.goto(served.fixture(`<iframe srcdoc="<input>"></iframe>`), { waitUntil: "load" })
              const frame = page.locator("iframe")
              yield* page.frame(frame).locator("input").focus()
              assert(frame instanceof LocatorImpl)
              const { adapter } = frame.owner.runtime.model
              const { contentFrame, focusedElement } = adapter
              const lookup = yield* Deferred.make<void>()
              const navigating = yield* Deferred.make<void>()
              yield* Effect.gen(function*() {
                yield* Deferred.await(lookup)
                yield* page.evaluateInMainWorld(() => {
                  location.href = "/never"
                })
                yield* served.requested("/never")
                yield* Deferred.succeed(navigating, undefined)
              }).pipe(Effect.forkScoped)
              // Let the parent start navigating before the selected lookup goes to Chromium. Both calls
              // still run against the browser, which can hold their replies until the navigation ends.
              const start = Deferred.succeed(lookup, undefined).pipe(Effect.andThen(Deferred.await(navigating)))
              const observed: typeof focusedElement = (document, world) =>
                Effect.andThen(start, focusedElement(document, world))
              const entering: typeof contentFrame = (node) => Effect.andThen(start, contentFrame(node))
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  Object.assign(adapter, { contentFrame, focusedElement })
                })
              )
              Object.assign(
                adapter,
                step === "focusedElement" ? { focusedElement: observed } : { contentFrame: entering }
              )
              const result = yield* page.keyboard.insertText("\n").pipe(Effect.timeout("1 second"), Effect.result)
              assert.isTrue(Deferred.isDoneUnsafe(lookup))
              yield* Deferred.await(navigating).pipe(Effect.timeout("1 second"))
              assert(result._tag === "Success", result._tag === "Failure" ? String(result.failure) : "")
            })),
          timeout
        )
      }

      it.effect(
        "a fill accepts a late binding verdict while its input handler's navigation stalls the watch read",
        (context) =>
          Effect.scoped(Effect.gen(function*() {
            if (name !== "Chromium") context.skip("Requires binding verdicts")
            const served = yield* stallingServer
            const page = yield* Browser.newPage()
            const field = page.locator("#field")
            assert(field instanceof LocatorImpl)
            const model = field.owner.runtime.model
            const { adapter, guardVerdict } = model
            yield* page.goto(
              served.fixture(`<input id="field" oninput="if(this.value==='new') location.href='/never'">`)
            )
            const { evaluate } = adapter
            const scope = yield* Effect.scope
            const reading = yield* Deferred.make<void>()
            const delivered = yield* Deferred.make<string | null>()
            // Deliver the actual binding answer only once the fallback read starts.
            const delayed: typeof guardVerdict = Effect.fnUntraced(function*(token) {
              const verdict = yield* guardVerdict(token)
              yield* Deferred.await(reading).pipe(
                Effect.andThen(Deferred.await(verdict)),
                Effect.flatMap((value) => Deferred.succeed(delivered, value)),
                Effect.forkIn(scope)
              )
              return delivered
            })
            const observed: typeof evaluate = (realm, call) => {
              const arg = call.arguments[0]
              if (
                arg?._tag === "Value" && arg.value.type === "string" &&
                arg.value.value.includes("\"op\":\"insertionRead\"")
              ) {
                return Deferred.succeed(reading, undefined).pipe(Effect.andThen(evaluate(realm, call)))
              }
              return evaluate(realm, call)
            }
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                Object.assign(model, { guardVerdict })
                Object.assign(adapter, { evaluate })
              })
            )
            Object.assign(model, { guardVerdict: delayed })
            Object.assign(adapter, { evaluate: observed })
            const result = yield* field.fill("new").pipe(Deadline.within("1 second"), Effect.result)
            assert.isTrue(Deferred.isDoneUnsafe(delivered))
            yield* served.requested("/never")
            assert(result._tag === "Success", result._tag === "Failure" ? String(result.failure) : "")
          })),
        timeout
      )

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
            assert(Exit.isFailure(exit), `covered click: ${String(exit)} after ${elapsed} ms`)
            const failure = Cause.findErrorOption(exit.cause)
            assert(Option.isSome(failure), `covered click died or was interrupted: ${String(exit)}`)
            const error = failure.value
            assert(Deadline.isTimeout(error), `covered click: ${String(error)} after ${elapsed} ms`)
            assert(Option.isSome(error.hint), String(error))
            if (name === "WebKit" && error.phase === "dispatchedUnconfirmed") {
              // Stock WebKit's Automation.performInteractionSequence stays pending while the navigation is stalled
              assert.strictEqual(error.diagnostics.dispatch._tag, "MayHaveBeenSent", String(error))
            } else {
              assert.strictEqual(error.diagnostics.dispatch._tag, "NotSent", String(error))
              assert.isTrue(
                error.hint.value.includes("/unrelated") || error.hint.value.includes("cover"),
                `unexpected covered click timeout hint: ${error.hint.value}`
              )
            }
            yield* served.respond("/unrelated", 204)
            assert.isUndefined(yield* page.evaluateInMainWorld(() => (window as any).clicked))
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
        "closes a page with a controlled clock promptly while its navigation is pending",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const closing = yield* Scope.fork(yield* Effect.scope)
            const page = yield* Browser.newPage().pipe(Scope.provide(closing))
            yield* page.clock.install({ mode: "controlled", at: "2026-01-01T09:00:00Z" }).pipe(Scope.provide(closing))
            yield* page.goto(served.fixture("<p>start</p>"), { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              location.href = "/never"
            })
            yield* served.requested("/never")
            const { elapsed, exit } = yield* timed(Scope.close(closing, Exit.void))
            assert(Exit.isSuccess(exit), `close: ${String(exit)} after ${elapsed} ms`)
            assert.isBelow(elapsed, 5_000, `the close took ${elapsed} ms`)
          })),
        timeout
      )

      it.effect(
        "returns an expired media emulation without waiting for rollback on a page whose script never yields",
        () =>
          Effect.scoped(Effect.gen(function*() {
            if (!(yield* supports("emulation.media.colorScheme"))) return
            const served = yield* stallingServer
            const page = yield* Browser.newPage()
            yield* page.goto(served.fixture("<p>busy</p>"), { waitUntil: "load" })
            const busy = yield* page.evaluateInMainWorld(() => {
              while (true) {
                // The page answers neither the setting nor its removal.
              }
            }).pipe(Deadline.within("1 second"), Effect.flip)
            assert(Deadline.isTimeout(busy), String(busy))
            const { elapsed, exit } = yield* timed(
              page.emulate({ media: { colorScheme: "dark" } }).pipe(Deadline.within("2 seconds"), Effect.flip)
            )
            assert(Exit.isSuccess(exit), String(exit))
            assert(Deadline.isTimeout(exit.value), String(exit.value))
            assert.isBelow(elapsed, 5_000, `emulate took ${elapsed} ms`)
          })),
        timeout
      )

      it.effect(
        "closes a page with an open dialog promptly while its handler hasn't decided",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const closing = yield* Scope.fork(yield* Effect.scope)
            const page = yield* Browser.newPage().pipe(Scope.provide(closing))
            yield* page.clock.install({ mode: "controlled", at: "2026-01-01T09:00:00Z" }).pipe(Scope.provide(closing))
            yield* page.route("**/never", () => Effect.never).pipe(Scope.provide(closing))
            if (yield* supports("emulation.media.colorScheme")) {
              yield* page.emulate({ media: { colorScheme: "dark" } }).pipe(Scope.provide(closing))
            }
            yield* page.goto(served.fixture("<p>start</p>"), { waitUntil: "load" })
            const asked = yield* Deferred.make<void>()
            // Registered in the scope that outlives the page
            yield* Dialog.handle(page, () => Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never)))
            yield* page.evaluateInMainWorld(() => {
              const channel = new MessageChannel()
              channel.port1.onmessage = () => alert("hi")
              channel.port2.postMessage(0)
            })
            yield* Deferred.await(asked)
            const { elapsed, exit } = yield* timed(Scope.close(closing, Exit.void))
            yield* Effect.logInfo(`closed with an open dialog in ${elapsed} ms`)
            assert(Exit.isSuccess(exit), `close: ${String(exit)} after ${elapsed} ms`)
            assert.isBelow(elapsed, 5_000, `the close took ${elapsed} ms`)
          })),
        timeout
      )

      it.effect(
        "closes a page holding a binding and a WebSocket route promptly while its navigation is pending",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const closing = yield* Scope.fork(yield* Effect.scope)
            const context = yield* Browser.newContext().pipe(Scope.provide(closing))
            const page = yield* context.newPage.pipe(Scope.provide(closing))
            yield* page.exposeBinding("answer", { arguments: Schema.Tuple([]), result: Schema.Int }, () =>
              Effect.succeed(1)).pipe(Scope.provide(closing))
            const messages: Array<string> = []
            const loggers = new Set(yield* Logger.CurrentLoggers)
            loggers.add(Logger.make((entry) => {
              messages.push(String(entry.message))
            }))
            const opened = yield* Deferred.make<WebSocketRoute.Connection>()
            yield* page.routeWebSocket(
              "ws://example.invalid/socket",
              (connection) =>
                connection.open({
                  fromPage: (message, reply) =>
                    reply.send(message)
                }).pipe(Effect.tap(() =>
                  Deferred.succeed(opened, connection)
                )),
              { implementation: "script" }
            ).pipe(Scope.provide(closing), Effect.provideService(Logger.CurrentLoggers, loggers))
            yield* page.goto(served.fixture("<p>start</p>"), { waitUntil: "load" })
            const echoed = yield* page.evaluateInMainWorld(() =>
              new Promise<string>((resolve) => {
                const socket = new WebSocket("ws://example.invalid/socket")
                socket.onopen = () => socket.send("hello")
                socket.onmessage = (event) => resolve(event.data)
              })
            )
            assert.strictEqual(echoed, "hello")
            const connection = yield* Deferred.await(opened)
            const events = yield* connection.events
            yield* page.evaluateInMainWorld(() => {
              location.href = "/never"
            })
            yield* served.requested("/never")
            const { elapsed, exit } = yield* timed(
              Scope.close(closing, Exit.void).pipe(Effect.provideService(Logger.CurrentLoggers, loggers))
            )
            assert(Exit.isSuccess(exit), `close: ${String(exit)} after ${elapsed} ms`)
            assert.isBelow(elapsed, 5_000, `the close took ${elapsed} ms`)
            assert.deepStrictEqual(messages.filter((message) => message.includes("could not confirm draining")), [])
            // The scope that routed the socket closed, so its events end without a failure
            yield* events.pipe(Stream.runDrain)
          })),
        timeout
      )

      it.effect(
        "closes a page holding several settings promptly while its script never yields",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const closing = yield* Scope.fork(yield* Effect.scope)
            const page = yield* Browser.newPage().pipe(Scope.provide(closing))
            yield* page.addInitScript(() => {}).pipe(Scope.provide(closing))
            yield* page.route("**/routed", () => Route.abort()).pipe(Scope.provide(closing))
            yield* page.exposeBinding("answer", { arguments: Schema.Tuple([]), result: Schema.Int }, () =>
              Effect.succeed(1)).pipe(Scope.provide(closing))
            yield* page.routeWebSocket(
              "ws://example.invalid/socket",
              (connection) =>
                connection.open({
                  fromPage: (message, reply) =>
                    reply.send(message)
                }),
              { implementation: "script" }
            ).pipe(Scope.provide(closing))
            yield* page.goto(served.fixture("<p>start</p>"), { waitUntil: "load" })
            yield* page.evaluateHandleInMainWorld(() => ({})).pipe(Scope.provide(closing))
            yield* page.keyboard.hold("Shift").pipe(Scope.provide(closing))
            yield* page.evaluateInMainWorld(() => {
              const channel = new MessageChannel()
              channel.port1.onmessage = () => {
                // Says that the loop is about to start
                void fetch("/looping")
                for (;;) {
                  // Nothing the page's main thread answers gets a turn.
                }
              }
              channel.port2.postMessage(0)
            })
            yield* served.requested("/looping")
            const failure = yield* page.mouse.click({ x: 1, y: 2 }, { modifiers: [] }).pipe(
              Deadline.within("1 second"),
              Effect.flip
            )
            assert.isTrue(Deadline.isTimeout(failure))
            const { elapsed, exit } = yield* timed(Scope.close(closing, Exit.void))
            yield* Effect.logInfo(`closed a looping page in ${elapsed} ms`)
            assert(Exit.isSuccess(exit), `close: ${String(exit)} after ${elapsed} ms`)
            assert.isBelow(elapsed, 5_000, `the close took ${elapsed} ms`)
          })),
        timeout
      )

      it.effect(
        "fails a routed connection's events with its page's reason when the page closes before its route",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const closing = yield* Scope.fork(yield* Effect.scope)
            // Forked before the context, so the route closes after the context is removed
            const owner = yield* Scope.fork(closing)
            const context = yield* Browser.newContext().pipe(Scope.provide(closing))
            const page = yield* context.newPage.pipe(Scope.provide(owner))
            const opened = yield* Deferred.make<WebSocketRoute.Connection>()
            const navigating = yield* Deferred.make<void>()
            yield* page.routeWebSocket(
              "ws://example.invalid/socket",
              (connection) =>
                connection.open({
                  // The handler's turn ends, and the page is told, only once the page is about to close
                  fromPage: (message, reply) => reply.send(message).pipe(Effect.andThen(Deferred.await(navigating)))
                }).pipe(Effect.tap(() => Deferred.succeed(opened, connection))),
              { implementation: "script" }
            ).pipe(Scope.provide(owner))
            yield* page.goto(served.fixture("<p>start</p>"), { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() =>
              new Promise<void>((resolve) => {
                const socket = new WebSocket("ws://example.invalid/socket")
                socket.onopen = () => socket.send("hello")
                socket.onmessage = () => resolve()
              })
            )
            const events = yield* (yield* Deferred.await(opened)).events
            yield* page.evaluateInMainWorld(() => {
              location.href = "/never"
            })
            yield* served.requested("/never")
            yield* Deferred.succeed(navigating, undefined)
            yield* Scope.close(closing, Exit.void)
            const exit = yield* events.pipe(Stream.runDrain, Effect.exit)
            assert(Exit.isFailure(exit), "the events ended normally")
            const error = Option.getOrUndefined(Exit.findErrorOption(exit))
            assert(Target.isTargetGone(error), String(exit))
            assert.deepStrictEqual(error.reason, yield* page.closed)
          })),
        timeout
      )

      it.effect(
        "goes on writing init scripts after one is removed while a navigation is pending",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const page = yield* Browser.newPage()
            yield* page.clock.install({ mode: "controlled", at: "2026-01-01T09:00:00Z" })
            const registered = yield* Scope.fork(yield* Effect.scope)
            yield* page.addInitScript({ source: "window.removed = true" }).pipe(Scope.provide(registered))
            yield* page.goto(served.fixture("<p>start</p>"), { waitUntil: "load" })
            yield* page.evaluateInMainWorld(() => {
              location.href = "/slow"
            })
            yield* served.requested("/slow")
            const removing = yield* Effect.forkChild(Scope.close(registered, Exit.void), { startImmediately: true })
            // Long enough for the removal to reach the browser while the navigation is still pending
            yield* Effect.sleep("250 millis")
            yield* served.respond("/slow", 200, "<p>slow</p>")
            yield* Fiber.join(removing)
            yield* page.addInitScript({ source: "window.added = true" })
            yield* page.clock.adjust("1 second")
            yield* page.goto(served.fixture("<p>next</p>"), { waitUntil: "load" })
            assert.deepStrictEqual(
              yield* page.evaluateInMainWorld(() => [(window as any).removed ?? false, (window as any).added]),
              [false, true]
            )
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
            const stallRequest = yield* NetworkRequest.next(page, { url: "**/stall" })
            const going = yield* Effect.forkChild(
              timed(
                page.goto(`${served.origin}/stall`, { waitUntil: "load" }).pipe(
                  Deadline.within("5 seconds"),
                  Effect.flip
                )
              ),
              { startImmediately: true }
            )
            yield* Effect.all([served.requested("/stall"), stallRequest], { concurrency: "unbounded" })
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
        "names a goto's request its server never answered when the goto times out",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const page = yield* Browser.newPage()
            const hint = yield* timedOut(page, `${served.origin}/unanswered?token=secret`)
            assert.match(
              hint,
              new RegExp(
                `^The navigation's request to "${served.origin}/unanswered\\?token=REDACTED" was sent \\d+ ms before the deadline, and no response came$`
              )
            )
            yield* served.respond("/unanswered", 204)
          })),
        timeout
      )

      it.effect(
        "names the route that hadn't decided a goto's request when the goto times out",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const page = yield* Browser.newPage()
            // Under the strict preset, the default, a glob pattern is redacted
            yield* page.route("**/held", () => Effect.never)
            const hint = yield* timedOut(page, `${served.origin}/held`)
            assert.strictEqual(
              hint,
              `The navigation's request to "${served.origin}/held" was paused, and the route for REDACTED hadn't decided it by the deadline`
            )
          })),
        timeout
      )

      it.effect(
        "waits for a pending navigation to finish before clicking or evaluating and acts on the resulting page",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const page = yield* Browser.newPage()
            yield* page.goto(
              served.fixture(
                `<button id="btn" onclick="window.clicked = 'old'">Old</button><script>window.which = 'old'</script>`
              ),
              { waitUntil: "load" }
            )
            const slowRequest = yield* NetworkRequest.next(page, { url: "**/slow" })
            const going = yield* Effect.forkChild(
              page.goto(`${served.origin}/slow`, { waitUntil: "load" }).pipe(Effect.ignore),
              { startImmediately: true }
            )
            yield* Effect.all([served.requested("/slow"), slowRequest], { concurrency: "unbounded" })

            const evaluating = yield* Effect.forkChild(
              page.evaluateInMainWorld(() => (window as any).which as string),
              { startImmediately: true }
            )
            const clicking = yield* Effect.forkChild(
              page.locator("#btn").click(),
              { startImmediately: true }
            )

            // Neither evaluate nor click may return while /slow is still pending (even on Firefox)
            yield* Effect.sleep("250 millis")
            assert.isUndefined(evaluating.pollUnsafe(), "evaluateInMainWorld returned before pending navigation ended")
            assert.isUndefined(clicking.pollUnsafe(), "click returned before pending navigation ended")

            yield* served.respond(
              "/slow",
              200,
              `<button id="btn" onclick="window.clicked = 'new'">New</button><script>window.which = 'new'</script>`
            )
            assert.strictEqual(yield* Fiber.join(evaluating), "new")
            yield* Fiber.join(clicking)
            assert.strictEqual(yield* page.evaluateInMainWorld(() => (window as any).clicked), "new")
            yield* Fiber.join(going)

            // A 204 navigation leaves the document in place and lets waiting actions proceed once it ends
            const noContentRequest = yield* NetworkRequest.next(page, { url: "**/no-content" })
            const noContent = yield* Effect.forkChild(
              page.goto(`${served.origin}/no-content`, { waitUntil: "load" }).pipe(Effect.ignore),
              { startImmediately: true }
            )
            yield* Effect.all([served.requested("/no-content"), noContentRequest], { concurrency: "unbounded" })
            const after204 = yield* Effect.forkChild(
              page.evaluateInMainWorld(() => (window as any).clicked as string),
              { startImmediately: true }
            )
            yield* Effect.sleep("200 millis")
            assert.isUndefined(after204.pollUnsafe(), "evaluateInMainWorld returned before 204 navigation ended")
            yield* served.respond("/no-content", 204)
            assert.strictEqual(yield* Fiber.join(after204), "new")
            yield* Fiber.join(noContent)
          })),
        timeout
      )

      it.effect(
        "times out naming the pending navigation with redacted URL when the deadline passes first",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const page = yield* Browser.newPage()
            yield* page.goto(served.fixture(`<button id="btn">Start</button>`), { waitUntil: "load" })
            const nextNav = yield* PageNavigation.next(page)
            const stallRequest = yield* NetworkRequest.next(page, { url: "**/stall*" })
            const going = yield* Effect.forkChild(
              page.goto(`${served.origin}/stall?token=secret#frag`, { waitUntil: "load" }).pipe(Effect.ignore),
              { startImmediately: true }
            )
            yield* Effect.all([served.requested("/stall"), stallRequest], { concurrency: "unbounded" })

            const clickError = yield* page.locator("#btn").click().pipe(
              Deadline.within("300 millis"),
              Effect.flip
            )
            const evalError = yield* page.evaluateInMainWorld(() => 1).pipe(
              Deadline.within("300 millis"),
              Effect.flip
            )

            yield* served.respond("/stall", 200, "<p>done</p>")
            const nav = yield* nextNav
            yield* Fiber.join(going)

            for (const error of [clickError, evalError]) {
              assert(Deadline.isTimeout(error), String(error))
              assert(Option.isSome(error.hint), String(error))
              assert.include(error.hint.value, "/stall?token=REDACTED")
              assert.notInclude(error.hint.value, "secret")
              assert.notInclude(error.hint.value, "#frag")
              assert.include(error.hint.value, nav.id)
              assert.include(error.message, "/stall?token=REDACTED")
              assert.notInclude(error.message, "secret")
              assert.notInclude(error.message, "#frag")
              assert.include(error.message, nav.id)
            }
          })),
        timeout
      )

      it.effect(
        "isolates a child iframe's pending navigation from the main frame while waiting on the child frame",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const page = yield* Browser.newPage()
            const inner = served.fixture(`<button id="inner" onclick="window.innerClicked = 'old'">Old</button>`)
            yield* page.goto(
              served.fixture(
                `<button id="outer" onclick="window.outerClicked = true">Outer</button><iframe src="${inner}"></iframe>`
              ),
              { waitUntil: "load" }
            )
            const frame = page.frame(page.locator("iframe"))
            const childId = (yield* page.frames).children[0]!.id
            const childHandle = yield* page.frameById(childId)
            const nextChildNav = yield* PageNavigation.next(page, { frames: "all", url: "**/child-stall" })
            const childRequest = yield* NetworkRequest.next(page, { url: "**/child-stall" })
            const childGoing = yield* Effect.forkChild(
              childHandle.goto(`${served.origin}/child-stall`).pipe(Effect.ignore),
              { startImmediately: true }
            )
            yield* Effect.all([served.requested("/child-stall"), childRequest], { concurrency: "unbounded" })

            // Main-frame evaluation and click proceed immediately while child iframe is navigating
            assert.strictEqual(yield* page.evaluateInMainWorld(() => "main-ok"), "main-ok")
            yield* page.locator("#outer").click().pipe(Deadline.within("2 seconds"))
            assert.strictEqual(yield* page.evaluateInMainWorld(() => (window as any).outerClicked), true)

            // Targeting the navigating child iframe times out naming the child's pending navigation
            const childTimeout = yield* frame.locator("#inner").click().pipe(
              Deadline.within("300 millis"),
              Effect.flip
            )

            // Starting a click on the child iframe waits until the child navigation commits and clicks the new document
            const childClick = yield* Effect.forkChild(
              frame.locator("#inner").click().pipe(Deadline.within("5 seconds")),
              { startImmediately: true }
            )
            yield* Effect.sleep("200 millis")
            assert.isUndefined(childClick.pollUnsafe(), "child iframe click returned before child navigation ended")
            yield* served.respond(
              "/child-stall",
              200,
              `<button id="inner" onclick="window.innerClicked = 'new'">New</button>`
            )
            yield* Fiber.join(childClick)
            const childNav = yield* nextChildNav
            yield* Fiber.join(childGoing)

            assert(Deadline.isTimeout(childTimeout), String(childTimeout))
            assert(Option.isSome(childTimeout.hint), String(childTimeout))
            assert.include(childTimeout.hint.value, "frame's pending navigation")
            assert.include(childTimeout.hint.value, "/child-stall")
            assert.include(childTimeout.hint.value, childNav.id)
            assert.include(childTimeout.message, childNav.id)
            assert.strictEqual(yield* childHandle.evaluateInMainWorld(() => (window as any).innerClicked), "new")
          })),
        timeout
      )

      it.effect(
        "returns from the toolkit's click on a link to a server that never answers",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const page = yield* Browser.newPage()
            yield* page.goto(served.fixture(`<a id="go" href="/never">Go</a>`), { waitUntil: "load" })
            const tools = yield* BrowserToolkit.make({
              context: page.context,
              secrets: {},
              capture: CapturePolicy.local
            })

            // Bounded from outside: the call's own deadline would end an unanswered optional read and still succeed
            const { elapsed, exit } = yield* timed(
              tools.handle("click", { page: "p1", target: "css=#go" }).pipe(
                Effect.flatMap(Stream.runLast),
                Effect.timeout("1 second")
              )
            )
            yield* served.requested("/never")

            assert(Exit.isSuccess(exit), `after ${elapsed} ms: ${String(exit)}`)
            assert.isFalse(Option.getOrThrow(exit.value).isFailure)
          })),
        timeout
      )

      it.effect(
        "waits out a pending navigation in the toolkit's click and reports validation on the page it clicks",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* stallingServer
            const page = yield* Browser.newPage()
            yield* page.goto(served.fixture(`<button>Start</button>`), { waitUntil: "load" })
            const tools = yield* BrowserToolkit.make({
              context: page.context,
              secrets: {},
              capture: CapturePolicy.local
            })
            const click = (deadline: "1 second" | "5 seconds") =>
              tools.handle("click", { page: "p1", target: "css=button" }).pipe(
                Effect.flatMap(Stream.runLast),
                Effect.map((last) => {
                  const result = Option.getOrThrow(last)
                  return { failed: result.isFailure, value: result.result as any }
                }),
                Deadline.within(deadline)
              )
            const nextNav = yield* PageNavigation.next(page)
            const heldRequest = yield* NetworkRequest.next(page, { url: "**/held" })
            const going = yield* Effect.forkChild(
              page.goto(`${served.origin}/held`, { waitUntil: "load" }).pipe(Effect.ignore),
              { startImmediately: true }
            )
            yield* Effect.all([served.requested("/held"), heldRequest], { concurrency: "unbounded" })

            const short = yield* Effect.exit(click("1 second"))
            const second = yield* Effect.forkChild(timed(click("5 seconds")), { startImmediately: true })
            yield* Effect.sleep("200 millis")
            const early = second.pollUnsafe() !== undefined
            yield* served.respond(
              "/held",
              200,
              `<form><input required oninvalid="document.body.dataset.invalid = 'yes'"><button>Send</button></form>`
            )
            const nav = yield* nextNav
            yield* Fiber.join(going)
            const { elapsed, exit } = yield* Fiber.join(second)
            const invalid = yield* page.evaluateInMainWorld(() => document.body.dataset.invalid)

            // Both clicks' outcomes, so a failure of the first doesn't hide the second's
            const failures: Array<string> = []
            const timedOutText = Exit.isSuccess(short) ? JSON.stringify(short.value) : String(short.cause)
            if (
              (Exit.isSuccess(short) && !short.value.failed) ||
              !timedOutText.includes("pending navigation") ||
              !timedOutText.includes("/held") ||
              !timedOutText.includes(nav.id)
            ) failures.push(`first click, navigation ${nav.id}: ${timedOutText}`)
            const clicked = Exit.isSuccess(exit) ? JSON.stringify(exit.value) : String(exit.cause)
            if (
              early ||
              !Exit.isSuccess(exit) ||
              exit.value.failed ||
              invalid !== "yes" ||
              !clicked.includes("validation observed during click")
            ) {
              failures.push(
                `second click, early=${early}, ${elapsed} ms, invalid=${invalid}: ${clicked}`
              )
            }
            assert.deepStrictEqual(failures, [])
          })),
        timeout
      )
    })
  })
