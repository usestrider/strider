/**
 * `Page.collectGarbage`: an object a page dropped is collected, in the page's own world and in a cross-origin
 * frame's, which Chromium runs in a process of its own; and on Firefox, a window without `TestUtils` is refused.
 */
import { assert } from "@effect/vitest"
import type { Frame, Page } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import { site } from "../adapter/harness.ts"
import type * as SharedContext from "./sharedContext.ts"
import { newPage } from "./sharedContext.ts"

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`

type Held = typeof globalThis & { kept?: object; weak?: WeakRef<object> }

/**
 * Whether an object the world dropped is gone once the page collects: held strongly and weakly in one evaluation,
 * dropped in a second, since a `WeakRef` keeps its target until the job that made it ends, and read in a third.
 */
const collected = Effect.fnUntraced(function*(page: Page.Page, world: Page.Page | Frame.Frame) {
  yield* world.evaluateInMainWorld(() => {
    const object = { payload: Array.from({ length: 1000 }, () => 0) }
    Object.assign(globalThis as Held, { kept: object, weak: new WeakRef(object) })
  })
  yield* world.evaluateInMainWorld(() => {
    delete (globalThis as Held).kept
  })
  yield* page.collectGarbage
  return yield* world.evaluateInMainWorld(() => (globalThis as Held).weak?.deref() === undefined)
})

export const garbage = <R>(
  name: "Chromium" | "Firefox" | "WebKit",
  it: ReturnType<typeof SharedContext.guard<R>>
) => {
  it.effect("collectGarbage collects an object the page dropped", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      yield* page.goto(fixtureUrl(origin, "<p>page</p>"))
      assert.isTrue(yield* collected(page, page))
    }))

  it.effect("collectGarbage collects an object a cross-origin frame dropped", () =>
    Effect.gen(function*() {
      const { origin, crossSite } = yield* site
      const page = yield* newPage
      const child = fixtureUrl(crossSite, "<p>child</p>")
      yield* page.goto(fixtureUrl(origin, `<iframe src="${child}"></iframe>`), { waitUntil: "load" })
      const frame = yield* page.frame(page.locator("iframe")).resolve
      assert.isTrue(yield* collected(page, frame))
    }))

  if (name === "Firefox") {
    it.effect("collectGarbage reports a live frame's throwing TestUtils as BackendFailure", () =>
      Effect.gen(function*() {
        const { origin, crossSite } = yield* site
        const page = yield* newPage
        const child = fixtureUrl(
          crossSite,
          "<script>globalThis.TestUtils = { gc() { throw new Error('collection failed in child') } }</script>"
        )
        yield* page.goto(fixtureUrl(origin, `<iframe src="${child}"></iframe>`), { waitUntil: "load" })
        const error = yield* Effect.flip(page.collectGarbage)
        assert(error._tag === "PageError" && error.reason._tag === "BackendFailure")
        assert.strictEqual(error.reason.kind, "Rejected")
        assert.strictEqual(error.reason.method, "TestUtils.gc")
        assert.include(error.reason.hint, "collection failed in child")
      }))

    it.effect("collectGarbage is refused where a live cross-origin frame has no TestUtils", () =>
      Effect.gen(function*() {
        const { origin, crossSite } = yield* site
        const page = yield* newPage
        const child = fixtureUrl(crossSite, "<script>delete globalThis.TestUtils</script>")
        yield* page.goto(fixtureUrl(origin, `<iframe src="${child}"></iframe>`), { waitUntil: "load" })
        const error = yield* page.collectGarbage.pipe(Effect.match({
          onFailure: (error) => error,
          onSuccess: () => undefined
        }))
        assert(error !== undefined, "a live frame without TestUtils must not report successful collection")
        assert.strictEqual(error._tag, "PageError")
        assert(error._tag === "PageError" && error.reason._tag === "Unsupported")
        assert.strictEqual(error.reason.capability, "page.collectGarbage")
      }))

    // A Firefox Strider didn't launch, without the pref, gives its windows no `TestUtils`
    it.effect("collectGarbage is refused where the page has no TestUtils", () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* newPage
        yield* page.goto(fixtureUrl(origin, "<script>delete globalThis.TestUtils</script>"))
        const error = yield* Effect.flip(page.collectGarbage)
        assert.strictEqual(error._tag, "PageError")
        assert(error._tag === "PageError" && error.reason._tag === "Unsupported")
        assert.strictEqual(error.reason.capability, "page.collectGarbage")
      }))
  }
}
