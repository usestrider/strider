import { spawnSync } from "node:child_process"
import * as path from "node:path"

/**
 * Runs `src/bin.ts` with Node's background threads off. A Node process that ends by `process.exit()` or an uncaught
 * error can deadlock waiting for those threads after all its work is done (nodejs/node#64274). Drop the flag once the
 * pinned Node has the fix. It stays out of `bin.ts` and the package's scripts, whose measurements it would change.
 */
export const spawnBin = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) =>
  spawnSync(
    process.execPath,
    ["--single-threaded", path.resolve(import.meta.dirname, "../src/bin.ts"), ...args],
    { env, encoding: "utf8", timeout: 15_000 }
  )
