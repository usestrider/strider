import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Sink from "effect/Sink"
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
        sink: () =>
          Sink.forEach(() =>
            Effect.sync(() => {
              written++
            })
          )
      })
      function* pieces() {
        for (let index = 0; index < 30; index++) {
          produced++
          pending = Math.max(pending, produced - written)
          yield new Uint8Array([index])
        }
      }
      yield* Recordings.writeStream(runtime(fs), "/recording.har" as FilePath.Local, pieces())
      assert.strictEqual(written, 30)
      assert.strictEqual(pending, 1)
    }))

  it.effect("truncates an existing longer file", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const path = `${directory}/recording.har` as FilePath.Local
      yield* fs.writeFileString(path, "old recording with a longer tail")
      yield* Recordings.writeStream(runtime(fs), path, [new TextEncoder().encode("{}")])
      assert.strictEqual(yield* fs.readFileString(path), "{}")
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)))

  it.effect("leaves the written prefix when producing later pieces fails", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const path = `${directory}/recording.har` as FilePath.Local
      yield* fs.writeFileString(path, "old recording with a longer tail")
      function* pieces() {
        // Cross the stream's default batch boundary so a prefix reaches the file.
        for (let index = 0; index < 4096; index++) yield new Uint8Array([120])
        throw new Error("encoding failed")
      }
      const result = yield* Effect.exit(Recordings.writeStream(runtime(fs), path, pieces()))
      assert.isTrue(Exit.isFailure(result))
      assert.strictEqual(yield* fs.readFileString(path), "x".repeat(4096))
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)))
})
