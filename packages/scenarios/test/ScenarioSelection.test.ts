import { describe, expect, it } from "vitest"
import { selectRecordings, selectScenarios } from "../src/selection.ts"

const all = [
  { name: "a" },
  { name: "b", recording: "site-one" },
  { name: "c", recording: "site-one" },
  { name: "d", recording: "site-two" },
  { name: "e" }
] as const

describe("scenario selection", () => {
  it("takes every scenario, or those with no recording when paired, when none is named", () => {
    expect(selectScenarios(all, undefined, false).map((s) => s.name)).toEqual(["a", "b", "c", "d", "e"])
    expect(selectScenarios(all, undefined, true).map((s) => s.name)).toEqual(["a", "e"])
    expect(selectScenarios(all, "", true).map((s) => s.name)).toEqual(["a", "e"])
  })
  it("takes a comma-separated list in scenario order", () => {
    expect(selectScenarios(all, "e, a", true).map((s) => s.name)).toEqual(["a", "e"])
  })
  it("rejects unknown names", () => {
    expect(() => selectScenarios(all, "a,x", false)).toThrow("Unknown scenarios: x")
  })
})

describe("recording selection", () => {
  const recordingNames = ["site-one", "site-two"] as const
  it("takes every recording when --only is omitted", () => {
    expect(selectRecordings(all, recordingNames, undefined)).toEqual(["site-one", "site-two"])
  })
  it("rejects empty, blank, or comma-only --only values", () => {
    for (const value of ["", "   ", ",", " , , "]) {
      expect(() => selectRecordings(all, recordingNames, value)).toThrow(/--only|scenario names/i)
    }
  })
  it("returns unique recording names for the selected scenarios", () => {
    expect(selectRecordings(all, recordingNames, "b, c")).toEqual(["site-one"])
    expect(selectRecordings(all, recordingNames, "a, d")).toEqual(["site-two"])
    expect(selectRecordings(all, recordingNames, "d, b, c")).toEqual(["site-one", "site-two"])
  })
  it("fails clearly when none of the selected scenarios use a recording", () => {
    expect(() => selectRecordings(all, recordingNames, "a, e")).toThrow(
      "None of the selected scenarios use a recording: a, e"
    )
  })
  it("rejects unknown scenario names", () => {
    expect(() => selectRecordings(all, recordingNames, "b, missing")).toThrow("Unknown scenarios: missing")
  })
})
