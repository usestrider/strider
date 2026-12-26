/**
 * What a run with `--output` writes about itself before it measures anything.
 */
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

/** Writes `start.json` into `directory`, keeping from `environment` only what describes the run. */
export const writeStart = (directory: string, argv: ReadonlyArray<string>, environment: NodeJS.ProcessEnv): void =>
  fs.writeFileSync(
    path.join(directory, "start.json"),
    JSON.stringify(
      {
        started: new Date().toISOString(),
        argv,
        cwd: path.resolve(import.meta.dirname, "../../.."),
        node: process.version,
        platform: process.platform,
        architecture: process.arch,
        release: os.release(),
        cpus: os.cpus(),
        memory: os.totalmem(),
        load: os.loadavg(),
        environment: Object.fromEntries(
          // By name, and never a credential: the output directory is retained, and the bucket's keys are STRIDER_ variables
          Object.entries(environment).filter(([key]) =>
            /^(STRIDER_|FONTCONFIG_|ALSA_|LANG$|LC_|TZ$)/.test(key) &&
            !key.startsWith("STRIDER_RECORDINGS_") &&
            !/SECRET|TOKEN|PASSWORD|CREDENTIAL|KEY|AUTH/i.test(key)
          )
        )
      },
      null,
      2
    )
  )
