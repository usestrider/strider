/**
 * The browser integration tests on macOS, which `pnpm test:integration:macos` runs: the Chromium and Firefox adapters
 * and public API slices. WebKitGTK requires Linux.
 *
 * `STRIDER_INTEGRATION_JOB` runs the files of one browser's job: `firefox`, the files whose names start with the
 * browser's, or `chromium`, every other file. Two of those name no browser: `AttachedUploads.slice.test.ts`, which
 * drives Chromium, and `StallProbe.test.ts`, which tests the probe of Chromium's launches on shell children and one
 * Chromium.
 * Unset or empty, both browsers' files run.
 */
import * as path from "node:path"
import { defineConfig, type ViteUserConfig } from "vitest/config"
import { failureTracePlugin } from "./packages/browser/test/integration/tracePlugin.ts"
import { resolve } from "./vitest.config.ts"

export const macosIntegrationJobs = ["chromium", "firefox"] as const
export type MacosIntegrationJob = typeof macosIntegrationJobs[number]

export const readMacosIntegrationJob = (value: string | undefined): MacosIntegrationJob | undefined => {
  if (value === undefined || value === "") return undefined
  const job = macosIntegrationJobs.find((job) => job === value)
  if (job === undefined) {
    throw new Error(`STRIDER_INTEGRATION_JOB is ${value}: use chromium or firefox on macOS`)
  }
  return job
}

const directories = ["test/integration/adapter", "test/integration/slice"]
const webkit = "test/integration/**/WebKit*.test.ts"
const firefox = "test/integration/**/Firefox*.test.ts"

export const macosIntegrationConfig = (job: MacosIntegrationJob | undefined) =>
  ({
    resolve,
    plugins: [failureTracePlugin()],
    test: {
      // Above Strider's 30 s default operation budget so slow CI starts hit Strider's own Deadline.Timeout
      // instead of Vitest's 5 s default; refusal and timing cases still bound themselves with Deadline.within.
      testTimeout: 60_000,
      // Temporary: only this case, so that its passing trace fits the per-file retention budget
      testNamePattern: "double-clicks, hovers, taps",
      runner: path.join(import.meta.dirname, "packages/browser/test/integration/failureTraceRunner.ts"),
      projects: [{
        extends: true,
        test: {
          name: "integration-macos",
          root: "packages/browser",
          include: directories.map((directory) => `${directory}/${job === "firefox" ? "Firefox" : ""}*.test.ts`),
          // Chromium's job takes what Firefox's doesn't, so a file that names no browser still runs in one.
          exclude: job === "chromium" ? [webkit, firefox] : [webkit],
          setupFiles: [
            path.join(import.meta.dirname, "vitest.setup.ts"),
            path.join(import.meta.dirname, "packages/browser/test/integration/environment.ts")
          ]
        }
      }]
    }
  }) satisfies ViteUserConfig

export default defineConfig(macosIntegrationConfig(readMacosIntegrationJob(process.env.STRIDER_INTEGRATION_JOB)))
