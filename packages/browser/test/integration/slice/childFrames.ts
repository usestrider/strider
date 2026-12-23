/**
 * A child frame the page itself creates, through every backend's public API. The rule: once the page's own
 * evaluation has awaited an iframe's `load` and returned, the frame tree and the navigation log hold what that load
 * means, without waiting on either: the child is at the iframe's URL, and its navigation is logged once.
 */
import { assert, describe, layer } from "@effect/vitest"
import { type Browser, type Page, PageNavigation } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import { site } from "../adapter/harness.ts"
import * as SharedContext from "./sharedContext.ts"

const timeout = 60_000

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`

/** Adds an iframe at `url` from the page's main world, and returns once the iframe's `load` has fired there. */
const attachFrame = (page: Page.Page, id: string, url: string) =>
  page.evaluateInMainWorld(async ({ id, url }) => {
    const frame = document.createElement("iframe")
    frame.id = id
    frame.src = url
    document.body.appendChild(frame)
    await new Promise((resolve) => frame.onload = resolve)
  }, { id, url })

export const childFrames = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} child frames`, () => {
    layer(SharedContext.layer(backend), { excludeTestServices: true, timeout })((suite) => {
      const it = SharedContext.guard(suite)

      it.effect("holds a child frame's URL once the page has awaited its load", () =>
        Effect.gen(function*() {
          const { crossSite, origin } = yield* site
          const page = yield* SharedContext.newPage
          yield* page.goto(fixtureUrl(origin, "<p>top</p>"), { waitUntil: "load" })
          const sameSite = fixtureUrl(origin, "<p>same site</p>")
          yield* attachFrame(page, "same", sameSite)
          assert.deepStrictEqual((yield* page.frames).children.map((child) => child.url), [sameSite])
          const otherSite = fixtureUrl(crossSite, "<p>cross site</p>")
          yield* attachFrame(page, "cross", otherSite)
          assert.deepStrictEqual((yield* page.frames).children.map((child) => child.url), [sameSite, otherSite])
        }), timeout)

      it.effect(
        "logs a child frame's navigation once, after the page has awaited its load",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, "<p>top</p>"), { waitUntil: "load" })
            yield* attachFrame(page, "child", fixtureUrl(origin, "<p>first</p>"))
            const second = fixtureUrl(origin, "<p>second</p>")
            const before = (yield* PageNavigation.history(page, { frames: "all" })).entries.length
            yield* page.evaluateInMainWorld(async (url) => {
              const frame = document.getElementById("child") as HTMLIFrameElement
              frame.src = url
              await new Promise((resolve) => frame.onload = resolve)
            }, second)
            const after = (yield* PageNavigation.history(page, { frames: "all" })).entries.slice(before)
            assert.deepStrictEqual(after.map((entry) => entry.url), [second])
          }),
        timeout
      )

      it.effect(
        "evaluates in an iframe whose javascript: source the page's policy blocks",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            const html = `<iframe id="f" src='javascript:""'></iframe>`
            yield* page.goto(`${origin}/csp?html=${encodeURIComponent(html)}`, { waitUntil: "load" })
            const frame = yield* page.frame(page.locator("#f")).resolve
            assert.strictEqual(yield* frame.evaluateInMainWorld(() => location.href), "about:blank")
          }),
        timeout
      )

      it.effect(
        "reads and evaluates on the parent page while child iframes are removed concurrently",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, `<p>top</p><input id="parent-field" value="safe">`), {
              waitUntil: "load"
            })
            const field = page.locator("#parent-field")
            for (let round = 0; round < 10; round++) {
              yield* page.evaluateInMainWorld(() => {
                for (let i = 0; i < 4; i++) {
                  const frame = document.createElement("iframe")
                  frame.srcdoc = "<p>child</p>"
                  document.body.appendChild(frame)
                }
              })
              const [, ...reads] = yield* Effect.all(
                [
                  page.evaluateInMainWorld(() => {
                    for (const frame of document.querySelectorAll("iframe")) frame.remove()
                  }),
                  ...Array.from({ length: 4 }, () => field.readValue),
                  ...Array.from({ length: 2 }, () => page.evaluateInMainWorld(() => document.readyState))
                ],
                { concurrency: "unbounded" }
              )
              assert.deepStrictEqual(reads.slice(0, 4), ["safe", "safe", "safe", "safe"])
              assert.deepStrictEqual(reads.slice(4), ["complete", "complete"])
            }
          }),
        timeout
      )
    })
  })
