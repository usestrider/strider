import { assert, describe, it } from "@effect/vitest"
import { globSync, readdirSync, readFileSync } from "node:fs"
import { basename } from "node:path"
import { fileURLToPath } from "node:url"
import {
  macosIntegrationConfig,
  type MacosIntegrationJob,
  macosIntegrationJobs,
  readMacosIntegrationJob
} from "../../../vitest.integration.macos.config.ts"

const root = fileURLToPath(new URL("../", import.meta.url))

const selected = (job?: MacosIntegrationJob) => {
  const { exclude, include } = macosIntegrationConfig(job).test.projects[0]!.test
  return globSync(include, { cwd: root, exclude }).sort()
}

describe("macOS integration jobs", () => {
  it("accepts only chromium, firefox or an unset selection", () => {
    assert.deepStrictEqual([...macosIntegrationJobs], ["chromium", "firefox"])
    for (const job of macosIntegrationJobs) assert.strictEqual(readMacosIntegrationJob(job), job)
    assert.strictEqual(readMacosIntegrationJob(undefined), undefined)
    assert.strictEqual(readMacosIntegrationJob(""), undefined)
    for (const invalid of ["webkit", "other", "all", "toString", "CHROMIUM", "unknown"]) {
      assert.throws(
        () => readMacosIntegrationJob(invalid),
        `STRIDER_INTEGRATION_JOB is ${invalid}: use chromium or firefox on macOS`
      )
    }
  })

  it("sets a 60 s Vitest test timeout for every job selection", () => {
    for (const job of [...macosIntegrationJobs, undefined]) {
      assert.strictEqual(macosIntegrationConfig(job).test.testTimeout, 60_000)
    }
  })

  it("selects every adapter and slice file but WebKit's when unset", () => {
    const files = ["adapter", "slice"].flatMap((directory) =>
      readdirSync(`${root}test/integration/${directory}`)
        .filter((name) => name.endsWith(".test.ts") && !name.startsWith("WebKit"))
        .map((name) => `test/integration/${directory}/${name}`)
    ).sort()
    assert.isNotEmpty(files)
    assert.deepStrictEqual(selected(), files)
  })

  it("selects the pinned Firefox scheme check on macOS", () => {
    // The macOS and Linux builds can register different protocol handlers.
    const title = "knows every scheme the pinned Firefox loads itself"
    const files = globSync("test/integration/**/Firefox*.test.ts", { cwd: root })
      .filter((file) => readFileSync(root + file, "utf8").includes(title))
    assert.lengthOf(files, 1)
    assert.include(selected("firefox"), files[0]!)
  })

  it("runs every selected file in exactly one job", () => {
    const chromium = selected("chromium")
    const firefox = selected("firefox")
    assert.isNotEmpty(chromium)
    assert.isNotEmpty(firefox)
    assert.deepStrictEqual(chromium.filter((file) => firefox.includes(file)), [])
    assert.deepStrictEqual([...chromium, ...firefox].sort(), selected())
  })

  it("runs a browser's files in its job, and the files no browser names in Chromium's", () => {
    assert.isTrue(selected("firefox").every((file) => basename(file).startsWith("Firefox")))
    // A file added here runs in the Chromium job: check that it drives Chromium, or no browser.
    assert.deepStrictEqual(
      selected("chromium").map((file) => basename(file)).filter((name) => !name.startsWith("Chromium")),
      ["StallProbe.test.ts", "AttachedUploads.slice.test.ts"]
    )
  })
})
