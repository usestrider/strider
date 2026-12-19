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

  it.effect("reports NotVisible when clicking inside an empty iframe", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      yield* page.goto(
        fixtureUrl(
          origin,
          `<iframe style="width:0;height:0;border:0" src="${fixtureUrl(origin, counter("Empty"))}"></iframe>`
        ),
        { waitUntil: "load" }
      )
      const frame = page.frame(page.locator("iframe"))
      const button = frame.locator("button")
      assert.isFalse(yield* button.isVisible)
      const error = yield* button.click().pipe(Deadline.within("1 second"), Effect.flip)
      assert(Deadline.isTimeout(error), String(error))
      assert(
        error.history.some((entry) => (entry.value as { _tag: string })._tag === "NotVisible"),
        JSON.stringify(error.history)
      )
      assert.strictEqual(yield* frame.locator("#count").readText, "0")
    }).pipe(Effect.scoped))

  it.effect("excludes a visible-filtered inner iframe when its outer iframe is hidden", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const inner = fixtureUrl(origin, counter("Inner"))
      const outer = fixtureUrl(origin, `<iframe src="${inner}"></iframe>`)
      yield* page.goto(fixtureUrl(origin, `<iframe id="outer" style="visibility:hidden" src="${outer}"></iframe>`), {
        waitUntil: "load"
      })
      const frame = page.frame(page.locator("#outer"))
      const nested = page.frame(frame.locator("iframe").filter({ visible: true }))
      assert.strictEqual(yield* nested.locator("button").count, 0)
    }).pipe(Effect.scoped))

  it.effect("refreshes a visible-filtered inner iframe after its outer iframe is shown", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const inner = fixtureUrl(origin, counter("Inner"))
      const outer = fixtureUrl(origin, `<iframe src="${inner}"></iframe>`)
      yield* page.goto(fixtureUrl(origin, `<iframe id="outer" style="visibility:hidden" src="${outer}"></iframe>`), {
        waitUntil: "load"
      })
      const frame = page.frame(page.locator("#outer"))
      assert.isFalse(yield* frame.locator("iframe").isVisible)
      yield* page.evaluateInMainWorld(() => {
        document.getElementById("outer")!.style.visibility = "visible"
      })
      const nested = page.frame(frame.locator("iframe").filter({ visible: true }))
      assert.strictEqual(yield* nested.locator("button").count, 1)
    }).pipe(Effect.scoped))

  it.effect("excludes visible-filtered any-frame matches inside a hidden outer iframe", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const inner = fixtureUrl(origin, counter("Inner"))
      const outer = fixtureUrl(origin, `<button>Outer</button><iframe src="${inner}"></iframe>`)
      yield* page.goto(fixtureUrl(origin, `<iframe id="outer" style="visibility:hidden" src="${outer}"></iframe>`), {
        waitUntil: "load"
      })
      const frame = page.frame(page.locator("#outer"))
      assert.strictEqual(yield* frame.anyFrame.locator("button").filter({ visible: true }).count, 0)
    }).pipe(Effect.scoped))

  it.effect("refreshes nested iframe visibility for snapshot refs and waits", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const inner = fixtureUrl(origin, counter("Inner"))
      const outer = fixtureUrl(origin, `<iframe src="${inner}"></iframe>`)
      yield* page.goto(fixtureUrl(origin, `<iframe id="outer" src="${outer}"></iframe>`), { waitUntil: "load" })
      const snapshot = yield* page.snapshot()
      const [ref] = [...snapshot.refs].find(([, node]) => node.role.role === "button")!
      const button = snapshot.ref(ref)
      assert.isTrue(yield* button.isVisible)
      yield* page.evaluateInMainWorld(() => {
        document.getElementById("outer")!.style.visibility = "hidden"
      })
      yield* button.pipe(Expect.toBeHidden, Deadline.within("1 second"))
      assert.isFalse(yield* page.anyFrame.locator("button").isVisible)
      yield* page.evaluateInMainWorld(() => {
        document.getElementById("outer")!.style.visibility = "visible"
      })
      yield* button.pipe(Expect.toBeVisible, Deadline.within("1 second"))
    }).pipe(Effect.scoped))
  it.effect("clicks through a visible-filtered nested iframe", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const inner = fixtureUrl(origin, counter("Inner"))
      const outer = fixtureUrl(origin, `<iframe src="${inner}"></iframe>`)
      yield* page.goto(fixtureUrl(origin, `<iframe src="${outer}"></iframe>`), { waitUntil: "load" })
      const frame = page.frame(page.locator("iframe"))
      const nested = page.frame(frame.locator("iframe").filter({ visible: true }))
      const button = nested.locator("button")
      yield* button.click()
      assert.strictEqual(yield* nested.locator("#count").readText, "1")
    }).pipe(Deadline.within("5 seconds"), Effect.scoped))

  it.effect("normalizes through a visible-filtered nested iframe", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const inner = fixtureUrl(origin, counter("Inner"))
      const outer = fixtureUrl(origin, `<iframe src="${inner}"></iframe>`)
      yield* page.goto(fixtureUrl(origin, `<iframe src="${outer}"></iframe>`), { waitUntil: "load" })
      const frame = page.frame(page.locator("iframe"))
      const nested = page.frame(frame.locator("iframe").filter({ visible: true }))
      const button = nested.locator("button")
      const normalized = yield* button.normalize
      assert.strictEqual(yield* normalized.readText, "Add")
    }).pipe(Deadline.within("5 seconds"), Effect.scoped))

  it.effect("captures through a visible-filtered nested iframe", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const inner = fixtureUrl(origin, counter("Inner"))
      const outer = fixtureUrl(origin, `<iframe src="${inner}"></iframe>`)
      yield* page.goto(fixtureUrl(origin, `<iframe src="${outer}"></iframe>`), { waitUntil: "load" })
      const frame = page.frame(page.locator("iframe"))
      const nested = page.frame(frame.locator("iframe").filter({ visible: true }))
      const button = nested.locator("button")
      const image = yield* page.screenshot({ area: { element: button } })
      assert.isAbove(image.length, 0)
    }).pipe(Deadline.within("5 seconds"), Effect.scoped))

  it.effect("observes the viewport of a visible-filtered element in a frame", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const inner = fixtureUrl(origin, `<button>Add</button>`)
      yield* page.goto(fixtureUrl(origin, `<iframe src="${inner}"></iframe>`), { waitUntil: "load" })
      const target = page.frame(page.locator("iframe")).locator("button").filter({ visible: true })
      yield* target.pipe(Expect.toBeInViewport())
    }).pipe(Deadline.within("5 seconds"), Effect.scoped))

  it.effect("fills a visible-filtered design-mode element in a frame", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const inner = fixtureUrl(origin, `<script>document.designMode = "on"</script><div>old</div>`)
      yield* page.goto(fixtureUrl(origin, `<iframe src="${inner}"></iframe>`), { waitUntil: "load" })
      const target = page.frame(page.locator("iframe")).locator("div").filter({ visible: true })
      yield* target.fill("filled")
      assert.strictEqual(yield* target.readText, "filled")
    }).pipe(Deadline.within("5 seconds"), Effect.scoped))

  it.effect("clicks a visible-filtered element in a frame after clipping observation", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const inner = fixtureUrl(
        origin,
        `<div style="height:30px;overflow:auto"><div style="height:60px"></div><button>Add</button></div>`
      )
      yield* page.goto(fixtureUrl(origin, `<iframe src="${inner}"></iframe>`), { waitUntil: "load" })
      const target = page.frame(page.locator("iframe")).locator("button").filter({ visible: true })
      yield* target.click()
    }).pipe(Deadline.within("5 seconds"), Effect.scoped))

  it.effect("wakes waiting toBeVisible and click promptly when an outer document unhides an iframe", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      yield* page.goto(
        fixtureUrl(
          origin,
          `<iframe id="hidden-wait" style="visibility:hidden" src="${fixtureUrl(origin, counter("Hidden"))}"></iframe>
<iframe id="transparent-wait" style="opacity:0" src="${fixtureUrl(origin, counter("Transparent"))}"></iframe>
<iframe id="hidden-click" style="visibility:hidden" src="${fixtureUrl(origin, counter("Click"))}"></iframe>`
        ),
        { waitUntil: "load" }
      )
      // Schedule each unhide ~30 ms in the future after the wait starts, all under a single 500 ms budget.
      yield* Effect.gen(function*() {
        yield* page.evaluateInMainWorld(() => {
          setTimeout(() => {
            document.getElementById("hidden-wait")!.style.visibility = "visible"
          }, 30)
        })
        yield* page.frame(page.locator("#hidden-wait")).getByRole("button", { name: "Add" }).pipe(Expect.toBeVisible)

        yield* page.evaluateInMainWorld(() => {
          setTimeout(() => {
            document.getElementById("transparent-wait")!.style.opacity = "1"
          }, 30)
        })
        yield* page.frame(page.locator("#transparent-wait")).getByRole("button", { name: "Add" }).pipe(
          Expect.toBeVisible
        )

        yield* page.evaluateInMainWorld(() => {
          setTimeout(() => {
            document.getElementById("hidden-click")!.style.visibility = "visible"
          }, 30)
        })
        const clickFrame = page.frame(page.locator("#hidden-click"))
        yield* clickFrame.getByRole("button", { name: "Add" }).click()
        assert.strictEqual(yield* clickFrame.locator("#count").readText, "1")
      }).pipe(Deadline.within("500 millis"))
    }).pipe(Effect.scoped))
}
