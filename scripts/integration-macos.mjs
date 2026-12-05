/** Install immutable upstream builds, verify bytes, then run only the macOS integration project. */
import { mkdir } from "node:fs/promises"
import { run, withMacosBrowsers } from "./macos-browsers.mjs"

if (process.env.STRIDER_RECORD) throw new Error("macOS traffic recording is disabled: drift fixtures belong to Linux")
await withMacosBrowsers(async (browsers) => {
  const crashDatabase = process.env.STRIDER_MACOS_CRASH_DATABASE
  if (crashDatabase) await mkdir(crashDatabase, { recursive: true })
  // BREAKPAD_DUMP_LOCATION overrides DIR_CRASH_DUMPS on macOS. It is independent of --user-data-dir.
  // CHROME_HEADLESS marks an unattended bot, disabling uploads even if user consent is present.
  // No Chromium flags or test deadlines change. The workflow collects the database after profile cleanup.
  // Headed Chromium uses the runner's native WindowServer, never Xvfb. Browser profiles remain scope-owned.
  run("pnpm", ["exec", "vitest", "--run", "--config", "vitest.integration.macos.config.ts", ...process.argv.slice(2)], {
    ...process.env,
    ...(crashDatabase ? { BREAKPAD_DUMP_LOCATION: crashDatabase, CHROME_HEADLESS: "1" } : {}),
    ...browsers
  })
})
