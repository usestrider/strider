import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import type * as FilePath from "../src/FilePath.ts"
import * as Recordings from "../src/internal/recordings.ts"
import type * as Runtime from "../src/internal/runtime.ts"

const runtime = (fs: FileSystem.FileSystem): Runtime.Runtime => ({ fileSystem: Option.some(fs) }) as Runtime.Runtime

describe("Recordings.writeStream", () => {
  it.effect("writes each piece before producing the next one", () =>
    Effect.gen(function*() {
      let produced = 0
      let written = 0
      let pending = 0
      const fs = FileSystem.makeNoop({
        makeDirectory: () => Effect.void,
        open: () =>
          Effect.succeed(
            {
              writeAll: () =>
                Effect.sync(() => {
                  written++
                })
            } as unknown as FileSystem.File
          )
      })
      function* pieces() {
        for (let index = 0; index < 30; index++) {
          produced++
          pending = Math.max(pending, produced - written)
          yield new Uint8Array([index])
        }
      }
      yield* Recordings.writeStream(
        runtime(fs),
        "/recording.har" as FilePath.Local,
        Stream.fromIterable(pieces(), { chunkSize: 1 })
      )
      assert.strictEqual(written, 30)
      assert.strictEqual(pending, 1)
    }))

  it.effect("truncates an existing longer file", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const path = `${directory}/recording.har` as FilePath.Local
      yield* fs.writeFileString(path, "old recording with a longer tail")
      yield* Recordings.writeStream(runtime(fs), path, Stream.make(new TextEncoder().encode("{}")))
      assert.strictEqual(yield* fs.readFileString(path), "{}")
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)))

  it.effect("removes the partial file when producing later pieces fails", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const path = `${directory}/recording.har` as FilePath.Local
      yield* fs.writeFileString(path, "old recording with a longer tail")
      // Past the stream's default batch, so a prefix reaches the file before the failure
      const pieces = Stream.concat(
        Stream.fromIterable(Array.from({ length: 4096 }, () => new Uint8Array([120]))),
        Stream.fail<Recordings.WriteFailure>({ path: "", hint: "encoding failed" })
      )
      const result = yield* Effect.exit(Recordings.writeStream(runtime(fs), path, pieces))
      assert.deepStrictEqual(result, Exit.fail({ path, hint: "encoding failed" }))
      assert.isFalse(yield* fs.exists(path))
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)))

  it.effect("leaves an existing file when it can't be opened", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const path = `${directory}/recording.har` as FilePath.Local
      yield* fs.writeFileString(path, "old recording")
      yield* fs.chmod(path, 0o444)
      const result = yield* Effect.exit(Recordings.writeStream(runtime(fs), path, Stream.make(new Uint8Array([120]))))
      assert.isTrue(Exit.isFailure(result))
      assert.strictEqual(yield* fs.readFileString(path), "old recording")
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)))
})
