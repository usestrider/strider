/**
 * Captures on BiDi: screenshots, PDFs, and a video, which Firefox writes as a WebM file in the directory it is
 * given, or else where the page's context downloads to.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Script from "../../bidi-protocol/Script.ts"
import type * as L1Target from "../../Target.ts"
import type * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import { navigableById, type State } from "./state.ts"

export const screenshot = Effect.fnUntraced(
  function*(state: State, id: L1Target.NavigableId, options: Adapter.ScreenshotOptions) {
    const navigable = yield* navigableById(state, id)
    if (options.clipScale !== 1) {
      return yield* Effect.fail(Kit.unsupported("screenshot.clipScale", "WebDriver BiDi captures a clip at its size"))
    }
    if (options.omitBackground) {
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
        target: { context: navigable.bidi, sandbox: "__strider_utility__" },
        awaitPromise: false
      }))).pipe(
        Effect.map((result) =>
          result.type === "success" && result.result.type === "string"
            ? JSON.parse(result.result.value) as View
            : undefined
        )
      )
      : Effect.succeed(undefined)
    // Only a CSS-pixel capture needs the sizes; a clip goes without them as a document clip
    const view = css ? yield* read : yield* Effect.orElseSucceed(read, () => undefined)
    if (css && view === undefined) {
      return yield* Effect.fail(Kit.undecodable("script.evaluate", "the page's viewport and document sizes"))
    }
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
    const imageSize = css && view !== undefined ? cssSize(view, origin, box) : undefined
    if (imageSize === null) {
      return yield* Effect.fail(Kit.undecodable("script.evaluate", "the root element's scroll size"))
    }
    const { data } = yield* Kit.protocol(state.send(BrowsingContext.captureScreenshot({
      context: navigable.bidi,
      origin,
      format: {
        type: `image/${options.format}`,
        ...(Option.isSome(options.quality) ? { quality: options.quality.value / 100 } : {})
      },
      ...(box === undefined ? {} : { clip: { type: "box", ...box } }),
      ...(imageSize === undefined ? {} : { imageSize })
    })))
    return yield* Kit.decodeBase64(data, "browsingContext.captureScreenshot")
  }
)

/** Why Firefox refuses a CSS-pixel capture at a device pixel ratio below 1. */
export const cssBelowOne = "Firefox only scales a capture down, so not up to CSS pixels below a device pixel ratio of 1"

/**
 * `[scrollX, scrollY, innerWidth, innerHeight, devicePixelRatio, scrollWidth, scrollHeight]`, the last two the root
 * element's scroll size, `null` without a root.
 */
type View = readonly [number, number, number, number, number, number | null, number | null]

/**
 * The largest image size that has Firefox paint a capture at one image pixel per CSS pixel; `undefined` where the
 * device pixels are CSS pixels already, and `null` for a document capture of a page without a root.
 *
 * Firefox paints the area it computes (the viewport, at its rounded inner size, or the root element's scroll size,
 * cut to the clip) at `min(devicePixelRatio, maxWidth / width, maxHeight / height)`, one scale for both sides, then
 * rounds each side. The image is to be each side rounded, as Chromium's is, so the scale is the one nearest 1 that
 * rounds both sides to it, and the largest size is chosen among the whole sizes near it that give such a scale.
 */
const cssSize = (
  view: View,
  origin: "document" | "viewport",
  box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | undefined
): BrowsingContext.ImageSize | undefined | null => {
  const [, , innerWidth, innerHeight, ratio, scrollWidth, scrollHeight] = view
  if (ratio === 1) return undefined
  if (origin === "document" && (scrollWidth === null || scrollHeight === null)) return null
  const width = origin === "viewport" ? Math.round(innerWidth) : scrollWidth!
  const height = origin === "viewport" ? Math.round(innerHeight) : scrollHeight!
  const w = box === undefined ? width : Math.min(width, box.x + box.width) - Math.max(0, box.x)
  const h = box === undefined ? height : Math.min(height, box.y + box.height) - Math.max(0, box.y)
  // An empty area is Firefox's to refuse
  if (!(w > 0 && h > 0)) return { maxWidth: 1, maxHeight: 1 }
  const target = { width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)) }
  const painted = (size: BrowsingContext.ImageSize) => {
    let scale = ratio
    if (size.maxWidth !== undefined) scale = Math.min(scale, size.maxWidth / w)
    if (size.maxHeight !== undefined) scale = Math.min(scale, size.maxHeight / h)
    return { scale, width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) }
  }
  const low = Math.max((target.width - 0.5) / w, (target.height - 0.5) / h)
  const high = Math.min((target.width + 0.5) / w, (target.height + 0.5) / h)
  const near = Math.min(Math.max(1, low), high)
  const around = (side: number) => [Math.floor(near * side), Math.ceil(near * side)].filter((n) => n >= 1)
  let best: { size: BrowsingContext.ImageSize; distance: number } | undefined
  for (const maxWidth of around(w)) {
    for (const maxHeight of around(h)) {
      const size = { maxWidth, maxHeight }
      const result = painted(size)
      if (result.scale < ratio && result.width === target.width && result.height === target.height) {
        const distance = Math.abs(result.scale - 1)
        if (best === undefined || distance < best.distance) best = { size, distance }
      }
    }
  }
  return best?.size ?? { maxWidth: target.width, maxHeight: target.height }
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
  if (options.waitForFonts) {
    // A page script that throws from `document.fonts` comes back as an exception result, and the page prints
    // without the wait, as `waitForFonts` documents
    yield* Kit.protocol(state.send(Script.evaluate({
      expression: Kit.fontsSettled,
      target: { context: navigable.bidi, sandbox: "__strider_utility__" },
      awaitPromise: true
    })))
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
  })))
  return yield* Kit.decodeBase64(data, "browsingContext.print")
})

/** WebDriver BiDi prints a document whole, so its stream is that one chunk. */
export const pdfStream = (state: State, id: L1Target.NavigableId, options: Adapter.PdfOptions) =>
  Effect.map(pdf(state, id, options), (bytes) => Stream.succeed(bytes))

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
  if (state.options.ownership !== "launched") {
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
  yield* Effect.addFinalizer(() =>
    Kit.protocol(state.send(BrowsingContext.stopScreencast({ screencast: started.screencast }))).pipe(
      Effect.map((stopped) => stopped.path),
      Effect.exit,
      Effect.flatMap((exit) => Deferred.done(written, exit))
    )
  )
  return Deferred.await(written)
})
