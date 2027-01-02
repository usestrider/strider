/**
 * Captures on BiDi: screenshots, PDFs, and a video, which Firefox writes as a WebM file in the directory it is
 * given, or else where the page's context downloads to.
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Script from "../../bidi-protocol/Script.ts"
import type * as Protocol from "../../protocol/Protocol.ts"
import * as Reason from "../../Reason.ts"
import type * as L1Target from "../../Target.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as BidiWire from "../bidiWire.ts"
import * as WorldNames from "../worldNames.ts"
import * as CaptureGuard from "./captureGuard.ts"
import { navigableById, reportingGone, type ScreencastEntry, type State } from "./state.ts"
import * as Webm from "./webm.ts"

export const screenshot = Effect.fnUntraced(
  function*(state: State, id: L1Target.NavigableId, options: Adapter.ScreenshotOptions) {
    const navigable = yield* navigableById(state, id)
    if (options.clipScale !== 1) {
      return yield* Effect.fail(Kit.unsupported("screenshot.clipScale", "WebDriver BiDi captures a clip at its size"))
    }
    if (options.omitBackground && options.format !== "jpeg") {
      return yield* Effect.fail(
        Kit.unsupported("screenshot.omitBackground", "WebDriver BiDi has no background override")
      )
    }
    const clip = Option.getOrUndefined(options.clip)
    let origin: "document" | "viewport" = options.fullPage || clip !== undefined ? "document" : "viewport"
    let box = clip
    const clipInView = clip !== undefined && !options.fullPage
    const css = options.scale === "css"
    const read = clipInView || css
      ? Kit.protocol(state.send(Script.evaluate({
        // The root's scroll size is for a document capture alone, so a page without a root still reads the rest
        expression: "JSON.stringify([scrollX, scrollY, innerWidth, innerHeight, devicePixelRatio, " +
          "document.documentElement?.scrollWidth ?? null, document.documentElement?.scrollHeight ?? null])",
        target: { context: navigable.bidi, sandbox: WorldNames.wire(state.worlds, "__strider_utility__") },
        awaitPromise: false
      }))).pipe(
        Effect.map((result) =>
          result.type === "success" && result.result.type === "string"
            ? JSON.parse(result.result.value) as View
            : undefined
        )
      )
      : Effect.succeed(undefined)
    const gone = reportingGone(state, navigable.page, true)
    // Without the sizes, a clip past the document's edge would go to Firefox as it is and come back cut
    const readView = Effect.filterOrFail(
      gone(read),
      (view) => view !== undefined || !(css || clipInView),
      () => Kit.undecodable("script.evaluate", "the page's viewport and document sizes")
    )
    const view = yield* readView
    if (css && view !== undefined && view[4] < 1) {
      return yield* Effect.fail(Kit.unsupported("screenshot.cssScale", cssBelowOne))
    }
    if (clip !== undefined && clipInView && view !== undefined) {
      // Firefox refuses a document clip beyond the root element's box, as on a short page in quirks mode, so a
      // clip inside the viewport is taken from the viewport, offset by the scroll position (QUIRKS.md, Q114)
      const [x, y, width, height] = view
      if (clip.x >= x && clip.y >= y && clip.x + clip.width <= x + width && clip.y + clip.height <= y + height) {
        origin = "viewport"
        box = { ...clip, x: clip.x - x, y: clip.y - y }
      }
    }
    let imageSize: BrowsingContext.ImageSize | undefined
    // A clip's document capture is completed to the clip's full size where Firefox cuts it
    let whole: Whole | undefined
    const scale = css ? 1 : view?.[4]
    if (clip !== undefined && origin === "document" && view !== undefined && scale !== undefined) {
      whole = wholeImage(view, clip, scale)
      // Firefox captures nothing left of or above the origin: ask from there for what the image has room for
      if (whole !== undefined) {
        box = {
          x: Math.max(0, clip.x),
          y: Math.max(0, clip.y),
          width: clip.x < 0 ? lengthFor(whole.width - whole.left, scale, css) : clip.width,
          height: clip.y < 0 ? lengthFor(whole.height - whole.top, scale, css) : clip.height
        }
      }
    }
    const asked = box
    if (css && view !== undefined) {
      const area = cssArea(view, origin, asked)
      if (area === null) {
        return yield* Effect.fail(Kit.undecodable("script.evaluate", "the root element's scroll size"))
      }
      box = area.box
      imageSize = area.imageSize
    } else if (clip !== undefined && view !== undefined) {
      box = deviceBox(view, origin, box!, "clip")
    }
    const send = (format: Adapter.ScreenshotOptions["format"], area = box, size = imageSize) =>
      state.send(BrowsingContext.captureScreenshot({
        context: navigable.bidi,
        origin,
        format: {
          type: `image/${format}`,
          ...(format === options.format && Option.isSome(options.quality)
            ? { quality: options.quality.value / 100 }
            : {})
        },
        ...(area === undefined ? {} : { clip: { type: "box", ...area } }),
        ...(size === undefined ? {} : { imageSize: size })
      }))
    if (whole === undefined) {
      const { data } = yield* send(options.format).pipe(CaptureGuard.native, Effect.mapError(captureError), gone)
      return yield* Kit.decodeBase64(data, "browsingContext.captureScreenshot")
    }
    // `null` where nothing of the clip is on the page. An empty image says that less than one device pixel of a side
    // is, or at CSS scale that the side is shorter than measured, so the page's size is read again and what it then has
    // of the clip is asked for, widened. A widened side stays at the one pixel that read found, however the document
    // grows; at device scale Firefox cuts any other side at the size the page has when it captures
    const sendClip = Effect.fnUntraced(function*(format: Adapter.ScreenshotOptions["format"]) {
      const request = (area = box, size = imageSize) =>
        send(format, area, size).pipe(
          Effect.map(({ data }): string | null => data),
          Effect.catchIf(missesDocument, () => Effect.succeed(null)),
          Effect.mapError(captureError),
          gone
        )
      let data = yield* request()
      if (data === "") {
        // Reopened on both sides of the read, whose own reply is no more the capture's last than the empty one
        yield* CaptureGuard.reopen
        const now = (yield* readView)!
        yield* CaptureGuard.reopen
        if (css) {
          const area = cssArea(now, origin, asked)
          if (area === null) {
            return yield* Effect.fail(Kit.undecodable("script.evaluate", "the root element's scroll size"))
          }
          data = area.imageSize === undefined ? null : yield* request(area.box, area.imageSize)
        } else {
          data = yield* request(deviceBox(now, origin, box!, "page"))
        }
      }
      return data === "" ? null : data
    })
    // The PNG to complete the image from, once it is known to need completing; `undefined` until it is captured
    let part: string | null | undefined
    // At CSS scale a clip the measured size misses has no image size to be captured at
    if (whole.nothing || (css && imageSize === undefined)) part = null
    else if (!predictsCut(view!, box!, imageSize, whole, scale!)) {
      const data = yield* sendClip(options.format).pipe(CaptureGuard.native)
      if (data === null) part = null
      else {
        // The document may have changed since it was measured, so the image that came back is what counts
        const image = yield* Kit.decodeBase64(data, "browsingContext.captureScreenshot")
        const size = sizeOf(options.format, image)
        if (size.width >= whole.width && size.height >= whole.height) return image
        if (options.format === "png") part = data
      }
      // That reply was not the capture's last after all
      yield* CaptureGuard.reopen
    }
    if (part === null && !whole.pixels) {
      return yield* Effect.fail(refusedArea("an area of at least one pixel", "it misses the page"))
    }
    if (Math.max(whole.width, whole.height) > maxSide) {
      return yield* Effect.fail(refusedArea(
        "an area this browser can capture",
        `the image would be ${whole.width} by ${whole.height} pixels, and Firefox takes at most ${maxSide} a side`
      ))
    }
    // A part to be completed is captured as PNG, whatever was asked for, so nothing is lost before the encoding
    if (part === undefined) part = yield* sendClip("png")
    if (part === null && !whole.pixels) {
      return yield* Effect.fail(refusedArea("an area of at least one pixel", "it misses the page"))
    }
    // The last reply of the capture, so a document replaced before it invalidates the capture
    const result = yield* state.send(Script.callFunction({
      functionDeclaration: completeImage,
      target: { context: navigable.bidi, sandbox: WorldNames.wire(state.worlds, "__strider_utility__") },
      arguments: [
        part === null ? { type: "null" } : { type: "string", value: part },
        { type: "number", value: whole.width },
        { type: "number", value: whole.height },
        { type: "number", value: whole.left },
        { type: "number", value: whole.top },
        { type: "string", value: `image/${options.format}` },
        Option.isSome(options.quality) ? { type: "number", value: options.quality.value / 100 } : { type: "null" }
      ],
      awaitPromise: true,
      resultOwnership: "none"
    })).pipe(CaptureGuard.native, Effect.mapError(Kit.protocolError), gone)
    if (result.type === "exception") {
      return yield* Effect.fail(refusedArea(
        "an area this browser can capture",
        `Firefox couldn't make an image of ${whole.width} by ${whole.height} pixels: ${result.exceptionDetails.text}`
      ))
    }
    if (result.result.type === "null") {
      return yield* Effect.fail(refusedArea(
        "an area within the document",
        "Firefox alters what a canvas reads under the preference privacy.resistFingerprinting, or " +
          "privacy.fingerprintingProtection with canvas randomization, and completing an image past the document's " +
          "edge needs it unaltered; turn that off, or keep the area inside the document"
      ))
    }
    if (result.result.type !== "string") {
      return yield* Effect.fail(Kit.undecodable("script.callFunction", "the completed image"))
    }
    const url = result.result.value
    return yield* Kit.decodeBase64(url.slice(url.indexOf(",") + 1), "script.callFunction")
  }
)

/** The most pixels Firefox takes along an image's side. */
const maxSide = 65535

const refusedArea = (expected: string, hint: string): Adapter.AdapterError =>
  new Adapter.AdapterError({ reason: new Reason.InvalidInput({ input: "area", expected, hint }) })

/**
 * The image a document capture of a clip gives: its size in pixels, and where in it the part on the page starts.
 */
type Whole = {
  readonly width: number
  readonly height: number
  readonly left: number
  readonly top: number
  /** Whether the clip lies wholly left of or above the document's origin. */
  readonly nothing: boolean
  /** Whether both of the clip's sides round to at least one pixel. */
  readonly pixels: boolean
}

/**
 * The pixels Firefox makes of a side from `start`: it takes the length back as the difference of the two ends, in
 * floating point, and truncates.
 */
const pixelsOf = (start: number, length: number, scale: number): number => Math.trunc((start + length - start) * scale)

/** The CSS length Firefox makes `pixels` of, from the origin: a little over, at device scale, against its rounding. */
const lengthFor = (pixels: number, scale: number, css: boolean): number => css ? pixels : (pixels + 0.001) / scale

/**
 * The image to give for a clip: `undefined` where the page has no root, or the clip no area, which leaves it to
 * Firefox. It is the size Firefox gives a clip it doesn't cut. The part on the page starts where the clip's pixels
 * left of and above the origin end, leaving it at least one.
 */
const wholeImage = (view: View, clip: Box, scale: number): Whole | undefined => {
  if (view[5] === null || view[6] === null || !(clip.width > 0 && clip.height > 0)) return undefined
  const width = Math.max(1, pixelsOf(clip.x, clip.width, scale))
  const height = Math.max(1, pixelsOf(clip.y, clip.height, scale))
  const offset = (start: number, pixels: number) => start < 0 ? Math.min(Math.round(-start * scale), pixels - 1) : 0
  return {
    width,
    height,
    left: offset(clip.x, width),
    top: offset(clip.y, height),
    nothing: clip.x + clip.width <= 0 || clip.y + clip.height <= 0,
    pixels: Math.round(clip.width * scale) >= 1 && Math.round(clip.height * scale) >= 1
  }
}

/**
 * Whether the document, at the size it was measured, cuts the capture short of the whole image, so that it is worth
 * asking for a PNG to complete straight away.
 */
const predictsCut = (
  view: View,
  box: Box,
  imageSize: BrowsingContext.ImageSize | undefined,
  whole: Whole,
  scale: number
): boolean => {
  const short = (start: number, length: number, areaEnd: number, pixels: number) =>
    pixelsOf(start, Math.min(areaEnd, start + length) - start, scale) < pixels
  if (imageSize !== undefined) return imageSize.maxWidth! < whole.width || imageSize.maxHeight! < whole.height
  return short(box.x, box.width, view[5]!, whole.width) || short(box.y, box.height, view[6]!, whole.height)
}

/** An encoded image's size in pixels. */
const sizeOf = (format: Adapter.ScreenshotOptions["format"], image: Uint8Array) =>
  format === "png" ? Adapter.pngSize(image) : format === "jpeg" ? Adapter.jpegSize(image) : webpSize(image)

/** A WebP's size, from its first chunk: lossy (`VP8 `), lossless (`VP8L`), or extended (`VP8X`). */
const webpSize = (bytes: Uint8Array): { readonly width: number; readonly height: number } => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const chunk = String.fromCharCode(...bytes.subarray(12, 16))
  if (chunk === "VP8 ") return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff }
  if (chunk === "VP8L") {
    const bits = view.getUint32(21, true)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  const uint24 = (at: number) => view.getUint16(at, true) + (view.getUint8(at + 2) << 16)
  return { width: uint24(24) + 1, height: uint24(27) + 1 }
}

/** Firefox's refusal of a clip that meets nothing of the document. */
const missesDocument = (error: Protocol.ProtocolError): boolean =>
  error.reason._tag === "Rejected" && error.reason.description.includes(BidiWire.screenshotDimensionsRefusal)

/**
 * A device-scale capture's clip. Firefox answers a side with less than one device pixel on the page with no image at
 * all, so such a side is widened to one, moved inward where that would cross the captured area's edge: by the `clip`'s
 * own length before the first request, and by what of it is on the `page` once Firefox has answered with no image.
 * Every other side is left for Firefox to cut, at the size the area has when it captures.
 */
const deviceBox = (view: View, origin: "document" | "viewport", box: Box, by: "clip" | "page"): Box => {
  const [, , innerWidth, innerHeight, ratio, scrollWidth, scrollHeight] = view
  const areaWidth = origin === "viewport" ? Math.round(innerWidth) : scrollWidth
  const areaHeight = origin === "viewport" ? Math.round(innerHeight) : scrollHeight
  if (areaWidth === null || areaHeight === null) return box
  const [x, width] = deviceSide(box.x, box.width, areaWidth, ratio, by)
  const [y, height] = deviceSide(box.y, box.height, areaHeight, ratio, by)
  return { x, y, width, height }
}

/** One side of a device-scale clip, as its start and length. */
const deviceSide = (
  start: number,
  length: number,
  areaEnd: number,
  ratio: number,
  by: "clip" | "page"
): readonly [number, number] => {
  const from = Math.max(0, start)
  const visible = Math.min(areaEnd, start + length) - from
  if (!(visible > 0) || (by === "clip" ? length : visible) * ratio >= 1) return [start, length]
  // A little over one device pixel, as Firefox's arithmetic can make exactly one fall short. Firefox starts a capture
  // at a whole CSS pixel, so the side moves inward to the last one with a device pixel left before the edge
  return [Math.max(0, Math.min(from, Math.floor(areaEnd - 1 / ratio + 1e-9))), 1.001 / ratio]
}

/**
 * Draws a PNG onto a transparent canvas and has Firefox encode that, as a `data:` URL: `null` where Firefox alters
 * what a canvas reads, under `privacy.resistFingerprinting` or `privacy.fingerprintingProtection`'s canvas noise.
 * It runs in Strider's sandbox, whose globals the page can't replace, and reads the encoded blob with
 * `FileReader`, as the sandbox can't read a page's `ArrayBuffer`.
 */
const completeImage = `async (part, width, height, left, top, type, quality) => {
  // Many colours, each its own: Firefox's canvas noise can leave a flat one as it is. They are drawn and read one
  // by one, as the sandbox can't write a typed array or call its methods
  const side = 128
  const probe = new OffscreenCanvas(side, side).getContext("2d")
  const colour = (x, y) => [x * 2, y * 2, (x + y) % 256, 255]
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      probe.fillStyle = "rgb(" + colour(x, y).slice(0, 3).join(", ") + ")"
      probe.fillRect(x, y, 1, 1)
    }
  }
  const read = probe.getImageData(0, 0, side, side).data
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const at = (y * side + x) * 4
      if (colour(x, y).some((byte, channel) => read[at + channel] !== byte)) return null
    }
  }
  const canvas = new OffscreenCanvas(width, height)
  const context = canvas.getContext("2d")
  if (part !== null) {
    const bytes = Uint8Array.from(atob(part), (character) => character.charCodeAt(0))
    const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }))
    context.drawImage(
      image,
      Math.max(0, Math.min(left, width - image.width)),
      Math.max(0, Math.min(top, height - image.height))
    )
    image.close()
  }
  const blob = await canvas.convertToBlob(quality === null ? { type } : { type, quality })
  return await new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}`

/**
 * A capture's failure: Firefox's refusal of an image wider or taller than it can take (65535 pixels) is the
 * caller's area, with Firefox's message; any other is the protocol's.
 */
const captureError = (error: Protocol.ProtocolError): Adapter.AdapterError =>
  error.reason._tag === "Rejected" && error.reason.description.includes(BidiWire.screenshotSizeRefusal)
    ? new Adapter.AdapterError({
      reason: new Reason.InvalidInput({
        input: "area",
        expected: "an area this browser can capture",
        hint: `the browser refused it: ${error.reason.description}`
      })
    })
    : Kit.protocolError(error)

/** Why Firefox refuses a CSS-pixel capture at a device pixel ratio below 1. */
export const cssBelowOne = "Firefox only scales a capture down, so not up to CSS pixels below a device pixel ratio of 1"

/**
 * `[scrollX, scrollY, innerWidth, innerHeight, devicePixelRatio, scrollWidth, scrollHeight]`, the last two the root
 * element's scroll size, `null` without a root.
 */
type View = readonly [number, number, number, number, number, number | null, number | null]

type Box = { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

/**
 * A CSS-pixel capture's clip and image size: `null` for a document capture of a page without a root.
 *
 * Firefox paints the area it computes (the viewport, at its rounded inner size, or the root element's scroll size,
 * cut to the clip) at `min(devicePixelRatio, maxWidth / width, maxHeight / height)`. Only a clip makes that area
 * fractional, so the clip is cut to the area and its size truncated to whole CSS pixels, at least 1, moved inward
 * where that minimum would cross the area's edge, and the image size is that size: the scale is then exactly 1, one
 * image pixel per CSS pixel. A clip that misses the area is returned as it is, with no image size: such a document
 * capture is never sent, being completed on a canvas instead. The image size comes from the size measured, so a
 * document that grows before the capture keeps its measured edge here.
 */
const cssArea = (
  view: View,
  origin: "document" | "viewport",
  box: Box | undefined
): { readonly box: Box | undefined; readonly imageSize: BrowsingContext.ImageSize | undefined } | null => {
  const [, , innerWidth, innerHeight, , scrollWidth, scrollHeight] = view
  if (origin === "document" && (scrollWidth === null || scrollHeight === null)) return null
  const width = origin === "viewport" ? Math.round(innerWidth) : scrollWidth!
  const height = origin === "viewport" ? Math.round(innerHeight) : scrollHeight!
  if (box === undefined) return { box, imageSize: { maxWidth: width, maxHeight: height } }
  const x = Math.max(0, box.x)
  const y = Math.max(0, box.y)
  const cutWidth = Math.min(width, box.x + box.width) - x
  const cutHeight = Math.min(height, box.y + box.height) - y
  if (!(cutWidth > 0 && cutHeight > 0)) return { box, imageSize: undefined }
  const whole = { width: Math.max(1, Math.trunc(cutWidth)), height: Math.max(1, Math.trunc(cutHeight)) }
  // Widened to 1 at the area's far edge, a side would cross it, and Firefox would cut it again to under a pixel,
  // which it paints as no image at all, so the clip moves inward to end at the edge
  const inside = { x: Math.min(x, width - whole.width), y: Math.min(y, height - whole.height) }
  return { box: { ...inside, ...whole }, imageSize: { maxWidth: whole.width, maxHeight: whole.height } }
}

export const pdf = Effect.fnUntraced(function*(state: State, id: L1Target.NavigableId, options: Adapter.PdfOptions) {
  const navigable = yield* navigableById(state, id)
  if (Option.isSome(options.header) || Option.isSome(options.footer)) {
    return yield* Effect.fail(Kit.unsupported("pdf.headerFooter", "WebDriver BiDi prints no header or footer"))
  }
  if (options.preferCssPageSize) {
    return yield* Effect.fail(Kit.unsupported("pdf.preferCssPageSize", "WebDriver BiDi prints at the size it is given"))
  }
  if (options.outline) {
    return yield* Effect.fail(Kit.unsupported("pdf.outline", "WebDriver BiDi prints no document outline"))
  }
  if (options.tagged) {
    return yield* Effect.fail(Kit.unsupported("pdf.tagged", "WebDriver BiDi prints no tagged PDF"))
  }
  const gone = reportingGone(state, navigable.page, true)
  if (options.waitForFonts) {
    // A page script that throws from `document.fonts` comes back as an exception result, and the page prints
    // without the wait, as `waitForFonts` documents
    yield* Kit.protocol(state.send(Script.evaluate({
      expression: Kit.fontsSettled,
      target: { context: navigable.bidi, sandbox: WorldNames.wire(state.worlds, "__strider_utility__") },
      awaitPromise: true
    }))).pipe(gone)
  }
  const cm = (inches: number) => inches * 2.54
  const { data } = yield* Kit.protocol(state.send(BrowsingContext.print({
    context: navigable.bidi,
    orientation: options.landscape ? "landscape" : "portrait",
    background: options.printBackground,
    scale: options.scale,
    page: { width: cm(options.paperWidth), height: cm(options.paperHeight) },
    margin: {
      top: cm(options.margins.top),
      bottom: cm(options.margins.bottom),
      left: cm(options.margins.left),
      right: cm(options.margins.right)
    },
    ...(Option.isSome(options.pageRanges) ? { pageRanges: options.pageRanges.value.split(",") } : {})
  }))).pipe(gone)
  return yield* Kit.decodeBase64(data, "browsingContext.print")
})

/** WebDriver BiDi prints a document whole, so its stream is that one chunk. */
export const pdfStream = (state: State, id: L1Target.NavigableId, options: Adapter.PdfOptions) =>
  Effect.map(pdf(state, id, options), (bytes) => Stream.succeed(bytes))

/**
 * The file Firefox wrote, once it holds a frame. A screencast stopped before its first frame still answers with a
 * path, to a file of only its header, which no player reads: that file is removed and the recording fails. The file
 * is read only as far as its first frame, which Firefox writes a few hundred bytes in.
 */
const withFrame = (fs: FileSystem.FileSystem, path: string): Effect.Effect<string, Adapter.AdapterError> =>
  Effect.suspend(() => {
    let read = new Uint8Array(0)
    let found: Webm.Found = "more"
    return fs.stream(path).pipe(
      Stream.takeUntil((chunk) => {
        const joined = new Uint8Array(read.length + chunk.length)
        joined.set(read)
        joined.set(chunk, read.length)
        read = joined
        found = Webm.holdsFrame(read)
        return found !== "more"
      }),
      Stream.runDrain,
      Effect.mapError((error) => failed("FileSystem", `Couldn't read the recording at ${path}: ${error.message}`)),
      Effect.flatMap(() =>
        found === "frame"
          ? Effect.succeed(path)
          : fs.remove(path).pipe(
            Effect.ignore,
            Effect.andThen(Effect.fail(failed(
              "browsingContext.stopScreencast",
              "The recording ended before receiving a frame; Firefox wrote no frame, and the file was removed"
            )))
          )
      )
    )
  })

/**
 * Writes the recording's duration into its file, which Firefox leaves at zero. The file plays without one, so
 * failing to write it, for whatever reason, keeps the file as Firefox wrote it and doesn't fail the recording. A
 * recording of one frame lasts that frame's share of a second at the rate asked for, or else at 30 frames a second.
 */
const withDuration = (fs: FileSystem.FileSystem, path: string, fps: Option.Option<number>): Effect.Effect<void> =>
  Webm.writeDuration(fs, path, 1e9 / Option.getOrElse(fps, () => 30)).pipe(
    Effect.ignoreCause({ log: "Debug", message: `Couldn't write the duration of the recording at ${path}` })
  )

const failed = (method: string, hint: string): Adapter.AdapterError =>
  new Adapter.AdapterError({ reason: new Reason.BackendFailure({ kind: "Rejected", method, hint }) })

/**
 * Fails each running screencast's file: the connection ended before it was stopped, and Firefox leaves an empty
 * file of a screencast running as it exits.
 */
export const screencastsLost = (state: State): void => {
  for (const entry of Array.from(state.screencasts)) entry.lost(connectionEnded())
}

const connectionEnded = () =>
  failed(
    "browsingContext.stopScreencast",
    "The connection to Firefox ended before the recording was stopped, and Firefox leaves no readable file of it"
  )

/** Stops every running screencast, so Firefox finishes their files before it exits. */
export const stopScreencasts = (state: State): Effect.Effect<void> =>
  Effect.forEach(Array.from(state.screencasts), (entry) => entry.stop, { concurrency: "unbounded", discard: true })

/** Stops the screencasts of a page whose browsing context ended: Firefox still finishes their files then. */
export const pageEnded = (state: State, context: BrowsingContext.BrowsingContext): void => {
  for (const entry of state.screencasts) {
    if (entry.context === context) state.buffer.later(entry.stop)
  }
}

/**
 * A WebM file Firefox writes in the given directory or else where the context downloads to, either shared with the
 * program by a launched browser. Firefox fits the page inside the size with its shape kept and no padding, and
 * takes the frame rate as a ceiling; neither is emulated.
 */
export const video = Effect.fnUntraced(function*(
  state: State,
  id: L1Target.NavigableId,
  options: Adapter.VideoOptions
) {
  const navigable = yield* navigableById(state, id)
  const fs = state.fileSystem
  if (state.options.ownership !== "launched" || fs === undefined) {
    return yield* Effect.fail(
      Kit.unsupported("capability.video", "Firefox writes the file on its own host, out of the program's reach")
    )
  }
  if (Option.isSome(options.fps) && !Number.isInteger(options.fps.value)) {
    return yield* Effect.fail(Kit.unsupported("capability.video", "Firefox takes a whole frame rate"))
  }
  let directory: string
  if (Option.isSome(options.directory)) {
    directory = options.directory.value
  } else {
    const behavior = state.registry.downloads(navigable.context.id)
    if (Option.isNone(behavior) || behavior.value._tag === "Deny") {
      return yield* Effect.fail(Kit.unsupported(
        "capability.video",
        Option.isNone(behavior)
          ? "The page's context declares no downloads directory, where the file would go"
          : "The page's context denies downloads, and the file would go where they do"
      ))
    }
    directory = behavior.value.directory
  }
  const started = yield* Kit.protocol(state.send(BrowsingContext.startScreencast({
    context: navigable.bidi,
    destinationFolder: directory,
    // Without a size, an 800 by 800 box: Firefox fits the viewport inside it, scaling down and never up, which is the
    // default without a measurement a navigation could interrupt
    video: {
      ...Option.getOrElse(options.size, () => ({ width: 800, height: 800 })),
      ...(Option.isSome(options.fps) ? { frameRate: options.fps.value } : {})
    }
  })))
  const written = Deferred.makeUnsafe<string, Adapter.AdapterError>()
  let sent = false
  let confirmed = false
  const entry: ScreencastEntry = {
    context: navigable.bidi,
    // Sent once, in the connection's scope, so a caller that stops waiting leaves it running; each caller waits
    // for its result
    stop: Effect.suspend(() => {
      if (!sent) {
        sent = true
        state.buffer.start(
          // Once Firefox has confirmed the stop, the file is finished whatever becomes of the connection, so only the
          // reply can be interrupted, and the check runs to its end
          Effect.uninterruptibleMask((restore) =>
            restore(Kit.protocol(state.send(BrowsingContext.stopScreencast({ screencast: started.screencast })))).pipe(
              Effect.tap(() => Effect.sync(() => (confirmed = true))),
              Effect.flatMap((stopped) =>
                stopped.error !== undefined
                  ? Effect.fail(failed(
                    "browsingContext.stopScreencast",
                    `Firefox reported an error finishing the recording at ${stopped.path}: ${stopped.error}`
                  ))
                  : Effect.tap(withFrame(fs, stopped.path), (path) => withDuration(fs, path, options.fps))
              ),
              Effect.exit,
              Effect.flatMap((exit) =>
                Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
                  ? Effect.sync(() => entry.lost(connectionEnded()))
                  : Deferred.done(written, exit)
              ),
              Effect.ensuring(Effect.sync(() => state.screencasts.delete(entry)))
            )
          )
        )
      }
      return Effect.ignore(Deferred.await(written))
    }),
    lost: (error) => {
      if (confirmed) return
      sent = true
      state.screencasts.delete(entry)
      Deferred.doneUnsafe(written, Effect.fail(error))
    }
  }
  state.screencasts.add(entry)
  // Firefox finishes the file only when the screencast is stopped, which it can be after its page has closed, and
  // leaves it empty when it exits with one running: it stops when the scope closes, the page closes, or Strider
  // closes the browser, whichever comes first
  yield* Effect.addFinalizer(() => entry.stop)
  return Deferred.await(written)
})
