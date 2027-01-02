/**
 * Pages, at three access levels: `ObservedPage` ⊂ `ReadonlyPage` ⊂ `Page`, like `ReadonlyArray` ⊂ `Array`.
 *
 * - An `ObservedPage` reports its state and events, and nothing more.
 * - A `ReadonlyPage` adds reads, run in an isolated world where the page's own globals are invisible; it never
 *   scrolls, focuses, or sends input.
 * - A `Page` adds input, navigation, evaluation among the page's own scripts, and declarations.
 *
 * Access is granted for a `Scope`: `inspect` and `control` are the only ways up, and no type guard narrows a page's
 * access. A subtype never changes what an inherited member does: `evaluate` runs in the isolated world whatever
 * the page's access, and only `evaluateInMainWorld` on a `Page`, and `Expect.toHaveJSProperty` on a `Locator`, run
 * among the page's own scripts. WebKit has no isolated worlds: there, reads run in the page's own world, and
 * `evaluate` fails with `Unsupported`.
 *
 * @stability unstable
 * @since 0.1.0
 */
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import type * as Equal from "effect/Equal"
import type * as Inspectable from "effect/Inspectable"
import type * as Option from "effect/Option"
import type * as Pipeable from "effect/Pipeable"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Stream from "effect/Stream"
import type * as AriaRole from "./AriaRole.ts"
import type * as Binding from "./Binding.ts"
import type * as BrowserWorker from "./BrowserWorker.ts"
import type * as Capability from "./Capability.ts"
import type * as Deadline from "./Deadline.ts"
import type * as Declaration from "./Declaration.ts"
import * as Diagnostics from "./Diagnostics.ts"
import * as Dialog from "./Dialog.ts"
import type * as Emulation from "./Emulation.ts"
import type * as Frame from "./Frame.ts"
import type * as InitScript from "./InitScript.ts"
import * as NavigationOptions from "./internal/navigationOptions.ts"
import * as ReasonCause from "./internal/reasonCause.ts"
import type * as RoutePhaseDiagnostic from "./internal/routePhaseDiagnostic.ts"
import type * as JSHandle from "./JSHandle.ts"
import type * as Keyboard from "./Keyboard.ts"
import * as Locator from "./Locator.ts"
import type * as Mouse from "./Mouse.ts"
import type * as OriginStorage from "./OriginStorage.ts"
import type * as PageClock from "./PageClock.ts"
import * as PageNavigation from "./PageNavigation.ts"
import type * as Pixels from "./Pixels.ts"
import * as Reason from "./Reason.ts"
import type * as Route from "./Route.ts"
import type * as ScriptTag from "./ScriptTag.ts"
import type * as Snapshot from "./Snapshot.ts"
import type * as StyleTag from "./StyleTag.ts"
import * as Target from "./Target.ts"
import * as Url from "./Url.ts"
import type * as UserContext from "./UserContext.ts"
import type * as Watchable from "./Watchable.ts"
import type * as WebSocketObservation from "./WebSocketObservation.ts"
import type * as WebSocketRoute from "./WebSocketRoute.ts"

const TypeId = "~@usestrider/browser/Page"

/**
 * Schema for configured viewport dimensions in CSS pixels.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const ViewportSize = Schema.Struct({ width: Schema.Number, height: Schema.Number })

/**
 * Configured viewport dimensions in CSS pixels.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type ViewportSize = typeof ViewportSize.Type

/**
 * Schema for the state of a page's current document.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const DocumentStatus = Schema.Struct({
  id: Target.DocumentId,
  readiness: Schema.Literals(["loading", "interactive", "complete"]),
  lifecycle: Schema.Literals(["active", "suspended"])
})

/**
 * The state of a page's current document.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type DocumentStatus = typeof DocumentStatus.Type

/**
 * Schema for a user prompt that is open on the page.
 *
 * **Details**
 *
 * `blocking` is `"confirmed"` when the browser reported the prompt, and `"suspected"` when the page stopped
 * responding in a way that only a prompt explains.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Prompt = Schema.Struct({
  id: Dialog.PromptId,
  kind: Schema.Literals(["alert", "confirm", "prompt", "beforeunload", "unknown"]),
  blocking: Schema.Literals(["confirmed", "suspected"])
})

/**
 * A user prompt that is open on the page.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Prompt = typeof Prompt.Type

/**
 * Schema for a page's state: open, with its URL, document, and any open prompt, or closed, with why.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Status = Schema.Union([
  Schema.TaggedStruct("Open", { url: Url.Url, document: DocumentStatus, prompt: Schema.Option(Prompt) }),
  Schema.TaggedStruct("Closed", { reason: Target.CloseReason })
])

/**
 * A page's state: open, with its URL, document, and any open prompt, or closed, with why.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Status = typeof Status.Type

/**
 * A snapshot of a page's frame tree.
 *
 * **Example** (Reading frame names)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect, Option } from "effect"
 *
 * const frameNames = (tree: Page.FrameTree): ReadonlyArray<string> =>
 *   tree.children.flatMap((frame) => [
 *     ...Option.toArray(frame.name),
 *     ...frameNames(frame)
 *   ])
 *
 * const listFrameNames = Effect.fn("listFrameNames")(function*(page: Page.ObservedPage) {
 *   const tree = yield* page.frames
 *   return frameNames(tree)
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface FrameTree {
  readonly id: Target.NavigableId
  readonly url: Url.Url
  /**
   * The frame's name, as the browser reports it each time the frame navigates: its `<iframe>` element's `name`
   * attribute, or its `id` where it has no `name`. Chromium reports the frame's `window.name` instead once the frame
   * has set it and navigated, and gives a cross-site frame no `id` fallback; stock WebKit keeps the element's name.
   * `None` for a frame the browser reports no name for, for the page itself on every browser, and for every frame on
   * Firefox, which reports no frame's name.
   */
  readonly name: Option.Option<string>
  readonly children: ReadonlyArray<FrameTree>
}

/**
 * The encoded form of a `FrameTree`.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface FrameTreeEncoded {
  readonly id: string
  readonly url: string
  readonly name: Option.Option<string>
  readonly children: ReadonlyArray<FrameTreeEncoded>
}

/**
 * Schema for a snapshot of a page's frame tree.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const FrameTree: Schema.Codec<FrameTree, FrameTreeEncoded> = Schema.Struct({
  id: Target.NavigableId,
  url: Url.Url,
  name: Schema.Option(Schema.String),
  children: Schema.Array(Schema.suspend((): Schema.Codec<FrameTree, FrameTreeEncoded> => FrameTree))
})

/**
 * What an element capture waits for before it measures the element: that it is visible, and that its box has held
 * still.
 *
 * **Details**
 *
 * Visible means its own box has a positive width and height and it isn't `visibility: hidden`; an element with no
 * width or height isn't visible, so a capture of it waits for it, and so does a `display: contents` element, which has
 * no box of its own even when its content shows, until the capture times out. Stable means its box, and that of each
 * iframe around it, stayed the same across `frames` animation frames. The capture checks at each animation frame
 * until both pass, within its deadline, and captures the box the passing check measured. It never scrolls. A frame
 * that renders nothing, as an iframe out of view does on Chromium and Firefox, still runs its timers: once 100 ms
 * pass without a frame, the capture compares the box every 100 ms on a timer instead, and a box that keeps changing
 * times out. A locator that matches nothing waits too, since nothing is visible yet; one that matches several fails
 * at once with `StrictViolation`. Turning both off measures the element once, now, so a capture of an element
 * mid-transition is possible, and a locator that matches nothing then fails at once with `NoMatch`. Even then, an
 * iframe that moves while the element is measured is read again, within the deadline.
 *
 * In a frame Firefox can't map, as `Locator`'s `boundingBox` describes, a capture that checks waits until its
 * deadline, and one with both checks off fails at once with `InvalidInput` naming `area`.
 *
 * **Example** (Capturing a banner as it slides in, without waiting for it to stop)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const captureMidSlide = Effect.fn("captureMidSlide")(
 *   function*(page: Page.ReadonlyPage) {
 *     const checks: Page.ScreenshotChecks = { visible: false, stable: false }
 *     return yield* page.screenshot({
 *       area: { element: page.locator("#banner") },
 *       checks
 *     })
 *   }
 * )
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface ScreenshotChecks {
  /**
   * Wait for the element to be visible.
   *
   * @default true
   */
  readonly visible?: boolean | undefined
  /**
   * Wait for the element's box, and that of each iframe around it, to hold still across animation frames: `true` for
   * 2 frames, or `{ frames }`, a positive integer.
   *
   * @default true
   */
  readonly stable?: boolean | { readonly frames: number } | undefined
}

/**
 * Settings for `screenshot`.
 *
 * **Details**
 *
 * `quality` exists only for JPEG and WebP, as an integer from 0 through 100: `{ format: "webp", quality: 80 }`. Any
 * other quality, or a format other than `"png"`, `"jpeg"`, or `"webp"`, fails the capture with `InvalidInput`.
 * Stock WebKit captures PNG, and writes JPEG and WebP by re-encoding that PNG in the page with its own encoder.
 * Settings that change the page during the capture need control access: `ControlScreenshotOptions`.
 *
 * Every capture hides the blinking caret of a focused field, so two captures of the same page give the same
 * image. For its length, it adopts a stylesheet that makes the caret transparent into each frame's document and
 * open shadow root, and removes it after. Only a page you control can keep the caret, with
 * `ControlScreenshotOptions`' `caret: "initial"`.
 *
 * A clip or an element is captured beyond the viewport unless `beyondViewport` is `false`, which cuts it to the
 * part the viewport shows. The clip's coordinates stay relative to the page. A clip's `scale` multiplies the
 * image's pixels after `scale: "css"` or `"device"` sets them.
 *
 * Chromium checks whether each clip side's size rounds to zero image pixels at the requested scale. For a clip
 * that overlaps the capture area, it expands each such side and moves it inward when needed to keep a pixel at
 * the edge. Each side that already yields a pixel keeps its position and size. A clip that fits the viewport can
 * include visible scrollbars. For clips that extend beyond the viewport, the scrollable document sets the bounds
 * for expansion. A clip whose sides both yield pixels can be captured entirely outside the page.
 * Firefox expands a side of that intersection shorter than one image pixel and moves it inward, and starts a capture
 * at a whole CSS pixel, so at a ratio above 1 such a side at the document's edge can miss the last device pixels.
 *
 * A clip or an element that reaches past the document gives an image of the size asked for. Chromium paints the
 * page's background there, and Firefox and WebKit leave it transparent, which is black in a JPEG. Firefox also
 * leaves what lies left of or above the document's origin transparent, such as an element pushed off the left edge,
 * where WebKit draws it. Chromium shows the page's background left of the page.
 *
 * **Gotchas**
 *
 * Firefox and WebKit capture a clip at its size only, so a clip `scale` other than 1 fails there with
 * `Unsupported` (`screenshot.clipScale`).
 *
 * **Example** (Capturing the visible part of a banner at twice its size)
 *
 * ```ts import.meta.vitest
 * import { Page, Pixels } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const captureBanner = Effect.fn("captureBanner")(function*(page: Page.ReadonlyPage) {
 *   const [x, y] = [Pixels.Css.make(0), Pixels.Css.make(0)]
 *   const [width, height] = [Pixels.Css.make(800), Pixels.Css.make(120)]
 *   return yield* page.screenshot({
 *     area: { clip: { x, y, width, height, scale: 2 } },
 *     beyondViewport: false
 *   })
 * })
 * ```
 *
 * **Example** (Capturing the full page as WebP)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const captureWebp = Effect.fn("captureWebp")(function*(page: Page.ReadonlyPage) {
 *   const options: Page.ScreenshotOptions = {
 *     area: "fullPage",
 *     format: "webp",
 *     quality: 80
 *   }
 *   return yield* page.screenshot(options)
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type ScreenshotOptions = ScreenshotFormat & {
  /**
   * What to capture: `"viewport"`, `"fullPage"`, `{ clip }`, a rectangle of the page in CSS pixels, or
   * `{ element }`, the one element a locator matches: the smallest rectangle of whole CSS pixels that holds its box
   * to within a thousandth of a pixel, at least one pixel on each side, so an element with fractional edges keeps its
   * last row and column. A clip or an element is captured beyond the viewport if needed, unless `beyondViewport` is
   * `false`, never by scrolling. The element is measured once it is visible and its box, and that of each iframe
   * around it, stable, as `checks` says. A clip without a positive width and height fails the capture with
   * `InvalidInput`, and so does an element's box with `checks` that don't wait for it to be visible. Firefox can't
   * capture an image wider or taller than 65535 pixels: a larger area fails the capture with `InvalidInput` naming
   * `area`, with Firefox's message, or Strider's own where it would have completed the image. Firefox completes an
   * image past the document's edge on a canvas, so there it also fails with `InvalidInput` naming `area` while the
   * `privacy.resistFingerprinting` preference, or canvas randomization under `privacy.fingerprintingProtection`,
   * alters what a canvas reads, or when the canvas can't make the image. Chromium fails a clip that needs expansion
   * with `InvalidInput` naming `area` if the clip is wholly outside the capture area or the area is too small to fit a
   * pixel on a side that needs expansion. Where a clip starts left of the page and reaches onto it, Chromium's image
   * is joined on a canvas, and fails with `InvalidInput` naming `area` if it would be more than 65535 pixels a side
   * or 16384 × 16384 in all. Firefox gives a clip wholly outside the document as a transparent image, and fails one
   * with `InvalidInput` naming `area` if a side would round to no image pixel.
   *
   * @default "viewport"
   */
  readonly area?:
    | "viewport"
    | "fullPage"
    | {
      readonly clip: {
        readonly x: Pixels.Css
        readonly y: Pixels.Css
        readonly width: Pixels.Css
        readonly height: Pixels.Css
        /**
         * A multiplier of the image's pixels: a positive, finite number. Anything else fails the capture with
         * `InvalidInput`, and a scale other than 1 is `Unsupported` on Firefox and WebKit
         * (`screenshot.clipScale`).
         *
         * @default 1
         */
        readonly scale?: number | undefined
      }
      readonly element?: never
    }
    | { readonly element: Locator.ReadonlyLocator; readonly clip?: never }
    | undefined
  /**
   * One image pixel per CSS pixel, or per device pixel.
   * The scale changes the image resolution. A viewport capture covers the same area at either scale,
   * including any visible scrollbars.
   *
   * @default "device"
   */
  readonly scale?: "css" | "device" | undefined
  /**
   * Make the default white background transparent. Applies only to PNG and WebP, and changes nothing on JPEG,
   * which has no alpha channel; for PNG and WebP it is `Unsupported` on Firefox and stock WebKit
   * (`screenshot.omitBackground`).
   *
   * @default false
   */
  readonly omitBackground?: boolean | undefined
  /**
   * Whether a clip or an element is captured beyond the viewport. `false` cuts it to the visible content,
   * excluding scrollbars.
   * An area wholly out of view then fails the capture with `InvalidInput`, and so does `"fullPage"`. It changes
   * nothing on `"viewport"`.
   *
   * @default true
   */
  readonly beyondViewport?: boolean | undefined
  /**
   * What an element capture waits for before it measures the element, within the capture's deadline: that it is
   * visible and that its box, and that of each iframe around it, is stable. Only an `{ element }` area has them: on
   * any other area they fail the capture with `InvalidInput` naming `checks`.
   *
   * @default { visible: true, stable: true }
   */
  readonly checks?: ScreenshotChecks | undefined
}

/**
 * Settings for `screenshot` on a page you control: `ScreenshotOptions`, and the settings that change the page while
 * it is captured: stopping its animations, hiding elements behind a box, whether the text caret shows, and CSS
 * applied for the capture.
 *
 * **Details**
 *
 * `animations: "disabled"` gives a capture that doesn't depend on when it was taken.
 *
 * Each locator in `mask` hides every element it matches, in its own frame, behind a box of `maskColor` over the
 * element's border box (or for an element with `display: contents`, over the bounds of what it renders), in every area
 * a capture takes: the viewport, the full page, or an element, except in a
 * frame from another site on Chromium (see Gotchas). A locator that
 * matches nothing hides nothing and isn't an error. A `maskColor` that isn't a CSS color fails the capture with
 * `InvalidInput` before any box is drawn.
 *
 * A capture hides the blinking caret of a focused field unless `caret` is `"initial"`, so two captures of the
 * same page give the same image, apart from frames from another site on Chromium (see Gotchas). A focused element whose own `!important` caret color the stylesheet can't
 * override, or one focused during the capture, gets a transparent caret in its inline style, and its style is put
 * back once no capture of the page is hiding the caret.
 * `style` is a stylesheet applied to every frame's document and each open shadow root for the capture, before
 * the element's box and the masks are measured: use it to hide what changes from run to run, such as a clock.
 * CSS it can't parse is dropped, as the browser drops it, and `@import` rules are ignored.
 *
 * **Gotchas**
 *
 * On Chromium, a frame from another site draws in a process of its own, and a capture shows that frame as it last
 * drew it, which may not have the masks, `style`, or hidden caret yet. A mask in such a frame doesn't guarantee
 * that what it covers is hidden, and the frame's caret or changing content may make two captures differ. The
 * capability table says so as `screenshot.crossSiteFrames`.
 *
 * The boxes and the stylesheet are put into the page for the capture, so a headed browser shows them for that
 * long, and the page's scripts can see the change: the stylesheet is in `adoptedStyleSheets`. They are removed
 * once it ends, however it ends, from each frame that answers within 5 seconds: a frame that doesn't keeps them,
 * and the capture still returns its image or its error. The boxes don't cover what the browser draws above the
 * page, such as an open `<dialog>` or popover; the stylesheet applies there as anywhere. The stylesheet reaches
 * the documents and open shadow roots there are when the capture starts: a shadow root attached during it
 * doesn't take `style`, though its elements still inherit the hidden caret unless the root sets its own
 * `caret-color`. A `ReadonlyPage`'s capture hides the caret the same way, since it is the same capture, but only
 * a page you control can show it with `caret: "initial"`.
 *
 * **Example** (Hiding every avatar in black)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const captureFeed = Effect.fn("captureFeed")(function*(page: Page.Page) {
 *   const options: Page.ControlScreenshotOptions = {
 *     area: "fullPage",
 *     mask: [page.getByRole("img", { name: "Avatar" })],
 *     maskColor: "black"
 *   }
 *   return yield* page.screenshot(options)
 * })
 * ```
 *
 * **Example** (Hiding a clock and keeping the caret)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const captureEditor = Effect.fn("captureEditor")(function*(page: Page.Page) {
 *   yield* page.getByRole("textbox", { name: "Message" }).focus()
 *   return yield* page.screenshot({
 *     style: "#clock { visibility: hidden }",
 *     caret: "initial"
 *   })
 * })
 * ```
 *
 * **Example** (Capturing the viewport with its animations stopped)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const captureStill = Effect.fn("captureStill")(function*(page: Page.Page) {
 *   const options: Page.ControlScreenshotOptions = { animations: "disabled" }
 *   return yield* page.screenshot(options)
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type ControlScreenshotOptions = ScreenshotOptions & {
  /**
   * What happens to the page's CSS animations, CSS transitions and Web Animations during the capture, in every
   * frame and open shadow root. `"allow"` leaves them running. `"disabled"` finishes the ones that end, firing
   * their `transitionend` and `animationend` events and waiting one animation frame for the handlers, and cancels
   * the infinite ones, which are captured as they are before they start and play again from the start after the
   * capture. Animations that start during the capture, or that a handler plays again, are stopped the same way,
   * an animation frame at a time until a frame finds nothing playing and no new shadow root, within the capture's
   * deadline. One at a playback rate of 0 is left as it is.
   *
   * **Gotchas**
   *
   * The capture waits, within its deadline, until the browser has reported a document for each of the page's
   * frames that has animations to stop, or whose document is from another origin, so it stops the animations of a
   * frame an end event's handler adds. A frame still loading has none, and doesn't hold the capture.
   *
   * Playing the animations again after the capture is best effort: it can add up to 5 seconds to the screenshot, as
   * every frame's resumption runs at once, and a frame that doesn't answer is left with its animations stopped.
   *
   * **Example** (Capturing a card with its animations stopped)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const card = Effect.fn("card")(function*(page: Page.Page) {
   *   return yield* page.screenshot({
   *     area: { element: page.locator(".card") },
   *     animations: "disabled"
   *   })
   * })
   * ```
   *
   * @default "allow"
   */
  readonly animations?: "allow" | "disabled" | undefined
  /**
   * Elements to hide behind a box in the image.
   *
   * @default []
   */
  readonly mask?: ReadonlyArray<Locator.ReadonlyLocator> | undefined
  /**
   * The masks' color: any CSS color. Anything else fails the capture with `InvalidInput`.
   *
   * @default "#FF00FF"
   */
  readonly maskColor?: string | undefined
  /**
   * Whether a focused field's text caret shows: `"hide"` makes it transparent for the capture, and `"initial"`
   * leaves it as the page draws it. Anything else fails the capture with `InvalidInput`.
   *
   * @default "hide"
   */
  readonly caret?: "hide" | "initial" | undefined
  /**
   * CSS applied to every frame and open shadow root of the page for the length of the capture: those there are
   * when it starts, not a shadow root attached during it.
   *
   * @default undefined
   */
  readonly style?: string | undefined
}

/**
 * A screenshot's image format: PNG, or JPEG or WebP with a quality, an integer from 0 through 100.
 *
 * **Details**
 *
 * PNG is lossless and takes no quality. JPEG and WebP are lossy and need one: a higher quality keeps more detail in a
 * larger image. Stock WebKit captures PNG, and writes JPEG and WebP by re-encoding that PNG in the page with its own
 * encoder, which takes longer for a large capture.
 *
 * **Example** (Capturing the viewport as WebP)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const captureWebp = Effect.fn("captureWebp")(function*(page: Page.ReadonlyPage) {
 *   const format: Page.ScreenshotFormat = { format: "webp", quality: 75 }
 *   return yield* page.screenshot(format)
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type ScreenshotFormat =
  | {
    /**
     * The image format.
     *
     * @default "png"
     */
    readonly format?: "png" | undefined
    readonly quality?: undefined
  }
  | {
    /**
     * JPEG, lossy, with a quality.
     */
    readonly format: "jpeg"
    /**
     * The JPEG quality, an integer from 0 through 100.
     */
    readonly quality: number
  }
  | {
    /**
     * WebP, lossy, with a quality.
     */
    readonly format: "webp"
    /**
     * The WebP quality, an integer from 0 through 100.
     */
    readonly quality: number
  }

/**
 * A length for PDF paper sizes and margins.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Length {
  readonly value: number
  readonly unit: "in" | "cm" | "mm" | "px"
}

/**
 * Settings for `pdf`.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface PdfOptions {
  /**
   * The paper size, by name or by its dimensions.
   *
   * @default "letter"
   */
  readonly paper?:
    | "letter"
    | "legal"
    | "tabloid"
    | "a3"
    | "a4"
    | "a5"
    | { readonly width: Length; readonly height: Length }
    | undefined
  /**
   * Print in landscape orientation.
   *
   * @default false
   */
  readonly landscape?: boolean | undefined
  /**
   * Margins around each page.
   *
   * @default none
   */
  readonly margins?: {
    readonly top?: Length | undefined
    readonly right?: Length | undefined
    readonly bottom?: Length | undefined
    readonly left?: Length | undefined
  } | undefined
  /**
   * A zoom factor for the printed page.
   *
   * @default 1
   */
  readonly scale?: number | undefined
  /**
   * Print background graphics.
   *
   * @default false
   */
  readonly background?: boolean | undefined
  /**
   * Pages to print, such as `"1-3, 5"`.
   *
   * @default every page
   */
  readonly pageRanges?: string | undefined
  /**
   * Use the page's CSS `@page` size over `paper`. `Unsupported` over WebDriver BiDi (`pdf.preferCssPageSize`).
   *
   * @default false
   */
  readonly preferCssPageSize?: boolean | undefined
  /**
   * An HTML template for the header. `Unsupported` over WebDriver BiDi (`pdf.headerFooter`).
   *
   * @default none
   */
  readonly header?: string | undefined
  /**
   * An HTML template for the footer. `Unsupported` over WebDriver BiDi (`pdf.headerFooter`).
   *
   * @default none
   */
  readonly footer?: string | undefined
  /**
   * Print a tagged PDF, whose structure (headings, paragraphs, lists, tables, and images' text alternatives) screen
   * readers and other assistive technology can read. `Unsupported` over WebDriver BiDi (`pdf.tagged`).
   *
   * @default false
   */
  readonly tagged?: boolean | undefined
  /**
   * Print an outline of the document's headings, which a PDF reader shows as bookmarks. The outline is built from
   * the PDF's tags, so it needs `tagged: true`; without it, `outline: true` fails with `InvalidInput`. `Unsupported`
   * over WebDriver BiDi (`pdf.outline`).
   *
   * @default false
   */
  readonly outline?: boolean | undefined
  /**
   * Wait, under the deadline in force, until the page's fonts have finished loading (`document.fonts.ready`) before
   * printing. Loading has finished once each font has loaded or failed, so text whose font failed still prints in a
   * fallback font. A page without `document.fonts`, or whose `document.fonts` throws, prints without the wait. `false`
   * skips this wait; the browser's print may still wait on its own, and Firefox's waits for a font still loading.
   *
   * @default true
   */
  readonly waitForFonts?: boolean | undefined
}

/**
 * Settings for `goto`.
 *
 * **Details**
 *
 * Invalid `waitUntil`, `referer`, `referrerPolicy`, or `accept` values fail with `InvalidInput` before the browser is contacted.
 *
 * **Gotchas**
 *
 * While the page's extra headers (`extraHTTPHeaders`, the page's or its context's) set `Referer`, they own it:
 * `goto` with `referer` or `referrerPolicy` fails with `InvalidInput` before anything is sent, and a `goto`
 * without either sends the extra header.
 *
 * **Example** (Arriving from a search page)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const fromSearch = Effect.fn("fromSearch")(function*(page: Page.Page) {
 *   yield* page.goto("https://shop.example.com/item/42", {
 *     referer: "https://search.example.com/?q=lamp",
 *     waitUntil: "load"
 *   })
 *   return yield* page.evaluateInMainWorld(() => document.referrer)
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface GotoOptions {
  /**
   * How far the navigation must get before `goto` returns.
   *
   * @default "commit"
   */
  readonly waitUntil?: PageNavigation.LoadState | undefined
  /**
   * Outcomes `goto` returns instead of failing: `"download"` returns a download as the `BecameDownload`
   * navigation, and `"noContent"` returns a 204 or 205 as `NoContent`, with the response. Without them, `goto`
   * fails with the reason of the same name. Either way the page stays where it was.
   *
   * @default none
   */
  readonly accept?: ReadonlyArray<"download" | "noContent"> | undefined
  /**
   * The absolute URL the navigation's request names as its `Referer`, which the new document reads as
   * `document.referrer`; a value other than an absolute URL string fails with `InvalidInput`. It applies whatever the policy of
   * the page being left, and fails with `InvalidInput` while the page's extra headers set `Referer`.
   * `Unsupported` over WebDriver BiDi and on stock WebKit (`navigation.referrer`).
   *
   * @default none
   */
  readonly referer?: Url.Url | string | undefined
  /**
   * The referrer policy applied to `referer`, in the `Referrer-Policy` header's spellings: `"no-referrer"` sends
   * none, and `"origin"` sends its origin only. Fails with `InvalidInput` while the page's extra headers set
   * `Referer`. `Unsupported` over WebDriver BiDi and on stock WebKit (`navigation.referrerPolicy`).
   *
   * @default none
   */
  readonly referrerPolicy?: ReferrerPolicy | undefined
}

/**
 * Schema for referrer policies, using the spellings of the `Referrer-Policy` header.
 *
 * **When to use**
 *
 * Use with `goto`'s `referer`, to send it as a page under that policy would.
 *
 * **Example** (Sending only the referer's origin)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect, Schema } from "effect"
 *
 * const policy = Schema.decodeUnknownSync(Page.ReferrerPolicy)("origin")
 *
 * const fromArticle = Effect.fn("fromArticle")(function*(page: Page.Page) {
 *   // The request's Referer is https://blog.example.com/
 *   yield* page.goto("https://shop.example.com/", {
 *     referer: "https://blog.example.com/posts/lamps",
 *     referrerPolicy: policy
 *   })
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export const ReferrerPolicy = NavigationOptions.ReferrerPolicy

/**
 * The literals accepted by the {@link ReferrerPolicy} schema.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type ReferrerPolicy = typeof ReferrerPolicy.Type

/**
 * Settings for `reload`.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface ReloadOptions {
  /**
   * How far the navigation must get before the call returns. An invalid load state fails with `InvalidInput`.
   *
   * @default "commit"
   */
  readonly waitUntil?: PageNavigation.LoadState | undefined
  /**
   * Reloads without using the HTTP cache for the document or the resources it and its frames load during the reload.
   *
   * **Details**
   *
   * With `bypassCache: true`, Chromium and Firefox request these resources with `Cache-Control: no-cache`.
   * Stock WebKit skips its memory cache and sends `Cache-Control: no-cache` for the main document and its own
   * subresources. It also refetches child-frame subresources, even when their requests omit that header. The next
   * plain `reload()` still sends it for the document because WebKit copies the previous document request.
   *
   * On stock WebKit, a plain `reload()` refetches the main document without `If-Modified-Since` or `If-None-Match`.
   * WebKit can reuse eligible subresources from its memory cache or revalidate them with those conditional headers.
   * A MiniBrowser launched by `WebKit.layer` has no HTTP disk cache, so neither documents nor `fetch()` responses
   * can come from that cache.
   *
   * On Firefox, the page's cache is bypassed until the reloaded document has loaded, whatever `waitUntil` is, then
   * set back to what the page's routes and overrides say. It is set back sooner when the reload fails, is interrupted
   * before it starts, or is replaced by another navigation, and it ends with the page. A navigation Strider starts on
   * the page, such as `goto` or another `reload`, is sent only once
   * the setting is back; one the page starts itself, such as a link, may still send its first requests past the cache.
   * A restore that fails is logged as a warning, and the page keeps bypassing the cache until its next cache setting is
   * sent.
   *
   * @default false
   */
  readonly bypassCache?: boolean | undefined
}

/**
 * Settings for `back` and `forward`.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface TraverseOptions {
  /**
   * How far the navigation must get before the call returns. An invalid load state fails with `InvalidInput`.
   *
   * @default "commit"
   */
  readonly waitUntil?: PageNavigation.LoadState | undefined
}

/**
 * Settings for `readHtml`.
 *
 * **Example** (Reading the page's HTML with its shadow roots)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const options: Page.ReadHtmlOptions = { includeShadow: true }
 *
 * const readWithShadow = Effect.fn("readWithShadow")(function*(page: Page.ReadonlyPage) {
 *   return yield* page.readHtml(options)
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface ReadHtmlOptions {
  /**
   * Include each open shadow root, inside its host, as declarative shadow DOM: a
   * `<template shadowrootmode="open">` before the host's children. Closed shadow roots are out of the page's
   * scripts' reach, and stay out of the HTML.
   *
   * @default false
   */
  readonly includeShadow?: boolean | undefined
}

/**
 * A page you can observe: its state and events, but no reads of its content.
 *
 * **Details**
 *
 * Pages are equal when they are the same tab, whatever their access: a `ReadonlyPage` and a `Page` for one tab
 * are equal.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface ObservedPage extends Pipeable.Pipeable, Equal.Equal, Inspectable.Inspectable {
  readonly [TypeId]: typeof TypeId
  readonly id: Target.NavigableId
  /**
   * Gives one consistent view of the page's state and ends with `Closed`.
   *
   * **Details**
   *
   * An open page's URL and readiness describe its current committed document. A new popup's initial
   * `about:blank` document can already be `interactive` or `complete` before the requested URL commits.
   * To wait for the destination document to be ready, match its URL and readiness in the same
   * `status.waitFor` predicate.
   *
   * To wait for the destination URL alone, use `popup.url.waitFor`. To capture the navigation at commit,
   * subscribe with `PageNavigation.next` on the context before the action that opens the popup.
   *
   * **Example** (Checking for an open prompt)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect, Option } from "effect"
   *
   * const promptOpen = Effect.fn("promptOpen")(function*(page: Page.ObservedPage) {
   *   const status = yield* page.status
   *   return status._tag === "Open" && Option.isSome(status.prompt)
   * })
   * ```
   *
   * **Example** (Waiting for the popup's receipt document to be parsed)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const waitForReceipt = Effect.fn("waitForReceipt")(function*(popup: Page.ObservedPage) {
   *   return yield* popup.status.waitFor((status) =>
   *     status._tag === "Open" &&
   *     status.url === "https://shop.example.com/receipt" &&
   *     (status.document.readiness === "interactive" ||
   *       status.document.readiness === "complete")
   *   )
   * })
   * ```
   */
  readonly status: Watchable.Watchable<Status>
  /**
   * The page's URL, derived from `status`, so the two never disagree.
   *
   * **Example** (Waiting for the checkout URL)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const toCheckout = Effect.fn("toCheckout")(function*(page: Page.Page) {
   *   yield* page.getByRole("button", { name: "Checkout" }).click()
   *   yield* page.url.waitFor((url) => url.startsWith("https://shop.example.com/checkout"))
   * })
   * ```
   */
  readonly url: Watchable.Watchable<Url.Url>
  /**
   * The frame tree.
   *
   * **Details**
   *
   * On Chromium, a back/forward cache restore lists the restored document's frames by the time the traversal returns.
   * While a dialog is open the traversal doesn't wait for them, and they are listed once the dialog is handled.
   *
   * **Example** (Listing the URLs of the page's iframes)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const frameUrls = Effect.fn("frameUrls")(function*(page: Page.ObservedPage) {
   *   const tree = yield* page.frames
   *   return tree.children.map((frame) => frame.url)
   * })
   * ```
   */
  readonly frames: Watchable.Watchable<FrameTree>
  /**
   * The page's dedicated workers, including those its dedicated workers start.
   *
   * **Details**
   *
   * On Chromium and Firefox, a back/forward cache restore lists the restored document's surviving workers with fresh
   * handles by the time the traversal returns. Handles from before the page left stay closed. On Chromium, while a
   * dialog is open, they are listed once it is handled. On Firefox, those an iframe started can be listed shortly
   * after the traversal returns.
   *
   * On Chromium, a dedicated worker that was still starting as its page was left can be listed shortly after the
   * traversal returns, or can stay stuck: it then answers nothing, and isn't listed. A warning names a worker that
   * hasn't started 5 seconds after the restore; it can miss one, or name one that the page before started as it was
   * left. If a worker of this page doesn't answer, and its script isn't still loading, `page.reload` starts it again.
   * To avoid both, wait for the worker's first message before leaving the page.
   *
   * On Chromium, a page that was already open and running when Strider attached to it, as on connecting, lists the
   * workers it had once they have run a task and answered their setup, and this waits until then. Workers of documents
   * in the back/forward cache aren't listed. A page, or a cross-site iframe,
   * that has a dialog open or a script busy answers nothing until that ends, so where such a page has a worker,
   * reading it waits with no deadline. A worker that answers nothing itself, as in a synchronous request, holds it
   * until its setup is given up after `Protocol.CommandTimeout`, and is listed once it answers. A page with no worker
   * reads empty at once. To bound the wait, put `waitFor(() => true)` under a `Deadline.within`, which fails with
   * `Timeout`, or `Effect.timeout` on the read.
   *
   * **Example** (Listing the page's workers)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const workerScripts = Effect.fn("workerScripts")(function*(page: Page.ObservedPage) {
   *   const workers = yield* page.workers
   *   return workers.map((worker) => worker.url)
   * })
   * ```
   */
  readonly workers: Watchable.Watchable<ReadonlyArray<BrowserWorker.ObservedBrowserWorker>>
  /**
   * Waits as long as the page lives, then gives the reason it ended.
   *
   * **Example** (Checking that the page closed itself)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const closesItself = Effect.fn("closesItself")(function*(page: Page.Page) {
   *   yield* page.getByRole("button", { name: "Close window" }).click()
   *   const reason = yield* page.closed
   *   return reason._tag === "PageClosed" && reason.by === "script"
   * })
   * ```
   */
  readonly closed: Effect.Effect<Target.CloseReason>
  /**
   * Gets inspect access for the caller's scope, installing the isolated world. The page stays open when the scope
   * closes.
   *
   * **Gotchas**
   *
   * Chromium can't install the isolated world in a process that a dialog blocks. If the world wasn't installed
   * before the dialog opened, and nothing will decide the dialog, this fails with `PromptBlocking` when the page or
   * an iframe in its process opened it. When an iframe in another process opened it, the world is installed as
   * usual. Strider can't always tell which process an iframe is in: one of the tab's own site, inside a cross-site
   * iframe, can share the tab's, and then this waits for the dialog to close, until its deadline. It waits the same
   * way while a handler is deciding the dialog.
   *
   * **Example** (Reading every tab's title)
   *
   * ```ts import.meta.vitest
   * import { Browser } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const tabTitles = Effect.fn("tabTitles")(function*() {
   *   const tabs = yield* (yield* Browser.Browser).pages
   *   return yield* Effect.forEach(
   *     tabs,
   *     (tab) => Effect.flatMap(tab.inspect, (page) => page.title)
   *   )
   * })
   * ```
   */
  readonly inspect: Effect.Effect<ReadonlyPage, PageError, Scope.Scope>
  /**
   * Gets control for the caller's scope. The page stays open when the scope closes.
   *
   * **Example** (Acting on a tab you observe)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const acceptCookies = Effect.fn("acceptCookies")(function*(tab: Page.ObservedPage) {
   *   const page = yield* tab.control
   *   yield* page.getByRole("button", { name: "Accept cookies" }).click()
   * })
   * ```
   */
  readonly control: Effect.Effect<Page, PageError, Scope.Scope>
}

/**
 * A page you can read: locators, snapshots, captures, and isolated-world evaluation.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface ReadonlyPage extends ObservedPage, Locator.Queries<Locator.ReadonlyLocator> {
  /**
   * Reads the effective viewport dimensions configured through this connection, or `None` when unset.
   *
   * **Details**
   *
   * Page declarations take precedence over context and browser declarations; the most recent declaration
   * at the same scope wins. Removing it restores the next declaration. This reads configuration without
   * querying the browser. Window resizing, document layout, and settings made by another client are not measured.
   * It does not wait for a document to load. A closed page fails with `TargetGone`.
   *
   * **Example** (Read the configured viewport)
   *
   * ```ts import.meta.vitest
   * import { Browser } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const configured = Effect.scoped(Effect.gen(function*() {
   *   const page = yield* Browser.newPage({
   *     emulation: { viewport: { width: 640, height: 480 } }
   *   })
   *   return yield* page.viewportSize
   * }))
   * ```
   *
   * @see {@link Emulation.Viewport}
   */
  readonly viewportSize: Effect.Effect<Option.Option<ViewportSize>, PageError | Target.TargetGone | Deadline.Timeout>

  /**
   * Enters an iframe by its element.
   *
   * **Example** (Reading text inside an iframe)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const cardBrand = Effect.fn("cardBrand")(function*(page: Page.ReadonlyPage) {
   *   const payment = page.frame(page.locator("iframe#payment"))
   *   return yield* payment.getByTestId("card-brand").readText
   * })
   * ```
   */
  frame(iframe: Locator.ReadonlyLocator): Locator.ReadonlyFrameLocator
  /**
   * Searches the page's document and every frame under it, at any depth, for the one frame a chain matches in.
   *
   * **Gotchas**
   *
   * - A chain that matches in more than one frame fails with `Locator.StrictViolation`, `count` included.
   *
   * **Example** (Clicking a button without naming its iframe)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const cardBrand = Effect.fn("cardBrand")(function*(page: Page.ReadonlyPage) {
   *   return yield* page.anyFrame.getByTestId("card-brand").readText
   * })
   * ```
   */
  readonly anyFrame: Locator.ReadonlyAnyFrameLocator
  /**
   * A handle on one of the page's frames, by its id in `page.frames`, the page's own id included. It reaches a
   * frame no locator can, such as one inside a closed shadow root, and fails with `InvalidInput` when the page has
   * no frame with that id now.
   *
   * **Example** (Reading each frame's title)
   *
   * ```ts import.meta.vitest
   * import type { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const titles = Effect.fn("titles")(function*(page: Page.ReadonlyPage) {
   *   const tree = yield* page.frames
   *   return yield* Effect.forEach(
   *     tree.children,
   *     (child) =>
   *       Effect.flatMap(
   *         page.frameById(child.id),
   *         (frame) => frame.evaluate(() => document.title)
   *       )
   *   )
   * })
   * ```
   */
  frameById(id: Target.NavigableId): Effect.Effect<Frame.ReadonlyFrame, PageError | Target.TargetGone>
  /**
   * The document's title, read now.
   *
   * **Example** (Checking the page's title)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const onCart = Effect.fn("onCart")(function*(page: Page.ReadonlyPage) {
   *   const title = yield* page.title
   *   return title.startsWith("Cart")
   * })
   * ```
   */
  readonly title: Effect.Effect<string, PageError | Target.TargetGone | Deadline.Timeout>
  /**
   * The document's serialized HTML: each of its top-level nodes in order, such as the doctype, the `<html>` element,
   * and any comment before or after it.
   *
   * **Details**
   *
   * Shadow roots aren't part of the document's HTML. With `includeShadow`, each open shadow root is serialized
   * inside its host as a `<template shadowrootmode="open">`, which a browser parsing the HTML attaches again.
   *
   * **Example** (Saving the page's HTML)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect, FileSystem } from "effect"
   *
   * const saveHtml = Effect.fn("saveHtml")(function*(page: Page.ReadonlyPage) {
   *   const fs = yield* FileSystem.FileSystem
   *   yield* fs.writeFileString("./cart.html", yield* page.readHtml())
   * })
   * ```
   *
   * **Example** (Saving the page's HTML with its shadow roots)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect, FileSystem } from "effect"
   *
   * const saveHtml = Effect.fn("saveHtml")(function*(page: Page.ReadonlyPage) {
   *   const fs = yield* FileSystem.FileSystem
   *   yield* fs.writeFileString(
   *     "./cart.html",
   *     yield* page.readHtml({ includeShadow: true })
   *   )
   * })
   * ```
   */
  readonly readHtml: (
    options?: ReadHtmlOptions | undefined
  ) => Effect.Effect<string, PageError | Target.TargetGone | Deadline.Timeout>
  /**
   * A snapshot of the page: the accessibility tree, with inferred interactivity unless `sources` is `"aria"`.
   *
   * **Example** (Describing the page's controls)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const describeControls = Effect.fn("describeControls")(
   *   function*(page: Page.ReadonlyPage) {
   *     const snapshot = yield* page.snapshot({ interactiveOnly: true })
   *     return snapshot.text
   *   }
   * )
   * ```
   */
  snapshot(
    options?: Snapshot.Options | undefined
  ): Effect.Effect<Snapshot.Snapshot<Locator.ReadonlyLocator>, PageError | Target.TargetGone | Deadline.Timeout>
  /**
   * A screenshot; the viewport as PNG unless options say otherwise.
   *
   * **Details**
   *
   * An element capture waits, within its deadline, for the element to be visible and its box to hold still, then
   * captures the box it measured; `checks` turns either wait off. It never scrolls the element into view.
   *
   * The capture hides the blinking caret of a focused field: for its length, it adopts a stylesheet into each
   * frame's document and open shadow root that makes the caret transparent, and removes it once the capture ends,
   * from each frame that answers within 5 seconds. A headed browser shows the change for that long, and the
   * page's scripts can see it.
   *
   * On Chromium, a page behind another page of its context, such as a popup's opener, is captured like one in
   * front, without bringing it forward. Chromium can leave a still page's capture unanswered there unless a screencast
   * is running, so Strider runs one of a single pixel for the length of the capture, apart from any screencast or
   * video of yours. That goes for a page behind a crashed one too, which stays in front until it is closed. A page
   * alone in its context is captured without one.
   *
   * **Gotchas**
   *
   * On Chromium, an iframe from another site is drawn by a process of its own, and a screenshot shows what that
   * process last drew. So a change made in such an iframe just before the capture can be missing from it, including
   * the capture's own `style`, its masks, and the caret it hides. A mask over content in such an iframe is not a
   * guarantee that the content is hidden in the image. The capability table says so as `screenshot.crossSiteFrames`,
   * partial on Chromium.
   *
   * Every Chromium screenshot first reads renderer layout metrics, including viewport captures. This adds a
   * renderer round trip and style/layout work within the existing deadline; a paused or slow renderer can
   * exhaust that deadline before capture dispatch. Interruption stops waiting and prevents later dispatch.
   * The browser may hold this read while it processes a navigation. It does not wait for the page to load,
   * and another navigation can still intervene before dispatch.
   *
   * Chromium screenshots of one page run one at a time, since Chromium applies a capture's area to the whole
   * page while it captures. A screenshot started while another of the same page is capturing waits, within its
   * own deadline, until Chromium answers that capture or gives up on it, even if the screenshot that started it
   * was interrupted or timed out, or until the page's main document is replaced. Screenshots of different pages
   * still run together.
   *
   * On Chromium and Firefox, committed main-document replacement before the native capture reply fails with
   * `CaptureInvalidated`, naming both documents, including a same-URL reload, whether the browser then answered
   * with an image or an error. Preparation belongs to the original document too. Same-document changes and
   * canceled navigations do not invalidate capture. The first received native reply keeps its result across a
   * later replacement, even while decoding. An image that Strider completes on a canvas, past the document's edge on
   * Firefox or left of the page on Chromium, is instead bound to its document until it is completed. On Chromium,
   * once the capture was sent, the error returns only after an `omitBackground` capture's background is reset and the
   * next screenshot of the page may start, as a screenshot that succeeds does. This does not cancel the browser's
   * pending command or retry. A caller may explicitly capture again. In a controlled overlap on Chromium
   * 155.0.8059.79, an immediate second capture returned replacement-document pixels at the requested viewport
   * dimensions. Completion and unchanged dimensions are not guaranteed for every invalidation. On a page that keeps
   * replacing its document, most captures fail this way. Stock WebKit, subframe replacement, and hangs without a main-document commit keep the
   * existing deadline.
   *
   * **Example** (Capturing one element)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const captureCart = Effect.fn("captureCart")(function*(page: Page.ReadonlyPage) {
   *   const cart = page.getByRole("region", { name: "Cart" })
   *   return yield* page.screenshot({ area: { element: cart } })
   * })
   * ```
   */
  screenshot(
    options?: ScreenshotOptions | undefined
  ): Effect.Effect<Uint8Array, PageError | Target.TargetGone | Deadline.Timeout>
  /**
   * The page printed as PDF. `Unsupported` on WebKit, which has no print-to-PDF (`pdf`). On Chromium, prints of one
   * page run one at a time, so a print waits, within its deadline, for the one before it.
   *
   * **Example** (Saving an invoice as an A4 PDF)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect, FileSystem } from "effect"
   *
   * const saveInvoice = Effect.fn("saveInvoice")(function*(page: Page.ReadonlyPage) {
   *   const fs = yield* FileSystem.FileSystem
   *   const pdf = yield* page.pdf({
   *     paper: "a4",
   *     margins: { top: { value: 1, unit: "cm" } },
   *     background: true
   *   })
   *   yield* fs.writeFile("./invoice.pdf", pdf)
   * })
   * ```
   */
  pdf(options?: PdfOptions | undefined): Effect.Effect<Uint8Array, PageError | Target.TargetGone | Deadline.Timeout>
  /**
   * The page printed as PDF, as a stream of its bytes, for a document too large to hold in memory at once. It takes
   * `pdf`'s options. The print runs under the deadline in force; the chunks are read as the stream is pulled, and
   * what the browser holds of the document is released when the stream ends, fails, or is interrupted. On Chromium,
   * prints of one page run one at a time, `pdf`'s included.
   * `Unsupported` on WebKit, which has no print-to-PDF (`pdf`).
   *
   * **Gotchas**
   *
   * WebDriver BiDi has no streamed print: on Firefox the stream emits the whole document as one chunk.
   *
   * **Example** (Writing a report to a file as it prints)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect, FileSystem, Stream } from "effect"
   *
   * const saveReport = Effect.fn("saveReport")(function*(page: Page.ReadonlyPage) {
   *   const fs = yield* FileSystem.FileSystem
   *   yield* page.pdfStream({ paper: "a4", tagged: true }).pipe(
   *     Stream.run(fs.sink("./report.pdf"))
   *   )
   * })
   * ```
   */
  pdfStream(
    options?: PdfOptions | undefined
  ): Stream.Stream<Uint8Array, PageError | Target.TargetGone | Deadline.Timeout>
  /**
   * The current origin's `localStorage`, readable.
   */
  readonly localStorage: OriginStorage.ReadonlyOriginStorage
  /**
   * The current origin's `sessionStorage`, readable.
   */
  readonly sessionStorage: OriginStorage.ReadonlyOriginStorage
  /**
   * Calls `fn` in the isolated world, where page globals are invisible, and returns the result by value.
   *
   * **Details**
   *
   * Arguments cross by value: undefined, null, strings, numbers (including NaN, -0, and infinities), booleans,
   * bigints, Date, RegExp, Map, and Set retain their types recursively inside arrays and objects. Objects copy
   * their own enumerable string keys. A function, symbol, or invalid `Date` anywhere in an argument fails with
   * `NotSerializable` at its path, such as `args[0].cb`. So does an argument whose arrays, objects, maps, and sets
   * nest more than 296 levels, on every browser.
   * A handle, whether it is an argument or nested anywhere inside one (in an array, an object, a `Map`, or a `Set`),
   * refers to its existing value, in its own realm only; one from another realm fails with `NotSerializable`, naming
   * its path. These argument rules are separate from `JSHandle.Serialized`, which describes the returned value and
   * leaves functions out.
   *
   * **Gotchas**
   *
   * If a cross-document navigation is already pending on the page, `evaluate` waits for it to end on every browser
   * before running on the resulting document; if the deadline passes first, `Timeout` names the pending navigation
   * (URL redacted by `Diagnostics.CurrentPreset` and navigation id).
   *
   * Fails with `Unsupported` on WebKit, which has no isolated worlds (`isolatedWorlds`); use `evaluateInMainWorld`.
   *
   * **Example** (Reading the page's time as a `Date`)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const now = Effect.fn("now")(function*(page: Page.ReadonlyPage) {
   *   const when: Date = yield* page.evaluate(() => new Date())
   *   return when
   * })
   * ```
   */
  evaluate<Args extends ReadonlyArray<unknown>, A>(
    fn: (...args: Args) => A | Promise<A>,
    ...args: Args
  ): Effect.Effect<JSHandle.Serialized<A>, PageError | Target.TargetGone | Deadline.Timeout>
  /**
   * Acquires a specialized feature bound to this page, for the caller's scope. A backend without it fails with
   * `Unsupported`, naming the backends that have it.
   *
   * **Example** (Reading Chromium's own accessibility tree)
   *
   * ```ts import.meta.vitest
   * import { Capability, Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const rawTree = Effect.fn("rawTree")(function*(page: Page.ReadonlyPage) {
   *   const reader = yield* page.capability(Capability.AxTree)
   *   return yield* reader.read
   * })
   * ```
   */
  capability<H, Options = never>(
    capability: Capability.Capability<H, "inspect", Options>,
    options?: Options | undefined
  ): Effect.Effect<H, Capability.CapabilityError | Target.TargetGone | Deadline.Timeout, Scope.Scope>
}

/**
 * A page you control.
 *
 * **Example** (Searching the shop)
 *
 * ```ts import.meta.vitest
 * import { Expect, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const search = Effect.fn("search")(function*(page: Page.Page, query: string) {
 *   yield* page.goto("https://shop.example.com")
 *   yield* page.getByRole("searchbox").fill(query)
 *   yield* page.getByRole("searchbox").press("Enter")
 *   yield* page.getByRole("heading", { name: "Results" }).pipe(Expect.toBeVisible)
 *   return yield* page.getByRole("listitem").count
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Page extends ReadonlyPage {
  /**
   * Acquires a specialized feature for the caller's scope, including features that change native page behavior.
   */
  capability<H, Options = never>(
    capability: Capability.Capability<H, "inspect" | "control", Options>,
    options?: Options | undefined
  ): Effect.Effect<
    H,
    Capability.CapabilityError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope
  >

  /**
   * A screenshot; the viewport as PNG unless options say otherwise. With control access, the options include
   * those that change the page while it is captured, such as `animations`.
   *
   * **Example** (Capturing a page with its animations stopped)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const still = Effect.fn("still")(function*(page: Page.Page) {
   *   return yield* page.screenshot({ animations: "disabled" })
   * })
   * ```
   */
  screenshot(
    options?: ControlScreenshotOptions | undefined
  ): Effect.Effect<Uint8Array, PageError | Target.TargetGone | Deadline.Timeout>

  getByRole(role: AriaRole.AriaRole, options?: Locator.RoleOptions | undefined): Locator.Locator
  getByText(text: string | RegExp, options?: Locator.TextOptions | undefined): Locator.Locator
  getByLabel(text: string | RegExp, options?: Locator.TextOptions | undefined): Locator.Locator
  getByPlaceholder(text: string | RegExp, options?: Locator.TextOptions | undefined): Locator.Locator
  getByAltText(text: string | RegExp, options?: Locator.TextOptions | undefined): Locator.Locator
  getByTitle(text: string | RegExp, options?: Locator.TextOptions | undefined): Locator.Locator
  getByTestId(id: string | RegExp): Locator.Locator
  locator(selector: string | Locator.XPath): Locator.Locator
  frame(iframe: Locator.ReadonlyLocator): Locator.FrameLocator
  readonly anyFrame: Locator.AnyFrameLocator
  frameById(id: Target.NavigableId): Effect.Effect<Frame.Frame, PageError | Target.TargetGone>
  snapshot(
    options?: Snapshot.Options | undefined
  ): Effect.Effect<Snapshot.Snapshot<Locator.Locator>, PageError | Target.TargetGone | Deadline.Timeout>
  /**
   * A screenshot; the viewport as PNG unless options say otherwise. With control, it can also hide elements
   * behind a box (`mask`).
   *
   * **Gotchas**
   *
   * On Chromium, a frame from another site shows as it last drew, which may not have the capture's masks, `style`,
   * or hidden caret yet, so a mask there doesn't guarantee that what it covers is hidden. `ControlScreenshotOptions`
   * says more, and the capability table says so as `screenshot.crossSiteFrames`.
   *
   * **Example** (Hiding a timestamp that changes on every run)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const captureReceipt = Effect.fn("captureReceipt")(function*(page: Page.Page) {
   *   return yield* page.screenshot({
   *     mask: [page.getByTestId("issued-at")],
   *     maskColor: "black"
   *   })
   * })
   * ```
   */
  screenshot(
    options?: ControlScreenshotOptions | undefined
  ): Effect.Effect<Uint8Array, PageError | Target.TargetGone | Deadline.Timeout>
  /**
   * The page's dedicated workers, including those its dedicated workers start.
   *
   * **Details**
   *
   * On Chromium and Firefox, a back/forward cache restore lists the restored document's surviving workers with fresh
   * handles by the time the traversal returns. Handles from before the page left stay closed. On Chromium, while a
   * dialog is open, they are listed once it is handled. On Firefox, those an iframe started can be listed shortly
   * after the traversal returns.
   *
   * On Chromium, a dedicated worker that was still starting as its page was left can be listed shortly after the
   * traversal returns, or can stay stuck: it then answers nothing, and isn't listed. A warning names a worker that
   * hasn't started 5 seconds after the restore; it can miss one, or name one that the page before started as it was
   * left. If a worker of this page doesn't answer, and its script isn't still loading, `page.reload` starts it again.
   * To avoid both, wait for the worker's first message before leaving the page.
   *
   * On Chromium, a page that was already open and running when Strider attached to it, as on connecting, lists the
   * workers it had once they have run a task and answered their setup, and this waits until then. Workers of documents
   * in the back/forward cache aren't listed. A page, or a cross-site iframe,
   * that has a dialog open or a script busy answers nothing until that ends, so where such a page has a worker,
   * reading it waits with no deadline. A worker that answers nothing itself, as in a synchronous request, holds it
   * until its setup is given up after `Protocol.CommandTimeout`, and is listed once it answers. A page with no worker
   * reads empty at once. To bound the wait, put `waitFor(() => true)` under a `Deadline.within`, which fails with
   * `Timeout`, or `Effect.timeout` on the read.
   */
  readonly workers: Watchable.Watchable<ReadonlyArray<BrowserWorker.BrowserWorker>>
  readonly localStorage: OriginStorage.OriginStorage
  readonly sessionStorage: OriginStorage.OriginStorage
  /**
   * The page's user context, which never changes.
   */
  readonly context: UserContext.UserContext
  /**
   * Navigates to `url`; returns at commit unless `waitUntil` asks for more.
   *
   * **Details**
   *
   * A URL that isn't absolute, such as `"/cart"`, resolves against the context's `baseURL`, as a link in a page at
   * the base would. Without a base, or when `url` or `options.referer` doesn't parse, it fails with `InvalidInput`,
   * with rejected URLs and the context's `baseURL` formatted under `Diagnostics.CurrentPreset`.
   *
   * On Chromium, dismissing a `beforeunload` prompt that holds the navigation fails with
   * `NavigationCanceled` and `why: "beforeunload"`. The original document stays available for evaluation.
   *
   * **Gotchas**
   *
   * On Chromium, a page in any context but the browser's default one can't open the browser's own pages
   * `chrome://apps`, `chrome://extensions`, `chrome://help`, `chrome://history`, `chrome://password-manager`, and
   * `chrome://settings`, however the URL is spelled (`chrome:settings`, `CHROME://SETTINGS`,
   * `view-source:chrome://settings`): Chromium exits opening them there, so `goto` fails with `Unsupported` before
   * anything is sent. A page in the default context opens them.
   *
   * **Example** (Opening the cart once it has loaded)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const openCart = Effect.fn("openCart")(function*(page: Page.Page) {
   *   const navigation = yield* page.goto("https://shop.example.com/cart", {
   *     waitUntil: "load"
   *   })
   *   return navigation.url
   * })
   * ```
   */
  goto(
    url: Url.Url | string,
    options?: GotoOptions | undefined
  ): Effect.Effect<PageNavigation.PageNavigation, PageError | Target.TargetGone | Deadline.Timeout>
  /**
   * Replaces the current document's HTML using the browser's parser and waits for readiness.
   *
   * **Details**
   *
   * Uses `document.open`, `document.write`, and `document.close`. The URL, history entry, document identity,
   * and main-world globals remain; the DOM and its event listeners are replaced. Scripts execute and resources
   * load under the current document's origin, base URL, and security policy. A `base` element can change resource URLs.
   *
   * `waitUntil` defaults to `"load"`, including child-frame and resource loading. `"domContentLoaded"` waits
   * for parsing and deferred scripts, while `"commit"` returns after writing and closing, without waiting for
   * readiness. An invalid load state fails with `InvalidInput` before writing.
   * This does not perform a navigation or produce a `PageNavigation`.
   *
   * The HTML write waits for exclusive page input access, so it cannot remove listeners protecting an
   * in-flight native action. Resource-readiness waiting releases that access.
   *
   * **Gotchas**
   *
   * On Chromium, readiness is what the browser reports of the replaced document, so it is reached with
   * JavaScript disabled too, and a navigation during the wait ends it. Firefox and WebKit don't report the
   * replacement, so there readiness comes from a temporary listener Strider adds to the page from its own script
   * context, which runs with JavaScript disabled too (on WebKit, which has no such context, from the page's own,
   * where JavaScript can't be disabled). It is removed with a separate one-second cleanup budget, and cleanup
   * failures are recorded in diagnostics. Interruption or a deadline stops waiting; it does not undo the
   * replacement or stop scripts and requests already started. Earlier resource requests can continue to delay
   * load after another replacement; choose parsing readiness when those requests need not finish. A navigation
   * during the call can fail with `TargetGone`. On WebKit, page scripts can tamper with the main-world document methods.
   * Avoid concurrent replacements.
   *
   * **Example** (Rendering an HTML fixture)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const renderReceipt = Effect.fn("renderReceipt")(function*(page: Page.Page) {
   *   yield* page.setContent("<title>Receipt</title><h1>Order received</h1>")
   *   return yield* page.getByRole("heading").readText
   * })
   * ```
   *
   * @see {@link Deadline.within} to bound replacement and readiness with one deadline
   * @stability unstable
   * @since 0.1.0
   */
  setContent(
    html: string,
    options?: {
      /**
       * Readiness to wait for after writing the HTML; `"commit"` skips the readiness wait.
       * @default "load"
       */
      readonly waitUntil?: PageNavigation.LoadState | undefined
    } | undefined
  ): Effect.Effect<void, PageError | Target.TargetGone | Deadline.Timeout>
  /**
   * Reloads the current document.
   *
   * **Gotchas**
   *
   * On Chromium, dismissing a `beforeunload` prompt that interrupts the reload fails with
   * `NavigationCanceled` and `why: "beforeunload"`. The original document stays available for evaluation.
   *
   * On stock WebKit, a plain `reload()` refetches the main document without `If-Modified-Since` or `If-None-Match`.
   * WebKit can reuse eligible subresources from its memory cache or revalidate them with those conditional headers.
   * A MiniBrowser launched by `WebKit.layer` has no HTTP disk cache, so neither documents nor `fetch()` responses
   * can come from that cache.
   *
   * **Example** (Reloading without the cache)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const hardReload = Effect.fn("hardReload")(function*(page: Page.Page) {
   *   yield* page.reload({ bypassCache: true, waitUntil: "load" })
   * })
   * ```
   */
  reload(
    options?: ReloadOptions | undefined
  ): Effect.Effect<PageNavigation.PageNavigation, PageError | Target.TargetGone | Deadline.Timeout>
  /**
   * Goes back one history entry; `None` when there is none.
   *
   * **Details**
   *
   * When the earlier entry is another document, the browser decides whether it is restored as it was left (`Restored`)
   * or loaded again (`Committed`), so handle both. Firefox before 161 sometimes loads again a page left by `goto`,
   * even one that had finished loading. Firefox also keeps at most eight pages to restore in the whole browser,
   * counting those of recently closed tabs, and loads the others again; its preference
   * `browser.sessionhistory.max_total_viewers` changes the limit.
   *
   * Where the history entry moves only an iframe, the navigation returned is the iframe's: its `frame` is the
   * iframe's id, and `page.url` stays the same. Where the entry moves several iframes on Chromium, it is the first to
   * start. It fails with `TargetGone` if that iframe is removed first.
   *
   * On Firefox, going back from a `#fragment` entry to a URL without one still times out, for the page or an iframe,
   * and so does an iframe going back over a `pushState` entry with the same URL.
   *
   * A page that is slow to load is waited for within the operation's deadline.
   *
   * On Chromium and Firefox, dismissing a `beforeunload` prompt that holds the traversal fails with
   * `NavigationCanceled` and `why: "beforeunload"`. The current history entry and document stay active.
   *
   * On Chromium, it first waits for Strider to finish attaching to the cross-site iframes of the page it goes
   * back to, and to their workers.
   *
   * On Chromium, a dedicated worker that was still starting as a page was left can stay stuck once the page is
   * restored. The call doesn't wait to find out: 5 seconds after the restore, a warning can name a worker that hasn't
   * started. To avoid it, wait for the worker's first message before leaving the page.
   *
   * **Example** (Going back to the cart)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect, Option } from "effect"
   *
   * const backToCart = Effect.fn("backToCart")(function*(page: Page.Page) {
   *   yield* page.goto("https://shop.example.com/cart")
   *   yield* page.getByRole("link", { name: "Checkout" }).click()
   *   const navigation = yield* page.back()
   *   return Option.map(navigation, (back) => back.url)
   * })
   * ```
   */
  back(
    options?: TraverseOptions | undefined
  ): Effect.Effect<Option.Option<PageNavigation.PageNavigation>, PageError | Target.TargetGone | Deadline.Timeout>
  /**
   * Goes forward one history entry; `None` when there is none.
   *
   * **Details**
   *
   * When the next entry is another document, the browser decides whether it is restored as it was left (`Restored`)
   * or loaded again (`Committed`), so handle both. Firefox before 161 sometimes loads again a page left by `goto`,
   * even one that had finished loading. Firefox also keeps at most eight pages to restore in the whole browser,
   * counting those of recently closed tabs, and loads the others again; its preference
   * `browser.sessionhistory.max_total_viewers` changes the limit.
   *
   * Where the history entry moves only an iframe, the navigation returned is the iframe's: its `frame` is the
   * iframe's id, and `page.url` stays the same. Where the entry moves several iframes on Chromium, it is the first to
   * start. It fails with `TargetGone` if that iframe is removed first.
   *
   * On Firefox, an iframe going forward to a `#fragment` entry from a URL without one, or over a `pushState` entry
   * with the same URL, still times out. So does the page going forward to a `#fragment` entry after a `back()` from it
   * timed out.
   *
   * A page that is slow to load is waited for within the operation's deadline.
   *
   * On Chromium and Firefox, dismissing a `beforeunload` prompt that holds the traversal fails with
   * `NavigationCanceled` and `why: "beforeunload"`. The current history entry and document stay active.
   *
   * On Chromium, it first waits for Strider to finish attaching to the cross-site iframes of the page it goes
   * forward to, and to their workers.
   *
   * On Chromium, a dedicated worker that was still starting as a page was left can stay stuck once the page is
   * restored. The call doesn't wait to find out: 5 seconds after the restore, a warning can name a worker that hasn't
   * started. To avoid it, wait for the worker's first message before leaving the page.
   *
   * **Example** (Returning after going back)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect, Option } from "effect"
   *
   * const backAndForth = Effect.fn("backAndForth")(function*(page: Page.Page) {
   *   yield* page.back()
   *   const navigation = yield* page.forward({ waitUntil: "load" })
   *   return Option.isSome(navigation)
   * })
   * ```
   */
  forward(
    options?: TraverseOptions | undefined
  ): Effect.Effect<Option.Option<PageNavigation.PageNavigation>, PageError | Target.TargetGone | Deadline.Timeout>
  /**
   * Calls `fn` in the page's main world, where its own globals are visible, and returns the result by value.
   *
   * **Details**
   *
   * Arguments cross by value: undefined, null, strings, numbers (including NaN, -0, and infinities), booleans,
   * bigints, Date, RegExp, Map, and Set retain their types recursively inside arrays and objects. Objects copy
   * their own enumerable string keys. A function, symbol, or invalid `Date` anywhere in an argument fails with
   * `NotSerializable` at its path, such as `args[0].cb`. So does an argument whose arrays, objects, maps, and sets
   * nest more than 296 levels, on every browser.
   * A handle, whether it is an argument or nested anywhere inside one (in an array, an object, a `Map`, or a `Set`),
   * refers to its existing value, in its own realm only; one from another realm fails with `NotSerializable`, naming
   * its path. These argument rules are separate from `JSHandle.Serialized`, which describes the returned value and
   * leaves functions out.
   *
   * **Gotchas**
   *
   * If a cross-document navigation is already pending on the page, `evaluateInMainWorld` waits for it to end on every
   * browser before running on the resulting document, naming the pending navigation on `Timeout`.
   *
   * Page scripts can see and tamper with what runs here. Prefer `evaluate` unless you need the page's
   * globals. Wrap the call in `Page.withUserGesture` when the page checks for one.
   *
   * **Example** (Reading a global the page's scripts set)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const appVersion = Effect.fn("appVersion")(function*(page: Page.Page) {
   *   return yield* page.evaluateInMainWorld(() =>
   *     String(Reflect.get(window, "APP_VERSION"))
   *   )
   * })
   * ```
   */
  evaluateInMainWorld<Args extends ReadonlyArray<unknown>, A>(
    fn: (...args: Args) => A | Promise<A>,
    ...args: Args
  ): Effect.Effect<JSHandle.Serialized<A>, PageError | Target.TargetGone | Deadline.Timeout>
  /**
   * Calls `fn` in the isolated world and returns its result as a handle, for values that can't come back by value.
   *
   * **Gotchas**
   *
   * Waits for any pending cross-document navigation on the page to end before acquiring a realm, naming the pending
   * navigation on `Timeout`.
   *
   * Fails with `Unsupported` on WebKit, which has no isolated worlds (`isolatedWorlds`); use `evaluateInMainWorld`.
   *
   * **Example** (Reading a canvas through a handle)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const chartImage = Effect.fn("chartImage")(function*(page: Page.Page) {
   *   const canvas = yield* page.evaluateHandle(() => document.querySelector("canvas"))
   *   return yield* canvas.evaluate((element) => element?.toDataURL("image/png"))
   * })
   * ```
   */
  evaluateHandle<Args extends ReadonlyArray<unknown>, A>(
    fn: (...args: Args) => A | Promise<A>,
    ...args: Args
  ): Effect.Effect<JSHandle.JSHandle<Awaited<A>>, PageError | Target.TargetGone | Deadline.Timeout, Scope.Scope>
  /**
   * Calls `fn` in the page's own world and returns its result as a handle, for what only the page's scripts can
   * reach, such as an object a global holds.
   *
   * **Details**
   *
   * Arguments cross as they do for `evaluateInMainWorld`. The handle lives in the page's own world, so it crosses
   * only into calls there: passing it to `evaluate`, which runs in the isolated world, fails with
   * `NotSerializable`, except on WebKit, where `evaluate` itself fails with `Unsupported` first, since WebKit has no
   * isolated worlds. Unlike `evaluateHandle`, it works on WebKit too.
   *
   * **Gotchas**
   *
   * Waits for any pending cross-document navigation on the page to end before acquiring a realm, naming the pending
   * navigation on `Timeout`.
   *
   * Page scripts can see and tamper with what runs here. Prefer `evaluateHandle` unless you need the page's
   * globals.
   *
   * **Example** (Holding the page's store)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const cartSize = Effect.fn("cartSize")(function*(page: Page.Page) {
   *   const store = yield* page.evaluateHandleInMainWorld(() =>
   *     Reflect.get(window, "store") as { readonly cart: ReadonlyArray<string> }
   *   )
   *   return yield* store.evaluate((value) => value.cart.length)
   * })
   * ```
   */
  evaluateHandleInMainWorld<Args extends ReadonlyArray<unknown>, A>(
    fn: (...args: Args) => A | Promise<A>,
    ...args: Args
  ): Effect.Effect<JSHandle.JSHandle<Awaited<A>>, PageError | Target.TargetGone | Deadline.Timeout, Scope.Scope>
  /**
   * The page's keyboard.
   */
  readonly keyboard: Keyboard.Keyboard
  /**
   * The page's mouse.
   */
  readonly mouse: Mouse.Mouse
  /**
   * The page's clock.
   */
  readonly clock: PageClock.PageClock
  /**
   * Intercepts the page's requests matching `pattern` at one phase while the registration lives.
   *
   * **Details**
   *
   * - The route is in force for requests that start after this declaration returns.
   * - While a `"request"` or `"response"` route is in force, the requests of the page's documents, frames, and
   *   dedicated workers bypass the browser's HTTP cache, so a request the route continues reaches the server.
   *   The cache is used again once the last such route is removed; an `"auth"` route leaves it alone.
   * - The page's routes are asked before its context's, the most recent first; `Route.fallthrough` passes the
   *   request to the next, and `Route.fallthroughWith` passes it changed.
   * - `options.phase` (`"request"`, `"response"`, or `"auth"`) decides what the handler is given and may decide.
   * - Each request's handler runs in a fiber of the registration's scope, under the `Deadline.DefaultBudget` in
   *   effect where `route` was called.
   * - `pattern` is a `Url.Filter`: a URL pattern string, a `RegExp`, or a `URLPattern` object. A string pattern
   *   pauses the requests its intercept covers, which can include some it doesn't match, such as every URL under
   *   a `URLPattern` string's fixed start, and Strider tests each; a `RegExp` or a `URLPattern` object, which the browser can't read, pauses every request
   *   of the page while the route is registered.
   *
   * A page restored from the back/forward cache catches up: a route added while it was cached takes its requests,
   * and one removed no longer does. Restored by a history traversal of Strider's, it catches up before that returns,
   * though the traversal can return first while a dialog is open or as the page is left again. After the page calls
   * `history.back()`, Chromium catches up soon after the restore, and on Firefox and stock WebKit the routes apply
   * from the start, except for what Firefox's iframes request in `pageshow` (below).
   *
   * **Gotchas**
   *
   * On Chromium, a request already underway without response interception may not pick up a later response
   * route, even before its headers arrive. A response that does pause selects the current routes by precedence.
   *
   * On Chromium, the cache setting is confirmed before this returns, except while a navigation is under way in
   * the page or a dialog is open on it: then it is sent before this returns, and the page has it from the dialog's
   * close, or shortly after the new document commits. A route added while the page is navigating may not keep that
   * new document's earliest requests out of the HTTP cache, so one its first script sends can still be answered
   * from the cache; add the route before navigating to be sure. On Firefox, a dedicated worker's requests still use
   * the cache.
   *
   * On Chromium, a route added while a dialog is open, on a page with no route yet, can miss the request the
   * page's script starts as that dialog returns, such as a `fetch` right after `alert`. Requests that start later
   * are routed.
   *
   * On Chromium, when an iframe from another site navigates to a `srcdoc`, `blob:`, or `about:blank` document of the
   * page's own site, the requests that document makes as it starts can miss the page's routes. Later ones are routed.
   *
   * Cross-origin CORS preflights (`OPTIONS`) differ by browser. On Chromium, a matching request-phase route pauses
   * the `OPTIONS` preflight before the request it precedes; on Firefox, it pauses the request first and pauses the
   * `OPTIONS` preflight only after the request is continued (fulfilling the request skips the preflight); on both, a
   * response-phase route pauses `OPTIONS` before the request. On stock WebKit, routes never pause the CORS preflight
   * at either phase, so continuing a request sends its preflight straight to the server. A fulfilled cross-origin
   * response needs CORS headers on all three. WebKit pauses only a redirect's first hop.
   *
   * On stock WebKit, a route doesn't see a synchronous XHR: the request goes to the network unrouted. A route
   * whose pattern matches the URL of a `<link rel=preload>` stops the preload from loading at all, and no
   * request, response, or failure is reported for it.
   *
   * On Chromium, a page restored from the back/forward cache runs before it catches up: a request the page or a
   * same-site iframe starts by then, as in `pageshow` or a timer soon after, can miss a route added meanwhile,
   * unless the page has had some route in force ever since it was left. Once `page.back()` returns with no dialog
   * open, the page has caught up.
   *
   * On Firefox, a restored page's iframes can miss the page's routes, kept or added: what they request in `pageshow`
   * goes to the network. A route on the context takes these requests.
   *
   * A request sent from a `pagehide` handler, such as an analytics beacon, can go past the routes. In every browser
   * they miss the ones sent as the page closes. On Chromium, such requests from a cross-site iframe can bypass routes
   * when the page or the iframe navigates. Removing an iframe can also let its requests through, even on the same site.
   *
   * The phase defaults to `"request"`. Response-only handlers require `{ phase: "response" }`, and
   * authentication handlers require `{ phase: "auth" }`. When options may omit the phase, the handler must
   * also handle `"request"`; union phases require a handler compatible with every possible phase.
   *
   * **Example** (Blocking analytics requests)
   *
   * ```ts import.meta.vitest
   * import { Page, Route } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const blockAnalytics = Effect.fn("blockAnalytics")(function*(page: Page.Page) {
   *   yield* page.route(
   *     "https://analytics.example.com/**",
   *     () => Route.abort()
   *   )
   *   yield* page.goto("https://shop.example.com")
   * })
   * ```
   */
  route<E, R, P extends Route.Phase = "request">(
    pattern: Url.Filter,
    handler: Route.Handler<E, R, NoInfer<P>>,
    options: Route.Options<P> & { readonly phase: P }
  ): Effect.Effect<Route.Registration, Route.RouteError | Target.TargetGone | Deadline.Timeout, Scope.Scope | R>
  route<E, R>(
    pattern: Url.Filter,
    handler: Route.Handler<E, R>,
    options?: Route.Options | undefined
  ): Effect.Effect<Route.Registration, Route.RouteError | Target.TargetGone | Deadline.Timeout, Scope.Scope | R>
  route<E, R, P extends Route.Phase = "request">(
    pattern: Url.Filter,
    handler: Route.Handler<E, R, NoInfer<P> | "request">,
    options?: Route.Options<P> | undefined
  ): Effect.Effect<Route.Registration, Route.RouteError | Target.TargetGone | Deadline.Timeout, Scope.Scope | R>
  route<E, R, P extends Route.Phase = "request", D extends Route.Phase = P | "request">(
    pattern: Url.Filter,
    handler: RoutePhaseDiagnostic.Handler<E, R, NoInfer<P> | "request", D>,
    options?: Route.Options<P> | undefined
  ): Effect.Effect<Route.Registration, Route.RouteError | Target.TargetGone | Deadline.Timeout, Scope.Scope | R>
  /**
   * Mocks or proxies future WebSocket constructions in this page and its frames for the caller's scope.
   *
   * **When to use**
   *
   * Use to give one page a socket of its own while the rest of its context keeps the context's routes.
   *
   * **Details**
   *
   * Takes the same pattern, handler and options as `UserContext.routeWebSocket`, and needs the same explicit script
   * consent. It covers the page's open documents and its later ones, not its popups or the context's other pages.
   * A page's routes come before its context's: a socket goes to the newest matching page route, and to the newest
   * matching context route only when no page route matches, whichever was registered first. Removing a page route
   * hands its sockets back to the context's routes. Since it reaches no popup, every backend arms the page's later
   * documents before their own scripts, so the default timing works on WebKit and attached Chromium too.
   *
   * A page restored from the back/forward cache catches up: a route added while it was cached takes its new sockets,
   * and one removed no longer does. Restored by a history traversal of Strider's, it catches up before that returns,
   * though the traversal can return first while a dialog is open, and the page catches up once the dialog is handled.
   * After a restore the page starts itself, such as by `history.back()`, it happens soon after, except on WebKit, where
   * such a restore goes unnoticed and the page doesn't catch up. The restored page's own `pageshow` runs first, so a
   * route added meanwhile doesn't take a socket it opens there. A socket still waiting for a handler is offered again,
   * and one already decided fails, with `error` and `close` 1006.
   *
   * **Gotchas**
   *
   * Sockets already open, and constructors a script saved before the route was registered, stay native.
   *
   * **Example** (Mocking one page's socket)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const mockSocket = Effect.fn("mockSocket")(function*(page: Page.Page) {
   *   yield* page.routeWebSocket(
   *     "ws://example.invalid/socket",
   *     (connection) =>
   *       connection.open({ fromPage: (message, reply) => reply.send(message) }),
   *     { implementation: "script" }
   *   )
   *   yield* page.goto("https://example.com")
   * })
   * ```
   */
  routeWebSocket<E, R>(
    pattern: Url.Pattern | string,
    handler: (connection: WebSocketRoute.Connection) => Effect.Effect<WebSocketRoute.Decision, E, R>,
    options: WebSocketRoute.Options
  ): Effect.Effect<
    WebSocketRoute.Registration,
    WebSocketRoute.WebSocketRouteError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope | R
  >
  /**
   * Watches this page's WebSockets through a page script for the caller's scope, so their messages and closes are
   * reported as `NetworkConnection`s, on Firefox too.
   *
   * **Details**
   *
   * Takes the same options as `UserContext.observeWebSockets`, and needs the same explicit script consent. It covers
   * the page's open documents, from now on, and its later ones, not its popups or the context's other pages. While
   * it is in place, a `NetworkConnection` subscription on this page is accepted on Firefox. Since it reaches no
   * popup, the default timing works on every backend.
   *
   * A page restored from the back/forward cache catches up: an observation added while it was cached watches its new
   * sockets, and one removed no longer does. Restored by a history traversal of Strider's, it catches up before that
   * returns, though the traversal can return first while a dialog is open, and the page catches up once the dialog is
   * handled. After a restore the page starts itself, such as by `history.back()`, it happens soon after, except on
   * WebKit, where such a restore goes unnoticed and the page doesn't catch up. Sockets open as the page was left are
   * reported no further. The restored page's own `pageshow` runs first: an observation added meanwhile misses a socket
   * it opens there, and so does a kept one on Firefox.
   *
   * **Gotchas**
   *
   * The same as `UserContext.observeWebSockets`: sockets already open, saved constructors, `WebSocketStream`, shared
   * and service workers, EventSource, and mocked sockets aren't reported, and frames are messages, not wire frames.
   * Each socket's messages are held to 256, or 4 MiB, not yet taken, past which its `frames` fail with `EventOverflow`.
   * In each document, socket creations, opens, errors and closes are held to 1024 not yet taken; past that, nothing
   * more of the document is reported until it ends, and the `NetworkConnection` subscriptions on this page or its
   * context whose `kind` and `observedBy` allow a script's WebSocket, whatever their `url`, streams and `next` waits
   * alike, fail with `EventOverflow`, as do those subscribed later, until the document ends or the registration is
   * removed. The registration's reports are held to 4096 waiting; past that, the document of a report refused is
   * treated the same way, until it ends or the registration is removed. Removing it ends the connections it reported
   * that are still open: their `frames` end, and `closed` gives `NetworkConnectionUnobserved`.
   *
   * **Example** (Counting the messages a page receives)
   *
   * ```ts import.meta.vitest
   * import { NetworkConnection, Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const watch = Effect.fn("watch")(function*(page: Page.Page) {
   *   yield* page.observeWebSockets({ implementation: "script" })
   *   yield* page.goto("https://example.com/chat")
   *   return yield* NetworkConnection.history(page, { kind: "webSocket" })
   * })
   * ```
   */
  observeWebSockets(
    options: WebSocketObservation.Options
  ): Effect.Effect<
    WebSocketObservation.Registration,
    WebSocketObservation.WebSocketObservationError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope
  >
  /**
   * Dismisses an overlay before actionability checks and waiting assertion checks while this scope lives.
   *
   * **Details**
   *
   * The locator must belong to this page. Callbacks run serially and share the triggering operation's deadline.
   * Actions and assertions inside the callback do not invoke handlers, including in joined child fibers.
   * Removal disables future invocations; an explicitly removed callback already selected may finish.
   * Closing the registration scope interrupts a selected callback and its triggering operation.
   *
   * **Gotchas**
   *
   * A callback can change focus, pointer position and the document. Keep it self-contained and join its work.
   * Registration alone does not watch for overlays. Checks resume from fresh DOM after a callback.
   *
   * **Example** (Dismiss an occasional consent prompt)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const browse = Effect.fn("browse")(function*(page: Page.Page) {
   *   yield* page.addLocatorHandler(
   *     page.getByRole("dialog"),
   *     () => page.getByRole("button", { name: "Accept" }).click()
   *   )
   *   yield* page.getByRole("link", { name: "Products" }).click()
   * })
   * ```
   */
  addLocatorHandler<E, R>(
    locator: Locator.Locator,
    handler: (locator: Locator.Locator) => Effect.Effect<void, E, R>,
    options?: {
      /** Maximum invocations, a positive safe integer. @default unlimited */
      readonly times?: number | undefined
      /**
       * Skip waiting for the trigger to become hidden after the callback. Such a handler runs at most once per
       * action attempt, and once per assertion check. An action's later checks don't run it again while its trigger
       * stays visible; the action runs it again when it tries again, after its last check before input found the
       * target not ready or its input guard stopped the gesture before the page saw it. An assertion's check after
       * the callback runs without it, and a later check runs it again if its trigger is visible.
       * @default false
       */
      readonly noWaitAfter?: boolean | undefined
    } | undefined
  ): Effect.Effect<Declaration.Registration, PageError | Target.TargetGone | Deadline.Timeout, Scope.Scope | R>
  /**
   * Exposes a host function that this page's frames call as `window[name](...)`, while the registration lives.
   *
   * **Details**
   *
   * In the page, the function returns a promise. Its arguments cross by value, as an evaluation's result does, as they
   * are when the call is made, and are decoded by `arguments`; the handler's value is encoded by `result`, crosses as
   * an evaluation's argument does, and resolves the promise. A decoding failure or a failed handler rejects it with an
   * `Error` carrying the message; a defect or an interruption rejects it with a fixed message and is
   * logged. The function is in the main world of documents already open and of every document after, before their
   * own scripts, and not in workers. Removing it deletes it from open documents and rejects the calls still
   * waiting. A name the page or its context already exposes fails with `NameTaken`.
   * A document holds at most 4096 waiting calls per binding; the next one rejects. The name must be ASCII letters, digits, `_` or `$`, not starting with a digit (`/^[A-Za-z_$][\w$]*$/`), or the call fails with `InvalidInput`.
   *
   * A page restored from the back/forward cache catches up: a binding added while it was cached appears in it, and one
   * removed meanwhile is deleted. `page.back()` and `page.forward()` return once that is done, though they can return
   * before it while a dialog is open. After a restore the page starts itself, such as by `history.back()`, it happens
   * soon after, except on WebKit, where such a restore goes unnoticed and the page doesn't catch up. The restored
   * page's own `pageshow` runs first, so a binding added meanwhile isn't there yet.
   *
   * **Gotchas**
   *
   * A call reaches the handler even if its document goes away right after, as one made just before the page navigates
   * or its iframe is removed does. There is then no document to answer, so its promise doesn't settle. A document kept
   * in the back/forward cache gets the answer once its page is restored, whether the handler answered before or after,
   * except after a restore that goes unnoticed (above). Answers are kept for up to 64 departed documents of a binding.
   * Some calls made from a `pagehide` handler are still lost, as the browser doesn't deliver them:
   *
   * - when the page closes, all of them on Firefox and WebKit, and those of its iframes on Chromium
   * - when the page navigates, all of them on Chromium
   * - when an iframe navigates, those of a cross-site iframe on Chromium, and now and then on Firefox
   * - when an iframe is removed, those of a cross-site iframe on Firefox.
   *
   * A handler that fails while the calling document isn't there is logged, as the document may never come back. If its
   * page is restored, the promise rejects then.
   *
   * **Example** (Reading a value the test holds)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect, Schema } from "effect"
   *
   * const exposeAnswer = Effect.fn("exposeAnswer")(function*(page: Page.Page) {
   *   yield* page.exposeBinding(
   *     "answer",
   *     { arguments: Schema.Tuple([Schema.String]), result: Schema.Number },
   *     ([question]) => Effect.succeed(question.length)
   *   )
   *   yield* page.evaluateInMainWorld(() => (window as any).answer("why?"))
   * })
   * ```
   */
  exposeBinding<A extends ReadonlyArray<unknown>, B, E, R>(
    name: string,
    schemas: Binding.Schemas<A, B>,
    handler: Binding.Handler<NoInfer<A>, NoInfer<B>, E, R>
  ): Effect.Effect<Binding.Registration, Binding.BindingError | Target.TargetGone | Deadline.Timeout, Scope.Scope | R>
  /**
   * Runs a script in every new document of this page, before its own scripts, while the registration lives.
   *
   * **Details**
   *
   * The context's scripts run first, then the page's, in the order they were added; `after` names scripts that
   * must run before this one. On Chromium and Firefox, a document that opens while a script is still being added may
   * run it after scripts it would normally run before; once `addInitScript` returns, the order holds. A script added
   * to a page that has already loaded runs from the next document. On Chromium, an init script added or removed while
   * a cross-site (out-of-process) iframe's renderer is crashed takes effect from the next document after that frame
   * recovers (pre-crash scripts remain in force on the first recovery document). On Chromium and Firefox, some
   * same-origin iframes and popups load their first document without a run of its own. See `InitScript` for which,
   * and for the rest.
   *
   * **Example** (Ordering setup scripts)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const installHooks = Effect.fn("installHooks")(function*(page: Page.Page) {
   *   const helper = yield* page.addInitScript({ source: "window.__hooks = []" })
   *   yield* page.addInitScript(
   *     { source: "window.__hooks.push('ready')" },
   *     { after: [helper] }
   *   )
   * })
   * ```
   */
  addInitScript(
    script: InitScript.Source,
    options?: InitScript.Options | undefined
  ): Effect.Effect<
    InitScript.InitScript,
    Declaration.DeclarationError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope
  >
  /**
   * Adds a `<script>` element to the page's current document, returning it once it has loaded, run, or been
   * accepted: a URL's script loads, a classic inline script runs, and an inline module is accepted without waiting
   * for it to run.
   *
   * **When to use**
   *
   * Use to run a library or helper among the page's own scripts in the document that's already loaded; use
   * `addInitScript` for code that must run in every new document, before the page's scripts.
   *
   * **Details**
   *
   * The element is added from the page's main world, so the page's Content Security Policy applies: a script it
   * refuses fails with `RefusedByPolicy`, and a URL that doesn't load with `ResourceFailed`. Called right after
   * `goto`, before the page's HTML has given the document a root element, it waits for the parser to add one. See
   * `ScriptTag` for what the call waits for. The handle is the element, released with the scope.
   *
   * **Example** (Loading a library from a URL)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const withLodash = Effect.fn("withLodash")(function*(page: Page.Page) {
   *   yield* page.addScriptTag({ url: "https://cdn.example.com/lodash.min.js" })
   *   return yield* page.evaluateInMainWorld(() => typeof Reflect.get(window, "_"))
   * })
   * ```
   */
  addScriptTag(
    script: ScriptTag.Source,
    options?: ScriptTag.Options | undefined
  ): Effect.Effect<
    JSHandle.JSHandle<HTMLScriptElement>,
    PageError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope
  >
  /**
   * Adds a stylesheet to the page's current document, from CSS source, a URL, or a file, returning its element
   * once the stylesheet has loaded and its rules apply.
   *
   * **Details**
   *
   * The element is added from the page's main world, so the page's Content Security Policy applies: a stylesheet
   * it refuses fails with `RefusedByPolicy`, and a URL that doesn't load with `ResourceFailed`. Called right after
   * `goto`, before the page's HTML has given the document a root element, it waits for the parser to add one. See
   * `StyleTag` for the forms and what the call waits for. The handle is the element, released with the scope; the
   * element stays in the document.
   *
   * **Example** (Hiding a cookie banner before a screenshot)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const hideBanner = Effect.fn("hideBanner")(function*(page: Page.Page) {
   *   yield* page.addStyleTag({ source: "#cookie-banner { display: none }" })
   *   return yield* page.screenshot()
   * })
   * ```
   */
  addStyleTag(
    style: StyleTag.Source
  ): Effect.Effect<
    JSHandle.JSHandle<HTMLStyleElement | HTMLLinkElement>,
    PageError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope
  >
  /**
   * Overrides the given settings while the registration lives.
   *
   * **Details**
   *
   * A page's overrides take precedence over its context's. One call is one registration: if the backend can't
   * apply a field, the call fails with `Unsupported` before applying any (see `Emulation`).
   *
   * **Gotchas**
   *
   * - On Firefox, a dedicated worker's requests send the browser's own `user-agent` header, though its
   *   `navigator.userAgent` is emulated (`emulation.userAgent.dedicatedWorkerRequests`).
   * - A dedicated worker that's already running keeps the `navigator.userAgent` it started with; its languages and
   *   request headers follow a new or removed declaration.
   * - On Chromium, frames of one site can share a renderer process, which holds some settings for all of them. As a
   *   frame or page sharing it goes away, Chromium resets them, and Strider sends them again after: a script that
   *   runs in between sees the browser's own values, and runs even where JavaScript is disabled. Pages of one
   *   context that declare different locales, time zones, CPU slowdowns, or network conditions on themselves can
   *   share a renderer, where only one value applies.
   * - On Chromium, a frame or popup that shared a renderer already emulating the locale can run the first scripts of
   *   a document on another site without it.
   * - Settings may not cover what a page does in a `pagehide` handler. On Chromium, when a page or a cross-site iframe
   *   navigates, requests from `pagehide` can lack the extra headers and use the browser's own user agent. When the
   *   page navigates, scripts in `pagehide` can also read the browser's own language and color scheme. When the page
   *   navigates or closes, requests from `pagehide` can reach the server even under `network: "offline"`. On Firefox
   *   and WebKit, requests sent as the page closes go without `extraHTTPHeaders`.
   *
   * **Example** (A phone-sized viewport for one step)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const openMobileMenu = Effect.fn("openMobileMenu")(function*(page: Page.Page) {
   *   yield* Effect.scoped(Effect.gen(function*() {
   *     yield* page.emulate({ viewport: { width: 390, height: 844 } })
   *     yield* page.getByRole("button", { name: "Menu" }).click()
   *   }))
   * })
   * ```
   */
  emulate(
    settings: Emulation.Emulation
  ): Effect.Effect<
    Declaration.Registration,
    Declaration.DeclarationError | Target.TargetGone | Deadline.Timeout,
    Scope.Scope
  >
  /**
   * Brings the page to the front.
   *
   * **Details**
   *
   * A page in the background, such as a popup's opener, may render too few frames to act on, and actions on it
   * time out. A context with emulated focus, the default on Chromium, keeps every page rendering instead.
   *
   * **Gotchas**
   *
   * Fails with `Unsupported` on attached WebKit, whose inspector can't bring a page forward (`emulation.focus`).
   *
   * **Example** (Returning to the opener after a popup)
   *
   * ```ts import.meta.vitest
   * import { Page, Popup } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const keepShopping = Effect.fn("keepShopping")(function*(page: Page.Page) {
   *   const popups = yield* Popup.next(page)
   *   yield* page.getByRole("link", { name: "Size guide" }).click()
   *   yield* popups
   *   yield* page.activate
   *   yield* page.getByRole("button", { name: "Add to cart" }).click()
   * })
   * ```
   */
  readonly activate: Effect.Effect<void, PageError | Target.TargetGone | Deadline.Timeout>
  /**
   * Runs a full garbage collection in every frame of the page, returning once it has.
   *
   * **When to use**
   *
   * Use to check that something the page dropped, such as a removed element, is no longer reachable: hold it through
   * a `WeakRef`, drop it, collect, and read the reference again.
   *
   * **Details**
   *
   * Chromium collects in the page's process and in each process that holds one of its frames; stock WebKit collects
   * in the page's process, which holds every frame. Firefox has no protocol command for it, so the page calls
   * `TestUtils.gc()` in each frame, a global that Firefox gives its windows only with the pref
   * `dom.testing.testutils.enabled`. Every Firefox Strider launches sets it, so the page's own scripts can see
   * `TestUtils` there.
   *
   * **Gotchas**
   *
   * On Firefox, fails with `Unsupported` (`page.collectGarbage`) when a frame of the page has no `TestUtils`
   * global: the browser was started without that pref, as one Strider attached to may be, or the page's own script
   * removed it. A `WeakRef` keeps its target until the script that read it last has finished, so drop the
   * object and read the reference in separate evaluations.
   *
   * **Example** (Checking that a closed dialog leaves nothing behind)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const dialogIsReleased = Effect.fn("dialogIsReleased")(function*(page: Page.Page) {
   *   yield* page.evaluateInMainWorld(() => {
   *     const dialog = document.querySelector("dialog")
   *     if (dialog) Object.assign(globalThis, { released: new WeakRef(dialog) })
   *   })
   *   yield* page.getByRole("button", { name: "Close" }).click()
   *   yield* page.collectGarbage
   *   return yield* page.evaluateInMainWorld(() => {
   *     const released = Reflect.get(globalThis, "released") as WeakRef<object> | undefined
   *     return released?.deref() === undefined
   *   })
   * })
   * ```
   */
  readonly collectGarbage: Effect.Effect<void, PageError | Target.TargetGone | Deadline.Timeout>
  /**
   * Closes the page without running `beforeunload`, so no prompt opens.
   *
   * **Details**
   *
   * It is done once the browser reports the page ended, whether or not the browser has answered the command yet.
   * Closing a page that has already closed succeeds without sending another close; concurrent forced closes serialize
   * per page so once one succeeds, later calls do not resend (while a forced close still preempts a
   * `runBeforeUnload` close, and a queued forced close proceeds if an earlier close is refused). If the page hasn't
   * ended by the deadline, it fails with `Timeout`, and the browser goes on with the command, so the page may still
   * close.
   *
   * **Example** (Checking a second page, then closing it)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const helpTitle = Effect.fn("helpTitle")(function*(page: Page.Page) {
   *   const help = yield* page.context.newPage
   *   yield* help.goto("https://shop.example.com/help")
   *   const title = yield* help.title
   *   yield* help.close()
   *   return title
   * })
   * ```
   */
  close(): Effect.Effect<void, PageError | Target.TargetGone | Deadline.Timeout>
  /**
   * Closes the page, running its `beforeunload` handlers first when `runBeforeUnload` is `true`, and giving the
   * close the `reason` it is made for.
   *
   * **Details**
   *
   * - `reason` goes on the page's `PageClosed`, which `page.closed` reports and whose message quotes it. An
   *   operation the close interrupts that fails with `TargetGone` carrying `PageClosed`, such as an expectation still
   *   waiting, says why the page closed. Concurrent forced closes serialize per page so once one succeeds, later calls
   *   do not resend and the first successful close keeps its `reason`; closing a page that has already ended succeeds
   *   without sending another close.
   * - The prompt is decided as any dialog is: by the page's `Dialog.handle`, or else by its context's `dialogs`
   *   policy. `"dismiss"` and `"accept"` both leave; under `"leaveOpen"` the prompt stays open and the close times
   *   out.
   * - A handler that decides `stay` fails the close with `CloseCanceled` once the browser has ended the close, and
   *   the page stays usable: another close or a navigation can follow at once.
   * - On Chromium, a prompt can be shared with a navigation. If the prompt is accepted and the navigation
   *   ends with the page still open, a refused close fails with `CloseCanceled`.
   * - Browsers prompt only once the user has interacted with the page, so a page nobody has touched closes at once.
   * - `Unsupported` on WebKit (`close.runBeforeUnload`).
   *
   * **Example** (Keeping a page with unsaved changes open)
   *
   * ```ts import.meta.vitest
   * import { Dialog, Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const stayedOpen = Effect.fn("stayedOpen")(function*(page: Page.Page) {
   *   yield* Dialog.handle(page, Dialog.dismissAll)
   *   yield* page.getByLabel("Message").pressSequentially("Draft reply")
   *   return yield* page.close({ runBeforeUnload: true }).pipe(
   *     Effect.as(false),
   *     Effect.catchReason("PageError", "CloseCanceled", () => Effect.succeed(true))
   *   )
   * })
   * ```
   *
   * **Example** (Saying why a page closed)
   *
   * ```ts import.meta.vitest
   * import { Expect, Page } from "@usestrider/browser"
   * import { Effect, Fiber } from "effect"
   *
   * const closeWhileWaiting = Effect.fn("closeWhileWaiting")(function*(page: Page.Page) {
   *   const waiting = yield* page.getByText("Order confirmed").pipe(
   *     Expect.toBeVisible,
   *     Effect.forkChild
   *   )
   *   yield* page.close({ reason: "The order was canceled" })
   *   // Fails with TargetGone: Page gone: The page closed (by command: "The order was canceled"; Open a new page)
   *   return yield* Effect.exit(Fiber.join(waiting))
   * })
   * ```
   */
  close(options: {
    /**
     * Run the page's `beforeunload` handlers first, which can open a prompt.
     *
     * @default false
     */
    readonly runBeforeUnload?: boolean | undefined
    /**
     * Why the page is closed: the text its `PageClosed` carries and its message quotes.
     *
     * @default undefined
     */
    readonly reason?: string | undefined
  }): Effect.Effect<void, PageError | Target.TargetGone | Deadline.Timeout>
}

/**
 * Checks whether a value is a page.
 *
 * **Gotchas**
 *
 * It narrows to `ObservedPage`, whatever the page's access: get more with `inspect` or `control`.
 *
 * **Example** (Reading the title of a value that may be a page)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect, Option } from "effect"
 *
 * const titleOf = Effect.fn("titleOf")(function*(value: unknown) {
 *   if (!Page.isPage(value)) return Option.none<string>()
 *   const page = yield* value.inspect
 *   return Option.some(yield* page.title)
 * })
 * ```
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isPage = (u: unknown): u is ObservedPage => Predicate.hasProperty(u, TypeId)

/**
 * Reference to whether `evaluateInMainWorld` runs with a user gesture.
 *
 * @stability unstable
 * @category references
 * @since 0.1.0
 */
export const UserGesture: Context.Reference<boolean> = Context.Reference<boolean>(
  "@usestrider/browser/Page/UserGesture",
  { defaultValue: () => false }
)

/**
 * Makes each `evaluateInMainWorld` inside an effect run with a user gesture, for pages that require one, such as
 * to open a popup or start media.
 *
 * **Gotchas**
 *
 * On Firefox, a gesture the page used up, as by opening a file picker or a popup, isn't granted again by the next
 * evaluation with a gesture, which then runs without one, unless an evaluation without a gesture runs between them.
 *
 * **Example** (Starting a video)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const playVideo = Effect.fn("playVideo")(function*(page: Page.Page) {
 *   yield* page.evaluateInMainWorld(() => document.querySelector("video")?.play()).pipe(
 *     Page.withUserGesture
 *   )
 * })
 * ```
 *
 * @see {@link UserGesture} for the reference it sets
 *
 * @stability unstable
 * @category combinators
 * @since 0.1.0
 */
export const withUserGesture = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(self, UserGesture, true)

/**
 * Reason for a page that couldn't be set up for the access it was asked for.
 *
 * **Details**
 *
 * `step` names what failed, such as installing the isolated world.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class InitializationFailed
  extends Schema.Error<InitializationFailed>("@usestrider/browser/Page/InitializationFailed")({
    _tag: Schema.tag("InitializationFailed"),
    step: Schema.String,
    hint: Schema.String
  })
{
  override get message(): string {
    return `Page setup failed at ${this.step} (${this.hint})`
  }
}

/**
 * Reason for a close the page refused through `beforeunload`; the page stays usable.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class CloseCanceled extends Schema.Error<CloseCanceled>("@usestrider/browser/Page/CloseCanceled")({
  _tag: Schema.tag("CloseCanceled"),
  hint: Schema.String
}) {
  override get message(): string {
    return `The page refused to close (${this.hint})`
  }
}

/**
 * A `page.screenshot` call's main document was replaced before its native capture reply arrived, on Chromium or
 * Firefox.
 *
 * **Details**
 *
 * The capture is not retried, and the browser's outstanding command cannot be canceled. On Chromium, a capture
 * already sent returns this error only after its transparent background, if it asked for one, is reset. A caller
 * may explicitly capture the replacement document, but this error does not guarantee that a subsequent capture
 * will complete. An immediate explicit replacement capture completed
 * with the expected pixels and viewport dimensions in a controlled Chromium 155.0.8059.79 overlap.
 * Stock WebKit retains its existing behavior.
 *
 * **Example** (Skipping a screenshot the page navigated away from)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect, Option } from "effect"
 *
 * const snapshot = Effect.fn("snapshot")(function*(page: Page.Page) {
 *   return yield* page.screenshot().pipe(
 *     Effect.map(Option.some),
 *     Effect.catchReason("PageError", "CaptureInvalidated", () => Effect.succeedNone)
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category errors
 * @since 0.1.0
 */
export class CaptureInvalidated
  extends Schema.Error<CaptureInvalidated>("@usestrider/browser/Page/CaptureInvalidated")({
    _tag: Schema.tag("CaptureInvalidated"),
    document: Target.DocumentId,
    replacement: Target.DocumentId,
    hint: Schema.String
  })
{
  override get message(): string {
    return `Screenshot document ${this.document} was replaced by ${this.replacement} (${this.hint})`
  }
}

/**
 * Schema for the reasons a page operation can fail.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const PageErrorReason = Schema.Union([
  PageNavigation.NavigationFailed,
  PageNavigation.NavigationCanceled,
  PageNavigation.NavigationSuperseded,
  PageNavigation.BecameDownload,
  PageNavigation.NoContent,
  InitializationFailed,
  CloseCanceled,
  CaptureInvalidated,
  Reason.EvaluationThrown,
  Reason.NotSerializable,
  // A capture's element: none, or several (QUIRKS.md, Q126)
  Locator.NoMatch,
  Locator.StrictViolation,
  Reason.InvalidInput,
  Reason.NotPermitted,
  Reason.Unsupported,
  Reason.BackendFailure,
  Reason.ViewportMismatch,
  Reason.PromptBlocking,
  Reason.ResourceFailed,
  Reason.RefusedByPolicy
])

/**
 * The reasons a page operation can fail.
 *
 * @see [Open output](https://usestrider.dev/docs/versioning#open-outputs)
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type PageErrorReason = typeof PageErrorReason.Type

const PageErrorTypeId = "~@usestrider/browser/Page/PageError"

/**
 * Error for a page operation that failed: navigation, evaluation, capture, reads, or setting the page up.
 *
 * **Example** (Recovering from a failed navigation)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect, Option } from "effect"
 *
 * const tryOpen = Effect.fn("tryOpen")(function*(page: Page.Page, url: string) {
 *   return yield* page.goto(url).pipe(
 *     Effect.map(Option.some),
 *     Effect.catchReason("PageError", "NavigationFailed", () => Effect.succeedNone)
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category errors
 * @since 0.1.0
 */
export class PageError extends Schema.TaggedError<PageError>(PageErrorTypeId)("PageError", {
  operation: Schema.String,
  reason: PageErrorReason,
  diagnostics: Diagnostics.Diagnostics
}) {
  readonly [PageErrorTypeId] = PageErrorTypeId
  override get message(): string {
    return `${this.operation}: ${this.reason.message}`
  }
  override get cause(): unknown {
    return ReasonCause.of(this.reason)
  }
}

/**
 * Checks whether a value is a `PageError`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isPageError = (u: unknown): u is PageError => Predicate.hasProperty(u, PageErrorTypeId)
