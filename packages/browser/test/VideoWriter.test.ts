import { assert, describe, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Sink from "effect/Sink"
import * as Stream from "effect/Stream"
import * as Browser from "../src/Browser.ts"
import * as Cdp from "../src/internal/cdpAdapter.ts"
import * as Capture from "../src/internal/cdpAdapter/capture.ts"
import * as WebKit from "../src/internal/webkitAdapter/capabilities.ts"
import * as VideoWriter from "../src/VideoWriter.ts"

describe("VideoWriter", () => {
  it("anchors each screencast clock once and preserves source deltas across delayed receipts", () => {
    const time = Capture.makeScreencastClock()
    assert.strictEqual(time(undefined, 100e6), 100e6)
    assert.strictEqual(time(4000000000, 200e6), 200e6)
    assert.closeTo(time(4000000000.237, 900e6), 437e6, 1000)
    assert.strictEqual(time(undefined, 1000e6), 1000e6)
    assert.closeTo(time(4000000000.391, 1100e6), 591e6, 1000)
    const next = Capture.makeScreencastClock()
    assert.strictEqual(next(1000, 1200e6), 1200e6)
  })

  it("never places a screencast frame after the time it was received", () => {
    // Chromium stamps screencast frames with its wall clock. If that clock steps forward an hour mid-recording
    // (an NTP step, a resumed VM), a frame received 40ms after the first must not land an hour into the video:
    // the recording's stop frame is never earlier than the last frame, so the file would last an hour.
    const time = Capture.makeScreencastClock()
    assert.strictEqual(time(4000000000, 200e6), 200e6)
    assert.isAtMost(time(4000003600, 240e6), 240e6)
  })

  it("caps lower delivery latency without changing the stream anchor", () => {
    const time = Capture.makeScreencastClock()
    assert.strictEqual(time(1000, 200e6), 200e6)
    // The first delivery's delay also shifts later mapped times; a faster delivery can reach the cap.
    assert.strictEqual(time(1000.1, 240e6), 240e6)
    assert.closeTo(time(1000.12, 400e6), 320e6, 1000)
  })

  it("reports opted-in WebKit video without enabling downloads or native screencasts", () => {
    const info = new Browser.Info({ protocol: "webkit", product: "WebKit", version: "test", revision: "test" })
    for (const capabilities of [WebKit.attachedCapabilities, WebKit.launchedCapabilities]) {
      const off = capabilities(info).entries.find((e) => e.name === "capability.video")!
      assert.strictEqual(off.status, "unsupported")
      const on = capabilities(info, true)
      assert.strictEqual(on.entries.find((e) => e.name === "capability.video")!.status, "supported")
      assert.strictEqual(on.entries.find((e) => e.name === "capability.screencast")!.status, "unsupported")
      assert.strictEqual(on.entries.find((e) => e.name === "downloads")!.status, "unsupported")
    }
  })

  it("reports Chromium video only with an optional writer", () => {
    const info = new Browser.Info({ protocol: "cdp", product: "Chromium", version: "test", revision: "test" })
    const entry = (writer: boolean) =>
      Cdp.capabilities(info, "launched", true, writer).entries.find((e) => e.name === "capability.video")!
    assert.strictEqual(entry(false).status, "unsupported")
    assert.include(entry(false).limitations.join(" "), "VideoWriter")
    assert.strictEqual(entry(true).status, "supported")
  })

  it.effect("streams a long constant-rate idle gap before materializing every copy", () =>
    Effect.gen(function*() {
      let copies = 0
      let copiesAtFirstWrite: number | undefined
      const data = new Uint8Array([1])
      const first: VideoWriter.Frame = {
        at: 0,
        format: "png",
        width: 2,
        height: 2,
        get data() {
          copies++
          return data
        }
      }
      const handle = ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.forEach(() =>
          Effect.sync(() => {
            copiesAtFirstWrite ??= copies
          })
        ),
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void)
      })
      yield* Effect.gen(function*() {
        const writer = yield* VideoWriter.VideoWriter
        yield* writer.write(
          Stream.make(first, { at: 600e9, format: "png", width: 2, height: 2, data }),
          { path: "/tmp/idle.webm", width: 2, height: 2, fps: 10 }
        )
      }).pipe(
        Effect.provide(VideoWriter.layerFfmpeg({ path: "/opt/ffmpeg" })),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.succeed(handle))
        )
      )
      assert.isDefined(copiesAtFirstWrite)
      assert.isBelow(copiesAtFirstWrite!, 6000, "the encoder can consume before the entire idle gap is allocated")
    }))

  it.effect("spawns and releases the real encoder on a live clock under TestClock", () =>
    Effect.gen(function*() {
      const testClock = yield* Clock.Clock
      let released = false
      const handle = ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void)
      })
      const spawn = Effect.acquireRelease(
        Clock.clockWith((clock) =>
          Effect.sync(() => {
            assert.notStrictEqual(clock, testClock, "the real process must not inherit TestClock")
            return handle
          })
        ),
        () =>
          Clock.clockWith((clock) =>
            Effect.sync(() => {
              assert.notStrictEqual(clock, testClock, "process finalizers must retain the live clock")
              released = true
            })
          )
      )
      yield* Effect.gen(function*() {
        const writer = yield* VideoWriter.VideoWriter
        yield* writer.write(Stream.empty, { path: "/tmp/video.webm", width: 2, height: 2 })
      }).pipe(
        Effect.provide(VideoWriter.layerFfmpeg({ path: "/opt/ffmpeg" })),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make(() => spawn))
      )
      assert.isTrue(released)
    }))

  it.effect("accepts timestamped PNG frames without a browser or a process dependency", () =>
    Effect.gen(function*() {
      const writer = yield* VideoWriter.VideoWriter
      assert.strictEqual(
        yield* writer.write(Stream.make({ at: 0, format: "png", data: new Uint8Array(), width: 2, height: 2 }), {
          path: "/tmp/video.webm",
          width: 2,
          height: 2
        }),
        "/tmp/video.webm"
      )
    }).pipe(Effect.provide(Layer.succeed(VideoWriter.VideoWriter, {
      write: (frames, destination) => frames.pipe(Stream.runDrain, Effect.as(destination.path))
    }))))
})
