import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Browser, ConsoleMessage, Diagnostics, Trace, Url } from "@usestrider/browser"
import * as DateTime from "effect/DateTime"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Zip from "effect/encoding/Zip"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import { TestClock } from "effect/testing"
import type * as FilePath from "../src/FilePath.ts"
import * as Adapter from "../src/internal/adapter.ts"
import * as Events from "../src/internal/events.ts"
import * as Handles from "../src/internal/handles.ts"
import * as Recordings from "../src/internal/recordings.ts"
import type * as Runtime from "../src/internal/runtime.ts"

const runtime = (fs: FileSystem.FileSystem): Runtime.Runtime => ({ fileSystem: Option.some(fs) }) as Runtime.Runtime

describe("Trace.exportTrace", () => {
  it.effect("redacts console location URLs under the export preset and preserves their coordinates", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const page = yield* Browser.newPage()
      const trace = yield* Trace.record(page)
      const urls = [
        "javascript:void('console-script-payload')",
        "https://reader:console-password@example.test/script.js?token=console-token#console-fragment"
      ]
      const channel = Handles.page(page).entry.events.console
      for (const url of urls) {
        Events.publish(
          channel,
          new ConsoleMessage.ConsoleMessage({
            level: "log",
            text: "console message",
            location: Option.some({ url: Url.Url.make(url), line: 12, column: 34, scriptId: Option.none() }),
            stackTrace: [],
            origin: { _tag: "Page", page: page.id },
            frame: Option.none(),
            source: { _tag: "Page", method: "log" },
            timestamp: DateTime.makeUnsafe(0),
            at: Adapter.now()
          })
        )
      }
      yield* TestClock.adjust("1 millis")

      for (const preset of ["strict", "local"] as const) {
        const archive = yield* trace.exportTrace(`${directory}/${preset}.zip`).pipe(Diagnostics.withPreset(preset))
        const entries = yield* fs.stream(archive).pipe(
          Stream.pipeThroughChannel(Zip.decode()),
          Stream.mapEffect((entry) =>
            Stream.mkString(Stream.decodeText(entry.body)).pipe(
              Effect.map((body) => [entry.header.path, body] as const)
            )
          ),
          Stream.runCollect
        )
        const traceText = new Map(entries).get("trace.trace")
        if (traceText === undefined) return assert.fail("Missing trace.trace")
        const locations = traceText.trim().split("\n").map((line) => JSON.parse(line))
          .filter((event) => event.type === "console")
          .map((event) => event.location)
        const expected = preset === "strict" ? ["REDACTED", "https://example.test/script.js?token=REDACTED"] : urls
        assert.deepStrictEqual(locations, expected.map((url) => ({ url, lineNumber: 12, columnNumber: 34 })), preset)
      }
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest("").pipe(Layer.provideMerge(NodeServices.layer)))))
})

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

  it.effect("removes the file when interrupted during acquisition", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const path = `${directory}/recording.har` as FilePath.Local
      const opened = yield* Deferred.make<void>()
      const finishOpen = yield* Deferred.make<void>()
      const delayed = {
        ...fs,
        open: (...args: Parameters<typeof fs.open>) =>
          fs.open(...args).pipe(
            Effect.tap(() => Deferred.succeed(opened, undefined)),
            Effect.tap(() => Deferred.await(finishOpen)),
            Effect.uninterruptible
          )
      }
      const fiber = yield* Recordings.writeStream(runtime(delayed), path, Stream.make(new Uint8Array([120]))).pipe(
        Effect.forkScoped
      )
      yield* Deferred.await(opened)
      fiber.interruptUnsafe()
      yield* Deferred.succeed(finishOpen, undefined)
      yield* Fiber.await(fiber)
      assert.isFalse(yield* fs.exists(path))
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)))

  it.effect("removes the partial file when interrupted while pulling", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const path = `${directory}/recording.har` as FilePath.Local
      const waiting = yield* Deferred.make<void>()
      const pieces = Stream.concat(
        Stream.make(new Uint8Array([120])),
        Stream.fromEffect(Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)))
      )
      const fiber = yield* Recordings.writeStream(runtime(fs), path, pieces).pipe(Effect.forkScoped)
      yield* Deferred.await(waiting)
      assert.strictEqual(yield* fs.readFileString(path), "x")
      yield* Fiber.interrupt(fiber)
      assert.isFalse(yield* fs.exists(path))
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)))

  it.effect("fills an empty failure path and preserves an explicit source path and cause", () =>
    Effect.gen(function*() {
      const path = "/recording.har" as FilePath.Local
      const fs = FileSystem.makeNoop({
        makeDirectory: () => Effect.void,
        open: () => Effect.succeed({ writeAll: () => Effect.void } as unknown as FileSystem.File),
        remove: () => Effect.void
      })
      const cause = new Error("source failed")
      for (const sourcePath of ["", "/source.body"]) {
        const failure = { path: sourcePath, hint: "encoding failed", cause }
        const result = yield* Effect.flip(Recordings.writeStream(runtime(fs), path, Stream.fail(failure)))
        assert.deepStrictEqual(result, { ...failure, path: sourcePath || path })
        assert.strictEqual(result.cause, cause)
      }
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
      const result = yield* Effect.flip(Recordings.writeStream(runtime(fs), path, Stream.make(new Uint8Array([120]))))
      assert.strictEqual(result.path, path)
      assert.isString(result.hint)
      assert.isDefined(result.cause)
      assert.strictEqual(yield* fs.readFileString(path), "old recording")
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)))
})
