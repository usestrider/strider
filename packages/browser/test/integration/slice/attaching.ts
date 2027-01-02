/**
 * The seventh slice: attaching and access, through the public API. Access on every backend, through a
 * launched browser's own first tab and its default context; call site 7 on Chromium and Firefox, against a browser
 * the test starts with two tabs and a layer attaches to; and Firefox's one session.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, layer } from "@effect/vitest"
import {
  Browser,
  Deadline,
  Dialog,
  Expect,
  Har,
  type Locator,
  NetworkRequestEnd,
  Page,
  Popup,
  Route,
  Target,
  type UserContext
} from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Equal from "effect/Equal"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Socket from "effect/socket/Socket"
import * as ChromiumLauncher from "../../../src/internal/chromiumLauncher.ts"
import * as DevToolsActivePort from "../../../src/internal/devToolsActivePort.ts"
import * as FirefoxLauncher from "../../../src/internal/firefoxLauncher.ts"
import * as Launch from "../../../src/internal/launch.ts"
import { site, tlsSite } from "../adapter/harness.ts"
import { chromium, firefox } from "../browsers.ts"
import { supports } from "./capabilities.ts"

const timeout = 60_000

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`

/** A tab with a heading and a button that reports whether its analytics call went through. */
const tabUrl = (origin: string, heading: string) =>
  fixtureUrl(
    origin,
    `<h1>${heading}</h1><button onclick="fetch('/analytics/hit').then(() => { document.getElementById('out').textContent = 'sent' }, () => { document.getElementById('out').textContent = 'blocked' })">Refresh</button><p id="out">waiting</p>`
  )

/** The reason a failed effect gave. */
const reasonOf = <A, E>(exit: Exit.Exit<A, E>) => {
  assert.isTrue(Exit.isFailure(exit), "expected a failure")
  return (Exit.isFailure(exit) ? Option.getOrUndefined(Exit.findErrorOption(exit)) : undefined) as
    | { readonly _tag: string; readonly reason?: { readonly _tag: string; readonly hint?: string } }
    | undefined
}

/** How a backend is started for attaching: its endpoint, and the layer that attaches to it. */
export interface Attachable {
  readonly start: (
    first: string,
    second: string
  ) => Effect.Effect<
    { readonly endpoint: string; readonly layer: Layer.Layer<Browser.Browser, unknown> },
    unknown,
    Scope.Scope | FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
  >
}

/** Chromium with a debugging port, two tabs, attached through its HTTP endpoint. */
export const chromiumAttachable = (
  layerConnect: (endpoint: string) => Layer.Layer<Browser.Browser, unknown, Socket.WebSocketConstructor>
): Attachable => ({
  start: Effect.fnUntraced(function*(first: string, second: string) {
    const fs = yield* FileSystem.FileSystem
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "strider-attach-" })
    // Headless Chromium takes one URL on its command line (QUIRKS.md): the second tab is opened through its endpoint
    yield* Launch.spawn(
      chromium.executable,
      ChromiumLauncher.argsFor({ startupWindow: true, args: [first] }, dir, "port").filter((arg) =>
        arg !== "about:blank"
      ),
      dir,
      {}
    )
    const { port } = yield* DevToolsActivePort.read(dir, { timeout: "10 seconds" })
    const endpoint = `http://127.0.0.1:${port}`
    yield* Effect.promise(() => fetch(`${endpoint}/json/new?${encodeURIComponent(second)}`, { method: "PUT" }))
    return { endpoint, layer: layerConnect(endpoint).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor)) }
  })
})

/** Firefox with its remote agent, two tabs from its command line. */
export const firefoxAttachable = (
  layerConnect: (endpoint: string) => Layer.Layer<Browser.Browser, unknown, Socket.WebSocketConstructor>
): Attachable => ({
  start: Effect.fnUntraced(function*(first: string, second: string) {
    const fs = yield* FileSystem.FileSystem
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "strider-attach-" })
    yield* fs.writeFileString(`${dir}/user.js`, FirefoxLauncher.userJs(FirefoxLauncher.profilePrefs.automation))
    const launched = yield* Launch.spawn(
      firefox.executable,
      ["--headless", "--remote-debugging-port=0", "--no-remote", "--profile", dir, first, second],
      dir,
      {}
    )
    const listening = yield* launched.stderrLine(/WebDriver BiDi listening on (ws:\/\/\S+)/)
    const endpoint = Option.getOrThrow(listening)[1]!
    return { endpoint, layer: layerConnect(endpoint).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor)) }
  })
})

/** A page's handle by the heading in its URL, once the browser has a page there: adopted tabs may still be loading. */
const byHeading = Effect.fnUntraced(function*(browser: Browser.Browser, heading: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    for (const page of yield* browser.pages) {
      const url = yield* page.url.pipe(Effect.timeoutOption("100 millis"))
      if (Option.isSome(url) && url.value.includes(encodeURIComponent(`<h1>${heading}</h1>`))) return page
    }
    yield* Effect.sleep("100 millis")
  }
  return yield* Effect.die(new Error(`No page shows ${heading}`))
})

export const attaching = (
  name: "Chromium" | "Firefox" | "WebKit",
  backend: Layer.Layer<Browser.Browser, unknown>,
  attachable: Option.Option<Attachable>,
  persistent: Option.Option<(userDataDir: string) => Layer.Layer<Browser.Browser, unknown>> = Option.none()
) =>
  describe(`${name} attaching`, () => {
    layer(Layer.mergeAll(backend, NodeServices.layer, NodeSocket.layerWebSocketConstructor), {
      excludeTestServices: true,
      timeout
    })((it) => {
      // ── Access, on every backend ──

      it.effect("lists the browser's pages, and controls one it didn't open for a scope", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const browser = yield* Browser.Browser
          yield* Effect.scoped(Effect.gen(function*() {
            const ours = yield* Browser.newPage()
            const pages = yield* browser.pages
            assert.isTrue(pages.some((page) => Equal.equals(page, ours)))
            // The launched browser's own first tab: observed, so it has no locators
            const first = (yield* browser.defaultContext.pages)[0]!
            assert.isFalse("getByRole" in first)
            assert.isTrue(pages.some((page) => Equal.equals(page, first)))
            let kept: Page.Page | undefined
            yield* Effect.scoped(Effect.gen(function*() {
              const tab = yield* first.control
              assert.isTrue(Equal.equals(tab, first))
              // A tab in the background renders about a frame a second on Firefox, too seldom to act on (Q71)
              yield* tab.activate
              yield* tab.goto(tabUrl(origin, "Initial"))
              const blocked = yield* tab.route(`${origin}/analytics/**`, () => Route.abort())
              yield* tab.getByRole("button", { name: "Refresh" }).click()
              yield* tab.locator("#out").pipe(Expect.toHaveText("blocked"))
              assert.strictEqual(yield* blocked.hits, 1)
              assert.isFalse(yield* tab.getByRole("heading").isEditable)
              kept = tab
            }))
            // Released: what the grant gave fails, and the page stays open
            const read = reasonOf(yield* Effect.exit(kept!.getByRole("heading").readText))
            assert.deepInclude(read, { _tag: "TargetGone" })
            assert.deepStrictEqual((read as unknown as Target.TargetGone).reason, new Target.AccessReleased({}))
            const selected = reasonOf(yield* Effect.exit(kept!.getByRole("heading").selectText()))
            assert.deepStrictEqual((selected as unknown as Target.TargetGone).reason, new Target.AccessReleased({}))
            const viewport = reasonOf(yield* Effect.exit(kept!.viewportSize))
            assert.deepStrictEqual((viewport as unknown as Target.TargetGone).reason, new Target.AccessReleased({}))
            const editable = reasonOf(yield* Effect.exit(kept!.getByRole("heading").isEditable))
            assert.deepStrictEqual((editable as unknown as Target.TargetGone).reason, new Target.AccessReleased({}))
            for (const matcher of [Expect.toBeAttached, Expect.toBeDetached]) {
              const attachment = reasonOf(yield* Effect.exit(kept!.getByRole("heading").pipe(matcher)))
              assert.deepStrictEqual((attachment as unknown as Target.TargetGone).reason, new Target.AccessReleased({}))
            }
            const navigated = reasonOf(yield* Effect.exit(kept!.reload()))
            assert.deepStrictEqual((navigated as unknown as Target.TargetGone).reason, new Target.AccessReleased({}))
            const replaced = reasonOf(yield* Effect.exit(kept!.setContent("<title>Forbidden</title>")))
            assert.deepStrictEqual((replaced as unknown as Target.TargetGone).reason, new Target.AccessReleased({}))
            const routed = reasonOf(
              yield* Effect.exit(Effect.scoped(kept!.route("**", () => Route.abort())))
            )
            // A declaration too: every member declares TargetGone (QUIRKS.md, Q143)
            assert.deepStrictEqual((routed as unknown as Target.TargetGone).reason, new Target.AccessReleased({}))
            assert.strictEqual((yield* first.status)._tag, "Open")
            // A grant's declarations go with it: the analytics call goes through now
            yield* Effect.scoped(Effect.gen(function*() {
              const reader = yield* first.inspect
              assert.deepStrictEqual(yield* reader.viewportSize, Option.none())
              assert.strictEqual(yield* reader.getByRole("heading").readText, "Initial")
              assert.isFalse(yield* reader.getByRole("heading").isEditable)
              const tab = yield* first.control
              yield* tab.activate
              yield* tab.getByRole("button", { name: "Refresh" }).click()
              yield* tab.locator("#out").pipe(Expect.toHaveText("sent"))
            }))
          }))
        }), timeout)

      it.effect(
        "controls the default context for a scope, and leaves its dialogs to whoever decides them",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const browser = yield* Browser.Browser
            let context: UserContext.UserContext | undefined
            let page: Page.Page | undefined
            yield* Effect.scoped(Effect.gen(function*() {
              context = yield* browser.defaultContext.control
              yield* context.cookies.set({ name: "who", value: "me", scope: { url: origin } })
              page = yield* context.newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  `<p id="cookie"></p><script>document.getElementById('cookie').textContent = document.cookie</script>`
                )
              )
              yield* page.locator("#cookie").pipe(Expect.toHaveText("who=me"))
              // The default context has no dialog policy: a dialog waits for a handler or the user
              const dialogs = yield* Dialog.next(page)
              yield* page.evaluateInMainWorld(() => {
                setTimeout(() => alert("hello"), 50)
              })
              const dialog = yield* dialogs
              // A backend that can't say a dialog's kind says it's unknown (QUIRKS.md, Q206)
              assert.strictEqual(dialog._tag, (yield* supports("prompts.kind")) ? "Alert" : "Unknown")
              yield* Effect.sleep("300 millis")
              const status = yield* page.status
              assert.isTrue(status._tag === "Open" && Option.isSome(status.prompt))
              const blocked = reasonOf(yield* Effect.exit(page.getByRole("heading").readText))
              assert.strictEqual((blocked as unknown as Locator.LocatorError).reason._tag, "PromptBlocking")
            }))
            // Released: the page the grant made closed with its scope, and the context's members fail with
            // TargetGone; the scope waited for the page's close (QUIRKS.md, Q135 and Q143)
            yield* page!.closed.pipe(Effect.timeout("10 seconds"))
            const listed = reasonOf(yield* Effect.exit(context!.cookies.list))
            assert.deepStrictEqual((listed as unknown as Target.TargetGone).reason, new Target.AccessReleased({}))
            yield* Effect.scoped(Effect.flatMap(browser.defaultContext.control, (again) => again.cookies.clear))
          }),
        timeout
      )

      // ── A clock on a page Strider didn't open ──

      // WebKit refuses `page.back()`
      if (name !== "WebKit") {
        /** A page with a dedicated worker, which `ask` has tell its year. */
        const workerPage = `<h1>Clock</h1><script>const worker = new Worker(URL.createObjectURL(new Blob(
          ["onmessage = () => postMessage(new Date().getUTCFullYear())"], { type: "text/javascript" })))
          window.ask = () => new Promise((resolve) => {
            worker.onmessage = (event) => resolve(event.data)
            worker.postMessage(0)
          })</script>`
        // Firefox runs no clock in workers
        const workers = name !== "Firefox"

        /**
         * Installs a clock on a page while an earlier document of it is cached, and restores that one: the year it and
         * its worker are in.
         */
        const restoredYears = Effect.fnUntraced(
          function*(tab: Page.Page, again: Effect.Effect<unknown, unknown, Scope.Scope>) {
            const { origin } = yield* site
            yield* tab.goto(fixtureUrl(origin, workerPage), { waitUntil: "load" })
            const ask = tab.evaluateInMainWorld(() => (Reflect.get(window, "ask") as () => Promise<number>)())
            // The worker has answered before its page is cached: one still starting then may never answer once the page is
            // restored, with a clock or without
            yield* ask
            yield* tab.goto(fixtureUrl(origin, "<h1>Next</h1>"), { waitUntil: "load" })
            yield* tab.clock.install({ mode: "fixed", at: "2000-01-01T00:00:00Z" }, { workers })
            yield* again
            assert.strictEqual(Option.getOrThrow(yield* tab.back())._tag, "Restored")
            const year = yield* tab.evaluateInMainWorld(() => new Date().getUTCFullYear())
            const inWorker = workers ? yield* ask : year
            return [year, inWorker]
          }
        )

        // Each in a browser of its own, since control of the default context outlasts the case that took it
        it.effect(
          "brings a restored page to a clock installed with control of just the page",
          () =>
            Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const first = (yield* browser.defaultContext.pages)[0]!
              const tab = yield* first.control
              assert.deepStrictEqual(yield* restoredYears(tab, Effect.void), [2000, 2000])
            }).pipe(Effect.scoped, Effect.provide(Layer.fresh(backend))),
          timeout
        )

        it.effect("keeps a page's clock when the page is controlled and inspected again", () =>
          Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const context = yield* browser.defaultContext.control
            const first = (yield* context.pages)[0]!
            const tab = yield* first.control
            const again = Effect.andThen(first.control, first.inspect)
            assert.deepStrictEqual(yield* restoredYears(tab, again), [2000, 2000])
          }).pipe(Effect.scoped, Effect.provide(Layer.fresh(backend))), timeout)
      }

      // ── A page Strider didn't open, driven straight away ──

      if (Option.isSome(persistent)) {
        const launchPersistent = persistent.value
        const adopted = `data:text/html,${encodeURIComponent("<h1>Adopted</h1>")}`

        it.effect("records a persistent profile's first navigation in a context HAR", () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const fs = yield* FileSystem.FileSystem
            const dir = yield* fs.makeTempDirectoryScoped({ prefix: "strider-profile-" })
            const url = fixtureUrl(origin, "<h1>Recorded</h1>")
            const out = `${dir}/first.har`
            yield* Effect.scoped(Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const context = yield* browser.defaultContext.control
              const tab = (yield* context.pages)[0]!
              const har = yield* Har.record(context, { content: "embed", url, inFlightAtStop: "wait" })
              yield* tab.goto(url)
              yield* har.entries.waitFor((count) => count === 1)
              yield* har.exportHar(out)
              const entries = JSON.parse(yield* fs.readFileString(out)).log.entries
              assert.strictEqual(entries.length, 1)
              assert.strictEqual(entries[0].request.url, url)
              assert.strictEqual(entries[0].response.status, 200)
              assert.strictEqual(entries[0].response.content.text, "<h1>Recorded</h1>")
            })).pipe(Effect.provide(launchPersistent(dir)))
          }), timeout)

        it.effect("navigates a persistent profile's first tab as soon as it's listed", () =>
          Effect.gen(function*() {
            const fs = yield* FileSystem.FileSystem
            const dir = yield* fs.makeTempDirectoryScoped({ prefix: "strider-profile-" })
            yield* Effect.scoped(Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const context = yield* browser.defaultContext.control
              const tab = (yield* context.pages)[0]!
              yield* tab.goto(adopted, { waitUntil: "load" })
              assert.strictEqual(yield* tab.getByRole("heading").readText, "Adopted")
            })).pipe(Effect.provide(launchPersistent(dir)))
          }), timeout)

        it.effect(
          "navigates a persistent profile's first tab through a route installed as soon as it's listed",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const fs = yield* FileSystem.FileSystem
              const dir = yield* fs.makeTempDirectoryScoped({ prefix: "strider-profile-" })
              yield* Effect.scoped(Effect.gen(function*() {
                const browser = yield* Browser.Browser
                const context = yield* browser.defaultContext.control
                const tab = (yield* context.pages)[0]!
                const url = fixtureUrl(origin, "<h1>Routed</h1>")
                const routed = yield* tab.route(url, () => Route.continue)
                yield* tab.goto(url, { waitUntil: "load" })
                assert.strictEqual(yield* tab.getByRole("heading").readText, "Routed")
                assert.strictEqual(yield* routed.hits, 1)
              })).pipe(Effect.provide(launchPersistent(dir)))
            }),
          timeout
        )
      }

      // ── Attaching, where the backend can ──

      if (Option.isSome(attachable)) {
        const start = attachable.value.start

        it.effect("handles beforeunload when closing a tab immediately after attaching", () =>
          Effect.gen(function*() {
            if (!(yield* supports("close.runBeforeUnload"))) {
              return
            }
            const { origin } = yield* site
            const { layer: attached } = yield* start(tabUrl(origin, "First"), tabUrl(origin, "Second"))
            yield* Effect.scoped(Effect.gen(function*() {
              const browser = yield* Browser.Browser
              for (const observed of yield* browser.pages) {
                const tab = yield* observed.control
                yield* tab.goto(
                  fixtureUrl(
                    origin,
                    `<button>Edit</button><script>window.addEventListener("beforeunload", (e) => { e.preventDefault(); e.returnValue = "" })</script>`
                  ),
                  { waitUntil: "load" }
                )
                yield* tab.activate
                yield* tab.getByRole("button", { name: "Edit" }).click()
              }
            })).pipe(Effect.provide(attached))
            yield* Effect.scoped(Effect.gen(function*() {
              const browser = yield* Browser.Browser
              const tab = yield* (yield* browser.pages)[0]!.control
              const handler = yield* Dialog.handle(tab, Dialog.acceptAll)
              yield* tab.close({ runBeforeUnload: true })
              yield* handler.handled.waitFor((count) => count === 1)
            })).pipe(Effect.provide(attached))
          }), timeout)

        it.effect(
          "keeps new pages visible after closing the attached browser's last tabs concurrently",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const { layer: attached } = yield* start(tabUrl(origin, "First"), tabUrl(origin, "Second"))
              yield* Effect.scoped(Effect.gen(function*() {
                const browser = yield* Browser.Browser
                yield* byHeading(browser, "First")
                yield* byHeading(browser, "Second")
                const tabs = yield* Effect.forEach(yield* browser.pages, (page) => page.control)
                yield* Effect.forEach(tabs, (tab) => tab.close(), { concurrency: "unbounded" })
                assert.deepStrictEqual(yield* browser.pages, [])
                const first = yield* Browser.newPage()
                const second = yield* Browser.newPage()
                // Each new page has its own window, so opening the second must not hide the first.
                assert.strictEqual(
                  yield* first.evaluateInMainWorld(() => document.visibilityState),
                  "visible"
                )
                assert.strictEqual(yield* second.evaluateInMainWorld(() => document.visibilityState), "visible")
              })).pipe(Effect.provide(attached))
            }),
          timeout
        )

        it.effect(
          "closes every tab of an attached browser, its last included, and opens and drives a new page",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const { layer: attached } = yield* start(tabUrl(origin, "First"), tabUrl(origin, "Second"))
              yield* Effect.scoped(Effect.gen(function*() {
                const browser = yield* Browser.Browser
                yield* byHeading(browser, "First")
                yield* byHeading(browser, "Second")
                // Every tab the browser has: the second close takes its last one
                for (const observed of yield* browser.pages) {
                  const tab = yield* observed.control
                  yield* tab.close()
                  assert.strictEqual((yield* observed.closed)._tag, "PageClosed")
                }
                assert.deepStrictEqual(yield* browser.pages, [])
                const page = yield* Browser.newPage()
                yield* page.goto(tabUrl(origin, "Third"))
                yield* page.getByRole("heading").pipe(Expect.toHaveText("Third"))
              })).pipe(Effect.provide(attached))
            }),
          timeout
        )

        it.effect(
          "navigates an attached browser's open tab as soon as it's controlled, and names its popup's opener when attached again",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const { layer: attached } = yield* start(tabUrl(origin, "First"), tabUrl(origin, "Second"))
              const linked = yield* Effect.scoped(Effect.gen(function*() {
                const browser = yield* Browser.Browser
                const pages = yield* browser.pages
                assert.isAbove(pages.length, 0, "the attached browser lists its open tabs")
                // A tab whose startup navigation hasn't committed would supersede the goto
                const tab = yield* (yield* byHeading(browser, "First")).control
                yield* tab.goto(`data:text/html,${encodeURIComponent("<h1>Adopted</h1>")}`, { waitUntil: "load" })
                assert.strictEqual(yield* tab.getByRole("heading").readText, "Adopted")
                if (!(yield* supports("popups.opener"))) {
                  return false
                }
                yield* tab.goto(
                  fixtureUrl(
                    origin,
                    `<h1>Opener</h1><a target="_blank" href="${tabUrl(origin, "Popup")}">Open popup</a>`
                  )
                )
                yield* tab.activate
                const opened = yield* Popup.next(tab)
                yield* tab.getByRole("link", { name: "Open popup" }).click()
                yield* opened
                return true
              })).pipe(Effect.provide(attached))
              if (!linked) {
                return
              }
              // Attached again, the browser lists the popup among pages it already had, in whatever order it keeps
              yield* Effect.scoped(Effect.gen(function*() {
                const browser = yield* Browser.Browser
                const popup = yield* byHeading(browser, "Popup")
                const opener = yield* Popup.opener(popup)
                assert(Option.isSome(opener))
                assert.strictEqual(opener.value.id, (yield* byHeading(browser, "Opener")).id)
              })).pipe(Effect.provide(attached))
            }),
          timeout
        )

        it.effect(
          "isolates certificate acceptance in new contexts of an attached browser",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const secure = yield* tlsSite
              const { layer: attached } = yield* start(tabUrl(origin, "First"), tabUrl(origin, "Second"))
              yield* Effect.scoped(Effect.gen(function*() {
                if (!(yield* supports("acceptInsecureCerts"))) {
                  const error = yield* Browser.newPage({ acceptInsecureCerts: true }).pipe(Effect.flip)
                  assert(Page.isPageError(error) && error.reason._tag === "Unsupported")
                  assert.strictEqual(error.reason.capability, "acceptInsecureCerts")
                } else {
                  const page = yield* Browser.newPage({ acceptInsecureCerts: true })
                  yield* page.goto(secure.origin, { waitUntil: "load" })
                  assert.strictEqual(yield* page.title, "secure")
                }
                const verified = yield* Browser.newPage()
                const error = yield* verified.goto(secure.origin).pipe(Effect.flip)
                assert(Page.isPageError(error) && error.reason._tag === "NavigationFailed")
              })).pipe(Effect.provide(attached))
            }),
          timeout
        )

        it.effect(
          "honors required init-script timing or refuses it for an attached context popup",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const { layer: attached } = yield* start(tabUrl(origin, "First"), tabUrl(origin, "Second"))
              yield* Effect.scoped(Effect.gen(function*() {
                const browser = yield* Browser.Browser
                const page = yield* (yield* byHeading(browser, "First")).control
                const context = yield* browser.defaultContext.control
                const registration = yield* Effect.exit(
                  context.addInitScript({ source: "window.__initProbe = 'before'" }, { timing: "beforeAuthorScript" })
                )
                if (Exit.isFailure(registration)) {
                  const error = reasonOf(registration)
                  assert.strictEqual(error?._tag, "DeclarationError")
                  assert.strictEqual(error?.reason?._tag, "TimingUnsupported")
                  return
                }
                const url = fixtureUrl(
                  origin,
                  "<h1><script>document.write(window.__initProbe ?? 'missing')</script></h1>"
                )
                yield* page.goto(fixtureUrl(origin, `<a target="_blank" href="${url}">Open popup</a>`))
                yield* page.activate
                const opened = yield* Popup.next(page)
                yield* page.getByRole("link", { name: "Open popup" }).click()
                const popup = yield* (yield* opened).inspect
                yield* popup.getByRole("heading").pipe(Expect.toHaveText(/^(before|missing)$/))
                assert.strictEqual(yield* popup.getByRole("heading").readText, "before")
              })).pipe(Effect.provide(attached))
            }),
          timeout
        )

        it.effect(
          "has a context's binding and bestEffort script in a new attached page's first document",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const { layer: attached } = yield* start(tabUrl(origin, "First"), tabUrl(origin, "Second"))
              yield* Effect.scoped(Effect.gen(function*() {
                const context = yield* Browser.newContext()
                yield* context.exposeBinding("add", {
                  arguments: Schema.Tuple([Schema.Number, Schema.Number]),
                  result: Schema.Number
                }, ([a, b]) => Effect.succeed(a + b))
                yield* context.addInitScript({ source: "(document.ran ??= []).push('once')" }, { timing: "bestEffort" })
                yield* context.routeWebSocket("**/socket", (connection) => connection.open({}), {
                  implementation: "script",
                  timing: "bestEffort"
                })
                yield* context.addInitScript(
                  {
                    source: `window.socket = new Promise((resolve) => {
                  const socket = new WebSocket("ws://strider.invalid/socket")
                  socket.onopen = () => resolve("open")
                  socket.onerror = () => resolve("error")
                })`
                  },
                  { timing: "bestEffort" }
                )
                const page = yield* context.newPage
                yield* page.setContent("<p>filled</p>")
                assert.deepStrictEqual(
                  yield* page.evaluateInMainWorld(async () => [
                    typeof (window as any).add === "function" ? await (window as any).add(2, 3) : "no binding",
                    (document as any).ran ?? [],
                    await (window as any).socket
                  ]),
                  [5, ["once"], "open"]
                )
              })).pipe(Effect.provide(attached))
            }),
          timeout
        )

        for (const timing of [undefined, "beforeAuthorScript", "bestEffort"] as const) {
          it.effect(
            `checks attached context init-script timing ${timing ?? "default"} without leaking refusals`,
            () =>
              Effect.gen(function*() {
                const { origin } = yield* site
                const { layer: attached } = yield* start(tabUrl(origin, "First"), tabUrl(origin, "Second"))
                yield* Effect.scoped(Effect.gen(function*() {
                  const browser = yield* Browser.Browser
                  const page = yield* (yield* byHeading(browser, "First")).control
                  const context = yield* browser.defaultContext.control
                  const registration = yield* Effect.exit(context.addInitScript(
                    { source: "window.__contextTiming = 'context'" },
                    { timing }
                  ))
                  const refused = browser.info.protocol === "cdp" && timing !== "bestEffort"
                  if (refused) {
                    const error = reasonOf(registration)
                    assert.strictEqual(error?._tag, "DeclarationError")
                    assert.strictEqual(error?.reason?._tag, "TimingUnsupported")
                  } else {
                    assert.isTrue(Exit.isSuccess(registration))
                  }
                  // Page timing still runs before the first author script of the next document.
                  yield* page.addInitScript({ source: "window.__pageTiming = 'page'" })
                  yield* page.goto(
                    fixtureUrl(
                      origin,
                      "<h1><script>document.write((window.__contextTiming ?? 'absent') + ':' + window.__pageTiming)</script></h1>"
                    )
                  )
                  yield* page.getByRole("heading").pipe(Expect.toHaveText(`${refused ? "absent" : "context"}:page`))
                })).pipe(Effect.provide(attached))
              }),
            timeout
          )
        }

        it.effect(
          "attaches, inspects one tab, controls another, and leaves both open (call site 7)",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const { layer: attached } = yield* start(tabUrl(origin, "First"), tabUrl(origin, "Second"))
              yield* Effect.gen(function*() {
                const browser = yield* Browser.Browser
                const first = yield* byHeading(browser, "First")
                const second = yield* byHeading(browser, "Second")
                // 7. Attach, inspect one tab, control another, leave both open
                yield* Effect.scoped(Effect.gen(function*() {
                  const reader = yield* first.inspect
                  yield* reader.getByRole("heading").pipe(Expect.toBeVisible)
                  assert.deepStrictEqual(yield* reader.viewportSize, Option.none())
                  const text = yield* reader.getByRole("heading").readText
                  assert.strictEqual(text, "First")
                  const tab = yield* second.control
                  // Firefox renders a tab in the background too seldom to act on (Q71)
                  yield* tab.activate
                  const blocked = yield* tab.route(`${origin}/analytics/**`, () => Route.abort())
                  yield* tab.getByRole("button", { name: "Refresh" }).click()
                  yield* tab.locator("#out").pipe(Expect.toHaveText("blocked"))
                  assert.strictEqual(yield* blocked.hits, 1)
                }))
              }).pipe(Effect.provide(attached))
              // Both tabs are still there for the next client, and the route went with its grant
              yield* Effect.gen(function*() {
                const browser = yield* Browser.Browser
                const second = yield* byHeading(browser, "Second")
                yield* byHeading(browser, "First")
                yield* Effect.scoped(Effect.gen(function*() {
                  const tab = yield* second.control
                  yield* tab.activate
                  yield* tab.getByRole("button", { name: "Refresh" }).click()
                  yield* tab.locator("#out").pipe(Expect.toHaveText("sent"))
                }))
              }).pipe(Effect.provide(attached))
            }),
          timeout
        )

        it.effect(
          "preserves the fragment in page.url when attaching to an already loaded page",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const requested = `${fixtureUrl(origin, "<h1>Loaded</h1>")}#encoded%20fragment%23%2f`
              const { layer: attached } = yield* start(requested, tabUrl(origin, "Other"))
              // Finish loading before disconnecting, so the next client must read the frame-tree snapshot.
              yield* Effect.gen(function*() {
                const page = yield* byHeading(yield* Browser.Browser, "Loaded")
                yield* Effect.scoped(Effect.gen(function*() {
                  const reader = yield* page.inspect
                  yield* reader.getByRole("heading").pipe(Expect.toHaveText("Loaded"))
                  assert.strictEqual(
                    yield* reader.evaluate(() => location.href),
                    requested
                  )
                }))
              }).pipe(Effect.provide(attached))
              yield* Effect.gen(function*() {
                const page = yield* byHeading(yield* Browser.Browser, "Loaded")
                yield* Effect.scoped(Effect.gen(function*() {
                  const reader = yield* page.inspect
                  const href = yield* reader.evaluate(() => location.href)
                  assert.strictEqual(href, requested)
                  assert.strictEqual(yield* page.url, href)
                }))
              }).pipe(Effect.provide(attached))
            }),
          timeout
        )

        it.effect(
          "reports an already loaded page's documents complete when attaching, its child frame's too",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const loaded = fixtureUrl(
                origin,
                `<h1>Framed</h1><iframe id="child" src="${fixtureUrl(origin, "<p>child</p>")}"></iframe>`
              )
              const { layer: attached } = yield* start(loaded, tabUrl(origin, "Other"))
              // The first client waits for the frame's content, so the next one attaches to documents already loaded
              yield* Effect.gen(function*() {
                const page = yield* byHeading(yield* Browser.Browser, "Framed")
                yield* Effect.scoped(Effect.gen(function*() {
                  const reader = yield* page.inspect
                  yield* reader.frame(reader.locator("#child")).locator("p").pipe(Expect.toHaveText("child"))
                }))
              }).pipe(Effect.provide(attached))
              yield* Effect.gen(function*() {
                const page = yield* byHeading(yield* Browser.Browser, "Framed")
                yield* page.status.waitFor((status) =>
                  status._tag === "Open" && status.document.readiness === "complete"
                ).pipe(Deadline.within("1 second"))
                yield* Effect.scoped(Effect.gen(function*() {
                  const reader = yield* page.inspect
                  const frame = yield* reader.frame(reader.locator("#child")).resolve
                  yield* frame.status.waitFor((status) =>
                    status._tag === "Attached" && Option.isSome(status.document) &&
                    status.document.value.readiness === "complete"
                  ).pipe(Deadline.within("1 second"))
                }))
              }).pipe(Effect.provide(attached))
            }),
          timeout
        )

        if (name === "Chromium") {
          // Chromium holds these popups for any client that auto-attaches, while reporting them as not waiting
          it.effect(
            "returns from opening a popup that can access its opener, and drives both",
            () =>
              Effect.gen(function*() {
                const { origin } = yield* site
                const { layer: attached } = yield* start(tabUrl(origin, "First"), tabUrl(origin, "Second"))
                yield* Effect.scoped(Effect.gen(function*() {
                  const browser = yield* Browser.Browser
                  yield* byHeading(browser, "First")
                  const url = fixtureUrl(origin, "<h1>Popup</h1>")
                  const opener = fixtureUrl(origin, `<a target="_blank" rel="opener" href="${url}">Open</a>`)
                  for (const context of [yield* browser.defaultContext.control, yield* Browser.newContext()]) {
                    // The popup waits for its context's routes, so one sees its first document
                    const routed = yield* context.route(url, () => Route.continue)
                    const page = yield* context.newPage
                    yield* page.goto(opener, { waitUntil: "load" })
                    yield* page.activate
                    // Chromium blocks a popup from a page that has had no input
                    yield* page.keyboard.press("a")
                    const open: ReadonlyArray<Effect.Effect<unknown, unknown>> = [
                      page.evaluateInMainWorld((url) => {
                        window.open(url)
                      }, url),
                      page.getByRole("link", { name: "Open" }).click()
                    ]
                    for (const [index, step] of open.entries()) {
                      const opened = yield* Popup.next(page)
                      yield* step.pipe(Deadline.within("5 seconds"))
                      const popup = yield* (yield* opened.pipe(Deadline.within("5 seconds"))).control
                      yield* popup.getByRole("heading").pipe(Expect.toHaveText("Popup"), Deadline.within("5 seconds"))
                      assert.strictEqual(yield* routed.hits, index + 1)
                      assert.strictEqual(
                        yield* page.evaluateInMainWorld(() => 1 + 1).pipe(Deadline.within("1 second")),
                        2
                      )
                      yield* popup.close()
                      yield* page.activate
                    }
                  }
                })).pipe(Effect.provide(attached))
              }),
            timeout
          )

          for (const mode of ["launched", "attached"] as const) {
            it.effect(
              `routes a fetch from the init script of a new ${mode} page's blank document`,
              () =>
                Effect.gen(function*() {
                  const { origin } = yield* site
                  const check = Effect.scoped(Effect.gen(function*() {
                    const context = yield* Browser.newContext()
                    const url = fixtureUrl(origin, "from the server")
                    const route = yield* context.route(`${origin}/**`, () => Route.abort())
                    yield* context.addInitScript({
                      source: `window.result = fetch(${JSON.stringify(url)}, { mode: "no-cors" })
                      .then(() => "reached server", () => "blocked")`
                    }, mode === "attached" ? { timing: "bestEffort" } : undefined)
                    const page = yield* context.newPage
                    const result = yield* page.evaluateInMainWorld(() => (window as any).result as Promise<string>)
                    assert.deepStrictEqual([yield* route.hits, result], [1, "blocked"])
                  }))
                  if (mode === "launched") {
                    return yield* check
                  }
                  const { layer: attached } = yield* start(tabUrl(origin, "First"), tabUrl(origin, "Second"))
                  yield* check.pipe(Effect.provide(attached))
                }),
              timeout
            )
          }

          for (const mode of ["launched", "attached"] as const) {
            it.effect(
              `routes a synchronous XHR from the init script of a new ${mode} page's blank document`,
              () =>
                Effect.gen(function*() {
                  const { origin } = yield* site
                  const check = Effect.scoped(Effect.gen(function*() {
                    const context = yield* Browser.newContext()
                    const url = fixtureUrl(origin, "from the server")
                    const route = yield* context.route(`${origin}/**`, () =>
                      Route.fulfill(
                        HttpServerResponse.text("from the route", { headers: { "access-control-allow-origin": "*" } })
                      ))
                    yield* context.addInitScript({
                      source: `if (location.href === "about:blank") {
                      const request = new XMLHttpRequest()
                      request.open("GET", ${JSON.stringify(url)}, false)
                      try {
                        request.send()
                        window.result = request.responseText
                      } catch (error) {
                        window.result = error.name
                      }
                    }`
                    }, mode === "attached" ? { timing: "bestEffort" } : undefined)
                    const page = yield* context.newPage
                    const result = yield* page.evaluateInMainWorld(() => (window as any).result as string)
                    assert.deepStrictEqual([yield* route.hits, result], [1, "from the route"])
                  }))
                  if (mode === "launched") {
                    return yield* check
                  }
                  const { layer: attached } = yield* start(tabUrl(origin, "First"), tabUrl(origin, "Second"))
                  yield* check.pipe(Effect.provide(attached))
                }),
              timeout
            )
          }

          it.effect(
            "lists an empty context another client created as observed when attaching",
            () =>
              Effect.gen(function*() {
                const { origin } = yield* site
                const { layer: attached } = yield* start(tabUrl(origin, "First"), tabUrl(origin, "Second"))
                yield* Effect.scoped(Effect.gen(function*() {
                  const created = yield* Browser.newContext()
                  // A second connection of its own, beside the first
                  const seen = yield* Effect.gen(function*() {
                    const browser = yield* Browser.Browser
                    const listed = yield* browser.contexts
                    assert.strictEqual(listed[0], browser.defaultContext)
                    return listed.find((each) => each.id !== browser.defaultContext.id)
                  }).pipe(Effect.provide(Layer.fresh(attached)))
                  // Found from the browser's own list of contexts, though no page is open in it
                  assert.isDefined(seen)
                  assert.isFalse("newPage" in seen!)
                  assert.notStrictEqual(seen, created)
                })).pipe(Effect.provide(attached))
              }),
            timeout
          )
        }

        if (name === "Chromium") {
          it.effect(
            "doesn't report a loaded noopener tab's redirected request as aborted on its next goto",
            () =>
              Effect.gen(function*() {
                const { hold, origin, requested } = yield* site
                const { layer: attached } = yield* start(tabUrl(origin, "First"), tabUrl(origin, "Second"))
                yield* Effect.scoped(Effect.gen(function*() {
                  const browser = yield* Browser.Browser
                  const page = yield* (yield* byHeading(browser, "First")).control
                  const path = "/redirect?tab"
                  const url = origin + "/landed"
                  // Let the tab attach before the redirect, so Chromium announces the destination request.
                  const release = yield* hold(path)
                  yield* page.goto(fixtureUrl(origin, `<a target="_blank" rel="noopener" href="${path}">Open</a>`))
                  yield* page.activate
                  const before = yield* browser.pages
                  yield* page.getByRole("link", { name: "Open" }).click()
                  yield* requested(path)
                  const added = (each: Page.ObservedPage) => !before.some((old) => old.id === each.id)
                  const tab = (yield* browser.pages.waitFor((pages) => pages.some(added))).find(added)!
                  yield* release
                  const popup = yield* tab.control
                  yield* popup.status.waitFor((status) =>
                    status._tag === "Open" && status.url === url && status.document.readiness === "complete"
                  )
                  yield* popup.goto(fixtureUrl(origin, "<title>Next</title>"), { waitUntil: "load" })
                  const ends = yield* NetworkRequestEnd.history(popup, { url })
                  // The destination loaded before Strider read the tab. Chromium announces such a load's request without
                  // its end, so it need not be reported, but it wasn't cut short
                  assert.notInclude(
                    ends.entries.map((end) => end._tag),
                    "Failed"
                  )
                })).pipe(Effect.provide(attached))
              }),
            timeout
          )

          it.effect(
            "keeps one connection's page.evaluate globals from another connected beside it",
            () =>
              Effect.gen(function*() {
                const { origin } = yield* site
                const { layer: attached } = yield* start(tabUrl(origin, "First"), tabUrl(origin, "Second"))
                yield* Effect.scoped(Effect.gen(function*() {
                  const tab = yield* (yield* byHeading(yield* Browser.Browser, "First")).control
                  yield* tab.evaluate(() => {
                    ;(globalThis as { foo?: number }).foo = 42
                  })
                  assert.strictEqual(
                    yield* tab.evaluate(() => (globalThis as { foo?: number }).foo),
                    42
                  )
                  // A second connection of its own, beside the first, on the same page
                  const seen = yield* Effect.scoped(Effect.gen(function*() {
                    const reader = yield* (yield* byHeading(yield* Browser.Browser, "First")).inspect
                    return yield* reader.evaluate(() => (globalThis as { foo?: number }).foo)
                  })).pipe(Effect.provide(Layer.fresh(attached)))
                  assert.strictEqual(seen, undefined)
                })).pipe(Effect.provide(attached))
              }),
            timeout
          )
        }

        if (name === "Firefox") {
          it.effect("refuses a second client while one holds Firefox's one session", () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const { layer: attached } = yield* start(tabUrl(origin, "First"), tabUrl(origin, "Second"))
              yield* Effect.scoped(Effect.gen(function*() {
                yield* Layer.build(attached)
                const second = reasonOf(yield* Effect.exit(Effect.scoped(Layer.build(attached))))
                assert.strictEqual(second?.reason?._tag, "ConnectionFailed")
                assert.include(second?.reason?.hint, "one WebDriver BiDi session at a time")
              }))
              // Ended with the first layer: a new one connects
              yield* Effect.scoped(Layer.build(attached))
            }), timeout)
        }
      }
    })
  })
