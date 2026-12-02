/**
 * Chromium's WebUI pages in a context the browser created over the protocol. Chromium redirects some of them, which a
 * context made that way doesn't allow, to the browser's own profile, and the browser exits. Each URL runs in a
 * browser of its own, so one that takes the browser down doesn't hide another.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Browser } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as BrowserImpl from "../../../src/internal/browser.ts"
import * as CdpAdapter from "../../../src/internal/cdpAdapter.ts"
import * as ChromiumLauncher from "../../../src/internal/chromiumLauncher.ts"
import type * as Launch from "../../../src/internal/launch.ts"
import { chromium } from "../browsers.ts"

const urls = [
  "chrome://settings",
  "chrome://extensions",
  "chrome://history",
  "chrome://apps",
  "chrome://password-manager",
  "chrome://help",
  "chrome:settings",
  "view-source:chrome://settings"
]

describe("Chromium WebUI pages in a new context", () => {
  layer(NodeServices.layer, { excludeTestServices: true })((it) => {
    it.effect("leave the browser running and the page usable", () =>
      Effect.gen(function*() {
        const lost: Array<string> = []
        for (const url of urls) {
          let launched: Launch.Launched | undefined
          const outcome = yield* Effect.scoped(Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const page = yield* (yield* Browser.newContext()).newPage
            yield* Effect.exit(page.goto(url).pipe(Effect.timeout("5 seconds")))
            const evaluated = yield* Effect.exit(
              page.evaluateInMainWorld(() => 1 + 1).pipe(Effect.timeout("5 seconds"))
            )
            if ((yield* browser.isConnected) && Exit.isSuccess(evaluated) && evaluated.value === 2) return undefined
            const exited = launched === undefined
              ? "unknown"
              : yield* Effect.exit(launched.handle.exitCode.pipe(Effect.timeout("5 seconds")))
            return typeof exited === "string" ? exited : Exit.isSuccess(exited)
              ? `exit code ${exited.value}`
              : String(exited.cause).match(/signal: '(\w+)'/)?.[1] ?? String(exited.cause)
          })).pipe(Effect.provide(BrowserImpl.layer(Effect.fnUntraced(function*(sink) {
            const started = yield* ChromiumLauncher.launch({ executablePath: chromium.executable })
            launched = started.launched
            return yield* CdpAdapter.connect(started.transport, { sink, ownership: "launched" })
          }))))
          if (outcome !== undefined) lost.push(`${url} (${outcome})`)
        }
        assert.deepStrictEqual(lost, [], "the browser must survive each WebUI page and the page still evaluate")
      }), { timeout: 240_000 })
  })
})
