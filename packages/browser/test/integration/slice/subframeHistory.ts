/** `Page.back` and `Page.forward` where the history entry moves only iframes, whose navigation they return. */
import { assert } from "@effect/vitest"
import { Deadline, Expect } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import { site } from "../adapter/harness.ts"
import type * as SharedContext from "./sharedContext.ts"
import { newPage } from "./sharedContext.ts"

const timeout = 60_000

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`

export const subframeHistory = <R>(
  backend: string,
  it: ReturnType<typeof SharedContext.guard<R>>
) => {
  // Firefox's traversal of an iframe isn't followed yet, and stock WebKit refuses history traversal
  if (backend !== "Chromium") return

  it.effect(
    "back() returns the iframe navigation when only the iframe goes back, and so does forward()",
    () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* newPage
        const first = `/fixture?html=${encodeURIComponent("<a href=\"/fixture?html=second\">Next</a>")}`
        // Another iframe that keeps navigating itself, in ways Chromium never calls a history navigation
        const replacing = fixtureUrl(
          origin,
          "<script>setTimeout(() => location.replace(location.href.split('&n=')[0] + '&n=' + Math.random()), 5)</script>"
        )
        // As the browser spells it
        const parent = new URL(
          fixtureUrl(origin, `<iframe id="a" src="${first}"></iframe><iframe src="${replacing}"></iframe>`)
        ).href
        yield* page.goto(parent, { waitUntil: "load" })
        const child = page.frame(page.locator("#a"))
        yield* child.locator("a").click()
        yield* child.locator("body").pipe(Expect.toHaveText("second"))
        const frame = yield* child.resolve
        const back = Option.getOrThrow(yield* page.back().pipe(Deadline.within("4 seconds")))
        assert.strictEqual(back.frame, frame.id)
        assert.strictEqual(back.url, `${origin}${first}`)
        assert.strictEqual(yield* page.url, parent)
        yield* child.locator("a").pipe(Expect.toHaveText("Next"))
        const forward = Option.getOrThrow(yield* page.forward().pipe(Deadline.within("4 seconds")))
        assert.strictEqual(forward.frame, frame.id)
        assert.strictEqual(forward.url, `${origin}/fixture?html=second`)
        assert.strictEqual(yield* page.url, parent)
      })),
    timeout
  )

  it.effect(
    "back() returns the first iframe's navigation where the entry moves several",
    () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* newPage
        const replaced = fixtureUrl(
          origin,
          "<button onclick=\"location.replace('/fixture?html=replaced')\">replace</button>"
        )
        const linked = fixtureUrl(origin, "<a href=\"/fixture?html=second\">Next</a>")
        const attribute = (url: string) => url.replaceAll("\"", "&quot;")
        yield* page.goto(
          fixtureUrl(
            origin,
            `<iframe id="a" src="${attribute(replaced)}"></iframe><iframe id="b" src="${linked}"></iframe>`
          ),
          { waitUntil: "load" }
        )
        const first = page.frame(page.locator("#a"))
        const second = page.frame(page.locator("#b"))
        yield* second.locator("a").click()
        yield* second.locator("body").pipe(Expect.toHaveText("second"))
        yield* first.locator("button").click()
        yield* first.locator("body").pipe(Expect.toHaveText("replaced"))
        const frame = yield* first.resolve
        const back = Option.getOrThrow(yield* page.back().pipe(Deadline.within("4 seconds")))
        assert.strictEqual(back.frame, frame.id)
        yield* first.locator("button").pipe(Expect.toHaveText("replace"))
        yield* second.locator("a").pipe(Expect.toHaveText("Next"))
      })),
    timeout
  )

  it.effect(
    "back() returns the iframe navigation in a page restored from the cache",
    () =>
      Effect.scoped(Effect.gen(function*() {
        const { origin } = yield* site
        const page = yield* newPage
        const first = `/fixture?html=${encodeURIComponent("<a href=\"/fixture?html=second\">Next</a>")}`
        yield* page.goto(fixtureUrl(origin, `<iframe src="${first}"></iframe>`), { waitUntil: "load" })
        const child = page.frame(page.locator("iframe"))
        yield* child.locator("a").click()
        yield* child.locator("body").pipe(Expect.toHaveText("second"))
        yield* page.goto(fixtureUrl(origin, "away"), { waitUntil: "load" })
        assert.strictEqual(Option.getOrThrow(yield* page.back({ waitUntil: "load" }))._tag, "Restored")
        yield* child.locator("body").pipe(Expect.toHaveText("second"))
        const frame = yield* child.resolve
        const back = Option.getOrThrow(yield* page.back().pipe(Deadline.within("4 seconds")))
        assert.strictEqual(back.frame, frame.id)
        assert.strictEqual(back.url, `${origin}${first}`)
      })),
    timeout
  )

  it.effect(
    "back() returns a cross-site iframe's same-document navigation",
    () =>
      Effect.scoped(Effect.gen(function*() {
        const { crossSite, origin } = yield* site
        const page = yield* newPage
        // As the browser spells it
        const first = new URL(fixtureUrl(
          crossSite,
          "<button onclick=\"history.pushState(null, '', location.href + '&pushed'); this.textContent = 'pushed'\">push</button>"
        )).href
        const parent = fixtureUrl(origin, `<iframe src="${first}"></iframe>`)
        yield* page.goto(parent, { waitUntil: "load" })
        const child = page.frame(page.locator("iframe"))
        yield* child.locator("button").click()
        yield* child.locator("button").pipe(Expect.toHaveText("pushed"))
        const frame = yield* child.resolve
        const back = Option.getOrThrow(yield* page.back().pipe(Deadline.within("4 seconds")))
        assert.strictEqual(back._tag, "SameDocument")
        assert.strictEqual(back.frame, frame.id)
        assert.strictEqual(back.url, first)
        assert.strictEqual(yield* page.url, parent)
      })),
    timeout
  )

  it.effect("back() fails when the iframe it moves is removed first", () =>
    Effect.scoped(Effect.gen(function*() {
      const { origin } = yield* site
      const page = yield* newPage
      const first = fixtureUrl(origin, "first")
      yield* page.goto(fixtureUrl(origin, `<iframe src="${first}"></iframe>`), { waitUntil: "load" })
      const child = page.frame(page.locator("iframe"))
      const frame = yield* child.resolve
      yield* frame.goto(fixtureUrl(origin, "second"), { waitUntil: "load" })
      // Holds the traversal's request until the scope closes
      const asked = yield* Deferred.make<void>()
      yield* page.route(first, () => Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never)))
      const back = yield* Effect.forkChild(Effect.flip(page.back()))
      yield* Deferred.await(asked)
      yield* page.evaluate(() => document.querySelector("iframe")!.remove())
      const error = yield* Fiber.join(back)
      assert.strictEqual(error._tag, "TargetGone")
      if (error._tag === "TargetGone") {
        assert.deepStrictEqual(error.target, { _tag: "Frame", id: frame.id })
      }
    })), timeout)
}
