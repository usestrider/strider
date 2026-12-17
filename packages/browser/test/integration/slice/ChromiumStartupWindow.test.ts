/**
 * Chromium's startup window, as `Chromium.LaunchOptions`' `startupWindow` sets it: a launch starts with no page by
 * default, and with its first tab in the default context when the option is `true`. A launch that asks for the
 * window and passes the switch that removes it, or asks for no window while naming a page among its arguments, is
 * refused before the browser starts.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Browser, LaunchProfile } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { chromium } from "../browsers.ts"

const timeout = 30_000

const launch = (options: Omit<Chromium.LaunchOptions, "executablePath">) =>
  Chromium.layer({ executablePath: chromium.executable, ...options }).pipe(Layer.provide(NodeServices.layer))

describe("Chromium's startup window", () => {
  it.live("starts with no page by default, and opens one on request", () =>
    Effect.gen(function*() {
      const browser = yield* Browser.Browser
      assert.deepStrictEqual(yield* browser.pages, [])
      assert.deepStrictEqual(yield* browser.defaultContext.pages, [])
      const page = yield* Browser.newPage()
      assert.strictEqual(String(yield* page.url), "about:blank")
    }).pipe(Effect.scoped, Effect.provide(launch({}))), timeout)

  it.live("starts with its first tab in the default context when asked", () =>
    Effect.gen(function*() {
      const browser = yield* Browser.Browser
      const pages = yield* browser.defaultContext.pages.waitFor((pages) => pages.length > 0)
      assert.lengthOf(pages, 1)
      assert.strictEqual(String(yield* pages[0]!.url), "about:blank")
      assert.lengthOf(yield* browser.pages, 1)
    }).pipe(Effect.scoped, Effect.provide(launch({ startupWindow: true }))), timeout)

  const url = "data:text/plain,start"
  for (
    const [description, source, options] of [
      ["the switch that removes it", "args", { args: ["--no-startup-window"] }],
      ["the single-dash switch and a page", "args", { args: ["-no-startup-window", url] }],
      ["the switch in a custom profile and a page", "profile", {
        profile: new LaunchProfile.LaunchProfile({
          ...LaunchProfile.automation,
          args: [...LaunchProfile.automation.args, "--no-startup-window"]
        }),
        args: [url]
      }]
    ] as const
  ) {
    it.live(
      `refuses the window with ${description}, before the browser starts`,
      () =>
        Effect.gen(function*() {
          const result = yield* Effect.result(Layer.build(launch({ startupWindow: true, ...options })))
          assert(result._tag === "Failure", "Chromium launched despite conflicting startup window options")
          assert(Browser.isBrowserError(result.failure), String(result.failure))
          assert.strictEqual(result.failure.reason._tag, "InvalidInput")
          assert.deepInclude(result.failure.reason, { input: source })
        }).pipe(Effect.scoped),
      timeout
    )
  }

  it.live(
    "refuses a page among args when startupWindow is false, before the browser starts",
    () =>
      Effect.gen(function*() {
        const error = yield* Layer.build(launch({ args: ["https://example.com/"] })).pipe(
          Effect.flip
        )
        assert(Browser.isBrowserError(error), String(error))
        assert(error.reason._tag === "InvalidInput")
        assert.strictEqual(error.reason.input, "args")
        assert.include(error.reason.hint, "startupWindow: true")
      }).pipe(Effect.scoped),
    timeout
  )
})
