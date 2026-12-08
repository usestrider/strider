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
      it.effect("sets the caller's preferences in a temporary profile", () =>
        devicePixelRatio.pipe(
          Effect.provide(Firefox.layer({ executablePath: firefox.executable, prefs })),
          Effect.map((ratio) => assert.strictEqual(ratio, 1.5))
        ), timeout)

      it.effect("keeps a retained homepage's default startup mode", () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const served = yield* site
          const profile = yield* fs.makeTempDirectoryScoped({ prefix: "strider-firefox-homepage-" })
          const homepage = `${served.origin}/`
          // Firefox need not save browser.startup.page when it has its default value, 1.
          yield* fs.writeFileString(`${profile}/prefs.js`, `user_pref("browser.startup.homepage", "${homepage}");`)
          yield* Browser.Browser.pipe(
            Effect.provide(Firefox.layer({ executablePath: firefox.executable, userDataDir: profile }))
          )
          // Mode 0 persists past this launch and disables the homepage in later ordinary Firefox launches.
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
          yield* devicePixelRatio.pipe(
            Effect.provide(Firefox.layer({ executablePath: firefox.executable, userDataDir: profile }))
          )
          const saved = yield* fs.readFileString(`${profile}/prefs.js`)
          assert.include(saved, `user_pref("browser.startup.page", 3);`)
          assert.include(saved, `user_pref("browser.startup.homepage", "https://example.com/");`)
        }).pipe(Effect.scoped), timeout)

      it.effect("sets the caller's preferences in a profile directory of the caller's", () =>
        Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const profile = yield* fs.makeTempDirectoryScoped({ prefix: "strider-firefox-prefs-" })
          const ratio = yield* devicePixelRatio.pipe(
            Effect.provide(Firefox.layer({ executablePath: firefox.executable, userDataDir: profile, prefs }))
          )
          assert.strictEqual(ratio, 1.5)
          assert.include(
            yield* fs.readFileString(`${profile}/user.js`),
            `user_pref("layout.css.devPixelsPerPx", "1.5");`
          )
        }).pipe(Effect.scoped), timeout)
    }
  )
})
