/**
 * A clip that starts left of the area the page can scroll over. Chromium reads a negative `x` in a capture's clip as
 * no position at all (`DevToolsEmulator::EnableDeviceEmulation`), and then gives whatever the page is scrolled to, so
 * the image is made from two captures: one of the clip's size far above the page, which is the background alone, and
 * one of the part on the page, drawn onto it.
 */
import * as Effect from "effect/Effect"
import type * as DOM from "../../cdp/DOM.ts"
import * as Reason from "../../Reason.ts"
import type * as L1Target from "../../Target.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as Evaluation from "./evaluation.ts"
import type { State } from "./state.ts"

/** The most a canvas takes along a side, and in all. */
const maxSide = 65535
const maxPixels = 16384 * 16384

/** Far enough above a page that nothing it paints, fixed elements included, is there. */
const farAbove = -1_000_000

/** Under the 100 MB Chromium takes in one message over its debugging socket. */
export const pieceLength = 32 * 1024 * 1024

export interface Split {
  /** The clip to take the background from. */
  readonly background: DOM.Rect
  /** The part on the page, and the image column it starts at. `undefined` where nothing of the clip is on it. */
  readonly part: { readonly clip: DOM.Rect; readonly column: number } | undefined
}

const refused = (expected: string, hint: string) =>
  new Adapter.AdapterError({ reason: new Reason.InvalidInput({ input: "area", expected, hint }) })

/**
 * How to capture `clip`, measured from the edges of the area the page scrolls over, at `pixels` image pixels per CSS
 * pixel, on a page whose origin is `fromEdge` CSS pixels from its left edge. `undefined` where every image column is
 * on the page, so one capture does.
 */
export const split = (
  clip: DOM.Rect,
  pixels: number,
  fromEdge: number
): Effect.Effect<Split | undefined, Adapter.AdapterError> => {
  // Millions of pixels from the edge, the measured distance can be a device pixel off. The allowance for that only
  // says whether anything is left of the page: where something is, every whole column of it is.
  const error = Math.min(1, fromEdge * pixels * 2 ** -22)
  const left = -clip.x * pixels - 0.01
  if (!(Math.ceil(left - error) > 0)) return Effect.undefined
  const column = Math.ceil(left)
  const background = { ...clip, x: 0, y: farAbove - clip.height }
  const from = Math.max(0, clip.x + column / pixels)
  const rest = clip.x + clip.width - from
  if (!(rest > 0)) return Effect.succeed({ background, part: undefined })
  // Chromium cuts a clip's sides to whole CSS pixels before scaling them, and rounds the scaled side
  const width = Math.round(Math.floor(clip.width) * pixels)
  const height = Math.round(Math.floor(clip.height) * pixels)
  if (width > maxSide || height > maxSide || width * height > maxPixels) {
    return Effect.fail(refused(
      `an image of at most ${maxSide} pixels a side and ${maxPixels} in all`,
      `a clip that starts left of the page is drawn on a canvas, and this one is ${width} by ${height} pixels`
    ))
  }
  return Effect.succeed({
    background,
    part: { clip: { ...clip, x: from, width: Math.max(Math.ceil(rest), Math.ceil(1 / pixels)) }, column }
  })
}

/**
 * Clears the background from `column` on, draws the part there, and encodes the image, as base64. `null` where one of
 * the two captures doesn't decode.
 */
const drawPart = `async (background, part, column, type, quality) => {
  const open = async (data) => {
    const bytes = Uint8Array.from(atob(data), (character) => character.charCodeAt(0))
    return createImageBitmap(new Blob([bytes], { type: "image/png" }), { colorSpaceConversion: "none" })
  }
  const whole = await open(background).catch(() => null)
  if (whole === null) return null
  const canvas = new OffscreenCanvas(whole.width, whole.height)
  const context = canvas.getContext("2d", { willReadFrequently: true })
  context.drawImage(whole, 0, 0)
  context.clearRect(column, 0, whole.width, whole.height)
  const drawn = await open(typeof part === "string" ? part : part.join("")).catch(() => null)
  if (drawn === null) return null
  context.drawImage(drawn, column, 0)
  const blob = await canvas.convertToBlob({ type, quality })
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ""
  for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768))
  return btoa(binary)
}`

const text = (value: string): Adapter.LocalValue => ({ _tag: "Value", value: { type: "string", value } })
const number = (value: number): Adapter.LocalValue => ({ _tag: "Value", value: { type: "number", value } })

/**
 * The bytes of a split clip's image, drawn in `realm` from the two captures, both base64 PNGs. A PNG too large for one
 * message is sent in pieces first.
 */
export const compose = Effect.fnUntraced(function*(
  state: State,
  realm: L1Target.RealmId,
  images: { readonly background: string; readonly part: string; readonly column: number },
  format: string,
  quality: number
) {
  const call = (functionDeclaration: string, args: ReadonlyArray<Adapter.LocalValue>, result: "value" | "handle") =>
    Evaluation.evaluateNow(state, realm, {
      functionDeclaration,
      arguments: args,
      awaitPromise: true,
      result,
      userActivation: false
    }).pipe(
      Effect.flatMap((reply) =>
        reply._tag === "Exception"
          ? Effect.fail(refused("an area a canvas can draw", `the canvas couldn't make the image: ${reply.text}`))
          : Effect.succeed(reply.value)
      )
    )
  const draw = (part: Adapter.LocalValue) =>
    call(
      drawPart,
      [text(images.background), part, number(images.column), text(`image/${format}`), number(quality)],
      "value"
    ).pipe(
      Effect.flatMap((value) =>
        value.type === "string"
          ? Kit.decodeBase64(value.value, "Runtime.callFunctionOn")
          : Effect.fail(
            value.type === "null"
              ? Kit.undecodable("Page.captureScreenshot", "its PNG didn't decode in the page")
              : Kit.undecodable("Runtime.callFunctionOn", "the composed image")
          )
      )
    )
  if (images.part.length <= pieceLength) return yield* draw(text(images.part))
  return yield* Effect.acquireUseRelease(
    call("() => []", [], "handle").pipe(
      Effect.flatMap((list) =>
        !("handle" in list) || list.handle === undefined
          ? Effect.fail(Kit.undecodable("Runtime.callFunctionOn", "a handle"))
          : Effect.succeed(list.handle)
      )
    ),
    (handle) =>
      Effect.gen(function*() {
        const list: Adapter.LocalValue = { _tag: "Handle", handle }
        for (let at = 0; at < images.part.length; at += pieceLength) {
          yield* call(
            "(list, piece) => { list.push(piece) }",
            [list, text(images.part.slice(at, at + pieceLength))],
            "value"
          )
        }
        return yield* draw(list)
      }),
    (handle) => Evaluation.releaseHandles(state, [handle])
  )
})
