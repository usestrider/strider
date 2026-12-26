import { spawnSync } from "node:child_process"
import * as path from "node:path"

/**
 * Runs `src/bin.ts` with V8's background tasks disabled. A Node process that ends by `process.exit()` or an uncaught
 * error can deadlock after all its work is done, as Node waits for a thread still running one of those tasks
 * (nodejs/node#64274). Drop the flag once the pinned Node has the fix. It stays out of `bin.ts` and the package's
 * scripts, whose measurements it would change.
 */
/** How long the process may run before it is killed. A test that starts one needs a longer limit than this. */
export const spawnTimeout = 15_000

export const spawnBin = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) =>
  spawnSync(
    process.execPath,
    ["--single-threaded", path.resolve(import.meta.dirname, "../src/bin.ts"), ...args],
    { env, encoding: "utf8", timeout: spawnTimeout }
  )
