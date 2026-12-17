/**
 * A download's handle: its status, folded by the model, and what reads it. Every
 * browser writes a download into a partial file and renames it when it completes, so its bytes are read
 * once it has: `finished`, `path`, `saveAs`, `stream` and `delete` wait for that under the deadline in force when
 * called. The handle is cached per download, so whether its file was deleted is kept here, for every reader.
 */
import * as Effect from "effect/Effect"
import * as Inspectable from "effect/Inspectable"
import * as Option from "effect/Option"
import { pipeArguments } from "effect/Pipeable"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import type * as Deadline from "../Deadline.ts"
import * as Download from "../Download.ts"
import type * as FileInput from "../FileInput.ts"
import type * as FilePath from "../FilePath.ts"
import * as Reason from "../Reason.ts"
import * as Target from "../Target.ts"
import type * as Model from "./model.ts"
import * as Operation from "./operation.ts"
import type * as Runtime from "./runtime.ts"
import * as Watchable from "./watchable.ts"

const TypeId = "~@usestrider/browser/Download"

export const make = (runtime: Runtime.Runtime, entry: Model.DownloadEntry): Download.Download => {
  const failure = (operation: string, reason: Download.DownloadErrorReason) =>
    new Download.DownloadError({ operation, reason, diagnostics: Operation.diagnosticsNow() })

  /** Whether `delete` has run; `lock` orders it against a copy, so a copy never reads a half-deleted file. */
  let deleted = false
  const lock = Semaphore.makeUnsafe(1)

  const deletedFailure = (operation: string) =>
    failure(operation, new Download.DownloadDeleted({ hint: "Save it before deleting it" }))

  /** Why the download ended without completing, if it did: its context ended. */
  const contextGone = Effect.map(
    entry.context.state.get,
    (state) =>
      Option.map(state.closed, (reason) =>
        new Target.TargetGone({
          target: { _tag: "UserContext" },
          reason,
          diagnostics: Operation.diagnosticsNow()
        }))
  )

  /**
   * Why the download's file is gone, if it is: its context ended, taking the temporary directory the download
   * went into. A temporary directory goes with the setup that made it, which removes the context or, handed off,
   * ends the connection, so the context's end covers it; a caller's directory stays.
   */
  const fileGone = entry.directory?.temporary === true ? contextGone : Effect.succeedNone

  /** Waits for the download to end, under the deadline in force: where it was written, once completed. */
  const completed = Effect.fnUntraced(function*(operation: string) {
    const record = yield* Operation.record
    record.observeValue((yield* entry.state.get).status)
    const terminal = yield* entry.state.changes.pipe(
      Stream.map((state) => state.status),
      Stream.filter((status) => status._tag !== "InProgress"),
      Stream.runHead,
      (waiting) => record.bound(waiting, () => Option.some("The download was still in progress at the deadline"))
    )
    if (Option.isNone(terminal)) {
      return yield* Effect.fail(record.timeout(Option.some("The download was still in progress at the deadline")))
    }
    const status = terminal.value
    switch (status._tag) {
      case "Canceled": {
        const gone = yield* contextGone
        return yield* Effect.fail(failure(
          operation,
          new Download.DownloadCanceled({
            hint: Option.isSome(gone)
              ? "Its context closed before it completed, which cancels it"
              : "The page, the browser, or Download.cancel canceled it"
          })
        ))
      }
      case "Failed":
        return yield* Effect.fail(failure(
          operation,
          new Download.DownloadFailed({ why: status.reason, hint: "The browser stopped the download" })
        ))
      default:
        return (yield* entry.state.get).path
    }
  })

  /** The completed file and the program's file system, or why it can't be read. */
  const file = Effect.fnUntraced(function*(operation: string) {
    if (deleted) return yield* Effect.fail(deletedFailure(operation))
    if (Option.isNone(runtime.fileSystem)) {
      return yield* Effect.fail(failure(
        operation,
        new Reason.Unsupported({
          capability: "downloads.read",
          backend: runtime.backend,
          hint: "Reading a download needs the program's FileSystem, which a launched browser's layer provides"
        })
      ))
    }
    const path = yield* completed(operation)
    if (Option.isNone(path)) {
      return yield* Effect.fail(failure(
        operation,
        new Reason.BackendFailure({
          kind: "IncompatibleResponse",
          method: "download",
          hint: "The browser didn't say where it wrote the download"
        })
      ))
    }
    if (deleted) return yield* Effect.fail(deletedFailure(operation))
    return { fs: runtime.fileSystem.value, path: path.value as FilePath.Local }
  })

  /** A file-system failure: `delete` removed the file, it went with its context, or the read failed. */
  const unreadable = (
    operation: string,
    message: string
  ): Effect.Effect<never, Download.DownloadError | Target.TargetGone> =>
    deleted ? Effect.fail(deletedFailure(operation)) : Effect.flatMap(
      fileGone,
      Option.match({
        onSome: (gone): Effect.Effect<never, Download.DownloadError | Target.TargetGone> => Effect.fail(gone),
        onNone: () =>
          Effect.fail(failure(
            operation,
            new Reason.BackendFailure({ kind: "Rejected", method: "FileSystem", hint: message })
          ))
      })
    )

  const download: Download.Download = {
    [TypeId]: TypeId,
    id: entry.id,
    url: entry.url,
    suggestedFilename: entry.suggestedFilename as FileInput.FileName,
    get page() {
      return runtime.observed(entry.page)
    },
    status: Watchable.make({
      ref: entry.state,
      project: (state) => Option.some(state.status),
      // A download ends with its context as `Canceled`, a final value, so the watchable never ends with it
      ended: () => Option.none(),
      final: (state) => state.status._tag !== "InProgress",
      target: { _tag: "UserContext" },
      operation: "Download.status.waitFor"
    }),
    finished: completed("Download.finished").pipe(
      Effect.asVoid,
      Operation.named("Download.finished", { attributes: { "browser.download.id": entry.id } })
    ),
    stream: Stream.unwrap(Effect.map(
      file("Download.stream").pipe(
        Operation.named("Download.stream", { attributes: { "browser.download.id": entry.id } })
      ),
      ({ fs, path }) =>
        fs.stream(path).pipe(
          Stream.catch((error) => Stream.fromEffect(unreadable("Download.stream", error.message)))
        )
    )),
    path: file("Download.path").pipe(
      Effect.flatMap(({ path }) =>
        // A temporary directory went with its context; a caller's still holds the file
        Effect.flatMap(fileGone, Option.match({ onSome: Effect.fail, onNone: () => Effect.succeed(path) }))
      ),
      Operation.named("Download.path", { attributes: { "browser.download.id": entry.id } })
    ),
    saveAs: (to) =>
      Effect.gen(function*() {
        const { fs, path } = yield* file("Download.saveAs")
        yield* lock.withPermits(1)(Effect.suspend(() =>
          deleted
            ? Effect.fail(deletedFailure("Download.saveAs"))
            : Option.match(runtime.path, {
              // Without the program's Path, the parent can't be read by the host's rules, so none is created
              onNone: () => fs.copyFile(path, to),
              onSome: (paths) =>
                Effect.andThen(fs.makeDirectory(paths.dirname(to), { recursive: true }), fs.copyFile(path, to))
            }).pipe(Effect.catch((error) => unreadable("Download.saveAs", error.message)))
        ))
      }).pipe(
        Operation.named("Download.saveAs", { attributes: { "browser.download.id": entry.id, "browser.path": to } })
      ),
    delete: Effect.gen(function*() {
      if (deleted) return
      // A download that didn't complete left no file
      const path = yield* completed("Download.delete").pipe(
        Effect.catchTag("DownloadError", () => Effect.succeed(Option.none<string>()))
      )
      yield* lock.withPermits(1)(Effect.gen(function*() {
        if (deleted) return
        // One whose context closed took a temporary directory's file along
        if (Option.isNone(path) || Option.isSome(yield* fileGone)) {
          deleted = true
          return
        }
        if (Option.isNone(runtime.fileSystem)) {
          return yield* Effect.fail(failure(
            "Download.delete",
            new Reason.Unsupported({
              capability: "downloads.read",
              backend: runtime.backend,
              hint: "Deleting a download needs the program's FileSystem, which a launched browser's layer provides"
            })
          ))
        }
        yield* runtime.fileSystem.value.remove(path.value, { force: true }).pipe(
          Effect.catch((error) => unreadable("Download.delete", error.message))
        )
        deleted = true
      }))
    }).pipe(Operation.named("Download.delete", { attributes: { "browser.download.id": entry.id } })),
    cancel: Effect.flatMap(Operation.record, ({ id }) =>
      runtime.model.adapter.cancelDownload(entry.id).pipe(
        Effect.catch((error): Effect.Effect<void, Download.DownloadError | Deadline.Timeout> => {
          const mapped = Operation.fromAdapter(error, id, runtime.backend)
          // Its context is gone, which canceled it already
          return mapped._tag === "Gone"
            ? Effect.void
            : mapped._tag === "Timeout"
            ? Effect.fail(mapped.error)
            : Effect.fail(failure("Download.cancel", mapped.reason))
        })
      )).pipe(Operation.named("Download.cancel", { attributes: { "browser.download.id": entry.id } })),
    pipe() {
      return pipeArguments(this, arguments)
    },
    toString() {
      return `Download(${entry.id})`
    },
    toJSON() {
      return { _id: "Download", id: entry.id, url: entry.url, suggestedFilename: entry.suggestedFilename }
    },
    [Inspectable.NodeInspectSymbol]() {
      return this.toJSON()
    }
  }
  return download
}
