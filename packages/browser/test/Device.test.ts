/**
 * The device table: its names, each landscape against its portrait, and the Chrome version in its user agents.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Device from "../src/Device.ts"
import browsers from "./integration/browsers.json" with { type: "json" }

const entries = Object.entries(Device.descriptors) as ReadonlyArray<[Device.Name, Device.Descriptor]>

describe("Device.descriptors", () => {
  it("names DevTools' devices, each name once", () => {
    const names = entries.map(([name]) => name)
    assert.strictEqual(new Set(names).size, names.length)
    assert.include(names, "iPhone SE")
    assert.include(names, "Pixel 7 landscape")
  })

  it("gives a landscape its portrait's width and height swapped, and the rest alike", () => {
    let pairs = 0
    for (const [name, landscape] of entries) {
      if (!name.endsWith(" landscape")) continue
      const portrait = Device.descriptors[name.slice(0, -" landscape".length) as Device.Name]
      assert.deepStrictEqual(landscape, {
        ...portrait,
        viewport: { ...portrait.viewport, width: portrait.viewport.height, height: portrait.viewport.width }
      })
      pairs++
    }
    assert.isAbove(pairs, 30)
  })

  it("states the pinned Chromium's major version in its Chrome user agents, reduced", () => {
    const major = browsers.chromium.version.split(".")[0]
    const chrome = entries.flatMap(([, descriptor]) => descriptor.userAgent?.match(/Chrome\/[\d.]+/g) ?? [])
    assert.isAbove(chrome.length, 0)
    for (const version of chrome) assert.strictEqual(version, `Chrome/${major}.0.0.0`)
  })

  it("keeps touch only for a device that has it, and a laptop's own user agent", () => {
    assert.deepStrictEqual(Device.descriptors["Laptop with MDPI screen"], {
      viewport: { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }
    })
    assert.strictEqual(Device.descriptors["iPhone SE"].touch, true)
  })
})
