import { assert } from "@effect/vitest"
import { type Page, PageNavigation } from "@usestrider/browser"
import * as Effect from "effect/Effect"

/**
 * Leaves `page` by a navigation the page starts itself, and waits for `url` to load. Firefox before 161 can load
 * again, rather than restore, a page left by `goto`, even a loaded, idle one: the page's process reports the new
 * load's request before it says that the request is the new load, and if the response arrives in between, Firefox
 * takes the request for the old page's own and doesn't keep the page
 * (https://bugzilla.mozilla.org/show_bug.cgi?id=2083897).
 *
 * Only the page just left is then safe to go back to. Firefox keeps at most eight pages to restore in the whole
 * browser, which cases share, closed tabs' included, and past that drops one of those furthest from their tab's
 * current page. The page just left counts as current when it's stored, so older ones go first; one two or more
 * entries back may be dropped.
 */
export const leaveFromPage = Effect.fnUntraced(function*(page: Page.Page, url: string) {
  const loaded = yield* PageNavigation.next(page, { url, waitUntil: "load" })
  yield* page.evaluateInMainWorld((to) => {
    setTimeout(() => {
      location.href = to
    })
  }, url)
  yield* loaded
})

/** Goes back by the page's own `history.back()`, and waits until its document is restored. */
export const backFromPage = Effect.fnUntraced(function*(page: Page.Page) {
  const restored = yield* PageNavigation.next(page, { url: "**" })
  // No timer: one of an installed page clock's waits for the clock
  yield* page.evaluateInMainWorld(() => history.back())
  assert.strictEqual((yield* restored)._tag, "Restored")
})
