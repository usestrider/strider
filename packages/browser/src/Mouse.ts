/**
 * Pointer input at coordinates, for interfaces such as canvases that locators can't reach.
 *
 * Input to one page is sent in order, one gesture at a time. Holding a button is scoped, and the button is released
 * on failure and interruption, as a held key is.
 *
 * Input goes to the element under its point, in the page or in a frame, a cross-site frame included, even one that
 * has just loaded and not drawn yet. While a button is held, mouse input goes to the frame that got the press, so a
 * release outside it still reaches it, until that frame goes away, or, for a cross-site frame on Chromium, loads
 * another document; the wheel goes by its point. A frame may be scaled, turned, or zoomed. Firefox can't map a point
 * into a frame that perspective or preserved 3D depth takes out of its plane, or one on a motion path whose automatic
 * angle it can't read: over a shape other than `path()`, at a corner of a path, or at a distance other than a length,
 * a percentage, or `calc()` of one of each. Input into such a cross-site frame, or into a cross-site frame inside one,
 * fails with `Unsupported`, and nothing is sent.
 *
 * @stability unstable
 * @since 0.1.0
 */
import type * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Deadline from "./Deadline.ts"
import * as Diagnostics from "./Diagnostics.ts"
import * as ReasonCause from "./internal/reasonCause.ts"
import type * as Keyboard from "./Keyboard.ts"
import type * as Pixels from "./Pixels.ts"
import * as Reason from "./Reason.ts"
import type * as Target from "./Target.ts"

/**
 * A point in CSS pixels from the viewport's top left corner.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Point {
  readonly x: Pixels.Css | number
  readonly y: Pixels.Css | number
}

/**
 * A mouse button. `"back"` and `"forward"` are the side buttons a page sees as `MouseEvent.button` 3 and 4. After
 * their mouse events, Chromium goes back or forward in the page's history, as with a real mouse, unless a `mouseup`
 * listener cancels the event; Firefox leaves the history alone. Stock WebKit can't send them
 * (`input.sideButtons`).
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Button = "left" | "right" | "middle" | "back" | "forward"

/**
 * Settings for moving the pointer.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface MoveOptions {
  /**
   * How many move events to send on the way, the last of them at the point.
   *
   * @default 1
   */
  readonly steps?: number | undefined
}

/**
 * Settings for clicking at a point.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface ClickOptions {
  /**
   * The button to click.
   *
   * @default "left"
   */
  readonly button?: Button | undefined
  /**
   * Clicks in a row: 2 is a double click.
   *
   * @default 1
   */
  readonly clickCount?: number | undefined
  /**
   * How many move events to send on the way from the pointer's position, the last of them at the point, before the
   * press.
   *
   * @default 1
   */
  readonly steps?: number | undefined
  /**
   * The modifiers the click has: exactly these, replacing the ones held, which are released before it and pressed
   * again after. Leave it out to carry the modifiers held; `[]` has none, even while Shift is held.
   *
   * @default the modifiers held
   */
  readonly modifiers?: ReadonlyArray<Keyboard.Modifier> | undefined
}

/**
 * A mouse button being held, released by `release` or when its scope closes.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface HeldButton {
  /**
   * Releases the button early. Running it again does nothing, and neither does closing the scope.
   *
   * **Example** (Dropping a dragged map pin)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const movePin = Effect.fn("movePin")(function*(page: Page.Page) {
   *   yield* Effect.scoped(Effect.gen(function*() {
   *     yield* page.mouse.move({ x: 200, y: 200 })
   *     const button = yield* page.mouse.hold("left")
   *     yield* page.mouse.move({ x: 320, y: 240 }, { steps: 8 })
   *     yield* button.release
   *     yield* page.getByRole("button", { name: "Save location" }).click()
   *   }))
   * })
   * ```
   */
  readonly release: Effect.Effect<void>
}

/**
 * The mouse of one page.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Mouse {
  /**
   * Where Strider last moved the pointer, in CSS pixels; `{ x: 0, y: 0 }` before any pointer input.
   *
   * **Example** (Putting the pointer back after a click)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const clickCorner = Effect.fn("clickCorner")(function*(page: Page.Page) {
   *   const before = yield* page.mouse.position
   *   yield* page.mouse.click({ x: 24, y: 24 })
   *   yield* page.mouse.move(before)
   * })
   * ```
   */
  readonly position: Effect.Effect<Point>
  /**
   * Moves the pointer to a point.
   *
   * **Gotchas**
   *
   * On Firefox, while a button pressed in a cross-site frame is held, a move outside that frame isn't sent: the
   * frame sees no moves there, and the release is sent at the pointer's last point inside the frame.
   *
   * **Example** (Hovering over a chart)
   *
   * ```ts import.meta.vitest
   * import { Expect, Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const hoverBar = Effect.fn("hoverBar")(function*(page: Page.Page) {
   *   yield* page.mouse.move({ x: 320, y: 180 }, { steps: 5 })
   *   yield* page.getByRole("tooltip").pipe(Expect.toBeVisible)
   * })
   * ```
   */
  move(
    to: Point,
    options?: MoveOptions | undefined
  ): Effect.Effect<void, MouseError | Target.TargetGone | Deadline.Timeout>
  /**
   * Moves the pointer to a point and clicks there, with no checks first: there is no element to check. When the
   * click has a modifier, which is one in its `modifiers` or, without `modifiers`, one held, it fails with
   * `Unsupported` on a backend whose pointer can't carry one (`input.pointerModifiers`), and with the `"back"` or `"forward"` button on one that can't send it
   * (`input.sideButtons`). After a back or forward click, Chromium goes back or forward in the page's history unless
   * a `mouseup` listener cancels the event.
   *
   * **Gotchas**
   *
   * A click that fails, or is cut short, after it may have pressed a button leaves that button's release to the next
   * gesture: when the browser didn't confirm the release, it is sent again before that gesture, which can deliver
   * one extra `mouseup` to a page that already got the first. On Chromium, a button pressed in a cross-site frame
   * isn't released again once that frame is gone or has loaded another document. Where Firefox refuses a
   * click after a navigation started in its page or iframe, or one above, the button is released at once. Where that
   * release succeeds, or the iframe that held the button is gone, none is left to the next gesture.
   *
   * A click whose `modifiers` left out held modifier keys released them before it; when it fails, it presses them
   * again at once, along with the button's release, rather than waiting for the next gesture.
   *
   * On Chromium, a click sent before the page has rendered is lost, and it still succeeds. `page.goto` returns at
   * commit by default, so a click straight after it can be lost: wait for `load` and for something on the page
   * first, or click a locator, which checks its element before it clicks.
   *
   * **Example** (Opening a canvas's context menu)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const deleteShape = Effect.fn("deleteShape")(function*(page: Page.Page) {
   *   yield* page.mouse.click({ x: 400, y: 300 }, { button: "right" })
   *   yield* page.getByRole("menuitem", { name: "Delete" }).click()
   * })
   * ```
   */
  click(
    at: Point,
    options?: ClickOptions | undefined
  ): Effect.Effect<void, MouseError | Target.TargetGone | Deadline.Timeout>
  /**
   * Presses a button at the pointer and holds it until the returned handle is released or its scope closes, so
   * moves meanwhile are a drag. The `"back"` and `"forward"` buttons fail with `Unsupported` on a backend that can't
   * send them (`input.sideButtons`).
   *
   * **Details**
   *
   * As a page closes, one that doesn't answer the button's release, as one whose script never yields, is waited for
   * at most 2 seconds.
   *
   * **Gotchas**
   *
   * On Firefox, while a button pressed in a cross-site frame is held, a move outside that frame isn't sent: the
   * frame sees no moves there, and the release is sent at the pointer's last point inside the frame.
   *
   * On stock WebKit, a button held while the viewport shrinks far enough past the pointer can't be released where
   * it is: the release is sent at the nearest point inside the viewport, so the page's `mouseup` arrives there.
   *
   * On macOS Chromium, wait at least 150 ms after pressing on selected text before the first held move to drag it.
   *
   * **Example** (Drawing a line on a canvas)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const drawLine = Effect.fn("drawLine")(function*(page: Page.Page) {
   *   yield* page.mouse.move({ x: 100, y: 100 })
   *   yield* Effect.scoped(Effect.gen(function*() {
   *     yield* page.mouse.hold("left")
   *     yield* page.mouse.move({ x: 220, y: 140 }, { steps: 12 })
   *   }))
   * })
   * ```
   */
  hold(button: Button): Effect.Effect<HeldButton, MouseError | Target.TargetGone | Deadline.Timeout, Scope.Scope>
  /**
   * Scrolls by a delta in CSS pixels, at the pointer's position.
   *
   * **Details**
   *
   * The wheel goes to what is under the pointer, even while a button is held, as a browser sends it, a cross-site
   * frame included.
   *
   * **Example** (Zooming a map with the wheel)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const zoomMap = Effect.fn("zoomMap")(function*(page: Page.Page) {
   *   yield* page.mouse.move({ x: 480, y: 320 })
   *   yield* page.mouse.wheel({ x: 0, y: -240 })
   * })
   * ```
   */
  wheel(delta: Point): Effect.Effect<void, MouseError | Target.TargetGone | Deadline.Timeout>
}

/**
 * Schema for the reasons a mouse operation can fail.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const MouseErrorReason = Schema.Union([
  Reason.InvalidInput,
  Reason.NotPermitted,
  Reason.Unsupported,
  Reason.BackendFailure
])

/**
 * The reasons a mouse operation can fail.
 *
 * @see [Open output](https://usestrider.dev/docs/versioning#open-outputs)
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type MouseErrorReason = typeof MouseErrorReason.Type

const MouseErrorTypeId = "~@usestrider/browser/Mouse/MouseError"

/**
 * Error for a mouse operation that failed.
 *
 * @stability unstable
 * @category errors
 * @since 0.1.0
 */
export class MouseError extends Schema.TaggedError<MouseError>(MouseErrorTypeId)("MouseError", {
  operation: Schema.String,
  reason: MouseErrorReason,
  diagnostics: Diagnostics.Diagnostics
}) {
  readonly [MouseErrorTypeId] = MouseErrorTypeId
  override get message(): string {
    return `${this.operation}: ${this.reason.message}`
  }
  override get cause(): unknown {
    return ReasonCause.of(this.reason)
  }
}

/**
 * Checks whether a value is a `MouseError`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isMouseError = (u: unknown): u is MouseError => Predicate.hasProperty(u, MouseErrorTypeId)
