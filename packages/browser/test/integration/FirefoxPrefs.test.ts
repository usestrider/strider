/** The preferences a Firefox launch takes, written to the profile's `user.js`, temporary or the caller's own. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, layer } from "@effect/vitest"
import { Browser } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import { site } from "./adapter/harness.ts"
import { firefox } from "./browsers.ts"

const timeout = 60_000
const prefs = { "layout.css.devPixelsPerPx": "1.5" }

const devicePixelRatio = Effect.scoped(Effect.gen(function*() {
  const page = yield* Browser.newPage()
  return yield* page.evaluateInMainWorld(() => globalThis.devicePixelRatio)
}))

describe("Firefox launch preferences", () => {
  layer(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor), { excludeTestServices: true })(
    (it) => {
      it.effect("sets the caller's preferences in a temporary profile", () => {
        // A tab and backslashes, which user.js has to escape as Firefox reads them
        const userAgent = "Strider\ttab C:\\temp"
        return Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          return yield* page.evaluateInMainWorld(() => [globalThis.devicePixelRatio, navigator.userAgent] as const)
        })).pipe(
          Effect.provide(Firefox.layer({
            executablePath: firefox.executable,
            prefs: { ...prefs, "general.useragent.override": userAgent }
          })),
          Effect.map((seen) => assert.deepStrictEqual(seen, [1.5, userAgent]))
        )
      }, timeout)

      it.effect("keeps a retained homepage's default startup mode", () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const served = yield* site
          const profile = yield* fs.makeTempDirectoryScoped({ prefix: "strider-firefox-homepage-" })
          const homepage = `${served.origin}/`
          // Firefox need not save browser.startup.page when it has its default value, 1.
          yield* fs.writeFileString(`${profile}/prefs.js`, `user_pref("browser.startup.homepage", "${homepage}");`)
          const userJs = yield* Effect.andThen(Browser.Browser, fs.readFileString(`${profile}/user.js`)).pipe(
            Effect.provide(Firefox.layer({ executablePath: firefox.executable, userDataDir: profile }))
          )
          // Closing takes launch preferences back from prefs.js, so check user.js while Firefox runs too.
          assert.notInclude(userJs, `"browser.startup.page"`)
          assert.notInclude(userJs, `"browser.startup.homepage"`)
          // Mode 0 would disable the homepage during this launch and in later launches if left behind.
          assert.notInclude(yield* fs.readFileString(`${profile}/prefs.js`), `user_pref("browser.startup.page", 0);`)
        }).pipe(Effect.scoped), timeout)

      it.effect("keeps a retained profile's session-restore and homepage preferences", () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const profile = yield* fs.makeTempDirectoryScoped({ prefix: "strider-firefox-startup-" })
          // Firefox's settings UI saves these in prefs.js, not user.js.
          yield* fs.writeFileString(
            `${profile}/prefs.js`,
            [
              `user_pref("browser.startup.page", 3);`,
              `user_pref("browser.startup.homepage", "https://example.com/");`
            ].join("\n")
          )
          const userJs = yield* Effect.andThen(devicePixelRatio, fs.readFileString(`${profile}/user.js`)).pipe(
            Effect.provide(Firefox.layer({ executablePath: firefox.executable, userDataDir: profile }))
          )
          assert.notInclude(userJs, `"browser.startup.page"`)
          assert.notInclude(userJs, `"browser.startup.homepage"`)
          const saved = yield* fs.readFileString(`${profile}/prefs.js`)
          assert.include(saved, `user_pref("browser.startup.page", 3);`)
          assert.include(saved, `user_pref("browser.startup.homepage", "https://example.com/");`)
        }).pipe(Effect.scoped), timeout)

      // Firefox skips from an unfinished line to the next semicolon, and an open comment runs on until one closes it
      it.effect("states the headless pointer after a user.js line with no semicolon", () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const profile = yield* fs.makeTempDirectoryScoped({ prefix: "strider-firefox-semicolon-" })
          yield* fs.writeFileString(
            `${profile}/prefs.js`,
            `user_pref("ui.primaryPointerCapabilities", 0);\nuser_pref("ui.allPointerCapabilities", 0);\n`
          )
          const mine = `user_pref("browser.warnOnQuit", true)`
          yield* fs.writeFileString(`${profile}/user.js`, mine)
          const matched = yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            return yield* page.evaluateInMainWorld(() =>
              ["(hover: hover)", "(any-hover: hover)", "(pointer: fine)", "(any-pointer: fine)"]
                .map((query) => matchMedia(query).matches)
            )
          })).pipe(Effect.provide(Firefox.layer({ executablePath: firefox.executable, userDataDir: profile })))
          assert.deepStrictEqual(matched, [true, true, true, true])
          assert.strictEqual(yield* fs.readFileString(`${profile}/user.js`), mine)
        }).pipe(Effect.scoped), timeout)

      it.effect(
        "sets the caller's preferences after a comment their user.js never closes",
        () =>
          Effect.gen(function*() {
            const fs = yield* FileSystem.FileSystem
            const profile = yield* fs.makeTempDirectoryScoped({ prefix: "strider-firefox-comment-" })
            yield* fs.writeFileString(`${profile}/user.js`, "/* note\n")
            const ratio = yield* devicePixelRatio.pipe(
              Effect.provide(Firefox.layer({ executablePath: firefox.executable, userDataDir: profile, prefs }))
            )
            assert.strictEqual(ratio, 1.5)
          }).pipe(Effect.scoped),
        timeout
      )

      it.effect("sets the caller's preferences in a profile directory of the caller's", () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const profile = yield* fs.makeTempDirectoryScoped({ prefix: "strider-firefox-prefs-" })
          const { ratio, userJs } = yield* Effect.all({
            ratio: devicePixelRatio,
            userJs: fs.readFileString(`${profile}/user.js`)
          }).pipe(Effect.provide(Firefox.layer({ executablePath: firefox.executable, userDataDir: profile, prefs })))
          assert.strictEqual(ratio, 1.5)
          assert.include(userJs, `user_pref("layout.css.devPixelsPerPx", "1.5");`)
        }).pipe(Effect.scoped), timeout)
    }
  )
})
