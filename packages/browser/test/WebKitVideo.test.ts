import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, it } from "@effect/vitest"
import { WebKit } from "@usestrider/browser/webkit"
import type * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Config from "effect/Config"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as PlatformError from "effect/PlatformError"
import * as Queue from "effect/Queue"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import * as nodePath from "node:path"
import * as Deadline from "../src/Deadline.ts"
import * as Adapter from "../src/internal/adapter.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Video from "../src/internal/video.ts"
import * as WebKitVideo from "../src/internal/webkitVideo.ts"
import * as SocketConnector from "../src/protocol/SocketConnector.ts"
import * as Reason from "../src/Reason.ts"
import * as VideoWriter from "../src/VideoWriter.ts"

const frame = { at: 0, format: "png" as const, data: new Uint8Array([1]), width: 10, height: 20 }
const image: Video.Delivery = {
  frame,
  take: Effect.void
}

describe("WebKit video settings", () => {
  const services = Layer.mergeAll(
    NodeServices.layer,
    NodeSocket.layerWebSocketConstructor,
    Layer.succeed(SocketConnector.SocketConnector, { connect: () => Effect.die("must not connect") })
  )
  for (
    const make of [
      () =>
        WebKit.layer({ executablePath: "/unused/MiniBrowser", video: { polled: 0, directory: "/tmp" } }).pipe(
          Layer.provide(services)
        ),
      () =>
        WebKit.layerConfig({
          executablePath: Config.succeed("/unused/MiniBrowser"),
          video: { polled: Config.succeed(0), directory: Config.succeed("/tmp") }
        }).pipe(Layer.provide(services)),
      () =>
        WebKit.layerAttach("http://127.0.0.1:1", { video: { polled: 0, directory: "/tmp" } }).pipe(
          Layer.provide(services)
        )
    ]
  ) {
    it.effect("validates polling options before any launch or connection", () =>
      Effect.gen(function*() {
        const error = yield* Layer.build(make()).pipe(Effect.flip)
        assert.strictEqual(error._tag, "BrowserError")
        assert.strictEqual(error._tag === "BrowserError" && error.reason._tag, "InvalidInput")
      }).pipe(
        Effect.scoped,
        Effect.provideService(SocketConnector.SocketConnector, { connect: () => Effect.die("must not connect") }),
        Effect.provide(NodeServices.layer)
      ))
  }

  for (const polled of [0, -1, Infinity, NaN, "0 millis", "-1 millis", "Infinity seconds"] as const) {
    it.effect(`refuses ${polled} as a polling interval before connecting`, () =>
      Effect.gen(function*() {
        const error = yield* Effect.flip(WebKitVideo.settings({ polled: polled as Duration.Input, directory: "/tmp" }))
        assert.strictEqual(error.reason._tag, "InvalidInput")
        assert.strictEqual(error.reason._tag === "InvalidInput" && error.reason.input, "video.polled")
      }))
  }
  it.effect("reports an unusable directory as InvalidInput even when removing its probe is refused", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(WebKitVideo.settings({ polled: 100, directory: "/videos" }))
      assert.strictEqual(error.reason._tag, "InvalidInput")
      assert.include(error.message, "PermissionDenied")
    }).pipe(Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        makeTempDirectory: () => Effect.succeed("/videos/probe"),
        remove: () =>
          Effect.fail(PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method: "remove" }))
      })
    )))

  it.effect("leaves omitted video disabled without requesting a filesystem", () =>
    Effect.gen(function*() {
      assert.isUndefined(yield* WebKitVideo.settings(undefined))
    }))
  it.effect("validates a caller directory and leaves no probe files", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      assert.deepStrictEqual(yield* WebKitVideo.settings({ polled: "100 millis", directory }), {
        polled: 100,
        directory
      })
      assert.deepStrictEqual(yield* fs.readDirectory(directory), [])
      // A relative directory is taken from the working directory
      assert.deepStrictEqual(
        yield* WebKitVideo.settings({ polled: 100, directory: nodePath.relative(process.cwd(), directory) }),
        { polled: 100, directory }
      )
      for (const path of ["relative", `${directory}/missing`]) {
        const error = yield* Effect.flip(WebKitVideo.settings({ polled: 100, directory: path }))
        assert.strictEqual(error.reason._tag, "InvalidInput")
      }
      const file = `${directory}/file`
      yield* fs.writeFileString(file, "not a directory")
      const error = yield* Effect.flip(WebKitVideo.settings({ polled: 100, directory: file }))
      assert.strictEqual(error.reason._tag, "InvalidInput")
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
  it.effect("refuses a relative directory without Effect's Path to resolve it with", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(WebKitVideo.settings({ polled: 100, directory: "videos" }))
      assert(error.reason._tag === "InvalidInput", String(error))
      assert.include(error.reason.hint, "provide Path")
    }))
})

describe("Shared video lifetime", () => {
  for (const ending of ["source", "page", "scope"] as const) {
    it.effect(`keeps irregular source times and a still tail on ${ending} end`, () =>
      Effect.gen(function*() {
        let now = 10e9
        const clock: BrowserClock.BrowserClock = {
          now: () => now as ReturnType<BrowserClock.BrowserClock["now"]>,
          sleep: () => Effect.never
        }
        const input = yield* Queue.unbounded<Video.Delivery, Cause.Done>()
        const written = yield* Queue.unbounded<VideoWriter.Frame>()
        const ended = yield* Deferred.make<void>()
        const scope = yield* Scope.make()
        const file = yield* Video.record(
          Effect.succeed({
            frames: Stream.fromQueue(input),
            ended: Deferred.await(ended)
          }),
          {
            write: (frames, destination) =>
              frames.pipe(
                Stream.runForEach((frame) => Queue.offer(written, frame)),
                Effect.as(destination.path)
              )
          },
          "/tmp"
        ).pipe(Scope.provide(scope), Effect.provideService(BrowserClock.CurrentClock, clock))
        // An initial image cached before recording starts must begin at zero.
        const initial = { ...image.frame, at: 9e9 }
        yield* Queue.offer(input, { ...image, frame: initial })
        assert.strictEqual((yield* Queue.take(written)).at, 0)
        now = 10.237e9
        const next = { ...image.frame, at: now }
        yield* Queue.offer(input, { ...image, frame: next })
        assert.strictEqual((yield* Queue.take(written)).at, 237e6)
        now = 12.391e9
        if (ending === "source") yield* Queue.end(input)
        if (ending === "page") yield* Deferred.succeed(ended, undefined)
        if (ending === "scope") yield* Scope.close(scope, Exit.void)
        yield* file
        const tail = yield* Queue.take(written)
        assert.strictEqual(tail.at, 2391e6)
        assert.deepStrictEqual(tail.data, image.frame.data)
        assert.strictEqual(yield* Queue.size(written), 0, "no paced copies during a still period")
        yield* Scope.close(scope, Exit.void)
      }))
  }

  for (const times of [[127e6, 237e6], [127e6], [0], [-1e6]] as const) {
    it.effect(`shows the first picture from zero and retains source times ${times}`, () =>
      Effect.gen(function*() {
        const written: Array<VideoWriter.Frame> = []
        let acknowledgements = 0
        const file = yield* Video.record(
          Effect.succeed({
            frames: Stream.fromIterable(times).pipe(Stream.map((at, index) => ({
              frame: { ...frame, at: 10e9 + at, data: new Uint8Array([index + 1]) },
              take: Effect.sync(() => {
                acknowledgements++
              })
            }))),
            ended: Effect.never
          }),
          {
            write: (frames, destination) =>
              frames.pipe(
                Stream.runForEach((frame) =>
                  Effect.sync(() => {
                    written.push(frame)
                  })
                ),
                Effect.as(destination.path)
              )
          },
          "/tmp"
        ).pipe(Effect.provideService(BrowserClock.CurrentClock, {
          now: () => 10e9 as ReturnType<BrowserClock.BrowserClock["now"]>,
          sleep: () => Effect.never
        }))
        yield* file
        const normalized = times.map((at) => Math.max(0, at))
        assert.deepStrictEqual(written.map((frame) => frame.at), [
          ...(times[0] > 0 ? [0] : []),
          ...normalized,
          normalized.at(-1)
        ])
        assert.deepStrictEqual(written[0]!.data, new Uint8Array([1]))
        assert.deepStrictEqual(written.at(-1)!.data, new Uint8Array([times.length]))
        assert.strictEqual(acknowledgements, times.length, "synthetic pictures do not acknowledge the source")
      }))
  }

  it.effect("never gives the writer a frame earlier than the one before it", () =>
    Effect.gen(function*() {
      // The ffmpeg writer's Matroska input loses the timing of every later frame after a timestamp goes back:
      // frames at 0, 5ms, 3ms and 4s decode at 0, 5ms, 5ms and 5ms. A source time can go back when Chromium's
      // wall-clock screencast time steps, or when a frame without one falls back to the local clock.
      const written: Array<number> = []
      const scope = yield* Scope.make()
      const file = yield* Video.record(
        Effect.succeed({
          frames: Stream.make(
            { ...image, frame: { ...frame, at: 10e9 } },
            { ...image, frame: { ...frame, at: 10.005e9 } },
            { ...image, frame: { ...frame, at: 10.003e9 } },
            { ...image, frame: { ...frame, at: 14e9 } }
          ),
          ended: Effect.never
        }),
        {
          write: (frames, destination) =>
            frames.pipe(
              Stream.runForEach((frame) => Effect.sync(() => written.push(frame.at))),
              Effect.as(destination.path)
            )
        },
        "/tmp"
      ).pipe(
        Scope.provide(scope),
        Effect.provideService(BrowserClock.CurrentClock, {
          now: () => 10e9 as ReturnType<BrowserClock.BrowserClock["now"]>,
          sleep: () => Effect.never
        })
      )
      yield* file
      yield* Scope.close(scope, Exit.void)
      for (let i = 1; i < written.length; i++) {
        assert.isAtLeast(written[i]!, written[i - 1]!, `frame ${i} at ${written[i]} precedes ${written[i - 1]}`)
      }
    }))

  it.effect("appends stop time to a single still image without another source frame", () =>
    Effect.gen(function*() {
      let now = 0
      const written: Array<number> = []
      const first = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      const file = yield* Video.record(
        Effect.succeed({
          frames: Stream.concat(Stream.make(image), Stream.never),
          ended: Effect.never
        }),
        {
          write: (frames, destination) =>
            frames.pipe(
              Stream.runForEach((frame) =>
                Effect.sync(() => {
                  written.push(frame.at)
                  Deferred.doneUnsafe(first, Effect.void)
                })
              ),
              Effect.as(destination.path)
            )
        },
        "/tmp"
      ).pipe(
        Scope.provide(scope),
        Effect.provideService(BrowserClock.CurrentClock, {
          now: () => now as ReturnType<BrowserClock.BrowserClock["now"]>,
          sleep: () => Effect.never
        })
      )
      yield* Deferred.await(first)
      now = 2391e6
      yield* Scope.close(scope, Exit.void)
      yield* file
      assert.deepStrictEqual(written, [0, 2391e6])
    }))

  it.effect("reports an empty source without starting a writer", () =>
    Effect.gen(function*() {
      let writes = 0
      const file = yield* Video.record(Effect.succeed({ frames: Stream.empty, ended: Effect.never }), {
        write: (_, destination) => Effect.sync(() => writes++).pipe(Effect.as(destination.path))
      }, "/tmp")
      const error = yield* Effect.flip(file)
      assert.match(error.message, /before receiving a frame/)
      assert.strictEqual(writes, 0)
    }))

  it.effect("fails an acquisition closed before its first image once the finish budget passes", () =>
    Effect.gen(function*() {
      let released = false
      let writes = 0
      const scope = yield* Scope.make()
      const file = yield* Video.record(
        Effect.gen(function*() {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              released = true
            })
          )
          return { frames: Stream.fromEffect(Effect.never), ended: Effect.never }
        }),
        { write: (_, destination) => Effect.sync(() => writes++).pipe(Effect.as(destination.path)) },
        "/tmp"
      ).pipe(Scope.provide(scope), Deadline.withDefaultBudget("20 millis"))
      yield* Scope.close(scope, Exit.void)
      assert.match((yield* Effect.flip(file)).message, /before receiving a frame, and none arrived within 20ms/)
      assert.isTrue(released)
      assert.strictEqual(writes, 0)
    }))

  it.effect("writes the source's still when a live source sent no image before it is closed", () =>
    Effect.gen(function*() {
      const written: Array<VideoWriter.Frame> = []
      let stills = 0
      let now = 0
      const scope = yield* Scope.make()
      const file = yield* Video.record(
        Effect.succeed({
          frames: Stream.never,
          ended: Effect.never,
          still: Effect.sync(() => {
            stills++
            return { ...frame, at: now, format: "jpeg" as const }
          })
        }),
        {
          write: (frames, destination) =>
            frames.pipe(
              Stream.runForEach((frame) => Effect.sync(() => written.push(frame))),
              Effect.as(destination.path)
            )
        },
        "/tmp"
      ).pipe(
        Scope.provide(scope),
        Effect.provideService(BrowserClock.CurrentClock, {
          now: () => now as ReturnType<BrowserClock.BrowserClock["now"]>,
          sleep: () => Effect.never
        })
      )
      now = 300e6
      yield* Scope.close(scope, Exit.void)
      assert.match(yield* file, /^\/tmp\/strider-.*\.webm$/)
      assert.strictEqual(stills, 1)
      // The still from the start, at its capture, and again at the stop time
      assert.deepStrictEqual(written.map((frame) => [frame.at, frame.format]), [
        [0, "jpeg"],
        [300e6, "jpeg"],
        [300e6, "jpeg"]
      ])
    }))

  for (const kind of ["still", "polled"] as const) {
    it.effect(`ends at scope close when the first ${kind} image completes later`, () =>
      Effect.gen(function*() {
        const clock = BrowserClock.fromClock(yield* Clock.Clock)
        const capture = yield* Deferred.make<VideoWriter.Frame>()
        const closing = yield* Deferred.make<void>()
        const written: Array<number> = []
        const scope = yield* Scope.make()
        const file = yield* Video.record(
          Effect.succeed({
            frames: kind === "polled"
              ? Stream.concat(
                Stream.fromEffect(
                  Deferred.await(capture).pipe(
                    Effect.map((frame) => ({ frame, take: Effect.void }))
                  )
                ),
                Stream.never
              )
              : Stream.never,
            ended: Effect.never,
            ...(kind === "still" ? { still: Deferred.await(capture) } : {})
          }),
          {
            write: (frames, destination) =>
              frames.pipe(
                Stream.runForEach((frame) => Effect.sync(() => written.push(frame.at))),
                Effect.as(destination.path)
              )
          },
          "/tmp"
        ).pipe(
          Scope.provide(scope),
          Effect.provideService(BrowserClock.CurrentClock, {
            ...clock,
            sleep: (millis) => Deferred.succeed(closing, undefined).pipe(Effect.andThen(clock.sleep(millis)))
          })
        )
        yield* TestClock.adjust("300 millis")
        const close = yield* Effect.forkChild(Scope.close(scope, Exit.void))
        yield* Deferred.await(closing)
        yield* TestClock.adjust("2 seconds")
        yield* Deferred.succeed(capture, { ...frame, at: clock.now() })
        yield* Fiber.join(close)
        yield* file
        assert.strictEqual(written[0], 0)
        assert.strictEqual(written[written.length - 1], 300e6, "capture latency must not extend the recording")
        assert.isTrue(written.every((at) => at <= 300e6), "no image is stamped past stop")
      }))
  }

  it.effect("keeps the empty-source error when the source ends during the first still", () =>
    Effect.gen(function*() {
      const capturing = yield* Deferred.make<void>()
      const ended = yield* Deferred.make<void>()
      let released = false
      const scope = yield* Scope.make()
      const file = yield* Video.record(
        Effect.succeed({
          frames: Stream.never,
          ended: Deferred.await(ended),
          still: Deferred.succeed(capturing, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(Effect.sync(() => {
              released = true
            }))
          )
        }),
        { write: () => Effect.die("must not start") },
        "/tmp"
      ).pipe(Scope.provide(scope))
      const close = yield* Effect.forkChild(Scope.close(scope, Exit.void))
      yield* Deferred.await(capturing)
      yield* Deferred.succeed(ended, undefined)
      yield* Fiber.join(close)
      assert.match((yield* Effect.flip(file)).message, /ended before receiving a frame; no writer was started/)
      assert.isTrue(released)
    }))

  /** A recording with a still, closed before its first frame, with the frame and the still the test hands it. */
  const closedBeforeFirstFrame = Effect.fnUntraced(function*(options?: {
    /** Answers the still; by default it never does. */
    readonly still?: Effect.Effect<VideoWriter.Frame, Adapter.AdapterError> | undefined
  }) {
    let now = 0
    const budget = yield* Deferred.make<void>()
    const capturing = yield* Deferred.make<void>()
    const arriving = yield* Deferred.make<Video.Delivery>()
    const taken = yield* Deferred.make<void>()
    const ended = yield* Deferred.make<void>()
    const written: Array<VideoWriter.Frame> = []
    const state = { released: false, taken: 0, sleeps: 0 }
    const scope = yield* Scope.make()
    const file = yield* Video.record(
      Effect.succeed({
        frames: Stream.concat(Stream.fromEffect(Deferred.await(arriving)), Stream.never),
        ended: Deferred.await(ended),
        still: Deferred.succeed(capturing, undefined).pipe(
          Effect.andThen(options?.still ?? Effect.never),
          Effect.ensuring(Effect.sync(() => {
            state.released = true
          }))
        )
      }),
      {
        write: (frames, destination) =>
          frames.pipe(
            Stream.runForEach((frame) => Effect.sync(() => written.push(frame))),
            Effect.as(destination.path)
          )
      },
      "/tmp"
    ).pipe(
      Scope.provide(scope),
      Effect.provideService(BrowserClock.CurrentClock, {
        now: () => now as ReturnType<BrowserClock.BrowserClock["now"]>,
        // The first sleep is the wait for the first picture; the writer's own budget never passes.
        sleep: () => state.sleeps++ === 0 ? Deferred.await(budget) : Effect.never
      })
    )
    now = 300e6
    const close = yield* Effect.forkChild(Scope.close(scope, Exit.void))
    yield* Deferred.await(capturing)
    // A screencast frame that arrives while the still is being taken, drawn after the recording stopped
    now = 500e6
    const arrive = Deferred.succeed(arriving, {
      frame: { ...frame, at: 500e6 },
      take: Effect.suspend(() => {
        state.taken++
        return Deferred.succeed(taken, undefined)
      })
    })
    return { file, close, arrive, taken: Deferred.await(taken), budget, ended, written, state }
  })

  const stillFrame = { ...frame, format: "jpeg" as const, data: new Uint8Array([2]) }

  it.effect("writes only the still when a frame arrives while it is being taken", () =>
    Effect.gen(function*() {
      const capture = yield* Deferred.make<VideoWriter.Frame>()
      const recording = yield* closedBeforeFirstFrame({ still: Deferred.await(capture) })
      yield* recording.arrive
      // Taken before the still answers, so it holds up no other consumer of the page's frames
      yield* recording.taken
      yield* Deferred.succeed(capture, { ...stillFrame, at: 500e6 })
      yield* Fiber.join(recording.close)
      yield* recording.file
      assert.deepStrictEqual(recording.written.map((frame) => [frame.at, frame.data[0]]), [
        [0, 2],
        [300e6, 2],
        [300e6, 2]
      ])
      assert.strictEqual(recording.state.taken, 1)
    }))

  it.effect("writes no frame that arrives after the still", () =>
    Effect.gen(function*() {
      const arriving = yield* Deferred.make<Video.Delivery>()
      const written: Array<number> = []
      let taken = 0
      const scope = yield* Scope.make()
      const file = yield* Video.record(
        Effect.succeed({
          frames: Stream.concat(Stream.fromEffect(Deferred.await(arriving)), Stream.never),
          ended: Effect.never,
          still: Effect.sync(() => {
            // Resumes the frame consumer only once the still has been delivered
            Deferred.doneUnsafe(
              arriving,
              Effect.succeed({
                frame,
                take: Effect.sync(() => {
                  taken++
                })
              })
            )
            return stillFrame
          })
        }),
        {
          write: (frames, destination) =>
            frames.pipe(
              Stream.runForEach((frame) => Effect.sync(() => written.push(frame.data[0]!))),
              Effect.as(destination.path)
            )
        },
        "/tmp"
      ).pipe(Scope.provide(scope))
      yield* Scope.close(scope, Exit.void)
      yield* file
      assert.strictEqual(taken, 1, "the frame arrived")
      assert.isTrue(written.every((data) => data === 2), `wrote ${written}`)
    }))

  for (const ending of ["the still fails", "the source ends"] as const) {
    it.effect(`writes the frame that arrived during the still when ${ending}`, () =>
      Effect.gen(function*() {
        const capture = yield* Deferred.make<VideoWriter.Frame, Adapter.AdapterError>()
        const recording = yield* closedBeforeFirstFrame({ still: Deferred.await(capture) })
        yield* recording.arrive
        yield* recording.taken
        if (ending === "the source ends") yield* Deferred.succeed(recording.ended, undefined)
        else {
          yield* Deferred.fail(
            capture,
            new Adapter.AdapterError({
              reason: new Reason.BackendFailure({
                kind: "Rejected",
                method: "Page.captureScreenshot",
                hint: "capture failed"
              })
            })
          )
        }
        yield* Fiber.join(recording.close)
        yield* recording.file
        assert.deepStrictEqual(recording.written.map((frame) => [frame.at, frame.data[0]]), [
          [0, 1],
          [300e6, 1],
          [300e6, 1]
        ])
      }))
  }

  it.effect("writes the frame that arrived once the still's budget passes, even when close is interrupted", () =>
    Effect.gen(function*() {
      const recording = yield* closedBeforeFirstFrame()
      const interrupt = yield* Effect.forkChild(Fiber.interrupt(recording.close))
      yield* recording.arrive
      yield* recording.taken
      assert.strictEqual(recording.written.length, 0, "the still is still awaited")
      yield* Deferred.succeed(recording.budget, undefined)
      yield* Fiber.join(interrupt)
      yield* recording.file
      assert.isTrue(recording.state.released)
      assert.strictEqual(recording.state.taken, 1)
      assert.deepStrictEqual(recording.written.map((frame) => [frame.at, frame.data[0]]), [
        [0, 1],
        [300e6, 1],
        [300e6, 1]
      ])
    }))

  it.effect("keeps a failed first still's own error", () =>
    Effect.gen(function*() {
      const failure = new Adapter.AdapterError({
        reason: new Reason.BackendFailure({
          kind: "Rejected",
          method: "Page.captureScreenshot",
          hint: "capture failed"
        })
      })
      const scope = yield* Scope.make()
      const file = yield* Video.record(
        Effect.succeed({
          frames: Stream.never,
          ended: Effect.never,
          still: Effect.fail(failure)
        }),
        { write: () => Effect.die("must not start") },
        "/tmp"
      ).pipe(Scope.provide(scope))
      yield* Scope.close(scope, Exit.void)
      assert.strictEqual(yield* Effect.flip(file), failure)
    }))

  it.effect("takes no still from a source that sent an image", () =>
    Effect.gen(function*() {
      let stills = 0
      const delivered = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      const file = yield* Video.record(
        Effect.succeed({
          frames: Stream.concat(Stream.make(image), Stream.never),
          ended: Effect.never,
          still: Effect.sync(() => {
            stills++
            return frame
          })
        }),
        {
          write: (frames, destination) =>
            frames.pipe(
              Stream.runForEach(() => Deferred.succeed(delivered, undefined)),
              Effect.as(destination.path)
            )
        },
        "/tmp"
      ).pipe(Scope.provide(scope))
      yield* Deferred.await(delivered)
      yield* Scope.close(scope, Exit.void)
      yield* file
      assert.strictEqual(stills, 0)
    }))

  it.effect("writes the image in flight when a live source is closed before its first image", () =>
    Effect.gen(function*() {
      const gate = yield* Deferred.make<void>()
      const written: Array<number> = []
      let closing = false
      const scope = yield* Scope.make()
      const file = yield* Video.record(
        Effect.succeed({
          frames: Stream.fromEffect(Deferred.await(gate).pipe(Effect.as({ ...image, at: 10e9 }))),
          ended: Effect.never
        }),
        {
          write: (frames, destination) =>
            frames.pipe(
              Stream.runForEach((frame) => Effect.sync(() => written.push(frame.at))),
              Effect.as(destination.path)
            )
        },
        "/tmp"
      ).pipe(
        Scope.provide(scope),
        Effect.provideService(BrowserClock.CurrentClock, {
          // The recording reads the clock as it is told to end: the capture in flight completes only then.
          now: () => {
            if (closing) Deferred.doneUnsafe(gate, Effect.void)
            return 10e9 as ReturnType<BrowserClock.BrowserClock["now"]>
          },
          sleep: () => Effect.never
        })
      )
      closing = true
      yield* Scope.close(scope, Exit.void)
      assert.match(yield* file, /^\/tmp\/strider-.*\.webm$/)
      assert.strictEqual(written[0], 0)
    }))

  it.effect("retains capture failures and releases their source", () =>
    Effect.gen(function*() {
      const failure = new Adapter.AdapterError({
        reason: new Reason.BackendFailure({ kind: "Rejected", method: "Page.snapshotRect", hint: "capture failed" })
      })
      const file = yield* Video.record(Effect.succeed({ frames: Stream.fail(failure), ended: Effect.never }), {
        write: () => Effect.die("must not start")
      }, "/tmp")
      assert.strictEqual(yield* Effect.flip(file), failure)
    }))

  it.effect("bounds pending frames and gives a blocked writer the default budget on the browser clock after end", () =>
    Effect.gen(function*() {
      const clock = BrowserClock.fromClock(yield* Clock.Clock)
      const ended = yield* Deferred.make<void>()
      const started = yield* Deferred.make<void>()
      let produced = 0
      let released = false
      const file = yield* Video.record(
        Effect.succeed({
          frames: Stream.fromEffectRepeat(Effect.sync(() => {
            produced++
            return image
          })),
          ended: Deferred.await(ended)
        }),
        {
          write: () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(Effect.sync(() => {
                released = true
              }))
            )
        },
        "/tmp"
      ).pipe(Effect.provideService(BrowserClock.CurrentClock, clock))
      yield* Deferred.await(started)
      yield* TestClock.adjust("1 second")
      assert.strictEqual(produced, 1, "no unbounded PNG capture queue behind a blocked writer")
      yield* Deferred.succeed(ended, undefined)
      yield* TestClock.adjust("30 seconds")
      const error = yield* Effect.flip(file)
      assert.match(error.message, /did not finish within 30s/)
      assert.isTrue(released)
    }))

  it.effect("bounds a blocked writer's finish by the default budget read when recording starts", () =>
    Effect.gen(function*() {
      const clock = BrowserClock.fromClock(yield* Clock.Clock)
      const ended = yield* Deferred.make<void>()
      const started = yield* Deferred.make<void>()
      const file = yield* Video.record(
        Effect.succeed({ frames: Stream.concat(Stream.make(image), Stream.never), ended: Deferred.await(ended) }),
        { write: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)) },
        "/tmp"
      ).pipe(Effect.provideService(BrowserClock.CurrentClock, clock), Deadline.withDefaultBudget("2 seconds"))
      // The file is awaited outside the budget's scope: the one read at acquisition still bounds it.
      const waiting = yield* Effect.forkChild(Effect.flip(file))
      yield* Deferred.await(started)
      yield* TestClock.adjust("5 seconds")
      assert.isUndefined(waiting.pollUnsafe(), "the budget is counted from the recording's end")
      yield* Deferred.succeed(ended, undefined)
      yield* TestClock.adjust("1999 millis")
      assert.isUndefined(waiting.pollUnsafe(), "the writer keeps its whole budget")
      yield* TestClock.adjust("1 millis")
      assert.match((yield* Fiber.join(waiting)).message, /did not finish within 2s/)
    }))

  it.effect("backpressures the real first delivery after its zero-time copy and bounds termination", () =>
    Effect.gen(function*() {
      const clock = BrowserClock.fromClock(yield* Clock.Clock)
      const ended = yield* Deferred.make<void>()
      const copied = yield* Deferred.make<void>()
      let acknowledgements = 0
      let produced = 0
      const file = yield* Video.record(
        Effect.succeed({
          frames: Stream.fromEffectRepeat(Effect.sync(() => {
            produced++
            return {
              frame: { ...frame, at: 127e6 },
              take: Effect.sync(() => {
                acknowledgements++
              })
            }
          })),
          ended: Deferred.await(ended)
        }),
        {
          write: (frames, destination) =>
            frames.pipe(
              Stream.runForEach(() => Deferred.succeed(copied, undefined).pipe(Effect.andThen(Effect.never))),
              Effect.as(destination.path)
            )
        },
        "/tmp"
      ).pipe(Effect.provideService(BrowserClock.CurrentClock, clock))
      yield* Deferred.await(copied)
      yield* TestClock.adjust("1 second")
      const producedWhileBlocked = produced
      const acknowledgedWhileBlocked = acknowledgements
      yield* Deferred.succeed(ended, undefined)
      yield* TestClock.adjust("30 seconds")
      assert.match((yield* Effect.flip(file)).message, /did not finish within 30s/)
      assert.strictEqual(producedWhileBlocked, 1)
      assert.strictEqual(acknowledgedWhileBlocked, 0, "taking the synthetic copy must not acknowledge the source")
    }))

  it.effect("lets a writer still finishing ten browser-clock seconds after end give its path", () =>
    Effect.gen(function*() {
      const clock = BrowserClock.fromClock(yield* Clock.Clock)
      const ended = yield* Deferred.make<void>()
      const received = yield* Deferred.make<void>()
      const file = yield* Video.record(
        Effect.succeed({
          frames: Stream.concat(Stream.make(image), Stream.never),
          ended: Deferred.await(ended)
        }),
        {
          write: (frames, destination) =>
            frames.pipe(
              Stream.runForEach(() => Deferred.succeed(received, undefined)),
              Effect.andThen(Effect.sleep("10 seconds")),
              Effect.as(destination.path)
            )
        },
        "/tmp"
      ).pipe(Effect.provideService(BrowserClock.CurrentClock, clock))
      yield* Deferred.await(received)
      yield* Deferred.succeed(ended, undefined)
      yield* TestClock.adjust("10 seconds")
      assert.match(yield* file, /^\/tmp\/strider-.*\.webm$/)
    }))

  it.effect("propagates writer failure and releases the capture source", () =>
    Effect.gen(function*() {
      let released = false
      const file = yield* Video.record(
        Effect.gen(function*() {
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              released = true
            })
          )
          return { frames: Stream.fromEffectRepeat(Effect.succeed(image)), ended: Effect.never }
        }),
        {
          write: () =>
            Effect.fail(
              new VideoWriter.VideoWriterError({
                reason: new Reason.BackendFailure({ kind: "Rejected", method: "test", hint: "encoder failed" })
              })
            )
        },
        "/tmp"
      )
      assert.match((yield* Effect.flip(file)).message, /encoder failed/)
      assert.isTrue(released)
    }))
})
