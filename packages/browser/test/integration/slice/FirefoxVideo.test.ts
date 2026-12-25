/**
 * Native Firefox recording: defaults in a small, non-emulated window, and the file a recording hands back when its
 * page or browser ends inside the recording's scope, when it stops before a frame, and its duration.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, it, layer } from "@effect/vitest"
import { Browser, Capability } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { firefox } from "../browsers.ts"

const backend = Firefox.layer({
  executablePath: firefox.executable,
  args: ["--width=640", "--height=480"]
}).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor)))

layer(backend, { excludeTestServices: true })((it) => {
  it.effect(
    "does not enlarge default video from a small window without viewport emulation",
    () =>
      Effect.gen(function*() {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "small-video-"))
        yield* Effect.addFinalizer(() => Effect.sync(() => fs.rmSync(directory, { recursive: true, force: true })))
        const browser = yield* Browser.Browser
        const page = yield* (yield* browser.pages)[0]!.control
        yield* page.goto(
          "data:text/html,<p id='t'></p><script>setInterval(() => t.textContent = Date.now(), 50)</script>",
          { waitUntil: "load" }
        )
        const viewport = yield* page.evaluate(() => [innerWidth, innerHeight])
        assert.isBelow(viewport[0]!, 800)
        assert.isBelow(viewport[1]!, 800)
        const recording = yield* Effect.scoped(Effect.gen(function*() {
          const video = yield* page.capability(Capability.Video, { path: path.join(directory, "video.webm") })
          yield* Effect.sleep("800 millis")
          return video
        }))
        const video = JSON.parse(execFileSync(process.env["STRIDER_FFPROBE"]!, [
          "-v",
          "error",
          "-show_streams",
          "-of",
          "json",
          yield* recording.file
        ], { encoding: "utf8" })).streams[0]
        console.log("Small window video", JSON.stringify({ viewport, width: video.width, height: video.height }))
        assert.closeTo(video.width, viewport[0]!, 2)
        assert.closeTo(video.height, viewport[1]!, 2)
      }),
    60_000
  )
})

const launched = Firefox.layer({ executablePath: firefox.executable }).pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))
)

const drawing = "data:text/html,<p id='t'></p><script>setInterval(() => t.textContent = Date.now(), 50)</script>"

/** A directory for one case's file, removed with the case's scope. */
const directory = Effect.acquireRelease(
  Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "strider-firefox-video-"))),
  (made) => Effect.sync(() => fs.rmSync(made, { recursive: true, force: true }))
)

/** What ffprobe reads of a file: its format and video stream, and every packet, or why it can't read one. */
const probe = (file: string) => {
  try {
    return JSON.parse(execFileSync(process.env["STRIDER_FFPROBE"]!, [
      "-v",
      "error",
      "-show_format",
      "-show_streams",
      "-show_packets",
      "-of",
      "json",
      file
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }))
  } catch (error) {
    const failed = error as { status: number | null; stderr: string }
    return { unreadable: `ffprobe exited ${failed.status}: ${failed.stderr.trim()}` }
  }
}

/** A recording's file settles within five seconds, as a file ffprobe reads a video stream of, or as a failure. */
const settlesReadable = Effect.fnUntraced(function*(file: Effect.Effect<string, unknown>, what: string) {
  const settled = yield* file.pipe(Effect.exit, Effect.timeoutOption("5 seconds"))
  assert(Option.isSome(settled), `${what}: the recording's file did not settle within 5 seconds`)
  if (Exit.isFailure(settled.value)) return
  const read = probe(settled.value.value)
  console.log(what, JSON.stringify({ file: settled.value.value, size: fs.statSync(settled.value.value).size, read }))
  assert.isUndefined(read.unreadable, `${what}: the file handed back is unreadable: ${read.unreadable}`)
  assert.isAtLeast(read.streams?.length ?? 0, 1, `${what}: the file handed back has no video stream`)
})

describe("Firefox video file", () => {
  layer(launched, { excludeTestServices: true })((it) => {
    it.effect(
      "settles the file when the page closes while the recording scope stays open",
      () =>
        Effect.gen(function*() {
          const target = path.join(yield* directory, "closed.webm")
          const page = yield* Browser.newPage()
          yield* page.goto(drawing, { waitUntil: "load" })
          const recording = yield* page.capability(Capability.Video, { path: target })
          yield* Effect.sleep("800 millis")
          yield* page.close()
          yield* settlesReadable(recording.file, "Page closed inside the scope")
        }),
      60_000
    )

    it.effect(
      "finishes the file when its user context is removed with its pages",
      () =>
        Effect.gen(function*() {
          const target = path.join(yield* directory, "context-closed.webm")
          const contextScope = yield* Scope.make()
          yield* Effect.addFinalizer(() => Scope.close(contextScope, Exit.void))
          const context = yield* Browser.newContext().pipe(Scope.provide(contextScope))
          const page = yield* context.newPage
          yield* page.goto(drawing, { waitUntil: "load" })
          const recording = yield* page.capability(Capability.Video, { path: target })
          yield* Effect.sleep("800 millis")
          yield* Scope.close(contextScope, Exit.void)
          const file = yield* recording.file.pipe(Effect.timeoutOption("5 seconds"))
          assert(Option.isSome(file), "Removing the user context left its recording unsettled")
          assert.isUndefined(probe(file.value).unreadable)
        }),
      60_000
    )

    it.effect(
      "hands back a readable file, or fails, when the page closed before the recording scope",
      () =>
        Effect.gen(function*() {
          const target = path.join(yield* directory, "closed-first.webm")
          const recording = yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            yield* page.goto(drawing, { waitUntil: "load" })
            return yield* Effect.scoped(Effect.gen(function*() {
              const recording = yield* page.capability(Capability.Video, { path: target })
              yield* Effect.sleep("800 millis")
              yield* page.close()
              return recording
            }))
          }))
          yield* settlesReadable(recording.file, "Page closed before the scope")
        }),
      60_000
    )

    it.effect(
      "hands back a readable file, or fails, when the recording stops before its first frame",
      () =>
        Effect.gen(function*() {
          const target = path.join(yield* directory, "still.webm")
          const recording = yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            yield* page.goto("data:text/html,<p>still</p>", { waitUntil: "load" })
            return yield* Effect.scoped(page.capability(Capability.Video, { path: target }))
          }))
          yield* settlesReadable(recording.file, "Stopped before the first frame")
        }),
      60_000
    )

    it.effect("writes a duration into a finished file", () =>
      Effect.gen(function*() {
        const target = path.join(yield* directory, "duration.webm")
        const file = yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* page.goto(drawing, { waitUntil: "load" })
          const recording = yield* Effect.scoped(Effect.gen(function*() {
            const recording = yield* page.capability(Capability.Video, { path: target })
            yield* Effect.sleep("1500 millis")
            return recording
          }))
          return yield* recording.file
        }))
        const read = probe(file)
        const packets: Array<{ pts_time?: string }> = read.packets ?? []
        console.log(
          "Finished file",
          JSON.stringify({
            format: read.format,
            packets: packets.length,
            firstPts: packets[0]?.pts_time,
            lastPts: packets.at(-1)?.pts_time
          })
        )
        assert.isAbove(Number(read.format?.duration ?? 0), 0, `format.duration is ${read.format?.duration}`)
      }), 60_000)
  })

  it.live(
    "settles the file when the browser closes while the recording scope stays open",
    () =>
      Effect.gen(function*() {
        const target = path.join(yield* directory, "browser-closed.webm")
        yield* Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const page = yield* Browser.newPage()
          yield* page.goto(drawing, { waitUntil: "load" })
          const recording = yield* page.capability(Capability.Video, { path: target })
          yield* Effect.sleep("800 millis")
          yield* browser.close
          yield* settlesReadable(recording.file, "Browser closed inside the scope")
        }).pipe(Effect.provide(launched))
      }).pipe(Effect.scoped),
    60_000
  )

  it.live(
    "leaves a whole file of a recording running as the layer closes",
    () =>
      Effect.gen(function*() {
        const target = path.join(yield* directory, "layer-closed.webm")
        const layerScope = yield* Scope.make()
        // The recording's scope is the case's, which outlives the layer's
        const own = yield* Effect.scope
        const context = yield* Layer.buildWithScope(launched, layerScope)
        const recording = yield* Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* page.goto(drawing, { waitUntil: "load" })
          const recording = yield* page.capability(Capability.Video, { path: target })
          // Time for a frame: BiDi reports none, and the file Firefox writes can stay empty for seconds as it
          // records, so there is nothing to wait for
          yield* Effect.sleep("800 millis")
          return recording
        }).pipe(Effect.provide(context), Scope.provide(own))
        yield* Scope.close(layerScope, Exit.void)
        const read = probe(yield* recording.file)
        assert.isUndefined(read.unreadable, `the file handed back is unreadable: ${read.unreadable}`)
        assert.isAtLeast(read.streams?.length ?? 0, 1, "the file handed back has no video stream")
        assert.isAbove(Number(read.format?.duration ?? 0), 0)
      }).pipe(Effect.scoped),
    60_000
  )
})
