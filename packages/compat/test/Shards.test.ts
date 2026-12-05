import { describe, expect, it } from "vitest"
import { report, type Run } from "../src/ledger.ts"
import { plan } from "../src/shards.ts"

const oopif = "ports/playwright/library/chromium/oopif.test.ts"

describe("planning shards", () => {
  it("plans Linux runners only, unless asked for macOS", () => {
    const shards = plan({ browsers: ["chromium", "firefox", "webkit"], target: 900, maxPerBrowser: 8, filter: [oopif] })
    expect(shards.map((shard) => [shard.name, shard.runner])).toEqual([["chromium-1", "ubuntu-24.04"]])
  })

  it("plans Chromium and Firefox again on macOS, never stock WebKit", () => {
    const shards = plan({
      browsers: ["chromium", "firefox", "webkit"],
      target: 100_000,
      maxPerBrowser: 8,
      filter: ["ports/puppeteer/**"],
      macos: true
    })
    const macos = shards.filter((shard) => shard.platform === "macos")
    expect(macos.map((shard) => [shard.name, shard.runner])).toEqual([
      ["macos-chromium-1", "macos-15"],
      ["macos-firefox-1", "macos-15"]
    ])
    expect(shards.filter((shard) => shard.platform === "linux").map((shard) => shard.browser)).toEqual([
      "chromium",
      "firefox",
      "webkit"
    ])
  })
})

describe("the report", () => {
  it("labels each platform's counts and findings", () => {
    const run = (platform: Run["platform"]): Run => ({
      name: "both",
      date: "2026-12-05T00:00:00.000Z",
      ...(platform === undefined ? {} : { platform }),
      browsers: ["chromium"],
      results: [],
      files: []
    })
    const markdown = report([{ run: run(undefined), findings: [] }, { run: run("macos"), findings: [] }])
    expect(markdown).toContain("| playwright | linux | chromium |")
    expect(markdown).toContain("| playwright | macos | chromium |")
  })
})
