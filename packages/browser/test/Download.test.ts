/** Download file lifetime at the boundary between selecting a file and opening its stream. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, it } from "@effect/vitest"
import { Download, type Url } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as path from "node:path"
import * as DownloadImpl from "../src/internal/download.ts"
import type * as Model from "../src/internal/model.ts"
import * as Readable from "../src/internal/readable.ts"
import type * as Runtime from "../src/internal/runtime.ts"

it.effect("reports DownloadDeleted when delete wins before a download stream opens its file", () =>
  Effect.scoped(Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const path = `${directory}/download.txt`
    yield* fs.writeFileString(path, "download contents")
    const opening = yield* Deferred.make<void>()
    const proceed = yield* Deferred.make<void>()
    const state = Readable.of(
      yield* SubscriptionRef.make<Model.DownloadState>({
        status: { _tag: "Completed" },
        path: Option.some(path)
      })
    )
    const entry = {
      id: "download" as Download.Id,
      url: "https://example.test/download" as Url.Url,
      suggestedFilename: "download.txt",
      state,
      context: { state: { get: Effect.succeed({ closed: Option.none() }) } }
    } as unknown as Model.DownloadEntry
    const runtime = {
      backend: "test",
      fileSystem: Option.some(
        {
          ...fs,
          // Pause at the real filesystem boundary without injecting a read failure.
          stream: (path, options) =>
            Stream.unwrap(Effect.gen(function*() {
              yield* Deferred.succeed(opening, undefined)
              yield* Deferred.await(proceed)
              return fs.stream(path, options)
            }))
        } satisfies FileSystem.FileSystem
      )
    } as unknown as Runtime.Runtime
    const download = DownloadImpl.make(runtime, entry)
    const reading = yield* Stream.runDrain(download.stream).pipe(Effect.flip, Effect.forkChild)
    yield* Deferred.await(opening)
    yield* download.delete
    assert.isFalse(yield* fs.exists(path))
    yield* Deferred.succeed(proceed, undefined)
    const error = yield* Fiber.join(reading)
    assert(Download.isDownloadError(error), String(error))
    assert.strictEqual(error.reason._tag, "DownloadDeleted")
  })).pipe(Effect.provide(NodeServices.layer)))

it.effect("saves a download with a literal backslash in its POSIX filename", () =>
  Effect.scoped(Effect.gen(function*() {
    if (path.sep !== "/") return
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const source = `${directory}/download.txt`
    yield* fs.writeFileString(source, "download contents")
    yield* fs.writeFileString(`${directory}/existing-file`, "unrelated file")
    const state = Readable.of(
      yield* SubscriptionRef.make<Model.DownloadState>({
        status: { _tag: "Completed" },
        path: Option.some(source)
      })
    )
    const entry = {
      id: "download" as Download.Id,
      url: "https://example.test/download" as Url.Url,
      suggestedFilename: "download.txt",
      state,
      context: { state: { get: Effect.succeed({ closed: Option.none() }) } }
    } as unknown as Model.DownloadEntry
    const runtime = {
      backend: "test",
      fileSystem: Option.some(fs),
      path: Option.some(yield* Path.Path)
    } as unknown as Runtime.Runtime
    const download = DownloadImpl.make(runtime, entry)
    const target = `${directory}/existing-file\\download.csv`
    yield* download.saveAs(target)
    assert.strictEqual(yield* fs.readFileString(target), "download contents")
    assert.strictEqual(yield* fs.readFileString(`${directory}/existing-file`), "unrelated file")
  })).pipe(Effect.provide(NodeServices.layer)))
