/**
 * A page's first document, through every backend's public API: a page that holds only the `about:blank` it was
 * created with reports that document complete, whether the context created it or a script opened it as a popup.
 */
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Deadline, type Page, Popup } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import { site } from "../adapter/harness.ts"
import { supports } from "./capabilities.ts"

const timeout = 60_000

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`

const attribute = (value: string) => value.replaceAll("&", "&amp;").replaceAll(`"`, "&quot;")

/** Waits, for the suite's second, for the page's document to be complete. */
const complete = (page: Page.Page) =>
  page.status.waitFor((status) => status._tag === "Open" && status.document.readiness === "complete").pipe(
    Deadline.within("1 second")
  )

/** The popup a click on a button running `call` opens, from a page of its own context. */
const popupOf = Effect.fnUntraced(function*(call: string) {
  const { origin } = yield* site
  const context = yield* Browser.newContext()
  const page = yield* context.newPage
  yield* page.goto(fixtureUrl(origin, `<button onclick="${attribute(call)}">Open</button>`), { waitUntil: "load" })
  const opened = yield* Popup.next(page)
  yield* page.getByRole("button", { name: "Open" }).click()
  return yield* opened
})

export const initialDocument = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} initial document`, () => {
    layer(backend, { excludeTestServices: true, timeout })((it) => {
      it.effect("a page a context creates reports its blank document complete", () =>
        Effect.gen(function*() {
          const context = yield* Browser.newContext()
          const page = yield* context.newPage
          yield* complete(page)
          assert.strictEqual(yield* page.url, "about:blank")
        }).pipe(Effect.scoped), timeout)

      for (
        const [label, call] of [
          ["window.open(\"\")", `window.open("")`],
          ["window.open(\"about:blank\")", `window.open("about:blank")`],
          ["a noopener window.open", `window.open("about:blank", "_blank", "noopener")`]
        ] as const
      ) {
        it.effect(`a popup from ${label} reports its blank document complete`, () =>
          Effect.gen(function*() {
            // Stock WebKit names no popup's opener, so there is no popup to wait for
            if (!(yield* supports("popups.opener"))) return
            const popup = yield* popupOf(call)
            yield* complete(popup)
            assert.strictEqual(yield* popup.url, "about:blank")
          }).pipe(Effect.scoped), timeout)
      }
    })
  })
