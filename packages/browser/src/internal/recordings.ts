/**
 * What HAR and trace recordings share: the clock their times are read on, where their
 * files go, and the zip they are written as.
 *
 * Times come from the library's monotonic clock, never Effect's `Clock`, so a recording made under `TestClock`
 * still has a timeline; wall time is the anchor read once as the recording starts, plus the monotonic time since.
 */
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as FileSystem from "effect/FileSystem"
import * as Mime from "effect/http/Mime"
import * as Option from "effect/Option"
import type * as PlatformError from "effect/PlatformError"
import * as Stream from "effect/Stream"
import type * as FilePath from "../FilePath.ts"
import type * as MonotonicInstant from "../MonotonicInstant.ts"
import { now } from "./adapter.ts"
import { absoluteOn, basename, dirname, fullyQualified, hostRules, trimEnd } from "./paths.ts"
import type * as Runtime from "./runtime.ts"

/** The monotonic clock, anchored to wall time when a recording starts. */
export interface Clock {
  readonly wall: number
  readonly monotonic: MonotonicInstant.MonotonicInstant
}

export const anchor = (): Clock => ({ wall: Date.now(), monotonic: now() })

/** A monotonic instant in milliseconds, to the microsecond, as traces write them. */
export const millis = (at: MonotonicInstant.MonotonicInstant): number => Math.round(at / 1e3) / 1e3

/** Milliseconds between two instants, to the microsecond; never negative. */
export const between = (from: MonotonicInstant.MonotonicInstant, to: MonotonicInstant.MonotonicInstant): number =>
  Math.max(0, Math.round((to - from) / 1e3) / 1e3)

/** The wall time of an instant, as an ISO 8601 string. */
export const wallTime = (clock: Clock, at: MonotonicInstant.MonotonicInstant): string =>
  new Date(clock.wall + (at - clock.monotonic) / 1e6).toISOString()

/** Why a file couldn't be written, for the module's `WriteFailed`. */
export interface WriteFailure {
  readonly path: string
  readonly hint: string
  readonly cause?: unknown
}

/**
 * An output path, absolute. A path fully qualified by the host's rules is returned as given: on POSIX, one that
 * starts at `/`; on Windows, one at a drive's root (`C:\`) or a UNC share (`\\server\share`). Its `..` is left for
 * the file system, which on POSIX follows a symbolic link before it applies `..`. With Effect's `Path`, any other
 * path is resolved with it, so a Windows path rooted at `\` gets the current drive. Without it, a path absolute by
 * the host's rules is returned as given, and a relative one is refused. On POSIX, `C:\trace.zip` is a relative name.
 */
export const resolve = (
  runtime: Runtime.Runtime,
  path: FilePath.Local | string
): Effect.Effect<FilePath.Local, WriteFailure> => {
  const rules = hostRules(runtime.path)
  if (fullyQualified(path, rules)) return Effect.succeed(path as FilePath.Local)
  return Option.match(runtime.path, {
    onNone: () =>
      absoluteOn(path, rules)
        ? Effect.succeed(path as FilePath.Local)
        : Effect.fail({ path, hint: "The path is relative, and the browser's layer was built without Effect's Path" }),
    onSome: (paths) => Effect.succeed(paths.resolve(path) as FilePath.Local)
  })
}

/**
 * A path as the file system has it, its symbolic links followed: the real path of the part of it that exists,
 * with the rest, not yet created, after it. A link whose target doesn't exist is followed to where its target would
 * be, as a write would follow it; an error other than a missing entry fails, since where the path leads is then
 * unknown. Without Effect's `FileSystem`, the path as it is.
 */
export const canonical = (runtime: Runtime.Runtime, path: string): Effect.Effect<string, WriteFailure> =>
  Option.match(runtime.fileSystem, {
    onNone: () => Effect.succeed(path),
    onSome: (fs) => {
      const rules = hostRules(runtime.path)
      const missing = (error: PlatformError.PlatformError) =>
        error.reason._tag === "NotFound" ? Effect.void : Effect.fail(error)
      const unknown = (at: string) => (error: PlatformError.PlatformError): WriteFailure => ({
        path: at,
        hint: `Where it leads couldn't be read: ${error.message}`,
        cause: error
      })
      const real = (at: string): Effect.Effect<string, WriteFailure> =>
        fs.realPath(at).pipe(
          Effect.catch((error) =>
            // Not there, or a link whose target isn't: a link is followed, and a missing entry is under its parent
            missing(error).pipe(
              Effect.andThen(fs.readLink(at)),
              Effect.matchEffect({
                onSuccess: (target) => real(absoluteOn(target, rules) ? target : `${dirname(at, rules)}/${target}`),
                onFailure: (error) =>
                  missing(error).pipe(
                    Effect.mapError(unknown(at)),
                    Effect.andThen(() => {
                      const parent = dirname(at, rules)
                      if (parent === at) return Effect.succeed(at)
                      const name = basename(at, rules)
                      return Effect.map(real(parent), (head) => `${trimEnd(head, rules)}/${name}`)
                    })
                  )
              })
            )
          )
        )
      return real(path)
    }
  })

/** Writes a file, creating the directories on the way to it. */
export const write = (
  runtime: Runtime.Runtime,
  path: FilePath.Local,
  content: Uint8Array
): Effect.Effect<FilePath.Local, WriteFailure> => writeWith(runtime, path, (fs) => fs.writeFile(path, content))

/**
 * Writes a file a piece at a time, creating the directories on the way to it: each piece is written before the next
 * is pulled, so the file is never whole in memory. A write that fails or is interrupted once the file is open removes
 * it, as best it can: an error removing it is ignored. A file that couldn't be opened is left as it was.
 */
export const writeStream = (
  runtime: Runtime.Runtime,
  path: FilePath.Local,
  pieces: Stream.Stream<Uint8Array, WriteFailure>
): Effect.Effect<FilePath.Local, WriteFailure> =>
  writeWith(runtime, path, (fs) =>
    Effect.scoped(Effect.gen(function*() {
      let opened = false
      // Added before the file is opened, so it runs after the file is closed
      yield* Effect.addFinalizer((exit) =>
        opened && Exit.isFailure(exit) ? Effect.ignore(fs.remove(path)) : Effect.void
      )
      // Opened and marked in one uninterruptible region, so an interruption can't fall between the two
      const file = yield* Effect.uninterruptible(
        Effect.map(fs.open(path, { flag: "w" }), (file) => {
          opened = true
          return file
        })
      )
      yield* Stream.runForEach(pieces, (piece) => file.writeAll(piece))
    })))

const writeWith = (
  runtime: Runtime.Runtime,
  path: FilePath.Local,
  writeFile: (fs: FileSystem.FileSystem) => Effect.Effect<void, PlatformError.PlatformError | WriteFailure>
): Effect.Effect<FilePath.Local, WriteFailure> =>
  Option.match(runtime.fileSystem, {
    onNone: () => Effect.fail({ path, hint: "The browser's layer was built without Effect's FileSystem" }),
    onSome: (fs) => {
      const directory = dirname(path, hostRules(runtime.path))
      return fs.makeDirectory(directory, { recursive: true }).pipe(
        Effect.mapError((error): WriteFailure => ({
          path,
          hint: `Its directory ${directory} couldn't be created: ${error.message}`,
          cause: error
        })),
        Effect.andThen(
          writeFile(fs).pipe(
            Effect.mapError((error): WriteFailure =>
              "hint" in error ? { ...error, path: error.path === "" ? path : error.path } : {
                path,
                hint: error.message,
                cause: error
              }
            )
          )
        ),
        Effect.as(path)
      )
    }
  })

/** A zip of files, deflated but for those already compressed. */
export const zip = (
  files: ReadonlyArray<{ readonly path: string; readonly content: string | Uint8Array }>
): Effect.Effect<Uint8Array, WriteFailure> =>
  // Effect marks Zip experimental: it loads here, when an archive is written, so programs that never write one don't
  // load it
  Effect.promise(() => import("effect/encoding/Zip")).pipe(
    Effect.flatMap((Zip) =>
      Stream.fromIterable(files.map((file) =>
        Zip.file(file.path, file.content, {
          method: /\.(png|jpe?g|gif|webp|zip|gz|woff2?)$/i.test(file.path) ? "Store" : "Deflate"
        })
      )).pipe(
        Stream.pipeThroughChannel(Zip.encode()),
        Stream.mkUint8Array,
        Effect.mapError((error): WriteFailure => ({ path: "", hint: `The zip couldn't be encoded: ${error.message}` }))
      )
    )
  )

/** A file extension for a MIME type, as Effect's `Mime` gives it; `bin` for one it doesn't know. */
export const extension = (mimeType: string): string => Option.getOrElse(Mime.getExtension(mimeType), () => "bin")
