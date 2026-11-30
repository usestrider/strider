/**
 * Time zone names from tzdata's files: which are primary, and what each link resolves to.
 */
import { assert, describe, it } from "@effect/vitest"
import * as TimeZones from "../src/TimeZones.ts"

const europe = `Zone\tEurope/Berlin\t1:00\tEU\tCE%sT
Zone\tEurope/Kyiv\t2:00\tEU\tEE%sT # a comment`
const etcetera = `Zone\tEtc/UTC\t0\t-\tUTC
Zone\tEtc/GMT\t0\t-\tGMT
Zone\tEtc/GMT-10\t10\t-\t+10
Link\tEtc/GMT\t\tGMT`
const backward = `Link\tEurope/Berlin\t\tEurope/Copenhagen
Link\tEurope/Kyiv\t\tEurope/Kiev
Link\tEtc/UTC\t\tUTC
Link\tEtc/UTC\t\tEtc/Zulu`
const zoneTab = `# country\tcoordinates\tTZ
DE\t+5230+01322\tEurope/Berlin
DK\t+5540+01235\tEurope/Copenhagen
UA\t+5026+03031\tEurope/Kyiv`

describe("TimeZones", () => {
  it("names zones, country links and UTC primary, and resolves every other link", () => {
    const names = TimeZones.names([europe, etcetera, backward], zoneTab)
    assert.deepStrictEqual(names.primary, ["Etc/GMT-10", "Europe/Berlin", "Europe/Copenhagen", "Europe/Kyiv", "UTC"])
    assert.deepStrictEqual(
      Object.fromEntries(names.links),
      { "Etc/GMT": "UTC", "Etc/UTC": "UTC", "Etc/Zulu": "UTC", "Europe/Kiev": "Europe/Kyiv", "GMT": "UTC" }
    )
  })

  it("refuses a name defined twice", () => {
    assert.throws(() => TimeZones.names([europe, europe], ""), /Europe\/Berlin is defined twice/)
  })
})
