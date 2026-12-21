/**
 * Chromium's WebUI pages that a context the browser created over the protocol can't open. Chromium sends them to
 * the browser's own profile, and the browser exits, so `goto` refuses them there before anything is sent, and the
 * default context still opens them.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Deadline, type Page } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { assertPinned, chromium } from "../browsers.ts"

const backend = Chromium.layer({ executablePath: chromium.executable }).pipe(Layer.provide(NodeServices.layer))

/** What stopped `goto` within 1 s: a `PageError`'s reason, or another error's tag; `undefined` if it returned. */
const refusal = (page: Page.Page, url: string) =>
  page.goto(url, { waitUntil: "commit" }).pipe(
    Effect.timeout("1 second"),
    Effect.match({
      onFailure: (error) => error._tag === "PageError" ? error.reason._tag : error._tag,
      onSuccess: () => undefined
    })
  )

describe("Chromium WebUI pages", () => {
  layer(backend, { excludeTestServices: true, timeout: 60_000 })((it) => {
    it.effect(
      "are refused in a new context, leaving the browser running and the page usable",
      () =>
        Effect.gen(function*() {
          const browser = yield* Browser.Browser
          assertPinned("Chromium", browser.info.version, chromium.version)
          const page = yield* (yield* Browser.newContext()).newPage
          for (
            const url of [
              "chrome://settings",
              "CHROME://HISTORY",
              "chrome:password-manager",
              "view-source:chrome://help"
            ]
          ) {
            assert.strictEqual(yield* refusal(page, url), "Unsupported", url)
          }
          assert.isTrue(yield* browser.isConnected)
          assert.strictEqual(yield* page.evaluateInMainWorld(() => 1 + 1), 2)
        }),
      30_000
    )

    it.effect("open in the default context", () =>
      Effect.gen(function*() {
        const browser = yield* Browser.Browser
        const page = yield* (yield* browser.defaultContext.control).newPage
        // A `chrome://` navigation may not commit within the second; any failure, a refusal included, fails the case
        const navigation = yield* page.goto("chrome://settings", { waitUntil: "commit" }).pipe(
          Effect.timeoutOption("1 second")
        )
        if (Option.isSome(navigation)) assert.strictEqual(navigation.value.url, "chrome://settings/")
        assert.isTrue(yield* browser.isConnected)
        assert.strictEqual(yield* page.evaluateInMainWorld(() => 1 + 1), 2)
      }), 30_000)

    it.effect("commits chrome://version in the default context", () =>
      Effect.gen(function*() {
        const browser = yield* Browser.Browser
        assertPinned("Chromium", browser.info.version, chromium.version)
        const page = yield* (yield* browser.defaultContext.control).newPage
        const navigation = yield* page.goto("chrome://version", { waitUntil: "commit" }).pipe(
          Deadline.within("5 seconds")
        )
        assert.strictEqual(navigation._tag, "Committed")
        assert.strictEqual(navigation.url, "chrome://version/")
      }), 30_000)
  })
})
