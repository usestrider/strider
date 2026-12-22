/**
 * The second slice: events, through the public API on every backend's layer. Call site 3 of
 * API.md, a popup with a dialog inside it, and around it what the design says the mechanism does: popups
 * matched by URL and owned by their opener's scope, late subscriptions diagnosed, dialogs decided by the latest
 * handler or else by the policy and reported, streams that end with their page or overflow, and operations a
 * dialog nothing will decide blocks.
 */
import { assert, describe, layer } from "@effect/vitest"
import {
  AutoResolution,
  Browser,
  BrowserWorker,
  Deadline,
  Dialog,
  DialogClose,
  Download,
  Expect,
  FileChooser,
  Locator,
  NetworkRequest,
  Page,
  Popup,
  Route,
  Subscription,
  Target,
  Trace
} from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import { TestClock } from "effect/testing"
import { site } from "../adapter/harness.ts"
import {
  answersAlertInSameProcessPopup,
  confirmsGuardedFillHiddenBySavedEventMethod,
  supports,
  workerEndsWithSelfClosedPage
} from "./capabilities.ts"
import * as SharedContext from "./sharedContext.ts"

const timeout = 60_000

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`

/** A page on the local site, showing `html`, and the site's origin. */
const fixture = Effect.fnUntraced(function*(html: (origin: string) => string) {
  const served = yield* site
  return { url: fixtureUrl(served.origin, html(served.origin)), origin: served.origin }
})

const attribute = (value: string) => value.replaceAll("&", "&amp;").replaceAll(`"`, "&quot;")

/** A button that opens `url` in a popup. */
const opener = (label: string, url: string) =>
  `<button onclick="${attribute(`window.open(${JSON.stringify(url)})`)}">${label}</button>`

// A button whose click shows a dialog, and what the dialog returned
const asking = (call: string) =>
  `<button onclick="document.getElementById('out').textContent = String(${call})">Ask</button><p id="out">nothing yet</p>`

const connect = (origin: string) =>
  `<title>Shop</title>${
    opener(
      "Connect account",
      fixtureUrl(
        origin,
        `<title>Connect</title><p id="s">Waiting</p><button onclick="if (confirm('Allow access?')) document.getElementById('s').textContent = 'Connected'">Allow</button>`
      )
    )
  }`

/**
 * Where the backend can't say which page opened a page, `Popup` refuses to wait for one, naming the capability
 * (QUIRKS.md, Q212): whether it did.
 */
const popupsRefused = Effect.fnUntraced(function*() {
  if (yield* supports("popups.opener")) return false
  yield* Effect.scoped(Effect.gen(function*() {
    const page = yield* Browser.newPage()
    const error = yield* Effect.flip(Effect.asVoid(Popup.next(page)))
    assert.deepInclude(error.reason, { _tag: "Unsupported", capability: "popups.opener" })
  }))
  return true
})

/** Opens the fixture's only other page, including where the browser cannot identify its opener. */
const openPopup = Effect.fnUntraced(function*(page: Page.Page) {
  const next = (yield* supports("popups.opener")) ? yield* Popup.next(page) : page.context.pages.waitFor(
    (pages) => pages.some((other) => other.id !== page.id)
  ).pipe(Effect.map((pages) => pages.find((other) => other.id !== page.id)!))
  yield* page.getByText("Open").click()
  return yield* next
})

export const events = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} events`, () => {
    layer(SharedContext.layer(backend), { excludeTestServices: true, timeout })((suite) => {
      const it = SharedContext.guard(suite)

      it.effect("describes the download URL in an event wait timeout", () =>
        Effect.scoped(Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          const filter = { url: "https://example.test/report.csv?token=download-query-marker" }
          if (!(yield* supports("downloads"))) {
            const error = yield* Effect.flip(Effect.asVoid(Download.next(page, filter)))
            assert.deepInclude(error.reason, { _tag: "Unsupported", capability: "downloads" })
            return
          }
          const wait = yield* Download.next(page, filter).pipe(Deadline.within("20 millis"))
          const error = yield* Effect.flip(wait)
          assert(Deadline.isTimeout(error), String(error))
          assert.strictEqual(
            Option.getOrThrow(error.hint),
            "waited for a download whose URL matches \"https://example.test/report.csv?token=REDACTED\""
          )
        })), timeout)

      it.effect(
        "describes the file chooser multiplicity in an event wait timeout",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            if (!(yield* supports("fileChooser"))) {
              const error = yield* Effect.flip(Effect.asVoid(FileChooser.next(page, { multiple: true })))
              assert.deepInclude(error.reason, { _tag: "Unsupported", capability: "fileChooser" })
              return
            }
            const wait = yield* FileChooser.next(page, { multiple: true }).pipe(Deadline.within("20 millis"))
            const error = yield* Effect.flip(wait)
            assert(Deadline.isTimeout(error), String(error))
            assert.include(Option.getOrElse(error.hint, () => ""), "multiple")
          })),
        timeout
      )

      for (const rel of ["opener", "noopener"]) {
        it.effect(`loads a routed popup from a rel="${rel}" link`, () =>
          Effect.gen(function*() {
            if (yield* popupsRefused()) return
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage({
                emulation: { extraHTTPHeaders: { "x-popup-init": "configured" } }
              })
              let firstRequestHeader: string | undefined
              yield* page.context.addInitScript({ source: "window.__popupInit = 'initialized'" })
              yield* page.context.route("https://opener.test/**", () =>
                Route.fulfill(HttpServerResponse.text(
                  `<a href="https://target.test/" target="_blank" rel="${rel}">Open</a>`,
                  { contentType: "text/html" }
                )))
              yield* page.context.route("https://target.test/**", (intercepted) => {
                firstRequestHeader = intercepted.request.headers["x-popup-init"]
                return Route.fulfill(HttpServerResponse.text(
                  "<script>document.title = window.__popupInit ?? 'missing init script'</script>",
                  { contentType: "text/html" }
                ))
              })
              yield* page.goto("https://opener.test/")
              const popups = yield* Popup.next(page)
              yield* page.getByRole("link", { name: "Open" }).click()
              const popup = yield* popups
              yield* popup.pipe(Expect.toHaveURL("https://target.test/"))
              yield* popup.pipe(Expect.toHaveTitle("initialized"))
              const requests = yield* NetworkRequest.history(popup, { url: "https://target.test/" })
              assert.strictEqual(requests.entries.length, 1)
              assert.strictEqual(requests.dropped, 0)
              assert.strictEqual(firstRequestHeader, "configured")
            }))
          }), timeout)
      }

      it.effect("runs call site 3: a popup, with a dialog inside it a handler accepts", () =>
        Effect.gen(function*() {
          if (yield* popupsRefused()) return
          const { url } = yield* fixture(connect)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const popups = yield* Popup.next(page)
            yield* page.getByText("Connect account").click()
            const popup = yield* popups
            const handler = yield* Dialog.handle(popup, Dialog.acceptAll)
            yield* popup.getByRole("button", { name: "Allow" }).click()
            yield* popup.getByText("Connected").pipe(Expect.toBeVisible)
            assert.strictEqual(yield* handler.handled, 1)
            // One handle per page: the context's pages and the history hand out the same one
            assert.isTrue((yield* page.context.pages).some((each) => each === popup))
            const seen = yield* Popup.history(page)
            assert.deepStrictEqual(seen.entries, [popup])
            assert.strictEqual(seen.dropped, 0)
          }))
        }), timeout)

      it.effect(
        "ends a running dedicated worker with the backend's reason when its popup closes itself",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture((origin) =>
              opener(
                "Open",
                fixtureUrl(
                  origin,
                  `<button onclick="window.worker = new Worker('/worker.js')">Start</button><button onclick="window.close()">Close</button>`
                )
              )
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const popup = yield* openPopup(page)
            const started = yield* BrowserWorker.next(popup)
            yield* popup.getByText("Start").click()
            const worker = yield* started
            yield* popup.getByText("Close").click()
            const closed = yield* popup.closed
            assert.deepInclude(closed, { _tag: "PageClosed", by: "script" })
            assert.deepStrictEqual(
              yield* worker.closed,
              workerEndsWithSelfClosedPage[name as keyof typeof workerEndsWithSelfClosedPage]
            )
          })),
        timeout
      )

      it.effect("completes a click whose release closes its popup", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture((origin) =>
            opener("Open", fixtureUrl(origin, `<button onclick="window.close()">Close</button>`))
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const popup = yield* openPopup(page)
            // The button's handler runs on the release, so the page closes while the click is still being delivered
            yield* popup.getByRole("button", { name: "Close" }).click()
            assert.strictEqual((yield* popup.closed)._tag, "PageClosed")
          }))
        }), timeout)

      it.effect("completes a click whose release closes its popup with a child frame", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture((origin) =>
            opener(
              "Open",
              fixtureUrl(
                origin,
                `<iframe srcdoc="<p>Child</p>"></iframe><button onclick="window.close()">Close</button>`
              )
            )
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const popup = yield* openPopup(page)
            yield* popup.frame(popup.locator("iframe")).getByText("Child").pipe(Expect.toBeVisible)
            yield* popup.getByRole("button", { name: "Close" }).click()
            assert.strictEqual((yield* popup.closed)._tag, "PageClosed")
          }))
        }), timeout)

      it.effect("completes a check whose release closes its popup", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture((origin) =>
            opener("Open", fixtureUrl(origin, `<input type="checkbox" onclick="window.close()">`))
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const popup = yield* openPopup(page)
            yield* popup.getByRole("checkbox").check()
            assert.strictEqual((yield* popup.closed)._tag, "PageClosed")
          }))
        }), timeout)

      it.effect("completes a guarded fill whose input closes its popup", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture((origin) =>
            opener(
              "Open",
              fixtureUrl(
                origin,
                `<body oninput="window.close()">Before<script>document.designMode="on"</script></body>`
              )
            )
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const popup = yield* openPopup(page)
            yield* popup.locator("body").fill("After")
            assert.strictEqual((yield* popup.closed)._tag, "PageClosed")
          }))
        }), timeout)

      it.effect(
        "completes a guarded fill whose capture listener consumes input and closes its popup",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture((origin) =>
              opener(
                "Open",
                fixtureUrl(
                  origin,
                  `<body>Before<script>
                  document.designMode = "on"
                  window.addEventListener("input", (event) => {
                    event.stopImmediatePropagation()
                    opener.document.title = document.body.innerText
                    window.close()
                  }, true)
                </script></body>`
                )
              )
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const popup = yield* openPopup(page)
              const result = yield* popup.locator("body").fill("After").pipe(Effect.result)
              assert.deepInclude(yield* popup.closed, { _tag: "PageClosed", by: "script" })
              yield* page.pipe(Expect.toHaveTitle("After"))
              assert.strictEqual(result._tag, "Success")
            }))
          }),
        timeout
      )

      it.effect(
        "completes a guarded fill whose listeners consume its events, move the caret back, and close its popup",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture((origin) =>
              opener(
                "Open",
                fixtureUrl(
                  origin,
                  `<body>Before<script>
                  document.designMode = "on"
                  window.addEventListener("beforeinput", (event) => event.stopImmediatePropagation(), true)
                  window.addEventListener("input", (event) => {
                    event.stopImmediatePropagation()
                    opener.document.title = document.body.innerText
                    getSelection().collapse(document.body, 0)
                    window.close()
                  }, true)
                </script></body>`
                )
              )
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const popup = yield* openPopup(page)
              const result = yield* popup.locator("body").fill("After").pipe(Effect.result)
              assert.deepInclude(yield* popup.closed, { _tag: "PageClosed", by: "script" })
              yield* page.pipe(Expect.toHaveTitle("After"))
              assert.strictEqual(result._tag, "Success")
            }))
          }),
        timeout
      )

      it.effect("fails a guarded fill when clearing the selection closes its popup", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture((origin) =>
            opener(
              "Open",
              fixtureUrl(
                origin,
                `<body>Before<script>
                  document.designMode = "on"
                  window.addEventListener("input", () => { opener.document.title = "text inserted" })
                  window.addEventListener("beforeinput", () => {
                    opener.document.title = "selection cleared"
                    getSelection().removeAllRanges()
                    window.close()
                  }, true)
                </script></body>`
              )
            )
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const popup = yield* openPopup(page)
            const result = yield* popup.locator("body").fill("After").pipe(Effect.result)
            const reason = yield* popup.closed
            assert.deepInclude(reason, { _tag: "PageClosed", by: "script" })
            yield* page.pipe(Expect.toHaveTitle("selection cleared"))
            assert.strictEqual(result._tag, "Failure")
            if (result._tag === "Failure") {
              assert(Target.isTargetGone(result.failure))
              assert.deepStrictEqual(result.failure.target, { _tag: "Page", id: popup.id })
              assert.deepStrictEqual(result.failure.reason, reason)
            }
          }))
        }), timeout)

      it.effect("fails a guarded fill when canceling beforeinput closes its popup", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture((origin) =>
            opener(
              "Open",
              fixtureUrl(
                origin,
                `<body>Before<script>
                  document.designMode = "on"
                  window.addEventListener("input", () => { opener.document.title = "text inserted" })
                  window.addEventListener("beforeinput", (event) => {
                    opener.document.title = "insertion canceled"
                    event.preventDefault()
                    window.close()
                  }, true)
                </script></body>`
              )
            )
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const popup = yield* openPopup(page)
            const result = yield* popup.locator("body").fill("After").pipe(Effect.result)
            const reason = yield* popup.closed
            assert.deepInclude(reason, { _tag: "PageClosed", by: "script" })
            yield* page.pipe(Expect.toHaveTitle("insertion canceled"))
            assert.strictEqual(result._tag, "Failure")
            if (result._tag === "Failure") {
              assert(Target.isTargetGone(result.failure))
              assert.deepStrictEqual(result.failure.target, { _tag: "Page", id: popup.id })
              assert.deepStrictEqual(result.failure.reason, reason)
            }
          }))
        }), timeout)

      it.effect(
        "fails a guarded fill when an editor consumes beforeinput and closes its popup",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture((origin) =>
              opener(
                "Open",
                fixtureUrl(
                  origin,
                  `<body>Before<script>
                  document.designMode = "on"
                  window.addEventListener("input", () => { opener.document.title = "text inserted" })
                  window.addEventListener("beforeinput", (event) => {
                    opener.document.title = "insertion canceled"
                    event.preventDefault()
                    event.stopImmediatePropagation()
                    document.body.append("Own text")
                    window.close()
                  }, true)
                </script></body>`
                )
              )
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const popup = yield* openPopup(page)
              const result = yield* popup.locator("body").fill("After").pipe(Effect.result)
              const reason = yield* popup.closed
              assert.deepInclude(reason, { _tag: "PageClosed", by: "script" })
              yield* page.pipe(Expect.toHaveTitle("insertion canceled"))
              assert.strictEqual(result._tag, "Failure")
              if (result._tag === "Failure") {
                assert(Target.isTargetGone(result.failure))
                assert.deepStrictEqual(result.failure.target, { _tag: "Page", id: popup.id })
                assert.deepStrictEqual(result.failure.reason, reason)
              }
            }))
          }),
        timeout
      )

      it.effect(
        "fails a guarded fill when an editor moves the caret after canceling beforeinput and closes its popup",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture((origin) =>
              opener(
                "Open",
                fixtureUrl(
                  origin,
                  `<body>Before<script>
                  document.designMode = "on"
                  window.addEventListener("input", () => { opener.document.title = "text inserted" })
                  window.addEventListener("beforeinput", (event) => {
                    opener.document.title = "insertion canceled"
                    event.preventDefault()
                    event.stopImmediatePropagation()
                    document.body.append("Own text")
                    getSelection().collapseToEnd()
                    window.close()
                  }, true)
                </script></body>`
                )
              )
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const popup = yield* openPopup(page)
              const result = yield* popup.locator("body").fill("After").pipe(Effect.result)
              const reason = yield* popup.closed
              assert.deepInclude(reason, { _tag: "PageClosed", by: "script" })
              yield* page.pipe(Expect.toHaveTitle("insertion canceled"))
              assert.strictEqual(result._tag, "Failure")
              if (result._tag === "Failure") {
                assert(Target.isTargetGone(result.failure))
                assert.deepStrictEqual(result.failure.target, { _tag: "Page", id: popup.id })
                assert.deepStrictEqual(result.failure.reason, reason)
              }
            }))
          }),
        timeout
      )

      it.effect(
        "fails a guarded fill when an editor updates its existing text after canceling beforeinput and closes its popup",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture((origin) =>
              opener(
                "Open",
                fixtureUrl(
                  origin,
                  `<body>Before<script>
                  document.designMode = "on"
                  window.addEventListener("input", () => { opener.document.title = "text inserted" })
                  window.addEventListener("beforeinput", (event) => {
                    opener.document.title = "insertion canceled"
                    event.preventDefault()
                    event.stopImmediatePropagation()
                    document.body.firstChild.appendData("After")
                    getSelection().collapseToEnd()
                    window.close()
                  }, true)
                </script></body>`
                )
              )
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const popup = yield* openPopup(page)
              const result = yield* popup.locator("body").fill("After").pipe(Effect.result)
              const reason = yield* popup.closed
              assert.deepInclude(reason, { _tag: "PageClosed", by: "script" })
              yield* page.pipe(Expect.toHaveTitle("insertion canceled"))
              assert.strictEqual(result._tag, "Failure")
              if (result._tag === "Failure") {
                assert(Target.isTargetGone(result.failure))
                assert.deepStrictEqual(result.failure.target, { _tag: "Page", id: popup.id })
                assert.deepStrictEqual(result.failure.reason, reason)
              }
            }))
          }),
        timeout
      )

      it.effect(
        "completes a guarded fill of a newline whose listeners consume its events and close its popup",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture((origin) =>
              opener(
                "Open",
                fixtureUrl(
                  origin,
                  `<body>Before<script>
                  document.designMode = "on"
                  window.addEventListener("beforeinput", (event) => event.stopImmediatePropagation(), true)
                  window.addEventListener("input", (event) => {
                    event.stopImmediatePropagation()
                    opener.document.title = document.body.innerText.includes("Before") ? "original text" : "newline inserted"
                    getSelection().collapse(document.body, 0)
                    window.close()
                  }, true)
                </script></body>`
                )
              )
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const popup = yield* openPopup(page)
              const result = yield* popup.locator("body").fill("\n").pipe(Effect.result)
              assert.deepInclude(yield* popup.closed, { _tag: "PageClosed", by: "script" })
              yield* page.pipe(Expect.toHaveTitle("newline inserted"))
              assert.strictEqual(result._tag, "Success")
            }))
          }),
        timeout
      )

      it.effect("completes a guarded fill on an open page with a custom closed getter", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<body>Before<script>
            document.designMode = "on"
            Object.defineProperty(window, "closed", { configurable: true, get: () => true })
            window.oninput = () => { document.title = document.body.innerText }
            </script></body>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const result = yield* page.locator("body").fill("After").pipe(Deadline.within("2 seconds"), Effect.result)
            assert.strictEqual((yield* page.status)._tag, "Open")
            yield* page.pipe(Expect.toHaveTitle("After"))
            assert.strictEqual(result._tag, "Success", String(result))
          }))
        }), timeout)

      it.effect(
        "reports the parsed initial popup document when the page wraps event registration",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button onclick="openEditor()">Open</button><script>
              function openEditor() {
                const popup = window.open()
                const listen = popup.addEventListener.bind(popup)
                popup.addEventListener = (type, ...args) => {
                  if (type === "beforeinput") throw new Error("unsupported listener")
                  return listen(type, ...args)
                }
              }
              </script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const popup = yield* openPopup(page)
              yield* Effect.addFinalizer(() => popup.close().pipe(Effect.orDie))
              yield* popup.status.waitFor((status) => status._tag === "Open" && status.document.readiness !== "loading")
                .pipe(Deadline.within("2 seconds"))
            }))
          }),
        timeout
      )

      it.effect(
        "fails a guarded fill when a popup editor with undo history cancels and rewrites its text",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button onclick="openEditor()">Open</button><script>
              function openEditor() {
                const popup = window.open()
                const doc = popup.document
                doc.designMode = "on"
                doc.body.focus()
                doc.execCommand("insertText", false, "Before")
                popup.addEventListener("input", () => { document.title = "input fired" }, true)
                popup.addEventListener("beforeinput", event => {
                  event.preventDefault()
                  event.stopImmediatePropagation()
                  const text = doc.body.firstChild
                  text.data = ""
                  text.appendData("After")
                  document.title = doc.queryCommandEnabled("undo") ? "canceled with undo" : "no undo"
                  popup.close()
                }, true)
              }
              </script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const popup = yield* openPopup(page)
              const result = yield* popup.locator("body").fill("After").pipe(Effect.result)
              const reason = yield* popup.closed
              yield* page.pipe(Expect.toHaveTitle("canceled with undo"))
              assert(result._tag === "Failure", String(result))
              assert(Target.isTargetGone(result.failure))
              assert.deepStrictEqual(result.failure.target, { _tag: "Page", id: popup.id })
              assert.deepStrictEqual(result.failure.reason, reason)
            }))
          }),
        timeout
      )

      it.effect(
        "settles a guarded fill when an initial popup hides editing events through a saved method",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button onclick="openEditor()">Open</button><script>
              function openEditor() {
                const popup = window.open()
                const doc = popup.document
                doc.designMode = "on"
                doc.body.focus()
                doc.execCommand("insertText", false, "Before")
                const stop = popup.Event.prototype.stopImmediatePropagation
                popup.addEventListener("beforeinput", event => stop.call(event), true)
                popup.addEventListener("input", event => {
                  stop.call(event)
                  document.title = doc.body.innerText
                  popup.close()
                }, true)
              }
              </script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const popup = yield* openPopup(page)
              yield* Effect.addFinalizer(() => popup.close().pipe(Effect.ignore))
              const result = yield* popup.locator("body").fill("After").pipe(Effect.result)
              const reason = yield* popup.closed
              assert.deepInclude(reason, { _tag: "PageClosed", by: "script" })
              yield* page.pipe(Expect.toHaveTitle("After"))
              if (
                confirmsGuardedFillHiddenBySavedEventMethod[
                  name as keyof typeof confirmsGuardedFillHiddenBySavedEventMethod
                ] ?? true
              ) {
                assert.strictEqual(result._tag, "Success", String(result))
              } else {
                assert(result._tag === "Failure", String(result))
                assert(Target.isTargetGone(result.failure))
                assert.deepStrictEqual(result.failure.target, { _tag: "Page", id: popup.id })
                assert.deepStrictEqual(result.failure.reason, reason)
              }
            }))
          }),
        timeout
      )

      it.effect(
        "completes guarded text and newline fills in an initial popup with undo history and restores stopImmediatePropagation",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<button onclick="openEditor()">Open</button><script>
              let opened = 0
              function openEditor() {
                opened++
                const popup = window.open()
                const doc = popup.document
                doc.designMode = "on"
                doc.body.focus()
                doc.execCommand("insertText", false, "Before")
                if (opened === 1) {
                  popup.addEventListener("beforeinput", (event) => {
                    event.stopImmediatePropagation()
                  }, true)
                  popup.addEventListener("input", (event) => {
                    event.stopImmediatePropagation()
                    document.title = doc.body.innerText === "After" && doc.queryCommandEnabled("undo")
                      ? "text inserted"
                      : "unexpected text"
                    popup.close()
                  }, true)
                  return
                }
                const proto = popup.Event.prototype
                const original = Object.getOwnPropertyDescriptor(proto, "stopImmediatePropagation")
                let mode = "text"
                let threw = false
                popup.__guardCheck = {
                  setMode: (next) => { mode = next },
                  threw: () => threw,
                  restored: () => {
                    const current = Object.getOwnPropertyDescriptor(proto, "stopImmediatePropagation")
                    return current !== undefined &&
                      current.value === original.value &&
                      current.configurable === original.configurable &&
                      current.enumerable === original.enumerable &&
                      current.writable === original.writable
                  }
                }
                popup.addEventListener("beforeinput", (event) => {
                  event.stopImmediatePropagation()
                  if (mode === "throw") {
                    threw = true
                    throw new Error("beforeinput listener failed")
                  }
                }, true)
                popup.addEventListener("input", (event) => {
                  event.stopImmediatePropagation()
                  if (mode === "newline") {
                    document.title = !doc.body.innerText.includes("Thrown") &&
                        !doc.body.innerText.includes("During") &&
                        doc.queryCommandEnabled("undo")
                      ? "newline inserted"
                      : "unexpected newline"
                    popup.close()
                  }
                }, true)
              }
              </script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)

              const first = yield* openPopup(page)
              yield* Effect.addFinalizer(() => first.close().pipe(Effect.ignore))
              const textResult = yield* first.locator("body").fill("After").pipe(Effect.result)
              assert.deepInclude(yield* first.closed, { _tag: "PageClosed", by: "script" })
              yield* page.pipe(Expect.toHaveTitle("text inserted"))
              assert.strictEqual(textResult._tag, "Success", String(textResult))

              yield* page.context.pages.waitFor((pages) => pages.every((other) => other.id === page.id))
              const second = yield* openPopup(page)
              yield* Effect.addFinalizer(() => second.close().pipe(Effect.ignore))

              const duringResult = yield* second.locator("body").fill("During").pipe(Effect.result)
              assert.strictEqual(duringResult._tag, "Success", String(duringResult))
              assert.strictEqual(
                yield* second.evaluateInMainWorld(() => (window as any).__guardCheck.restored()),
                true
              )

              yield* second.evaluateInMainWorld(() => {
                ;(window as any).__guardCheck.setMode("throw")
              })
              const throwResult = yield* second.locator("body").fill("Thrown").pipe(Effect.result)
              assert.strictEqual(throwResult._tag, "Success", String(throwResult))
              assert.deepStrictEqual(
                yield* second.evaluateInMainWorld(() => ({
                  threw: (window as any).__guardCheck.threw(),
                  restored: (window as any).__guardCheck.restored()
                })),
                { threw: true, restored: true }
              )

              yield* second.evaluateInMainWorld(() => {
                ;(window as any).__guardCheck.setMode("newline")
              })
              const newlineResult = yield* second.locator("body").fill("\n").pipe(Effect.result)
              assert.deepInclude(yield* second.closed, { _tag: "PageClosed", by: "script" })
              yield* page.pipe(Expect.toHaveTitle("newline inserted"))
              assert.strictEqual(newlineResult._tag, "Success", String(newlineResult))
            }))
          }),
        timeout
      )

      it.effect("completes a date clear whose input closes its popup", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture((origin) =>
            opener(
              "Open",
              fixtureUrl(
                origin,
                `<input type="date" value="2026-12-15" oninput="opener.document.title = this.value || 'cleared'; window.close()">`
              )
            )
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const popup = yield* openPopup(page)
            const result = yield* popup.locator("input").clear().pipe(Effect.result)
            assert.deepInclude(yield* popup.closed, { _tag: "PageClosed", by: "script" })
            yield* page.pipe(Expect.toHaveTitle("cleared"))
            assert.strictEqual(result._tag, "Success")
          }))
        }), timeout)

      it.effect("fails a guarded clear when clearing the selection closes its popup", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture((origin) =>
            opener(
              "Open",
              fixtureUrl(
                origin,
                `<body>Before<script>
                  document.designMode = "on"
                  window.addEventListener("input", () => { opener.document.title = "contents deleted" })
                  window.addEventListener("beforeinput", () => {
                    opener.document.title = "selection cleared"
                    getSelection().removeAllRanges()
                    window.close()
                  }, true)
                </script></body>`
              )
            )
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const popup = yield* openPopup(page)
            const result = yield* popup.locator("body").clear().pipe(Effect.result)
            const reason = yield* popup.closed
            assert.deepInclude(reason, { _tag: "PageClosed", by: "script" })
            yield* page.pipe(Expect.toHaveTitle("selection cleared"))
            assert.strictEqual(result._tag, "Failure")
            if (result._tag === "Failure") {
              assert(Target.isTargetGone(result.failure))
              assert.deepStrictEqual(result.failure.target, { _tag: "Page", id: popup.id })
              assert.deepStrictEqual(result.failure.reason, reason)
            }
          }))
        }), timeout)

      it.effect("fails a click whose press closes its popup only as the popup's close", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture((origin) =>
            opener("Open", fixtureUrl(origin, `<button onmousedown="window.close()">Close</button>`))
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const popup = yield* openPopup(page)
            // Firefox and stock WebKit close the page on the press, before the release reaches it, and the click
            // fails with the page's close. Chromium closes it only after the release it has already been sent, which
            // the page then takes, so the click completes there. Either way it never fails as the protocol's error
            const failure = yield* popup.getByRole("button", { name: "Close" }).click().pipe(
              Effect.as(undefined),
              Effect.catch((error) => Effect.succeed(error))
            )
            if (failure !== undefined) {
              assert.isTrue(failure._tag === "TargetGone" && failure.target._tag === "Page", failure.message)
            }
            assert.strictEqual((yield* popup.closed)._tag, "PageClosed")
          }))
        }), timeout)

      it.effect(
        "keeps a popup's opener rendering: on Firefox as launched, on Chromium by default, elsewhere with focus emulated",
        () =>
          Effect.gen(function*() {
            if (yield* popupsRefused()) return
            const { origin, url } = yield* fixture((origin) =>
              opener("Open", `${origin}/child`) +
              `<button onclick="document.getElementById('out').textContent = 'clicked'">After</button><p id="out">not yet</p>`
            )
            // Firefox opens the popup as a window, so its opener stays in front of its own (QUIRKS.md, Q71); Chromium
            // opens it as a tab over its opener, which renders nothing unless focus is emulated, as it is by default (Q19)
            const act = (focus: "system" | "emulated" | undefined) =>
              Effect.scoped(Effect.gen(function*() {
                const context = yield* Browser.newContext(focus === undefined ? {} : { focus })
                const page = yield* context.newPage
                yield* page.goto(url)
                const popup = yield* Popup.next(page, { url: `${origin}/child` })
                yield* page.getByText("Open").click()
                yield* popup
                return yield* page.getByText("After").click().pipe(
                  Effect.andThen(page.getByText("clicked", { exact: true }).pipe(Expect.toBeVisible)),
                  Deadline.within("5 seconds"),
                  Effect.exit
                )
              }))
            if (name === "Firefox") {
              assert.isTrue(Exit.isSuccess(yield* act("system")))
            } else {
              const unemulated = yield* act("system")
              if (name === "Chromium") {
                assert(Exit.isFailure(unemulated))
                const error = Option.getOrThrow(Exit.findErrorOption(unemulated))
                assert(Deadline.isTimeout(error), String(error))
                assert.include(Option.getOrElse(error.hint, () => ""), `focus: "emulated"`)
                assert.isTrue(Exit.isSuccess(yield* act(undefined)))
              }
              assert.isTrue(Exit.isSuccess(yield* act("emulated")))
            }
          }),
        timeout
      )

      it.effect("matches a popup by the URL it was opened for, among two", () =>
        Effect.gen(function*() {
          if (yield* popupsRefused()) return
          const { origin, url } = yield* fixture((origin) =>
            opener("First", fixtureUrl(origin, "<title>First</title>")) + opener("Second", `${origin}/child?second`)
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const second = yield* Popup.next(page, { url: `${origin}/child*` })
            yield* page.getByText("First").click()
            // The opener of a popup may be in the background now, rendering nothing: bring it back, explicitly
            yield* page.activate
            yield* page.getByText("Second").click()
            const popup = yield* second
            const at = yield* popup.url.waitFor((each) => each.includes("/child"))
            assert.strictEqual(at, `${origin}/child?second`)
            assert.strictEqual((yield* Popup.history(page)).entries.length, 2)
            assert.strictEqual((yield* Popup.history(page, { url: `${origin}/child*` })).entries.length, 1)
          }))
        }), timeout)

      it.effect("reports a popup's initial about:blank document as complete", () =>
        Effect.gen(function*() {
          if (yield* popupsRefused()) return
          const { url } = yield* fixture(() =>
            `<button onclick="window.open('about:blank')">Blank</button><button onclick="window.open()">Empty</button>` +
            `<button onclick="window.open('about:blank', '_blank', 'noopener')">Unlinked</button>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            // Chromium attaches a noopener popup once its document has loaded, and replays the load event it missed
            for (const name of ["Blank", "Empty", "Unlinked"]) {
              const popups = yield* Popup.next(page)
              yield* page.activate
              yield* page.getByText(name).click()
              const popup = yield* popups
              const status = yield* popup.status.waitFor((status) =>
                status._tag === "Open" && status.document.readiness === "complete"
              ).pipe(Deadline.within("1 second"))
              assert(status._tag === "Open", name)
              assert.strictEqual(status.url, "about:blank", name)
            }
          }))
        }), timeout)

      it.effect("reports a new page's initial about:blank document as complete", () =>
        Effect.gen(function*() {
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const status = yield* page.status.waitFor((status) =>
              status._tag === "Open" && status.document.readiness === "complete"
            ).pipe(Deadline.within("1 second"))
            assert(status._tag === "Open")
            assert.strictEqual(status.url, "about:blank")
          }))
        }), timeout)

      it.effect("names the event a late next missed", () =>
        Effect.gen(function*() {
          if (yield* popupsRefused()) return
          const { url } = yield* fixture(connect)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const first = yield* Popup.next(page)
            yield* page.getByText("Connect account").click()
            yield* first
            const late = yield* Popup.next(page).pipe(Deadline.within("300 millis"))
            const error = yield* late.pipe(Effect.flip)
            assert(Deadline.isTimeout(error), String(error))
            assert.strictEqual(error.phase, "waitingForEvent")
            const hint = Option.getOrElse(error.hint, () => "")
            assert.match(hint, /a popup came \d+ ms before Popup\.next subscribed/)
          }))
        }), timeout)

      // A real browser runs in real time, so its deadlines do too: TestClock never moves them (QUIRKS.md, Q235)
      it.effect("times an event wait out on the browser's clock, under TestClock", () =>
        Effect.gen(function*() {
          if (yield* popupsRefused()) return
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const started = performance.now()
            const wait = yield* Popup.next(page).pipe(Deadline.within("300 millis"))
            const error = yield* Effect.flip(wait)
            assert(Deadline.isTimeout(error), String(error))
            assert.strictEqual(error.phase, "waitingForEvent")
            assert.isBelow(performance.now() - started, 10_000)
          }))
        }).pipe(Effect.provide(TestClock.layer())), timeout)

      it.effect("closes a popup with the scope that acquired its opener", () =>
        Effect.gen(function*() {
          if (yield* popupsRefused()) return
          const { url } = yield* fixture(connect)
          const scope = yield* Scope.make()
          const popup = yield* Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const popups = yield* Popup.next(page)
            yield* page.getByText("Connect account").click()
            return yield* popups
          }).pipe(Scope.provide(scope))
          assert.strictEqual((yield* popup.status)._tag, "Open")
          yield* Scope.close(scope, Exit.void)
          assert.strictEqual((yield* popup.closed)._tag, "PageClosed")
        }), timeout)

      it.effect("names the page that opened a popup, until the opener closes", () =>
        Effect.gen(function*() {
          if (!(yield* supports("popups.opener"))) {
            // Never None, which would claim no page opened it (QUIRKS.md, Q212)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const error = yield* Effect.flip(Popup.opener(page))
              assert.deepInclude(error.reason, { _tag: "Unsupported", capability: "popups.opener" })
            }))
            return
          }
          const { url } = yield* fixture(connect)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            assert(Option.isNone(yield* Popup.opener(page)))
            const popups = yield* Popup.next(page)
            yield* page.getByText("Connect account").click()
            const popup = yield* popups
            const opener = yield* Popup.opener(popup)
            assert(Option.isSome(opener))
            assert.strictEqual(opener.value.id, page.id)
            yield* page.close()
            assert(Option.isNone(yield* Popup.opener(popup)))
          }))
        }), timeout)

      it.effect("fails a wait with TargetGone when its page closes", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(connect)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            // A popup's wait, or a dialog's where the backend can't say which page opened a page
            const waiting = (yield* supports("popups.opener"))
              ? Effect.asVoid(yield* Popup.next(page))
              : Effect.asVoid(yield* Dialog.next(page))
            yield* page.close()
            const error = yield* waiting.pipe(Effect.flip)
            assert(Target.isTargetGone(error), String(error))
            assert.deepStrictEqual(error.reason, new Target.PageClosed({ by: "command" }))
          }))
        }), timeout)

      it.effect("fails a pending evaluation with its page's reason when the page closes", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(connect)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            const evaluation = yield* page.evaluateInMainWorld(() => {
              ;(window as { __pending?: boolean }).__pending = true
              return new Promise(() => {})
            }).pipe(Effect.forkChild)
            // Closed only once the evaluation runs in the page
            yield* page.evaluateInMainWorld(() => (window as { __pending?: boolean }).__pending === true).pipe(
              Effect.repeat({ until: (started) => started })
            )
            yield* page.close()
            const error = yield* Fiber.join(evaluation).pipe(Effect.flip, Effect.timeout("10 seconds"))
            assert(Target.isTargetGone(error), String(error))
            assert.deepStrictEqual(error.reason, new Target.PageClosed({ by: "command" }))
          }))
        }), timeout)

      // A locator's evaluation runs in an isolated world, which the contents slice checks the refusal of
      it.effect(
        "fails a pending evaluation in a loading frame with its page's reason when the page closes",
        () =>
          Effect.gen(function*() {
            if (!(yield* supports("isolatedWorlds"))) return
            const served = yield* site
            const frameUrl = `${served.origin}/unended?pending-frame`
            // The frame's document commits but its response doesn't end until the case asks, so it keeps loading
            yield* Effect.addFinalizer(() =>
              Effect.promise(() => fetch(`${served.origin}/end?pending-frame`)).pipe(Effect.ignore)
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(fixtureUrl(served.origin, `<iframe src="${frameUrl}"></iframe>`), {
                waitUntil: "domContentLoaded"
              })
              const frame = page.frame(page.locator("iframe"))
              // The frame's initial about:blank has no title, so `:root` resolves only in `/unended`'s document,
              // which commits into the same realms as about:blank (QUIRKS.md, Q8)
              yield* frame.locator("title").pipe(Expect.toBeAttached)
              const evaluation = yield* frame.locator(":root").evaluate((root) => {
                root.setAttribute("data-pending", "")
                return new Promise<void>(() => {})
              }).pipe(Effect.forkChild)
              // Closed only once the evaluation runs in the frame
              const seen = page.evaluateInMainWorld(() => {
                const frameDocument = document.querySelector("iframe")!.contentDocument
                return {
                  url: frameDocument?.URL,
                  attributes: frameDocument?.documentElement?.getAttributeNames() ?? []
                }
              })
              yield* seen.pipe(
                Effect.repeat({
                  until: (state) => state.attributes.includes("data-pending"),
                  schedule: Schedule.spaced("50 millis")
                }),
                Effect.timeoutOrElse({
                  duration: "5 seconds",
                  orElse: () =>
                    Effect.flatMap(seen, (state) =>
                      Effect.die(
                        new Error(
                          `the evaluation never marked the frame's root: the frame's document is ${state.url}, its root's attributes [${
                            state.attributes.join(", ")
                          }]`
                        )
                      ))
                })
              )
              yield* page.close()
              const error = yield* Fiber.join(evaluation).pipe(Effect.flip, Effect.timeout("10 seconds"))
              assert(Target.isTargetGone(error), String(error))
              assert.deepStrictEqual(error.reason, new Target.PageClosed({ by: "command" }))
            }))
          }),
        timeout
      )

      it.effect(
        "fails a pending evaluation with BrowserClosed when the browser's scope closes",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(connect)
            const holder = yield* Scope.make()
            const browserScope = yield* Scope.make()
            yield* Effect.addFinalizer(() => Scope.close(holder, Exit.void))
            yield* Effect.addFinalizer(() => Scope.close(browserScope, Exit.void))
            const services = yield* Layer.buildWithScope(Layer.fresh(backend), browserScope)
            const page = yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(url, { waitUntil: "load" })
              return page
            }).pipe(Scope.provide(holder), Effect.provideContext(services))
            const evaluation = yield* page.evaluateInMainWorld(() => {
              ;(window as { __pending?: boolean }).__pending = true
              return new Promise(() => {})
            }).pipe(Effect.forkChild)
            yield* page.evaluateInMainWorld(() => (window as { __pending?: boolean }).__pending === true).pipe(
              Effect.repeat({ until: (started) => started })
            )
            yield* Scope.close(browserScope, Exit.void)
            const error = yield* Fiber.join(evaluation).pipe(Effect.flip, Effect.timeout("10 seconds"))
            assert(Target.isTargetGone(error), String(error))
            assert.deepStrictEqual(error.reason, new Target.BrowserClosed({}))
          }),
        timeout
      )

      it.effect(
        "ends a context and a page still held with BrowserClosed when the browser's scope closes",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(connect)
            // Held past the browser's own scope, so only the browser closing ends them
            const holder = yield* Scope.make()
            const browserScope = yield* Scope.make()
            // Fresh, so the browser is its own and not the suite's shared one
            const services = yield* Layer.buildWithScope(Layer.fresh(backend), browserScope)
            const held = yield* Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const defaultContext = yield* browser.defaultContext.control
              const context = yield* Browser.newContext()
              const page = yield* context.newPage
              yield* page.goto(url)
              return { defaultContext, context, page }
            }).pipe(Scope.provide(holder), Effect.provideContext(services))
            yield* Scope.close(browserScope, Exit.void)
            const reasons = yield* Effect.all({
              defaultContext: held.defaultContext.closed,
              context: held.context.closed,
              page: held.page.closed
            }).pipe(Effect.timeout("10 seconds"), Effect.exit)
            yield* Scope.close(holder, Exit.void).pipe(Effect.timeout("10 seconds"), Effect.ignore)
            assert(Exit.isSuccess(reasons), `closed didn't resolve: ${String(reasons)}`)
            assert.strictEqual(reasons.value.defaultContext._tag, "BrowserClosed")
            assert.strictEqual(reasons.value.context._tag, "BrowserClosed")
            assert.strictEqual(reasons.value.page._tag, "BrowserClosed")
          }),
        timeout
      )

      it.effect(
        "reports a dialog the policy decides, as a Dialog, an AutoResolution, and its DialogClose",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() => asking("confirm('Sure?')"))
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const dialogs = yield* Dialog.next(page)
              const decisions = yield* AutoResolution.next(page)
              const closes = yield* DialogClose.next(page.context)
              yield* page.getByText("Ask").click()
              const dialog = yield* dialogs
              // A backend that can't say a dialog's kind says it's unknown (QUIRKS.md, Q206)
              const kind = (yield* supports("prompts.kind")) ? "Confirm" : "Unknown"
              assert(dialog._tag === kind)
              assert.strictEqual(dialog.message, "Sure?")
              const decided = yield* decisions
              assert.deepStrictEqual(decided.subject, { _tag: "Dialog", kind, message: "Sure?" })
              assert.strictEqual(decided.decision, "dismiss")
              assert.deepStrictEqual(decided.policy, { _tag: "ContextOption", name: "dialogs", value: "dismiss" })
              yield* page.getByText("false", { exact: true }).pipe(Expect.toBeVisible)
              assert.strictEqual((yield* AutoResolution.history(page.context)).entries.length, 1)
              const close = yield* closes
              assert.strictEqual(close.dialog.id, dialog.id)
              assert.deepStrictEqual(close.outcome, { _tag: "Dismissed" })
              assert.deepStrictEqual(close.decidedBy, { _tag: "Policy", policy: decided.policy })
            }))
          }),
        timeout
      )

      it.effect("leaves a dialog to the policy when its handler fails", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() => asking("confirm('Sure?')"))
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const handler = yield* Dialog.handle(page, () => Effect.fail("no answer"))
            const decisions = yield* AutoResolution.next(page)
            yield* page.getByText("Ask").click()
            assert.strictEqual((yield* decisions).decision, "dismiss")
            yield* page.getByText("false", { exact: true }).pipe(Expect.toBeVisible)
            assert.strictEqual(yield* handler.handled, 0)
          }))
        }), timeout)

      it.effect(
        "leaves a dialog to the policy when its handler's decision can't be applied",
        () =>
          Effect.gen(function*() {
            // Only a dialog whose kind isn't known can be given text it doesn't take (QUIRKS.md, Q206)
            if (yield* supports("prompts.kind")) return
            const { url } = yield* fixture(() => asking("confirm('Sure?')"))
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              yield* Dialog.handle(
                page,
                (dialog) => dialog._tag === "Unknown" ? dialog.respond("typed") : Dialog.acceptAll(dialog)
              )
              const decisions = yield* AutoResolution.next(page)
              yield* page.getByText("Ask").click()
              assert.strictEqual((yield* decisions).decision, "dismiss")
              yield* page.getByText("false", { exact: true }).pipe(Expect.toBeVisible)
            }))
          }),
        timeout
      )

      it.effect(
        "asks the latest handler, and the one before once it is removed, each named by its DialogClose",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() => asking("confirm('Sure?')"))
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const accepting = yield* Dialog.handle(page, Dialog.acceptAll)
              const declining = yield* Dialog.handle(page, Dialog.dismissAll)
              yield* page.getByText("Ask").click()
              yield* page.getByText("false", { exact: true }).pipe(Expect.toBeVisible)
              yield* declining.remove
              yield* page.getByText("Ask").click()
              yield* page.getByText("true", { exact: true }).pipe(Expect.toBeVisible)
              assert.deepStrictEqual([yield* declining.handled, yield* accepting.handled], [1, 1])
              assert.strictEqual((yield* AutoResolution.history(page)).entries.length, 0)
              const closes = yield* DialogClose.history(page)
              assert.deepStrictEqual(
                closes.entries.map((close) => [close.outcome, close.decidedBy]),
                [[{ _tag: "Dismissed" }, { _tag: "Handler" }], [{ _tag: "Accepted", text: Option.none() }, {
                  _tag: "Handler"
                }]]
              )
            }))
          }),
        timeout
      )

      it.effect(
        "ends a stream when its page closes, with every dialog, which encode as data",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() => asking("(alert('one'), confirm('two'))"))
            const kinds = yield* supports("prompts.kind")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const dialogs = yield* Dialog.stream(page)
              const collected = yield* Stream.runCollect(dialogs).pipe(Effect.forkChild)
              yield* page.getByText("Ask").click()
              yield* page.getByText("false", { exact: true }).pipe(Expect.toBeVisible)
              const history = yield* Dialog.history(page)
              const encoded = Schema.encodeUnknownSync(Subscription.History(Dialog.Dialog))(history)
              assert.deepStrictEqual(
                (encoded as { entries: ReadonlyArray<{ _tag: string; message: string }> }).entries.map((each) => [
                  each._tag,
                  each.message
                ]),
                kinds ? [["Alert", "one"], ["Confirm", "two"]] : [["Unknown", "one"], ["Unknown", "two"]]
              )
              yield* page.close()
              const all = yield* Fiber.join(collected)
              assert.deepStrictEqual(
                Array.from(all).map((each) => each._tag),
                kinds ? ["Alert", "Confirm"] : ["Unknown", "Unknown"]
              )
            }))
          }),
        timeout
      )

      it.effect(
        "returns from a script that raises an alert in a popup it opens, with the network recorded",
        () =>
          Effect.gen(function*() {
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage()
              // Recording the network keeps response bodies, which a new page is configured for as it attaches
              yield* Trace.record(page.context, {
                screenshots: "off",
                screencast: "off",
                domSnapshots: false,
                network: true
              })
              const closes = yield* DialogClose.next(page.context)
              // The popup is about:blank in the opener's process, so the alert holds the script until it is answered
              const evaluated = page.evaluateInMainWorld(() => {
                const popup = window.open("")!
                popup.alert("hello")
                popup.close()
                return 1
              }).pipe(Page.withUserGesture)
              if (!(answersAlertInSameProcessPopup[name as keyof typeof answersAlertInSameProcessPopup] ?? true)) {
                const error = yield* evaluated.pipe(Deadline.within("1 second"), Effect.flip)
                assert(Deadline.isTimeout(error), String(error))
                return
              }
              const returned = yield* evaluated
              assert.strictEqual(returned, 1)
              const close = yield* closes
              assert.strictEqual(close.dialog.message, "hello")
              assert.strictEqual(close.decidedBy._tag, "Policy")
            }))
          }),
        timeout
      )

      it.effect("fails at once on a page whose dialog nothing will decide", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() => asking("confirm('Stop?')"))
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage({ dialogs: "leaveOpen" })
            yield* page.goto(url)
            const clicked = Date.now()
            const error = yield* page.getByText("Ask").click().pipe(Effect.flip)
            // The page can't confirm a release while its dialog is open, so the click doesn't wait to try
            assert.isBelow(Date.now() - clicked, 1000)
            assert(Locator.isLocatorError(error), String(error))
            assert(error.reason._tag === "PromptBlocking", String(error))
            assert.strictEqual(error.reason.kind, (yield* supports("prompts.kind")) ? "confirm" : "unknown")
            assert.strictEqual(error.reason.text, "Stop?")
            assert.strictEqual(error.diagnostics.dispatch._tag, "MayHaveBeenSent")
            const started = Date.now()
            const read = yield* page.title.pipe(Effect.flip)
            assert(Page.isPageError(read) && read.reason._tag === "PromptBlocking", String(read))
            assert.isBelow(Date.now() - started, 2000)
          }))
        }), timeout)

      it.effect("fails a stream that falls more than its capacity behind", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() => asking("(alert('one'), alert('two'), alert('three'))"))
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const dialogs = yield* Dialog.stream(page).pipe(Subscription.withCapacity(1))
            yield* page.getByText("Ask").click()
            yield* page.getByText("undefined", { exact: true }).pipe(Expect.toBeVisible)
            const error = yield* Stream.runCollect(dialogs).pipe(Effect.flip)
            assert(Subscription.isEventOverflow(error), String(error))
            assert.strictEqual(error.bound, 1)
          }))
        }), timeout)
    })
  })
