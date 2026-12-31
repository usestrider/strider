/**
 * Keys sent to whatever has focus, for what an action on a locator can't express.
 *
 * Input to one page is sent in order, one gesture at a time. Holding a key is scoped: the key is released when the
 * handle's `release` runs or its scope closes, on failure and interruption too, so a step that fails never leaves
 * Shift held down.
 *
 * @stability unstable
 * @since 0.1.0
 */
import type * as Duration from "effect/Duration"
import type * as Effect from "effect/Effect"
import * as Predicate from "effect/Predicate"
import type * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Deadline from "./Deadline.ts"
import * as Diagnostics from "./Diagnostics.ts"
import * as ReasonCause from "./internal/reasonCause.ts"
import * as Reason from "./Reason.ts"
import type * as Target from "./Target.ts"

/**
 * Schema for a key name: a key value, such as `"Enter"`, `"a"`, or `"ArrowDown"`, or a key's code, such as
 * `"ControlRight"`, `"Numpad1"`, or `"KeyW"`, as `Keyboard.Key` describes.
 *
 * **Example** (Steering with the keys a game reads by place)
 *
 * ```ts import.meta.vitest
 * import { Keyboard, Page } from "@usestrider/browser"
 * import { Effect, Schema } from "effect"
 *
 * const forward = Schema.decodeUnknownSync(Keyboard.Key)("KeyW")
 *
 * const steer = Effect.fn("steer")(function*(page: Page.Page) {
 *   yield* page.keyboard.press(forward)
 *   yield* page.keyboard.press("ShiftRight")
 *   yield* page.keyboard.press("Numpad8")
 * })
 * ```
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Key = Schema.String.pipe(Schema.brand("~@usestrider/browser/Keyboard/Key"))

/**
 * A key name: a key value from the UI Events `key` list, such as `"Enter"`, `"a"`, or `"ArrowDown"`, or a key's
 * place on the keyboard, as its UI Events `code`, such as `"ControlRight"`, `"Numpad1"`, or `"KeyW"`.
 *
 * **Details**
 *
 * A key value or a character names what is typed, wherever the layout has it. A code names a place: the key the
 * page gets is what the context's layout types there, so `"KeyW"` types `w` on `us` and `z` on `fr`, and its
 * Shift character when Shift is held. `"Shift"`, `"Control"`, `"Alt"`, and `"Meta"` are the left-hand keys, the
 * same as `"ShiftLeft"` and the rest; `"ShiftRight"` and the others name the right-hand ones. The numeric keypad
 * types with Num Lock on: `"Numpad1"` types `1`, and `"NumpadEnter"` is an Enter. The audio and media keys
 * (`"AudioVolumeMute"`, `"AudioVolumeDown"`, `"AudioVolumeUp"`, `"MediaTrackNext"`, `"MediaTrackPrevious"`,
 * `"MediaPlayPause"`) are their own key values. Each key event's `location` says where its key is: left, right,
 * numpad, or standard.
 *
 * **Gotchas**
 *
 * - Only Chromium sends the media keys; Firefox and WebKit refuse them with `Unsupported` (`input.mediaKeys`).
 * - Firefox and WebKit send a character rather than a place, so a code whose character, with Shift held or not, a
 *   US keyboard has elsewhere fails there with `Unsupported` (`input.keyboardLayout`): `"KeyQ"` on `fr`, which types
 *   `a`, or `"Digit2"` with Shift on `de`, which types `"`. WebKit has no keypad Enter, and refuses `"NumpadEnter"`
 *   the same way.
 * - On Firefox, `"NumpadEnter"` reports its `location` as left (1), as WebDriver's own key table places it.
 * - Firefox and WebKit can't hold both sides of a modifier: a hold or press of `"ShiftRight"` while `"ShiftLeft"` is
 *   held or asked for as a modifier (`{ modifiers: ["Shift"] }`), or the reverse, fails with `Unsupported`
 *   (`input.modifierSides`) before anything is sent. A press given `modifiers` releases the held modifier keys its
 *   list leaves out first, so `"ShiftRight"` with `{ modifiers: [] }` while `"ShiftLeft"` is held is sent.
 *
 * **Example** (Steering with the keys a game reads by place)
 *
 * ```ts import.meta.vitest
 * import { Keyboard, Page } from "@usestrider/browser"
 * import { Effect, Schema } from "effect"
 *
 * const forward = Schema.decodeUnknownSync(Keyboard.Key)("KeyW")
 *
 * const steer = Effect.fn("steer")(function*(page: Page.Page) {
 *   yield* page.keyboard.press(forward)
 *   yield* page.keyboard.press("ShiftRight")
 *   yield* page.keyboard.press("Numpad8")
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Key = typeof Key.Type

/**
 * A modifier key.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Modifier = "Alt" | "Control" | "Meta" | "Shift"

/**
 * A keyboard layout, from Unicode CLDR's Windows layouts: which key, with which modifiers, types each character.
 *
 * **Details**
 *
 * `us` is the default (`UserContext.Options.keyboardLayout`); `uk`, `de`, `fr`, `es`, and `it` are the common
 * European ones. A character the layout types with Shift or AltGr is typed with them held. One that only a dead
 * key reaches is typed as the dead key, then the key it combines with. One the layout has no key for is typed as
 * a key of its own, with an empty `code`. The page sees the layout's `key` and `code` (on Firefox, only the
 * `key`); the browser's own layout doesn't change.
 *
 * **Gotchas**
 *
 * WebKit types characters and named keys, not a layout's physical keys, so a character that needs a dead key fails
 * there with `Unsupported` (`input.keyboardLayout`).
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Layout = "us" | "uk" | "de" | "fr" | "es" | "it"

/**
 * Settings for pressing one key.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface PressOptions {
  /**
   * The modifiers the press has: exactly these, replacing the ones held, which are released before it and pressed
   * again after. Leave it out to carry the modifiers held; `[]` has none, even while Shift is held. A character its
   * layout types with Shift, such as `"A"`, still gets Shift.
   *
   * @default the modifiers held
   */
  readonly modifiers?: ReadonlyArray<Modifier> | undefined
}

/**
 * Settings for typing text one key at a time.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface TypeOptions {
  /**
   * The pause between keys, as a non-negative duration that fits in finite milliseconds.
   *
   * @default 0
   */
  readonly delay?: Duration.Input | undefined
}

/**
 * A key being held, released by `release` or when its scope closes.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface HeldKey {
  /**
   * Releases the key early. Running it again does nothing, and neither does closing the scope.
   *
   * **Example** (Releasing Shift before the next click)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const selectAndAdd = Effect.fn("selectAndAdd")(function*(page: Page.Page) {
   *   yield* Effect.scoped(Effect.gen(function*() {
   *     const shift = yield* page.keyboard.hold("Shift")
   *     yield* page.getByRole("option", { name: "Pears" }).click()
   *     yield* shift.release
   *     yield* page.getByRole("button", { name: "Add to cart" }).click()
   *   }))
   * })
   * ```
   */
  readonly release: Effect.Effect<void>
}

/**
 * The keyboard of one page.
 *
 * **Gotchas**
 *
 * On Chromium, a key goes to the page only and runs none of the browser's shortcuts: `F5` doesn't reload,
 * `Alt+ArrowLeft` doesn't go back, and `Escape` doesn't leave fullscreen or release pointer lock. Use `page.reload`
 * and `page.back`, and `document.exitFullscreen()` or `document.exitPointerLock()` in the page. Firefox and WebKit do
 * leave fullscreen on `Escape`.
 *
 * Editing shortcuts are those of the browser's system, so on macOS `Meta+a` selects all, and `Control+a` moves the
 * caret to the start of the paragraph. On Chromium there, a shortcut held with `Meta`, `Control`, or `Alt` edits as
 * on a Mac keyboard, matched by the character, on any layout. Also there, `Home` and `End` alone move the caret along
 * the line, as on other systems, and `PageUp` and `PageDown` alone scroll and leave the caret, as on a Mac. Copying
 * in a headed browser writes to the machine's clipboard.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Keyboard {
  /**
   * Presses and releases one key: a key value such as `"Enter"`, one character, or a key's code such as
   * `"ControlRight"` or `"Numpad1"` (`Keyboard.Key`). Anything else fails with `InvalidInput`.
   *
   * **Details**
   *
   * `"Shift"`, `"Control"`, `"Alt"`, and `"Meta"` press the left-hand keys. The numeric keypad types with Num Lock
   * on, so `"Numpad1"` types `1`. A letter's code types what the context's layout puts there.
   *
   * **Gotchas**
   *
   * When the pressed key's own `keydown` handler closes the page, the press completes on Chromium. On Firefox and
   * stock WebKit it can fail with `TargetGone`, though the page got the key, since the page goes before the key's
   * release. A page that closes on a modifier or a dead key pressed before it fails the press.
   *
   * **Example** (Closing a menu with Escape)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const closeMenu = Effect.fn("closeMenu")(function*(page: Page.Page) {
   *   yield* page.getByRole("button", { name: "Account" }).click()
   *   yield* page.keyboard.press("Escape")
   * })
   * ```
   *
   * @default `"Shift"`, `"Control"`, `"Alt"`, and `"Meta"` press the left-hand keys; the keypad types with Num Lock on
   */
  press(
    key: Key | string,
    options?: PressOptions | undefined
  ): Effect.Effect<void, KeyboardError | Target.TargetGone | Deadline.Timeout>
  /**
   * Types text one key at a time, with key events for each character.
   *
   * **Details**
   *
   * An invalid `delay` fails with `KeyboardError` and `InvalidInput` before any key is sent.
   *
   * **Example** (Typing a PIN slowly)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect, Redacted } from "effect"
   *
   * const enterPin = Effect.fn("enterPin")(
   *   function*(page: Page.Page, pin: Redacted.Redacted<string>) {
   *     yield* page.getByLabel("PIN").click()
   *     yield* page.keyboard.pressSequentially(pin, { delay: "100 millis" })
   *   }
   * )
   * ```
   */
  pressSequentially(
    text: string | Redacted.Redacted<string>,
    options?: TypeOptions | undefined
  ): Effect.Effect<void, KeyboardError | Target.TargetGone | Deadline.Timeout>
  /**
   * Inserts text without key events, as an input method would, into the focused element, in whichever frame
   * holds the focus.
   *
   * **Details**
   *
   * The page gets a cancelable `beforeinput` (`insertText`, with the whole text) and then `input`; a page that
   * cancels the `beforeinput` gets nothing inserted. An element with an `EditContext`, on Chromium, gets
   * `textupdate` with the text instead, and no `beforeinput`. A newline goes into a textarea or a contenteditable
   * element as a line break, and never submits a form. An input drops it, so `"\n"` alone over selected text removes
   * that text. Chromium inserts the text with its own command. Firefox and stock WebKit insert it with the page's
   * editing command (`execCommand("insertText")`).
   *
   * Chromium's command takes text that is exactly `"\n"` as pressing Enter. There, where the focus is on an input,
   * in a frame or a shadow root as anywhere, Strider inserts `"\r\n"`, the same line break, and the page's
   * `beforeinput` carries that.
   *
   * **Gotchas**
   *
   * - Firefox's editing command fires no `beforeinput`, so on Firefox Strider dispatches it itself, and it is
   *   untrusted: its `isTrusted` is `false`.
   * - On Chromium, `"\n"` alone is also inserted as `"\r\n"` where Strider can't tell what has the focus, as while a
   *   navigation is pending.
   * - Stock WebKit can't say which frame an `embed` holds when it shows another site's document, or which an `object`
   *   or `embed` in a shadow root holds. There Strider inserts into the child frame that says it has the focus, and
   *   where none does, as may happen when the page's window has no system focus, the call fails with
   *   `Reason.Unsupported` (`frames.contentFrame`). So does a focused `embed` that shows no document, in a shadow root
   *   or on a page with another site's frame.
   * - Stock WebKit can't say which element has the focus inside a closed shadow root. Where the focus may be in a
   *   frame in one and no child frame says it has it, the call fails with `Reason.Unsupported`
   *   (`frames.contentFrame`), unless the element holding the root takes text itself or is the body. There the
   *   editing command runs in the document holding the root, where it may insert nothing, or change what that
   *   document still has selected.
   *
   * **Example** (Entering text an input method composes)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const searchInJapanese = Effect.fn("searchInJapanese")(function*(page: Page.Page) {
   *   yield* page.getByRole("searchbox").click()
   *   yield* page.keyboard.insertText("東京")
   * })
   * ```
   */
  insertText(
    text: string | Redacted.Redacted<string>
  ): Effect.Effect<void, KeyboardError | Target.TargetGone | Deadline.Timeout>
  /**
   * Holds a key down until the returned handle is released or its scope closes. Input sent meanwhile carries it,
   * so a click while Shift is held is a Shift-click.
   *
   * **Details**
   *
   * As a page closes, one that doesn't answer the key's release, as one whose script never yields, is waited for
   * at most 2 seconds.
   *
   * **Gotchas**
   *
   * A gesture given `modifiers` carries exactly those: a held modifier key its list leaves out is released before
   * the gesture and pressed again after, so `{ modifiers: [] }` makes a plain click while Shift is held. Holding
   * one side of a modifier while its other side is held fails with `Unsupported` on Firefox and WebKit
   * (`input.modifierSides`); a gesture whose `modifiers` leave the held side out isn't refused.
   *
   * **Example** (Selecting several options with Shift held)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const selectRange = Effect.fn("selectRange")(function*(page: Page.Page) {
   *   yield* Effect.scoped(Effect.gen(function*() {
   *     yield* page.keyboard.hold("Shift")
   *     yield* page.getByRole("option", { name: "Apples" }).click()
   *     yield* page.getByRole("option", { name: "Pears" }).click()
   *   }))
   * })
   * ```
   */
  hold(key: Key | string): Effect.Effect<HeldKey, KeyboardError | Target.TargetGone | Deadline.Timeout, Scope.Scope>
}

/**
 * Schema for the reasons a keyboard operation can fail.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const KeyboardErrorReason = Schema.Union([
  Reason.InvalidInput,
  Reason.NotPermitted,
  Reason.Unsupported,
  Reason.BackendFailure
])

/**
 * The reasons a keyboard operation can fail.
 *
 * @see [Open output](https://usestrider.dev/docs/versioning#open-outputs)
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type KeyboardErrorReason = typeof KeyboardErrorReason.Type

const KeyboardErrorTypeId = "~@usestrider/browser/Keyboard/KeyboardError"

/**
 * Error for a keyboard operation that failed.
 *
 * **Example** (Pressing a shortcut from configuration)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const pressShortcut = Effect.fn("pressShortcut")(
 *   function*(page: Page.Page, key: string) {
 *     yield* page.keyboard.press(key).pipe(
 *       Effect.catchReason(
 *         "KeyboardError",
 *         "InvalidInput",
 *         (invalid) => Effect.logWarning(invalid.hint)
 *       )
 *     )
 *   }
 * )
 * ```
 *
 * @stability unstable
 * @category errors
 * @since 0.1.0
 */
export class KeyboardError extends Schema.TaggedError<KeyboardError>(KeyboardErrorTypeId)("KeyboardError", {
  operation: Schema.String,
  reason: KeyboardErrorReason,
  diagnostics: Diagnostics.Diagnostics
}) {
  readonly [KeyboardErrorTypeId] = KeyboardErrorTypeId
  override get message(): string {
    return `${this.operation}: ${this.reason.message}`
  }
  override get cause(): unknown {
    return ReasonCause.of(this.reason)
  }
}

/**
 * Checks whether a value is a `KeyboardError`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isKeyboardError = (u: unknown): u is KeyboardError => Predicate.hasProperty(u, KeyboardErrorTypeId)
