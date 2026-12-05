/**
 * The compat ports (`packages/compat`) on macOS: the pinned Chrome for Testing and Firefox, their downloads checked
 * as the macOS integration tests' are, and no Nix. Stock WebKit is WebKitGTK, which runs only on Linux, so
 * `STRIDER_COMPAT_BROWSERS` may name only Chromium and Firefox. Arguments go to Vitest, as `pnpm compat`'s do.
 */
import { run, withMacosBrowsers } from "./macos-browsers.mjs"

const browsers = (process.env.STRIDER_COMPAT_BROWSERS ?? "").split(",").map((name) => name.trim())
if (browsers.length === 0 || browsers.some((name) => name !== "chromium" && name !== "firefox")) {
  throw new Error("STRIDER_COMPAT_BROWSERS must name chromium, firefox, or both on macOS")
}
await withMacosBrowsers((environment) =>
  run("pnpm", ["exec", "vitest", "--run", "--config", "vitest.compat.config.ts", ...process.argv.slice(2)], {
    ...process.env,
    ...environment
  })
)
