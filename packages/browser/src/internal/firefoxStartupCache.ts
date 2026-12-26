/**
 * The files of Firefox's own startup cache, kept in a directory the caller names so that a temporary profile can start
 * with them: compiled code of the Firefox build, and the `compatibility.ini` that says which build wrote it. Nothing
 * else of a profile is kept.
 *
 * Each set is a directory named `<executable>-<build>-<n>`: hashes of the executable's path and of the set's
 * `compatibility.ini`, and a number. It is made whole under another name and renamed into place, and never written
 * again, so a launch can't mix the files of two builds or copy part of a set being saved. A set saved in place of one of
 * its own build that a launch turned down takes the next number, so that a launch removing the one it turned down can't
 * take another's repair for it. A set records its files' sizes, so that one cut short since, as by a partial restore,
 * isn't used.
 *
 * The directory is the caller's. Only a directory with a set's name that holds nothing but the files Strider writes is a
 * set; anything else there is never read or moved, and a set takes the next number past it. Nothing is removed but a set
 * Firefox couldn't use, and what saving one makes there.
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
  /** What the names of this executable's sets start with, before their build and number. */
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

/** Which directory is at a path: another one put there since has another inode or time. */
const identity = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.stat(path)).pipe(
    Effect.map((info) => `${Option.getOrUndefined(info.ino)} ${Option.getOrUndefined(info.mtime)?.getTime()}`)
  )

const copy = Effect.fnUntraced(function*(set: string, profile: string) {
  const fs = yield* FileSystem.FileSystem
  const before = yield* identity(set)
  yield* fs.makeDirectory(`${profile}/startupCache`, { recursive: true })
  const sizes = yield* Schema.decodeEffect(Sizes)(yield* fs.readFileString(`${set}/${sizesName}`))
  for (const file of files) {
    yield* fs.copyFile(`${set}/${nameOf(file)}`, `${profile}/${file}`)
    if ((yield* sizeOf(`${profile}/${file}`)) !== sizes[nameOf(file)]) {
      return yield* Effect.fail(`${nameOf(file)} isn't the size it was saved with`)
    }
  }
  // A name can come free and be taken again, so the files may not all be one set's
  if ((yield* identity(set)) !== before) return yield* Effect.fail("The set was replaced while it was copied")
  return yield* fs.readFileString(`${profile}/compatibility.ini`)
})

const isLink = (path: string) => Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readLink(path)).pipe(Effect.isSuccess)

/**
 * Whether what's at a set's name is a set: a directory that holds only files Strider writes there, though some may be
 * missing. Anything else is the caller's, a link included, and so is a directory that can't be read.
 */
const isSet = Effect.fnUntraced(
  function*(path: string) {
    const fs = yield* FileSystem.FileSystem
    if ((yield* isLink(path)) || (yield* fs.stat(path)).type !== "Directory") return false
    for (const entry of yield* fs.readDirectory(path)) {
      if (entry !== sizesName && !files.some((file) => nameOf(file) === entry)) return false
      if ((yield* isLink(`${path}/${entry}`)) || (yield* fs.stat(`${path}/${entry}`)).type !== "File") return false
    }
    return true
  },
  Effect.orElseSucceed(() => false)
)

/**
 * The set of this executable saved last: where more than one is left, the newest is the likeliest to be of the current
 * build.
 */
const find = Effect.fnUntraced(function*(directory: string, prefix: string) {
  const fs = yield* FileSystem.FileSystem
  // A directory that can't be listed has no set to use
  const entries = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))
  let found: string | undefined
  let saved = -Infinity
  for (const entry of entries) {
    if (!entry.startsWith(prefix) || !/^[0-9a-f]{16}-[1-9][0-9]{0,8}$/.test(entry.slice(prefix.length))) continue
    if (!(yield* isSet(`${directory}/${entry}`))) continue
    const info = yield* Effect.option(fs.stat(`${directory}/${entry}`))
    if (Option.isNone(info)) continue
    const time = Option.match(info.value.mtime, { onNone: () => 0, onSome: (date) => date.getTime() })
    if (time > saved) {
      found = entry
      saved = time
    }
  }
  return found
})

/** Whether a set is there as it was saved: each of its files at the size recorded. */
const isWhole = Effect.fnUntraced(
  function*(set: string) {
    const fs = yield* FileSystem.FileSystem
    if (!(yield* isSet(set))) return false
    const sizes = yield* Schema.decodeEffect(Sizes)(yield* fs.readFileString(`${set}/${sizesName}`))
    for (const file of files) {
      if ((yield* sizeOf(`${set}/${nameOf(file)}`)) !== sizes[nameOf(file)]) return false
    }
    return true
  },
  Effect.orElseSucceed(() => false)
)

/**
 * Renames a finished set into place under its build's first number, from `first` on, that's free or has a whole set,
 * which another launch saved and which counts as this one.
 */
const publish = Effect.fnUntraced(function*(made: string, build: string, first: number) {
  const fs = yield* FileSystem.FileSystem
  for (let number = first;; number++) {
    const set = `${build}${number}`
    const failure = yield* fs.rename(made, set).pipe(Effect.as(undefined), Effect.catch(Effect.succeed))
    if (failure === undefined || (yield* isWhole(set))) return
    // Only a name that's taken is passed over; with nothing there, the rename failed for another reason
    if (!(yield* isLink(set)) && !(yield* fs.exists(set))) return yield* failure
  }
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
 * Saves the set of a Firefox that quit by itself, then removes the one set this launch was given and couldn't use,
 * `rejected`, if it's still a set. A save that fails removes nothing.
 */
export const save = Effect.fnUntraced(function*(cache: StartupCache, profile: string, rejected: string | undefined) {
  const fs = yield* FileSystem.FileSystem
  const { directory, prefix } = cache
  const compatibility = yield* fs.readFileString(`${profile}/compatibility.ini`)
  const build = `${prefix}${yield* hash(compatibility)}-`
  const next = rejected?.startsWith(build) === true ? Number(rejected.slice(build.length)) + 1 : 1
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
  yield* publish(made, `${directory}/${build}`, next)
  // Checked again, since a file may have come into it while Firefox ran. Moved away in one step, so no launch finds it
  // half removed
  if (rejected !== undefined && (yield* isSet(`${directory}/${rejected}`))) {
    yield* Effect.ignore(fs.rename(`${directory}/${rejected}`, `${scratch}/rejected`))
  }
}, Effect.scoped)
