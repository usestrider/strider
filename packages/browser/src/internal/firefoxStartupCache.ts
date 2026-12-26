/**
 * The files of Firefox's own startup cache, kept in a directory the caller names so that a temporary profile can start
 * with them: compiled code of the Firefox build, and the `compatibility.ini` that says which build wrote it. Nothing
 * else of a profile is kept.
 *
 * Each set is a directory of its own, named by a hash of the executable's path and one of its `compatibility.ini`. It is
 * made whole under another name and renamed into place, and never written again, so a launch can't mix the files of
 * two builds or copy part of a set being saved. It records its files' sizes, so that one cut short since, as by a
 * partial restore, isn't used. The directory is the caller's: nothing is removed from it but a set Firefox couldn't
 * use, and what saving one makes there.
 */
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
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

/** A set's record of its files' sizes, beside them and never copied into a profile. */
const sizesName = "sizes.json"
const Sizes = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Number))

const sizeOf = (file: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.stat(file)).pipe(Effect.map((info) => Number(info.size)))

const hash = (text: string) =>
  Effect.map(
    Effect.promise(() => crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
    (digest) => Array.from(new Uint8Array(digest, 0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("")
  )

/** A launch's use of the cache directory. */
export interface StartupCache {
  readonly directory: string
  /** What the names of this executable's sets start with, before the hash of their `compatibility.ini`. */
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
  const sizes = yield* Schema.decodeEffect(Sizes)(yield* fs.readFileString(`${set}/${sizesName}`))
  for (const file of files) {
    yield* fs.copyFile(`${set}/${nameOf(file)}`, `${profile}/${file}`)
    if ((yield* sizeOf(`${profile}/${file}`)) !== sizes[nameOf(file)]) {
      return yield* Effect.fail(`${nameOf(file)} isn't the size it was saved with`)
    }
  }
  return yield* fs.readFileString(`${profile}/compatibility.ini`)
})

/** The first set of this executable in the directory: a directory with a set's whole name. */
const find = Effect.fnUntraced(function*(directory: string, prefix: string) {
  const fs = yield* FileSystem.FileSystem
  // A directory that can't be listed has no set to use
  const entries = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))
  for (const entry of entries) {
    if (!entry.startsWith(prefix) || !/^[0-9a-f]{16}$/.test(entry.slice(prefix.length))) continue
    const info = yield* Effect.option(fs.stat(`${directory}/${entry}`))
    if (Option.isSome(info) && info.value.type === "Directory") return entry
  }
  return undefined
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
  const found = yield* find(resolved, prefix)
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
 * Saves the set of a Firefox that quit by itself. `rejected` names the set this launch was given and couldn't use, which
 * is removed: it is moved out of the way first, since the new one may take its name. Every other set stays.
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
  const sizes: Record<string, number> = {}
  for (const file of files) {
    yield* fs.copyFile(`${profile}/${file}`, `${made}/${nameOf(file)}`)
    const size = yield* sizeOf(`${made}/${nameOf(file)}`)
    if (size === 0) return yield* Effect.fail(`Firefox left ${nameOf(file)} empty`)
    sizes[nameOf(file)] = size
  }
  yield* fs.writeFileString(`${made}/${sizesName}`, yield* Schema.encodeEffect(Sizes)(sizes))
  if (rejected !== undefined) yield* Effect.ignore(fs.rename(`${directory}/${rejected}`, `${scratch}/rejected`))
  yield* fs.rename(made, set).pipe(
    // Another launch saved this build's set first, which is whole
    Effect.catch((error) => Effect.flatMap(fs.exists(set), (there) => there ? Effect.void : Effect.fail(error)))
  )
}, Effect.scoped)
