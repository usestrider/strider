/**
 * The time zones Strider accepts, and the form each backend sends one in. Firefox's BiDi takes only the names its
 * `Intl.supportedValuesOf("timeZone")` lists, captured once from the pinned Firefox with what its `Intl` resolves
 * every other name to (`fixtures/firefoxTimeZones.ts`), so every name Strider accepts must reach Firefox as the
 * name Firefox itself resolves it to.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Adapter from "../src/internal/adapter.ts"
import * as CdpWire from "../src/internal/cdpWire.ts"
import * as ProtocolClient from "../src/internal/protocolClient.ts"
import * as TimeZone from "../src/internal/timeZone.ts"
import * as TimeZones from "../src/internal/timeZones.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import * as firefox from "./fixtures/firefoxTimeZones.ts"

const parse = (input: string) => {
  const zone = TimeZone.parse(input)
  assert.isDefined(zone, input)
  return zone!
}

describe("TimeZone", () => {
  it("preserves a time zone override server failure as a protocol failure", () => {
    const error = new Protocol.ProtocolError({
      reason: ProtocolClient.classify(CdpWire.errors, "Emulation.setTimezoneOverride", {
        code: -32000,
        message: "Timezone override is already in effect"
      })
    })
    assert.deepStrictEqual(Adapter.protocolError(error).reason, { _tag: "Protocol", error })
  })

  it("sends each name Firefox lists as written", () => {
    for (const name of firefox.timeZones) assert.strictEqual(TimeZone.bidi(parse(name)), name)
  })

  it("resolves aliases to a primary name in the same country", () => {
    assert.strictEqual(TimeZone.bidi(parse("Iceland")), "Atlantic/Reykjavik")
    assert.strictEqual(TimeZone.bidi(parse("Pacific/Truk")), "Pacific/Chuuk")
  })

  it("sends every other name as the name Firefox resolves it to", () => {
    const listed = new Set(firefox.timeZones)
    for (const name of [...TimeZones.primary, ...Object.keys(TimeZones.links)]) {
      assert.isTrue(listed.has(TimeZone.bidi(parse(name))), `${name} is sent as ${TimeZone.bidi(parse(name))}`)
    }
    assert.deepStrictEqual(Object.keys(TimeZones.links).sort(), Object.keys(firefox.resolved).sort())
    for (const [name, primary] of Object.entries(firefox.resolved)) {
      assert.strictEqual(TimeZone.bidi(parse(name)), primary, name)
    }
    assert.strictEqual(TimeZone.bidi(parse("Asia/Calcutta")), "Asia/Kolkata")
    assert.strictEqual(TimeZone.bidi(parse("US/Pacific")), "America/Los_Angeles")
    assert.strictEqual(TimeZone.bidi(parse("GMT")), "UTC")
    assert.strictEqual(TimeZone.bidi(parse("Europe/Copenhagen")), "Europe/Copenhagen")
  })

  it("matches a name without regard to case, and sends it as the database spells it", () => {
    assert.strictEqual(TimeZone.cdp(parse("asia/CALCUTTA")), "Asia/Calcutta")
    assert.strictEqual(TimeZone.bidi(parse("asia/CALCUTTA")), "Asia/Kolkata")
    assert.strictEqual(TimeZone.bidi(parse("utc")), "UTC")
  })

  it("does not fold non-ASCII characters into an IANA name", () => {
    assert.isUndefined(TimeZone.parse("Asia/\u212Aolkata"))
  })

  it("sends an offset as GMT±HH:MM to CDP and ±HH:MM to BiDi", () => {
    for (
      const [input, cdp, bidi] of [
        ["+10:00", "GMT+10:00", "+10:00"],
        ["+1000", "GMT+10:00", "+10:00"],
        ["+10", "GMT+10:00", "+10:00"],
        ["-12:34", "GMT-12:34", "-12:34"],
        ["GMT+10:00", "GMT+10:00", "+10:00"],
        ["GMT-05:30", "GMT-05:30", "-05:30"],
        ["-00:00", "GMT+00:00", "+00:00"],
        ["GMT-00:00", "GMT+00:00", "+00:00"],
        ["+23:59", "GMT+23:59", "+23:59"]
      ]
    ) {
      assert.deepStrictEqual([TimeZone.cdp(parse(input!)), TimeZone.bidi(parse(input!))], [cdp, bidi], input)
    }
  })

  it("refuses what is neither a name nor an offset", () => {
    for (const input of ["Mars/Olympus", "", "+24:00", "+10:60", "+1:00", "GMT+10", "GMT+1000", "+10:00:00", "IST"]) {
      assert.isUndefined(TimeZone.parse(input), input)
    }
  })
})
