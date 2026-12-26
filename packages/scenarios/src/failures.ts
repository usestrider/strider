/**
 * Keeps what a failed Strider attempt leaves behind, such as the HAR it recorded, which its scope would delete.
 */
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as fs from "node:fs"
import * as path from "node:path"
import { inspect } from "node:util"

/**
 * When `program` fails, writes its error to `directory/error.txt` and copies the temporary files and directories it
 * made through `FileSystem` beside it, before the scope around it deletes them. Nothing else is copied, since a run's
 * output is published. A passing program leaves nothing, and a failed one fails as it did, whether or not the copy
 * worked.
 *
 * Errors and files are copied as they are, without redaction, so a scenario must keep anything private out of both.
 */
export const keepingFailure = <A, E, R>(
  program: Effect.Effect<A, E, R>,
  directory: string,
  log: (line: string) => void
): Effect.Effect<A, E, R | FileSystem.FileSystem> =>
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) => {
    const made: Array<string> = []
    const note = (file: string) => Effect.sync(() => void made.push(file))
    const attempt = (what: string, run: () => void) => {
      try {
        run()
      } catch (error) {
        log(`could not keep ${what} in ${directory}: ${String(error)}`)
      }
    }
    return program.pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        makeTempDirectory: (options) => Effect.tap(fileSystem.makeTempDirectory(options), note),
        makeTempDirectoryScoped: (options) => Effect.tap(fileSystem.makeTempDirectoryScoped(options), note),
        makeTempFile: (options) => Effect.tap(fileSystem.makeTempFile(options), note),
        makeTempFileScoped: (options) => Effect.tap(fileSystem.makeTempFileScoped(options), note)
      }),
      Effect.tapCause((cause) =>
        Effect.sync(() => {
          attempt("the error", () => {
            fs.mkdirSync(directory, { recursive: true })
            // The rendered cause has the stacks, and each inspected reason the fields a message leaves out
            const reasons = cause.reasons.map((reason) =>
              inspect(
                Cause.isFailReason(reason) ? reason.error : Cause.isDieReason(reason) ? reason.defect : reason,
                { depth: 10 }
              )
            )
            fs.writeFileSync(path.join(directory, "error.txt"), `${[Cause.pretty(cause), ...reasons].join("\n\n")}\n`)
          })
          for (const file of made) {
            attempt(file, () => fs.cpSync(file, path.join(directory, path.basename(file)), { recursive: true }))
          }
        })
      )
    )
  })
