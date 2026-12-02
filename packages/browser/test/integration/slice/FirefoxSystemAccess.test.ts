/**
 * Firefox launched with `allowSystemAccess`, which turns scripts off through Firefox's own per-tab switch and cancels
 * downloads through its own download list.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, layer } from "@effect/vitest"
import { Browser, Download, Expect, Popup, Watchable } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { site } from "../adapter/harness.ts"
import { firefox } from "../browsers.ts"
import { javaScriptDisabledLoad, javaScriptDisabledNavigation } from "./contents.ts"

const timeout = 60_000
const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`

const backend = Firefox.layer({ executablePath: firefox.executable, allowSystemAccess: true }).pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))
)

/** Every way a document runs script, each writing its name into the list, and a `<noscript>` to show instead. */
const scripted = (origin: string) =>
  `<title>Static</title><ul id="ran"></ul>` +
  `<script>ran.append("inline")</script>` +
  `<script src="${origin}/script?js=${encodeURIComponent(`ran.append("external")`)}"></script>` +
  `<img src="data:," onload="ran.append('attribute')" onerror="ran.append('attribute')">` +
  `<noscript><p id="fallback">No script</p></noscript>`

layer(backend, { excludeTestServices: true, timeout })((it) => {
  it.effect(
    "a context with scripts off runs none in its pages or their cross-site frames, and Strider's own still run",
    () =>
      Effect.scoped(Effect.gen(function*() {
        yield* javaScriptDisabledLoad("Firefox")
        yield* javaScriptDisabledNavigation("Firefox")
        const { crossSite, origin } = yield* site
        const context = yield* Browser.newContext({ emulation: { javaScript: "disabled" } })
        const page = yield* context.newPage
        yield* page.addInitScript({ source: "window.__init = 'ran'" })
        yield* page.goto(
          fixtureUrl(
            origin,
            `${scripted(origin)}<iframe src="${fixtureUrl(crossSite, scripted(crossSite))}"></iframe>`
          ),
          { waitUntil: "load" }
        )
        const frame = page.frame(page.locator("iframe"))
        for (const scope of [page, frame]) {
          yield* Expect.toHaveText(scope.locator("#ran"), "")
          yield* Expect.toBeVisible(scope.locator("#fallback"))
        }
        assert.strictEqual(yield* page.evaluate(() => 1 + 1), 2)
        assert.strictEqual(yield* page.evaluateInMainWorld(() => (window as { __init?: string }).__init), "ran")
      })),
    timeout
  )

  it.effect(
    "a context with scripts off covers its new pages and popups, and leaves other contexts alone",
    () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* site
        const off = yield* Browser.newContext({ emulation: { javaScript: "disabled" } })
        const page = yield* off.newPage
        yield* page.goto(
          fixtureUrl(
            origin,
            `${scripted(origin)}<a target="_blank" href="${fixtureUrl(origin, scripted(origin))}">Open</a>`
          ),
          { waitUntil: "load" }
        )
        const opened = yield* Popup.next(page)
        yield* page.getByRole("link", { name: "Open" }).click()
        const popup = yield* opened
        yield* Expect.toBeVisible(popup.locator("#fallback"))
        yield* Expect.toHaveText(popup.locator("#ran"), "")
        const later = yield* off.newPage
        yield* later.goto(fixtureUrl(origin, scripted(origin)), { waitUntil: "load" })
        yield* Expect.toHaveText(later.locator("#ran"), "")
        const other = yield* (yield* Browser.newContext()).newPage
        yield* other.goto(fixtureUrl(origin, scripted(origin)), { waitUntil: "load" })
        yield* Expect.toHaveText(other.locator("#ran"), "inlineexternalattribute")
      })),
    timeout
  )

  it.effect(
    "lifting a page's setting runs scripts again in its next document",
    () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* (yield* Browser.newContext()).newPage
        const registration = yield* page.emulate({ javaScript: "disabled" })
        yield* page.goto(fixtureUrl(origin, scripted(origin)), { waitUntil: "load" })
        yield* Expect.toHaveText(page.locator("#ran"), "")
        yield* registration.remove
        yield* page.goto(fixtureUrl(origin, scripted(origin)), { waitUntil: "load" })
        yield* Expect.toHaveText(page.locator("#ran"), "inlineexternalattribute")
      })),
    timeout
  )

  it.effect(
    "cancels a download in progress",
    () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* (yield* Browser.newContext()).newPage
        yield* page.goto(fixtureUrl(origin, `<a href="/slow-download" download>Slow</a>`))
        const download = yield* Download.next(page)
        yield* page.getByText("Slow").click()
        const file = yield* download
        yield* file.cancel
        const error = yield* file.finished.pipe(Effect.flip)
        assert(Download.isDownloadError(error), String(error))
        assert.strictEqual(error.reason._tag, "DownloadCanceled")
        assert.strictEqual((yield* file.status)._tag, "Canceled")
        const settled = yield* file.status.waitFor((status) => status._tag === "Completed").pipe(Effect.flip)
        assert(Watchable.isEnded(settled), String(settled))
        // One that already ended stays as it ended
        yield* file.cancel
      })),
    timeout
  )
})
