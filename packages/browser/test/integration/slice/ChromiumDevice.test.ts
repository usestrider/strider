/** A device descriptor applied to a Chromium page: its viewport, scale, user agent, and touch. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Device } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { assertPinned, chromium } from "../browsers.ts"

const backend = Chromium.layer({ executablePath: chromium.executable }).pipe(Layer.provide(NodeServices.layer))

describe("Chromium device descriptors", () => {
  layer(backend, { excludeTestServices: true, timeout: 60_000 })((it) => {
    it.effect("gives a page a device's width, scale, user agent, and touch points", () =>
      Effect.gen(function*() {
        assertPinned("Chromium", (yield* Browser.Browser).info.version, chromium.version)
        const device = Device.descriptors["Pixel 7"]
        const page = yield* Browser.newPage({ emulation: device })
        yield* page.goto(
          "data:text/html,<meta name='viewport' content='width=device-width,initial-scale=1'><body>x</body>",
          { waitUntil: "load" }
        )
        const seen = yield* page.evaluateInMainWorld(() => ({
          width: innerWidth,
          ratio: devicePixelRatio,
          userAgent: navigator.userAgent,
          touchPoints: navigator.maxTouchPoints
        }))
        assert.deepStrictEqual(seen, {
          width: device.viewport.width,
          ratio: device.viewport.deviceScaleFactor,
          userAgent: device.userAgent,
          touchPoints: 5
        })
        assert.include(seen.userAgent, `Chrome/${chromium.version.split(".")[0]}.0.0.0`)
      }), 60_000)
  })
})
