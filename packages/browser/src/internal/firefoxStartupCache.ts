/**
 * The files of Firefox's own startup cache, kept in a directory the caller names so that a temporary profile can start
 * with them: compiled code of the Firefox build, and the `compatibility.ini` that says which build wrote it. Nothing
 * else of a profile is kept.
 *
 * Each set is a directory of its own, named by a hash of the executable's path and one of its `compatibility.ini`. It is
 * made whole under another name and renamed into place, and never written again, so a launch can't mix the files of
 * two builds or copy part of a set being saved.
 */
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Browser from "../Browser.ts"
import * as Ledger from "../Ledger.ts"
import * as Launch from "./launch.ts"

/** Each file's place in a profile; `compatibility.ini` last, since Firefox takes the rest only with it. */
const files = [
  "startupCache/scriptCache.bin",
  "startupCache/scriptCache-child.bin",
  "startupCache/startupCache.8.little",
  "compatibility.ini"
]

const nameOf = (file: string) => file.slice(file.lastIndexOf("/") + 1)

const hash = (text: string) =>
  Effect.map(
    Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
    (digest) => Array.from(new Uint8Array(digest, 0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("")
  )

/** A launch's use of the cache directory. */
export interface StartupCache {
  readonly directory: string
  /** What the names of this executable's sets start with. */
  readonly prefix: string
  /** The name of the set found for this executable; `undefined` when there was none. */
  readonly found: string | undefined
  /** The `compatibility.ini` of the set, when it was copied into the profile. */
  readonly copied: string | undefined
}

const removeFromProfile = (profile: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    Effect.andThen(
      fs.remove(`${profile}/startupCache`, { recursive: true, force: true }),
      fs.remove(`${profile}/compatibility.ini`, { force: true })
    )).pipe(Effect.ignore)

const copy = Effect.fnUntraced(function*(set: string, profile: string) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(`${profile}/startupCache`, { recursive: true })
  for (const file of files) yield* fs.copyFile(`${set}/${nameOf(file)}`, `${profile}/${file}`)
  return yield* fs.readFileString(`${profile}/compatibility.ini`)
})

/**
 * Makes the directory if it isn't there, and copies this executable's set into the new profile. A set that can't be
 * copied leaves nothing of itself there.
 */
export const prepare = Effect.fnUntraced(function*(directory: string, executable: string, profile: string) {
  const fs = yield* FileSystem.FileSystem
  const resolved = yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 }).pipe(
    Effect.andThen(fs.realPath(directory)),
    Effect.catch((error) =>
      Launch.fail(
        new Browser.ProfileUnavailable({
          path: directory,
          hint: `Couldn't create the startup cache directory: ${error.message}`,
          cause: error
        }),
        "create the startup cache directory"
      )
    )
  )
  const prefix = `${yield* hash(executable)}-`
  // A directory that can't be listed has no set to use
  const entries = yield* fs.readDirectory(resolved).pipe(Effect.orElseSucceed(() => []))
  const found = entries.find((entry) => entry.startsWith(prefix))
  const copied = found === undefined ? undefined : yield* copy(`${resolved}/${found}`, profile).pipe(
    Effect.catch(() => Effect.as(removeFromProfile(profile), undefined))
  )
  return { directory: resolved, prefix, found, copied } satisfies StartupCache
})

/**
 * Whether the Firefox that started on the profile took the set copied there: one of another build or install path
 * writes its own `compatibility.ini` before it is ready.
 */
export const accepted = (cache: StartupCache, profile: string) =>
  cache.copied === undefined
    ? Effect.succeed(false)
    : Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(`${profile}/compatibility.ini`)).pipe(
      Effect.map((compatibility) => compatibility === cache.copied),
      Effect.orElseSucceed(() => false)
    )

/**
 * Saves the set of a Firefox that quit by itself, then drops this executable's other sets. `rejected` names a set that
 * couldn't be used, which is moved out of the way first, since the new one may take its name.
 */
export const save = Effect.fnUntraced(function*(cache: StartupCache, profile: string, rejected: string | undefined) {
  const fs = yield* FileSystem.FileSystem
  const { directory, prefix } = cache
  const compatibility = yield* fs.readFileString(`${profile}/compatibility.ini`)
  const set = `${directory}/${prefix}${yield* hash(compatibility)}`
  // Recorded while it exists, so `strider prune` can reclaim one a killed program left
  const ledger = yield* Ledger.CurrentLedger
  let recorded: string | undefined
  yield* Effect.addFinalizer(() =>
    recorded === undefined ? Effect.void : ledger.remove({ _tag: "Directory", path: recorded })
  )
  // Made in the directory, so that renaming into place is one step on its filesystem
  const scratch = yield* fs.makeTempDirectoryScoped({ directory, prefix: ".saving-" })
  recorded = scratch
  yield* ledger.add({ _tag: "Directory", path: scratch })
  const made = `${scratch}/set`
  yield* fs.makeDirectory(made, { mode: 0o700 })
  for (const file of files) yield* fs.copyFile(`${profile}/${file}`, `${made}/${nameOf(file)}`)
  if (rejected !== undefined) yield* Effect.ignore(fs.rename(`${directory}/${rejected}`, `${scratch}/rejected`))
  yield* fs.rename(made, set).pipe(
    // Another launch saved this build's set first, which is whole
    Effect.catch((error) => Effect.flatMap(fs.exists(set), (there) => there ? Effect.void : Effect.fail(error)))
  )
  for (const entry of yield* fs.readDirectory(directory)) {
    if (entry.startsWith(prefix) && `${directory}/${entry}` !== set) {
      yield* Effect.ignore(fs.remove(`${directory}/${entry}`, { recursive: true, force: true }))
    }
  }
}, Effect.scoped)
