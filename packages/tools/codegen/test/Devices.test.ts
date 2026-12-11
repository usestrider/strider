/**
 * Device descriptors from DevTools' list: localized titles, orientations, the Chrome version, and what is left out.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Devices from "../src/Devices.ts"

const source = `
const UIStrings = {
  /**
   * @description A device's title.
   */
  laptop: 'Laptop with touch',
} as const;

const emulatedDevices = [
  {
    'title': 'Phone',
    'screen': {
      'horizontal': {'width': 640, 'height': 360},
      'device-pixel-ratio': 2.5,
      'vertical': {'width': 360, 'height': 640},
    },
    'capabilities': ['touch', 'mobile'],
    'user-agent': 'Mozilla/5.0 (Linux; Android 14) Chrome/%s Mobile Safari/537.36',
    'user-agent-metadata':
        {'platform': 'Android', 'platformVersion': '14', 'architecture': '', 'model': 'Phone', 'mobile': true},
    'type': 'phone',
  },
  {
    'title': 'Dual',
    'screen': {
      'horizontal': {'width': 720, 'height': 540},
      'device-pixel-ratio': 2,
      'vertical': {'width': 540, 'height': 720},
      'vertical-spanned': {'width': 1114, 'height': 720},
    },
    'capabilities': ['touch', 'mobile'],
    'user-agent': 'Mozilla/5.0 (iPad)',
    'modes': [
      {'title': 'default', 'orientation': 'vertical'},
      {'title': 'spanned', 'orientation': 'vertical-spanned'},
      {'title': 'default', 'orientation': 'horizontal'},
    ],
  },
  {
    /* DEVICE-LIST-IF-JS */
    'title': i18nLazyString(UIStrings.laptop),
    /* DEVICE-LIST-ELSE
    'title': 'Laptop with touch',
    DEVICE-LIST-END-IF */
    'screen': {
      'horizontal': {'width': 1280, 'height': 950},
      'device-pixel-ratio': 1,
      'vertical': {'width': 950, 'height': 1280},
    },
    'capabilities': ['touch'],
    'user-agent': '',
    'modes': [{'title': 'default', 'orientation': 'horizontal'}],
  },
];
`

describe("Devices", () => {
  const list = Devices.descriptors(Devices.parse(source), "155.0.8059.79")

  it("keeps the vendored source and license at the hashes recorded in SOURCE.md", async () => {
    const { createHash } = await import("node:crypto")
    const { readFile } = await import("node:fs/promises")
    const directory = new URL("../devices/source/", import.meta.url)
    const provenance = await readFile(new URL("SOURCE.md", directory), "utf8")
    for (const file of ["EmulatedDevices.ts", "LICENSE"]) {
      const entry = provenance.split("\n").find((line) => line.includes(`\`${file}\`:`))
      const expected = entry?.match(/`([a-f0-9]{64})`/)?.[1]
      assert.isDefined(expected, `${file} has a recorded SHA-256`)
      const bytes = await readFile(new URL(file, directory))
      assert.strictEqual(createHash("sha256").update(bytes).digest("hex"), expected, file)
    }
  })

  it("names each orientation, the first by the title and landscape after it, and skips spanned modes", () => {
    assert.deepStrictEqual(list.map((descriptor) => descriptor.name), [
      "Phone",
      "Phone landscape",
      "Dual",
      "Dual landscape",
      "Laptop with touch"
    ])
    assert.deepStrictEqual(list[1]!.viewport, { width: 640, height: 360, deviceScaleFactor: 2.5, mobile: true })
    assert.deepStrictEqual(list[3]!.viewport, { width: 720, height: 540, deviceScaleFactor: 2, mobile: true })
  })

  it("fills the reduced Chrome version into a user agent and leaves an empty one out", () => {
    assert.strictEqual(list[0]!.userAgent, "Mozilla/5.0 (Linux; Android 14) Chrome/155.0.0.0 Mobile Safari/537.36")
    assert.strictEqual(list[2]!.userAgent, "Mozilla/5.0 (iPad)")
    assert.isFalse("userAgent" in list[4]!)
  })

  it("keeps a device's client hints in each orientation, and leaves them out where it has none", () => {
    const hints = { platform: "Android", platformVersion: "14", architecture: "", model: "Phone", mobile: true }
    assert.deepStrictEqual(list[0]!.clientHints, hints)
    assert.deepStrictEqual(list[1]!.clientHints, hints)
    assert.isFalse("clientHints" in list[2]!)
  })

  it("reads a localized title from UIStrings, and keeps touch only where the device has it", () => {
    assert.deepStrictEqual(list[4], {
      name: "Laptop with touch",
      viewport: { width: 1280, height: 950, deviceScaleFactor: 1, mobile: false },
      touch: true
    })
  })

  it("parses the vendored list", async () => {
    const { readFile } = await import("node:fs/promises")
    const text = await readFile(new URL("../devices/source/EmulatedDevices.ts", import.meta.url), "utf8")
    const devices = Devices.parse(text)
    assert.isAbove(devices.length, 40)
    assert.isTrue(devices.some((device) => device.title === "iPhone SE"))
  })
})
