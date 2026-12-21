/** Overlay handling through public actions and waiting assertions on every backend. */
import { assert, describe, layer } from "@effect/vitest"
import { type Browser, Deadline, Expect, FileInput, Route } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { site } from "../adapter/harness.ts"
import * as SharedContext from "./sharedContext.ts"
import { newPage } from "./sharedContext.ts"

export const locatorHandlers = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} locator handlers`, () => {
    layer(SharedContext.layer(backend), { excludeTestServices: true, timeout: 60_000 })((suite) => {
      const it = SharedContext.guard(suite)
      it.effect("handles overlays for an already-created action and suppresses callback recursion", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          yield* page.goto(
            `${served.origin}/fixture?html=${
              encodeURIComponent("<div id=\"overlay\"><input id=\"dismiss\"></div><input id=\"target\">")
            }`
          )
          const action = page.locator("#target").focus()
          let calls = 0
          yield* page.addLocatorHandler(page.locator("#overlay"), () =>
            Effect.gen(function*() {
              calls++
              yield* page.locator("#dismiss").focus()
              yield* Expect.toBeVisible(page.locator("#overlay"))
              yield* page.evaluateInMainWorld(() => {
                document.querySelector<HTMLElement>("#overlay")!.hidden = true
              })
            }))
          yield* action
          assert.strictEqual(calls, 1)
          assert.strictEqual(yield* page.evaluateInMainWorld(() => document.activeElement?.id), "target")
        }).pipe(Effect.scoped))

      it.effect("handles an overlay arriving during assertion retries and preserves callback error identity", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          yield* page.goto(
            `${served.origin}/fixture?html=${
              encodeURIComponent(
                "<div id=\"overlay\" hidden>Overlay</div><div id=\"result\">waiting</div><script>setTimeout(() => document.querySelector(\"#overlay\").hidden=false,100)</script>"
              )
            }`
          )
          const sentinel = Object.assign(new Error("dismiss failed"), { code: 42, details: { original: true } })
          yield* page.addLocatorHandler(page.locator("#overlay"), () => Effect.fail(sentinel))
          const failure = yield* Expect.toHaveText(page.locator("#result"), "done").pipe(Effect.flip)
          assert.strictEqual(failure._tag, "ExpectationFailed")
          assert.strictEqual(
            (failure as unknown as { handlerFailure: { error: unknown } }).handlerFailure.error,
            sentinel
          )
        }).pipe(Effect.scoped))

      it.effect("runs a handler before each JavaScript property check", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          yield* page.goto(
            `${served.origin}/fixture?html=${
              encodeURIComponent("<div id=\"overlay\">Overlay</div><div id=\"target\"></div>")
            }`
          )
          let calls = 0
          yield* page.addLocatorHandler(page.locator("#overlay"), () =>
            Effect.gen(function*() {
              calls++
              yield* page.evaluateInMainWorld(() => {
                Object.assign(document.querySelector("#target")!, { ready: { by: "handler" } })
                document.querySelector<HTMLElement>("#overlay")!.hidden = true
              })
            }))
          yield* page.locator("#target").pipe(
            Expect.toHaveJSProperty("ready", { by: "handler" }),
            Deadline.within("2 seconds")
          )
          assert.strictEqual(calls, 1)
        }).pipe(Effect.scoped))

      it.effect("retries an action after an overlay appears and lets a handler navigate", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          const destination = `${served.origin}/fixture?html=${
            encodeURIComponent("<input id=\"target\"><div id=\"result\">done</div>")
          }`
          yield* page.goto(
            `${served.origin}/fixture?html=${
              encodeURIComponent(
                "<div id=\"overlay\" hidden>Overlay</div><input id=\"target\" disabled><script>setTimeout(() => document.querySelector(\"#overlay\").hidden=false,100)</script>"
              )
            }`
          )
          let calls = 0
          yield* page.addLocatorHandler(page.locator("#overlay"), () =>
            Effect.gen(function*() {
              calls++
              yield* page.goto(destination, { waitUntil: "commit" })
            }))
          yield* page.locator("#target").focus()
          yield* Expect.toHaveText(page.locator("#result"), "done")
          assert.strictEqual(calls, 1)
        }).pipe(Effect.scoped))

      it.effect("resumes a waiting assertion with fresh DOM after dismissing its trigger", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          yield* page.goto(
            `${served.origin}/fixture?html=${
              encodeURIComponent(
                "<div id=\"overlay\" hidden>Overlay</div><div id=\"result\">waiting</div><script>setTimeout(() => document.querySelector(\"#overlay\").hidden=false,100)</script>"
              )
            }`
          )
          let calls = 0
          yield* page.addLocatorHandler(page.locator("#overlay"), () =>
            Effect.gen(function*() {
              calls++
              yield* page.evaluateInMainWorld(() => {
                document.querySelector<HTMLElement>("#overlay")!.hidden = true
                document.querySelector("#result")!.textContent = "done"
              })
            }))
          yield* Expect.toHaveText(page.locator("#result"), "done")
          assert.strictEqual(calls, 1)
        }).pipe(Effect.scoped))

      it.effect("runs an unlimited body handler once per check without final-check restart loops", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent("<input id=\"target\">")}`)
          let calls = 0
          const registration = yield* page.addLocatorHandler(page.locator("body"), () =>
            Effect.sync(() => {
              calls++
            }), { noWaitAfter: true })
          yield* page.locator("#target").focus()
          assert.strictEqual(calls, 1)
          yield* Expect.toBeVisible(page.locator("#target"))
          assert.strictEqual(calls, 2)
          yield* registration.remove
          yield* page.locator("#target").focus()
          assert.strictEqual(calls, 2)
        }).pipe(Effect.scoped))

      it.effect("runs a noWaitAfter handler whose trigger stays visible once for an action that takes several rounds", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          yield* page.goto(
            `${served.origin}/fixture?html=${
              encodeURIComponent(
                "<button id=\"target\" hidden onclick=\"this.textContent='clicked'\">target</button><script>setTimeout(() => document.querySelector(\"#target\").hidden=false,300)</script>"
              )
            }`
          )
          let calls = 0
          yield* page.addLocatorHandler(page.locator("body"), () =>
            Effect.sync(() => {
              calls++
            }), { noWaitAfter: true })
          const clicked = yield* page.locator("#target").click().pipe(Deadline.within("3 seconds"), Effect.exit)
          assert.isTrue(Exit.isSuccess(clicked), `click failed after ${calls} handler calls: ${String(clicked)}`)
          assert.strictEqual(calls, 1)
          assert.strictEqual(
            yield* page.evaluateInMainWorld(() => document.querySelector("#target")!.textContent),
            "clicked"
          )
        }).pipe(Effect.scoped))

      it.effect("shares the noWaitAfter attempt with a drag destination check", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          yield* page.goto(
            `${served.origin}/fixture?html=${
              encodeURIComponent(
                "<div id=\"start\" style=\"width:50px;height:50px\">start</div><div id=\"end\" style=\"width:50px;height:50px;margin-top:100px\">end</div>"
              )
            }`
          )
          let calls = 0
          yield* page.addLocatorHandler(page.locator("body"), () =>
            Effect.sync(() => {
              calls++
            }), { noWaitAfter: true })
          const result = yield* page.locator("#start").dragTo(page.locator("#end")).pipe(
            Deadline.within("1 second"),
            Effect.exit
          )
          assert.isTrue(Exit.isSuccess(result), `drag failed after ${calls} handler calls: ${String(result)}`)
          assert.strictEqual(calls, 1)
        }).pipe(Effect.scoped))

      it.effect("handles a noWaitAfter overlay that returns during the same assertion", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          yield* page.goto(
            `${served.origin}/fixture?html=${
              encodeURIComponent("<div id=\"overlay\">Overlay</div><span>waiting</span>")
            }`
          )
          let calls = 0
          yield* page.addLocatorHandler(page.locator("#overlay"), () =>
            Effect.gen(function*() {
              calls++
              yield* page.evaluateInMainWorld((first) => {
                document.querySelector<HTMLElement>("#overlay")!.hidden = true
                if (first) {
                  setTimeout(() => {
                    document.querySelector<HTMLElement>("#overlay")!.hidden = false
                  }, 100)
                } else {
                  document.querySelector("span")!.textContent = "done"
                }
              }, calls === 1)
            }), { noWaitAfter: true })
          const result = yield* Expect.toHaveText(page.locator("span"), "done").pipe(
            Deadline.within("1 second"),
            Effect.exit
          )
          assert.isTrue(Exit.isSuccess(result), `assertion failed after ${calls} handler calls: ${String(result)}`)
          assert.strictEqual(calls, 2)
        }).pipe(Effect.scoped))

      it.effect("names the handler trigger when an action times out waiting for it to disappear", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          yield* page.goto(
            `${served.origin}/fixture?html=${
              encodeURIComponent("<div id=\"overlay\">Overlay</div><button id=\"target\">Click</button>")
            }`,
            { waitUntil: "domContentLoaded" }
          )
          const trigger = page.locator("#overlay")
          assert.isTrue(yield* trigger.isVisible)
          let calls = 0
          yield* page.addLocatorHandler(trigger, () =>
            Effect.sync(() => {
              calls++
            }))
          const failure = yield* page.locator("#target").click().pipe(Deadline.within("500 millis"), Effect.flip)
          assert(Deadline.isTimeout(failure), String(failure))
          assert.strictEqual(calls, 1)
          assert.deepStrictEqual(
            failure.hint,
            Option.some("Waiting for the locator handler trigger page.locator(\"#overlay\") to disappear")
          )
        }).pipe(Effect.scoped))

      it.effect("keeps the hidden-wait diagnostic after the last handler exhausts its invocation limit", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent("<div>Overlay</div><span>text</span>")}`)
          yield* page.addLocatorHandler(page.locator("div"), () => Effect.void, { times: 1 })
          const failure = yield* Expect.toHaveText(page.locator("span"), "other").pipe(
            Deadline.within("1 second"),
            Effect.flip
          )
          assert(Expect.isExpectationFailed(failure), String(failure))
          assert.strictEqual(failure.handlerTrigger, "page.locator(\"div\")")
        }).pipe(Effect.scoped))

      it.effect("fails an expectation as ExpectationFailed when a handler leaves its trigger visible", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          yield* page.goto(
            `${served.origin}/fixture?html=${encodeURIComponent("<div>Overlay</div><span>text</span>")}`
          )
          let calls = 0
          yield* page.addLocatorHandler(page.locator("div"), () =>
            Effect.sync(() => {
              calls++
            }))
          const failure = yield* Expect.toHaveText(page.locator("span"), "other").pipe(
            Deadline.within("1 second"),
            Effect.flip
          )
          assert(Expect.isExpectationFailed(failure), `after ${calls} handler calls: ${String(failure)}`)
          assert.strictEqual(calls, 1)
          assert.include(failure.message, "locator handler")
          assert.strictEqual(failure.handlerTrigger, "page.locator(\"div\")")
        }).pipe(Effect.scoped))

      it.effect("dismisses an overlay before resolving a file input for upload", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          yield* page.goto(
            `${served.origin}/fixture?html=${
              encodeURIComponent("<div id=\"overlay\">Overlay</div><input id=\"file\" type=\"file\">")
            }`
          )
          let calls = 0
          yield* page.addLocatorHandler(page.locator("#overlay"), () =>
            Effect.gen(function*() {
              calls++
              yield* page.evaluateInMainWorld(() => {
                document.querySelector<HTMLElement>("#overlay")!.hidden = true
              })
            }))
          yield* page.locator("#file").setInputFiles(
            FileInput.bytes("note.txt", "text/plain", new TextEncoder().encode("hello"))
          )
          assert.strictEqual(calls, 1)
          assert.strictEqual(
            yield* page.evaluateInMainWorld(() => document.querySelector<HTMLInputElement>("#file")!.files![0]!.name),
            "note.txt"
          )
        }).pipe(Effect.scoped))

      it.effect("handles overlays before initial and retrying URL assertions created before registration", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          yield* page.goto(
            `${served.origin}/fixture?html=${
              encodeURIComponent(
                "<div>Content</div><div id=\"overlay\" hidden>Overlay</div><script>setTimeout(() => document.querySelector(\"#overlay\").hidden=false,100)</script>"
              )
            }`
          )
          const assertion = Expect.toHaveURL(page, /#done$/)
          let calls = 0
          yield* page.addLocatorHandler(page.locator("#overlay"), () =>
            Effect.gen(function*() {
              calls++
              yield* page.evaluateInMainWorld(() => {
                document.querySelector<HTMLElement>("#overlay")!.hidden = true
                location.hash = "done"
              })
            }))
          yield* assertion
          assert.isTrue(yield* page.locator("body").isVisible)
          yield* page.addLocatorHandler(page.locator("body"), () =>
            Effect.sync(() => {
              calls++
            }), { times: 1, noWaitAfter: true })
          yield* Expect.toHaveURL(page, /#done$/)
          assert.strictEqual(calls, 2)
          // The check in the page applies ignoreCase too
          yield* Expect.toHaveURL(page, /#DONE$/, { ignoreCase: true })
          const cased = yield* Expect.toHaveURL(page, /#DONE$/, { ignoreCase: false }).pipe(
            Deadline.within("200 millis"),
            Effect.flip
          )
          assert(Expect.isExpectationFailed(cased), String(cased))
          assert.strictEqual(cased.condition, "to have the URL /#DONE$/ matching case")
        }).pipe(Effect.scoped))

      it.effect("waits for the URL's document to reach a load state, with and without handlers", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          const requested = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          yield* page.route(`${served.origin}/held.css`, () =>
            Effect.gen(function*() {
              yield* Deferred.succeed(requested, undefined)
              yield* Deferred.await(release)
              return yield* Route.fulfill(HttpServerResponse.text("", { contentType: "text/css" }))
            }))
          const url = `${served.origin}/fixture?html=${
            encodeURIComponent(`<link rel="stylesheet" href="${served.origin}/held.css"><div>Content</div>`)
          }`
          yield* Effect.gen(function*() {
            yield* page.goto(url, { waitUntil: "commit" }).pipe(Effect.forkScoped)
            yield* Deferred.await(requested)
            yield* Expect.toHaveURL(page, url, { waitUntil: "domContentLoaded" })
            // Started before a handler is registered, it watches the model; the one after checks in the page. A
            // fiber chooses its path when it first runs, so it starts at once rather than after registration
            const watched = yield* Expect.toHaveURL(page, url, { waitUntil: "load" }).pipe(
              Effect.forkScoped({ startImmediately: true })
            )
            yield* page.addLocatorHandler(page.locator("#never"), () => Effect.void)
            yield* Expect.toHaveURL(page, url, { waitUntil: "domContentLoaded" })
            const checked = yield* Expect.toHaveURL(page, url, { waitUntil: "load" }).pipe(Effect.forkScoped)
            const early = yield* Expect.toHaveURL(page, url, { waitUntil: "load" }).pipe(
              Deadline.within("200 millis"),
              Effect.flip
            )
            assert(Expect.isExpectationFailed(early), String(early))
            assert.strictEqual(early.condition, `to have the URL ${JSON.stringify(url)} once its document is loaded`)
            assert.isUndefined(watched.pollUnsafe())
            assert.isUndefined(checked.pollUnsafe())
            yield* Deferred.succeed(release, undefined)
            yield* Fiber.join(watched)
            yield* Fiber.join(checked)
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
        }).pipe(Effect.scoped))

      it.effect("rechecks URL readiness after a document is replaced mid-wait", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          const requested = yield* Deferred.make<void>()
          const replaced = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          let requests = 0
          yield* page.route(`${served.origin}/held.css*`, () =>
            Effect.gen(function*() {
              yield* Deferred.succeed(++requests === 1 ? requested : replaced, undefined)
              yield* Deferred.await(release)
              return yield* Route.fulfill(HttpServerResponse.text("", { contentType: "text/css" }))
            }))
          const url = `${served.origin}/fixture?html=${
            encodeURIComponent(`<link rel="stylesheet" href="${served.origin}/held.css"><div>Content</div>`)
          }`
          yield* Effect.gen(function*() {
            yield* page.goto(url, { waitUntil: "commit" }).pipe(Effect.forkScoped)
            yield* Deferred.await(requested)
            yield* Expect.toHaveURL(page, url, { waitUntil: "domContentLoaded" })
            const expected = /fixture/
            // Started at once, so it watches the model: a fiber chooses its path when it first runs
            const watched = yield* Expect.toHaveURL(page, expected, { waitUntil: "load" }).pipe(
              Effect.forkScoped({ startImmediately: true })
            )
            yield* page.addLocatorHandler(page.locator("#never"), () => Effect.void)
            const checked = yield* Expect.toHaveURL(page, expected, { waitUntil: "load" }).pipe(Effect.forkScoped)
            yield* page.goto(url.replace("held.css", "held.css?replacement=1"), { waitUntil: "commit" }).pipe(
              Effect.forkScoped
            )
            yield* Deferred.await(replaced)
            const early = yield* Expect.toHaveURL(page, expected, { waitUntil: "load" }).pipe(
              Deadline.within("200 millis"),
              Effect.flip
            )
            assert(Expect.isExpectationFailed(early), String(early))
            assert.isUndefined(watched.pollUnsafe())
            assert.isUndefined(checked.pollUnsafe())
            yield* Deferred.succeed(release, undefined)
            yield* Fiber.join(watched)
            yield* Fiber.join(checked)
          }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
        }).pipe(Effect.scoped))

      it.effect("reads URL readiness through a named document element", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          const url = `${served.origin}/fixture?html=${encodeURIComponent("<form name=\"readyState\"></form>")}`
          yield* page.goto(url, { waitUntil: "load" })
          yield* Expect.toHaveURL(page, url, { waitUntil: "load" })
          yield* page.addLocatorHandler(page.locator("#never"), () => Effect.void)
          yield* Expect.toHaveURL(page, url, { waitUntil: "load" }).pipe(Deadline.within("1 second"))
        }).pipe(Effect.scoped))

      it.effect("supports an always-visible trigger once without disappearance waiting", () =>
        Effect.gen(function*() {
          const served = yield* site
          const page = yield* newPage
          yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent("<input id=\"target\">")}`)
          let calls = 0
          yield* page.addLocatorHandler(page.locator("body"), () =>
            Effect.sync(() => {
              calls++
            }), {
            times: 1,
            noWaitAfter: true
          })
          yield* page.locator("#target").focus()
          yield* Expect.toBeVisible(page.locator("#target"))
          assert.strictEqual(calls, 1)
        }).pipe(Effect.scoped))
    })
  })
