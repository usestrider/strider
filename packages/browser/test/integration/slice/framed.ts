import type { Page } from "@usestrider/browser"
import * as Effect from "effect/Effect"

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`

/**
 * Loads a page of `origin` holding a same-site iframe and a cross-site one. Returns what runs a function in the main
 * world of each of the three documents, in that order, with `argument`.
 */
export const framed = Effect.fnUntraced(function*(page: Page.Page, origin: string, crossSite: string) {
  const same = fixtureUrl(origin, "<p>same</p>")
  const cross = fixtureUrl(crossSite, "<p>cross</p>")
  yield* page.goto(
    fixtureUrl(origin, `<iframe id="same" src="${same}"></iframe><iframe id="cross" src="${cross}"></iframe>`),
    { waitUntil: "load" }
  )
  return Effect.fnUntraced(function*(run: (argument: string) => string | Promise<string>, argument = "") {
    const inPage = yield* page.evaluateInMainWorld(run, argument)
    const inSame = yield* (yield* page.frame(page.locator("#same")).resolve).evaluateInMainWorld(run, argument)
    const inCross = yield* (yield* page.frame(page.locator("#cross")).resolve).evaluateInMainWorld(run, argument)
    return [inPage, inSame, inCross]
  })
})
