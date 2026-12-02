/**
 * Visibility inside a frame: an element is hidden when the iframe that embeds its document is, whatever the
 * element's own document computes, same-origin or cross-site.
 */
import { assert } from "@effect/vitest"
import { Deadline, Expect } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import { site } from "../adapter/harness.ts"
import type * as SharedContext from "./sharedContext.ts"
import { newPage } from "./sharedContext.ts"

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`

/** A button that counts its clicks into `#count`. */
const counter = (label: string) =>
  `<h1>${label}</h1><button onclick="count.textContent = String(Number(count.textContent) + 1)">Add</button><span id="count">0</span>`

export const frameVisibility = <R>(it: ReturnType<typeof SharedContext.guard<R>>) => {
  it.effect("treats a hidden iframe's content as hidden, cross-site too, unless the iframe is visible again", () =>
    Effect.gen(function*() {
      const { crossSite, origin } = yield* site
      const page = yield* newPage
      yield* page.goto(
        fixtureUrl(
          origin,
          `<iframe id="same" style="visibility:hidden" src="${fixtureUrl(origin, counter("Same"))}"></iframe>
<iframe id="cross" style="visibility:hidden" src="${fixtureUrl(crossSite, counter("Cross"))}"></iframe>
<div style="visibility:hidden"><iframe id="shown" style="visibility:visible" src="${
            fixtureUrl(origin, counter("Shown"))
          }"></iframe></div>`
        ),
        { waitUntil: "load" }
      )
      for (const id of ["same", "cross"]) {
        const add = page.frame(page.locator(`#${id}`)).getByRole("button", { name: "Add" })
        assert.isFalse(yield* add.isVisible, id)
        yield* add.pipe(Expect.toBeHidden, Deadline.within("1 second"))
      }
      // The iframe's own visibility:visible overrides the hidden it inherits
      const shown = page.frame(page.locator("#shown")).getByRole("button", { name: "Add" })
      assert.isTrue(yield* shown.isVisible)
      yield* shown.pipe(Expect.toBeVisible, Deadline.within("1 second"))
    }).pipe(Effect.scoped))

  it.effect("refuses to click a button in a hidden iframe as not visible", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      yield* page.goto(
        fixtureUrl(
          origin,
          `<iframe id="hidden" style="visibility:hidden" src="${fixtureUrl(origin, counter("Hidden"))}"></iframe>`
        ),
        { waitUntil: "load" }
      )
      const frame = page.frame(page.locator("#hidden"))
      const error = yield* frame.getByRole("button", { name: "Add" }).click().pipe(
        Deadline.within("1 second"),
        Effect.flip
      )
      assert(Deadline.isTimeout(error), String(error))
      assert(
        error.history.some((entry) => (entry.value as { _tag: string })._tag === "NotVisible"),
        JSON.stringify(error.history)
      )
      assert.strictEqual(yield* frame.locator("#count").readText, "0")
    }).pipe(Effect.scoped))
}
