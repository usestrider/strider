/**
 * Writes timestamped image frames to a finished WebM file.
 *
 * Provide a writer to Chromium, or to WebKit with explicit video polling options, to enable `Capability.Video`.
 * Firefox writes its own files.
 *
 * @stability unstable
 * @since 0.1.0
 */
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as BrowserClock from "./internal/browserClock.ts"
import * as VideoContainer from "./internal/videoContainer.ts"
import * as Reason from "./Reason.ts"

/**
 * An image at a timestamp in nanoseconds relative to the recording start. Each image is shown until the next
 * timestamp. Recordings supply a copy of the first picture at time zero when its capture time is later,
 * keeping the original frame at its capture time; the final image repeats the last picture at recording end.
 * A first picture that arrives after the recording stopped is stamped no later than the stop time, even if it was
 * captured later.
 * Timestamps never decrease:
 * a source time before its predecessor is held at the preceding timestamp. Chromium maps browser
 * timestamps from a local receipt anchor and caps them at receipt time. Decreasing delivery latency
 * can shorten source intervals; backward clock jumps can flatten them until source time catches up.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Frame = Schema.Struct({
  at: Schema.Number,
  format: Schema.Literals(["jpeg", "png"]),
  data: Schema.Uint8Array,
  width: Schema.Number,
  height: Schema.Number
})

/**
 * One image at nanoseconds relative to recording start, shown until the next timestamp.
 * Recordings begin with the first picture at zero, retain its capture-time frame, and end with a copy
 * of the last picture at recording end. A first picture that arrives after the recording stopped is stamped no later
 * than the stop time, even if it was captured later. Times never decrease.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Frame = typeof Frame.Type

/**
 * The destination, fixed output size, and optional frame rate. Writers must output every frame at exactly these
 * dimensions, scaling to fit, centring, and padding with black. Without `fps`, writers must preserve frame
 * timestamps: the last picture lasts until the final frame's timestamp, which marks the recording end. With `fps`,
 * the file is constant-rate at that many frames a second, each showing the latest image at or before its time, and
 * ends at the recording end rounded up to a whole frame.
 *
 * **Example** (Writing a 10 fps file at 800 by 450)
 *
 * ```ts import.meta.vitest
 * import { VideoWriter } from "@usestrider/browser"
 * import { Effect, Schema, Stream } from "effect"
 *
 * const writeAt10 = Effect.fn("writeAt10")(
 *   function*(frames: Stream.Stream<VideoWriter.Frame>) {
 *     const destination = Schema.decodeUnknownSync(VideoWriter.Destination)({
 *       path: "/tmp/run.webm",
 *       width: 800,
 *       height: 450,
 *       fps: 10
 *     })
 *     const writer = yield* VideoWriter.VideoWriter
 *     return yield* writer.write(frames, destination)
 *   }
 * )
 * ```
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Destination = Schema.Struct({
  path: Schema.String,
  width: Schema.Number,
  height: Schema.Number,
  /**
   * The constant frame rate to write at.
   *
   * @default none: variable-rate, each image at its own time
   */
  fps: Schema.optional(Schema.Number)
})

/**
 * A file, its fixed output dimensions in pixels, and an optional constant frame rate. Writers fit images to this
 * size and, without a frame rate, preserve their timestamps through the final recording-end frame.
 *
 * **Example** (A destination for a 10 fps file)
 *
 * ```ts import.meta.vitest
 * import { VideoWriter } from "@usestrider/browser"
 *
 * const destination: VideoWriter.Destination = {
 *   path: "/tmp/run.webm",
 *   width: 800,
 *   height: 450,
 *   fps: 10
 * }
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Destination = typeof Destination.Type

/**
 * A writer could not start, accept frames, or finish its file.
 *
 * @stability unstable
 * @category errors
 * @since 0.1.0
 */
export class VideoWriterError extends Schema.TaggedError<VideoWriterError>()("VideoWriterError", {
  reason: Reason.BackendFailure
}) {
  override get message(): string {
    return this.reason.message
  }
}

/**
 * Writes a finite stream to a file, finishing when the input ends. Interrupting the write releases its resources.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface VideoWriter {
  /**
   * Consumes timestamped images, at the destination's frame rate if it has one and otherwise at their own times,
   * then completes with the finished file's path.
   * A slow write backpressures the source.
   *
   * **Example** (Writing frames with a provided writer)
   *
   * ```ts import.meta.vitest
   * import { VideoWriter } from "@usestrider/browser"
   * import { Effect, Stream } from "effect"
   *
   * const write = Effect.fn("write")(function*(frames: Stream.Stream<VideoWriter.Frame>) {
   *   const writer = yield* VideoWriter.VideoWriter
   *   return yield* writer.write(frames, { path: "/tmp/run.webm", width: 800, height: 600 })
   * })
   * ```
   */
  readonly write: (frames: Stream.Stream<Frame>, destination: Destination) => Effect.Effect<string, VideoWriterError>
}

/**
 * The optional service Chromium and opted-in WebKit read when their browser layers are built.
 *
 * @stability unstable
 * @category services
 * @since 0.1.0
 */
export const VideoWriter: Context.Service<VideoWriter, VideoWriter> = Context.Service<VideoWriter>(
  "@usestrider/browser/VideoWriter"
)

/**
 * Frames at a constant rate: output slot k, at k / fps, shows the latest image at or before it. Slots run until the
 * final image's time, the recording's end, rounded up to a whole slot, and a copy of the last image at that rounded
 * end marks where the file stops, lasting one millisecond, as the variable-rate end marker does.
 */
const resample = (frames: Stream.Stream<Frame>, fps: number): Stream.Stream<Frame> =>
  Stream.suspend(() => {
    const slot = (k: number) => (k * 1e9) / fps
    let next = 0
    let latest: Frame | undefined
    // The slots before `before`, showing `shown`, one per pull, so a long still stretch is never held at once
    const due = (shown: Frame | undefined, before: number): Stream.Stream<Frame> => {
      if (shown === undefined) {
        while (slot(next) < before) next++
        return Stream.empty
      }
      return Stream.unfold(undefined, () =>
        Effect.sync(() => {
          if (slot(next) >= before) return undefined
          const at = slot(next)
          next++
          return [{ ...shown, at }, undefined] as const
        }))
    }
    return frames.pipe(
      Stream.flatMap((frame) => {
        const shown = latest
        latest = frame
        return due(shown, frame.at)
      }),
      Stream.concat(Stream.suspend(() => {
        const last = latest
        if (last === undefined) return Stream.empty
        const end = Math.max(1, next, Math.ceil((last.at * fps) / 1e9 - 1e-9))
        return due(last, slot(end)).pipe(Stream.concat(Stream.sync(() => ({ ...last, at: slot(end) }))))
      }))
    )
  })

const failure = (hint: string) =>
  new VideoWriterError({
    reason: new Reason.BackendFailure({ kind: "Rejected", method: "VideoWriter.write", hint })
  })

/**
 * Writes VP8 WebM with the absolute ffmpeg executable at `path`, using its stdin. Nothing is installed or found on PATH.
 *
 * **Details**
 *
 * Requires `ChildProcessSpawner`. The output has no audio. Without a destination `fps` it preserves variable frame
 * times to millisecond precision. With one it resamples to that constant rate before encoding, repeating or dropping
 * images, and ends at the stop time rounded up to a whole frame.
 * Images are scaled proportionally and padded with black to the destination's dimensions. Closing the input
 * finishes the file.
 *
 * Quality is fixed: libvpx encodes in real-time mode with `-cpu-used 8`, at constrained quality (CRF 8, quantizer 0 to
 * 50) and a target of 4 Mbit/s, so small text stays legible at desktop size. The target is an average, not a cap: a
 * scroll or a page change can burst well above it, and a file's size follows what the page shows. For another
 * trade-off, provide your own `VideoWriter`.
 *
 * **Example** (Enabling Chromium video)
 *
 * ```ts import.meta.vitest
 * import { VideoWriter } from "@usestrider/browser"
 * import { Chromium } from "@usestrider/browser/chromium"
 * import { Layer } from "effect"
 *
 * const browser = Chromium.layer({ executablePath: "/opt/chromium" }).pipe(
 *   Layer.provide(VideoWriter.layerFfmpeg({ path: "/opt/ffmpeg" }))
 * )
 * ```
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/process/ChildProcessSpawner`
 * @stability unstable
 * @category layers
 * @since 0.1.0
 */
export const layerFfmpeg = (
  options: { readonly path: string }
): Layer.Layer<VideoWriter, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Layer.effect(VideoWriter)(Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return {
      write: Effect.fnUntraced(
        function*(frames: Stream.Stream<Frame>, destination: Destination) {
          if (!/^(\/|[A-Za-z]:[\\/])/.test(options.path)) {
            return yield* Effect.fail(failure("ffmpeg path must be absolute"))
          }
          const { fps, height, path, width } = destination
          // ffmpeg always receives exact timestamps and passes them through; a frame rate is applied here
          // (`resample`), so the file's end is computed rather than inferred by ffmpeg's rate conversion
          const input = fps === undefined ? frames : resample(frames, fps)
          const process = yield* spawner.spawn(ChildProcess.make(options.path, [
            "-nostdin",
            "-loglevel",
            "error",
            "-f",
            "matroska",
            "-copyts",
            "-i",
            "pipe:0",
            "-vf",
            `scale=${width}:${height}:force_original_aspect_ratio=decrease,format=yuv444p,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,format=yuv420p,setsar=1`,
            "-c:v",
            "libvpx",
            "-deadline",
            "realtime",
            "-cpu-used",
            "8",
            "-crf",
            "8",
            "-b:v",
            "4M",
            "-qmin",
            "0",
            "-qmax",
            "50",
            "-pix_fmt",
            "yuv420p",
            "-fps_mode",
            "passthrough",
            "-enc_time_base",
            "1:1000",
            "-an",
            "-y",
            "-f",
            "webm",
            path
          ], { stdin: "pipe", stdout: "ignore", stderr: "pipe", forceKillAfter: "1 second" })).pipe(BrowserClock.onLive)
          let stderr = ""
          yield* process.stderr.pipe(
            Stream.runForEach((chunk) =>
              Effect.sync(() => {
                stderr = (stderr + new TextDecoder().decode(chunk)).slice(-8192)
              })
            ),
            Effect.forkScoped
          )
          let initialized = false
          yield* input.pipe(
            Stream.map((frame) => {
              const image = VideoContainer.image(frame)
              if (initialized) return image
              initialized = true
              const header = VideoContainer.header(frame)
              const bytes = new Uint8Array(header.length + image.length)
              bytes.set(header)
              bytes.set(image, header.length)
              return bytes
            }),
            Stream.run(process.stdin),
            Effect.mapError((error) => failure(`${error.message}; ${stderr}`))
          )
          const code = yield* process.exitCode
          if (code !== 0) return yield* Effect.fail(failure(`ffmpeg exited with code ${code}: ${stderr}`))
          return path
        },
        Effect.scoped,
        Effect.mapError((error) => error instanceof VideoWriterError ? error : failure(error.message))
      )
    }
  }))
