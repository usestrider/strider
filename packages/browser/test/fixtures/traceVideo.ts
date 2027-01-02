import { assert } from "@effect/vitest"
import * as Data from "effect/Data"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Zip from "effect/encoding/Zip"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as PlatformError from "effect/PlatformError"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { vi } from "vitest"
import * as Deadline from "../../src/Deadline.ts"
import * as Diagnostics from "../../src/Diagnostics.ts"
import * as Capabilities from "../../src/internal/capabilities.ts"
import * as Events from "../../src/internal/events.ts"
import type * as Model from "../../src/internal/model.ts"
import type * as Runtime from "../../src/internal/runtime.ts"
import * as Trace from "../../src/internal/trace.ts"
import * as Video from "../../src/internal/video.ts"
import type * as Target from "../../src/Target.ts"

vi.mock("../../src/internal/capabilities.ts", () => ({ acquire: vi.fn() }))

class RecordingFailure extends Data.TaggedError("RecordingFailure")<{ readonly message: string }> {}

export const scenario = Effect.fnUntraced(
  function*(
    stage?: "acquisition" | "pending" | "pending-success" | "pending-failure" | "stop" | "file-read" | "before-frame",
    interruptAt?: "stop" | "file-read",
    beforeExport?: () => void
  ) {
    const gate = yield* Deferred.make<void>()
    let acquisitions = 0
    let reads = 0
    let stops = 0
    const exports: Array<Uint8Array> = []
    const bytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x80, 0xb0, 0x81, 32, 0xba, 0x81, 24])
    vi.mocked(Capabilities.acquire).mockImplementation(() =>
      Effect.gen(function*() {
        acquisitions++
        if (stage === "pending-success" || stage === "pending-failure") yield* Deferred.await(gate)
        // Still starting the browser's recorder when the trace is exported
        if (stage === "pending") return yield* Effect.never
        if (stage === "acquisition" || stage === "pending-failure") {
          return yield* Effect.fail(
            new RecordingFailure({
              message: "ACQUISITION_REASON https://user:pass@example.test/video?token=secret#fragment"
            })
          )
        }
        if (stage === "before-frame") {
          const file = yield* Video.record(
            Effect.succeed({ frames: Stream.fromEffect(Effect.never), ended: Effect.never }),
            { write: () => Effect.die("No frame was delivered, so the writer must not start") },
            "/tmp"
          ).pipe(Deadline.withDefaultBudget("20 millis"))
          return { file: Effect.sync(() => stops++).pipe(Effect.andThen(file)) }
        }
        return yield* Effect.succeed({
          file: Effect.suspend(() => {
            stops++
            if (interruptAt === "stop") return Effect.interrupt
            return stage === "stop"
              ? Effect.fail(
                new RecordingFailure({
                  message: "STOP_REASON https://user:pass@example.test/video?token=secret#fragment"
                })
              )
              : Effect.succeed("/native.webm")
          })
        })
      }) as never
    )
    const id = "video-page" as Target.NavigableId
    const target = { _tag: "Page", id } as const
    const page = {
      id,
      events: {
        console: Events.make(target, () => 100),
        exception: Events.make(target, () => 100)
      }
    } as Model.PageEntry
    const runtime = {
      model: {
        contexts: { getUnsafe: () => [] },
        adapter: {
          info: { protocol: "bidi" },
          capabilities: yield* SubscriptionRef.make({ entries: [{ name: "capability.video", status: "supported" }] })
        }
      },
      fileSystem: Option.some(FileSystem.makeNoop({
        readFile: () =>
          Effect.suspend(() => {
            reads++
            if (interruptAt === "file-read") return Effect.interrupt
            return stage === "file-read"
              ? Effect.fail(
                new PlatformError.PlatformError(
                  new PlatformError.SystemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "readFile",
                    description: "READ_REASON https://user:pass@example.test/video?token=secret#fragment"
                  })
                )
              )
              : Effect.succeed(bytes)
          }),
        makeDirectory: () => Effect.void,
        writeFile: (_path, content) => Effect.sync(() => void exports.push(content))
      })),
      path: Option.none()
    } as unknown as Runtime.Runtime
    const trace = yield* Trace.start(
      runtime,
      { _tag: "Page", entry: page },
      {
        screenshots: "off",
        screencast: "native",
        domSnapshots: false,
        responseBodyLimit: undefined,
        scriptBodies: false
      },
      yield* Effect.scope
    )
    yield* Effect.yieldNow
    assert.strictEqual(acquisitions, 1)
    beforeExport?.()
    yield* trace.exportTrace("/first.zip")
    if (stage === "pending-success" || stage === "pending-failure") {
      yield* Deferred.succeed(gate, undefined)
      yield* Effect.yieldNow
    }
    yield* trace.exportTrace("/second.zip").pipe(Diagnostics.withPreset("local"))
    if (stage === "pending-success" || stage === "pending-failure") yield* trace.exportTrace("/third.zip")
    const files = yield* Effect.forEach(exports, (zip) =>
      Stream.make(zip).pipe(
        Stream.pipeThroughChannel(Zip.decode()),
        Stream.mapEffect((entry) =>
          Stream.mkUint8Array(entry.body).pipe(
            Effect.map((content) => [entry.header.path, content] as const)
          )
        ),
        Stream.runCollect,
        Effect.map((entries) => new Map(entries))
      ))
    return { files, reads, stops, bytes }
  }
)
