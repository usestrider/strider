/**
 * Emulated settings: viewport, locale, time zone, media features, network conditions, and more.
 *
 * The same settings have two lifetimes. `UserContext.Options.emulation` holds them for a context's whole life, and
 * `emulate(settings)` on a page or context holds them until its registration is removed. Fields you leave unset are
 * untouched. Removing an override restores the previous value when it's known and your access allows, and a page's
 * overrides win over its context's.
 *
 * On Chromium, releasing the last viewport override clears emulation and waits for the original renderer dimensions
 * within a fresh `Deadline.DefaultBudget` (30 seconds by default). It measures in an isolated world; page-defined
 * globals cannot supply the dimensions. A missing baseline does not prevent applying a viewport. If the original
 * dimensions are unknown, a restore fails, or the wait reaches its deadline, cleanup logs a warning and continues
 * without failing the scope. An ended session is quiet. A native window resize or navigation during the override
 * can prevent verification of the original dimensions. Closing a context removes it with its pages, so its
 * `UserContext.Options.emulation` isn't restored first, and the close doesn't wait; a context handed off and left
 * open restores it.
 *
 * @stability unstable
 * @since 0.1.0
 */
import type * as Duration from "effect/Duration"
import * as Schema from "effect/Schema"
import * as TimeZone from "./internal/timeZone.ts"

/**
 * Schema for a BCP 47 locale, such as `de-DE`.
 *
 * **Details**
 *
 * It decodes a string that `Intl.getCanonicalLocales` accepts as one language tag, and keeps it as written. `"de-DE"`
 * and `"zh-Hant-TW"` pass; `"not a locale"` and `""` fail.
 *
 * **Example** (Checking a string)
 *
 * ```ts import.meta.vitest
 * import { Emulation } from "@usestrider/browser"
 * import { Result, Schema } from "effect"
 *
 * const ok = Emulation.Locale.make("de-DE") // an Emulation.Locale
 * const bad = Schema.decodeUnknownResult(Emulation.Locale)("not a locale") // a failed Result
 * console.log(ok, Result.isFailure(bad))
 * ```
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Locale = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter(
      (input: string) => {
        try {
          return Intl.getCanonicalLocales(input).length === 1
        } catch {
          return false
        }
      },
      { expected: "a BCP 47 language tag, such as de-DE" }
    )
  ),
  Schema.brand("~@usestrider/browser/Emulation/Locale")
)

/**
 * A BCP 47 locale, such as `de-DE`.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Locale = typeof Locale.Type

/**
 * Schema for a time zone: an IANA name, such as `Europe/Berlin`, or a UTC offset, such as `+10:00`.
 *
 * **Details**
 *
 * It decodes a name from the IANA time zone database, release 2026c, matched without regard to ASCII case, links such
 * as `Asia/Calcutta` and `US/Pacific` included; or a UTC offset, written `+HH:MM`, `+HHMM`, `+HH`, or
 * `GMT+HH:MM`, or with a minus sign, up to 23:59 either way. It keeps the zone as written, and every runtime
 * accepts the same zones. `"Asia/Tokyo"`, `"UTC"`, `"-05:30"`, and `"GMT+10:00"` pass; `"Mars/Olympus"` and
 * `"+24:00"` fail.
 *
 * **Gotchas**
 *
 * - A browser is sent the zone in the form it takes: Chromium an offset as `GMT+10:00`, and Firefox an offset
 *   as `+10:00` and a link as the name it resolves to, such as `Asia/Kolkata` for `Asia/Calcutta`.
 * - A browser whose own time zone data lacks a newer name refuses it, as invalid input.
 *
 * **Example** (Checking a string)
 *
 * ```ts import.meta.vitest
 * import { Emulation } from "@usestrider/browser"
 * import { Result, Schema } from "effect"
 *
 * const ok = Emulation.TimeZoneId.make("Europe/Berlin") // an Emulation.TimeZoneId
 * const offset = Emulation.TimeZoneId.make("GMT+10:00") // an Emulation.TimeZoneId
 * const bad = Schema.decodeUnknownResult(Emulation.TimeZoneId)("Mars/Olympus") // a failed Result
 * console.log(ok, offset, Result.isFailure(bad))
 * ```
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const TimeZoneId = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter(
      (input: string) => TimeZone.parse(input) !== undefined,
      { expected: "an IANA time zone, such as Europe/Berlin, or a UTC offset, such as +10:00" }
    )
  ),
  Schema.brand("~@usestrider/browser/Emulation/TimeZoneId")
)

/**
 * A time zone: an IANA name, such as `Europe/Berlin`, or a UTC offset, such as `+10:00`.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type TimeZoneId = typeof TimeZoneId.Type

/**
 * The viewport, in CSS pixels.
 *
 * **Details**
 *
 * On Chromium, the page's screen takes the viewport's size too: `screen.width`, `screen.height`, `availWidth`, and
 * `availHeight` read the viewport's width and height. A mobile viewport also turns the screen by its shape, landscape
 * at 90 degrees when it is wider than tall and portrait at 0 otherwise, which `screen.orientation` and
 * `window.orientation` report, and a change of viewport that turns it fires `orientationchange`. Firefox and stock
 * WebKit leave the screen at the real one's size.
 *
 * Launched stock WebKit sizes a native window and confirms the page dimensions immediately and on resize
 * events for up to five seconds, capped by the operation deadline. A final measurement at that limit can still
 * succeed; otherwise `Reason.ViewportMismatch` records requested and measured sizes. A confirmation is an
 * observation, and later window-manager or user changes can change the size again.
 *
 * Failed changes attempt confirmed restoration under a separate five-second cleanup budget; restoration
 * failure remains visible as a defect alongside the original failure. Ordinary scope release is non-failing:
 * confirmed gone pages need no restoration, and other release failures produce warnings. Cleanup reserves its
 * final second for measurement within the same five-second budget. Creation defaults are confirmed when a
 * page is created by an operation. Strider applies a popup's declared viewport as it discovers the window
 * and attempts to confirm it before operations on the popup proceed. Confirmation failures produce a warning.
 * On WebKitGTK the opener can read a viewport of 0 by 0 synchronously after `window.open("about:blank")`
 * while the native window is still opening.
 *
 * A popup gets its context's viewport. On headless Linux and macOS Chromium, a popup whose opener gave `window.open`
 * both a `width` and a `height` (or `innerWidth` and `innerHeight`), and whose window confirms that size, keeps that
 * size instead, with the viewport's `deviceScaleFactor` and `mobile`; a call naming one side only, a size the browser
 * clamped, or a headed or unmeasured platform gives it the context's viewport. A viewport declared on the popup
 * itself sizes it. On Firefox a popup always gets its context's viewport.
 *
 * **Example** (A phone-sized page)
 *
 * ```ts import.meta.vitest
 * import { Browser } from "@usestrider/browser"
 *
 * const phonePage = Browser.newPage({
 *   emulation: {
 *     viewport: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true }
 *   }
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Viewport {
  readonly width: number
  readonly height: number
  /**
   * Device pixels per CSS pixel: what a page reports as `devicePixelRatio`, and the screenshot pixels per CSS pixel.
   * Stock WebKit sets it only as a context is created, from the viewport given to `newContext` or `newPage`, and in
   * whole numbers: a fractional scale, or a later viewport at another, fails with `Unsupported`
   * (`emulation.viewport.deviceScaleFactor`).
   *
   * **Gotchas**
   *
   * - On stock WebKit, removing a viewport can't be refused, so when a page's or context's viewport is removed and a
   *   broader one at another scale comes back into force, the page keeps the scale its context was created with.
   *
   * @default 1
   */
  readonly deviceScaleFactor?: number | undefined
  /**
   * Whether the page is told it is on a mobile device, which changes viewport meta handling and, on Chromium, gives
   * the screen an orientation that follows the viewport's shape.
   *
   * @default false
   */
  readonly mobile?: boolean | undefined
}

/**
 * Emulated CSS media type and features.
 *
 * **Details**
 *
 * Check the capability for the field you use: `emulation.media.type`, `emulation.media.colorScheme`,
 * `emulation.media.reducedMotion`, `emulation.media.forcedColors`, or `emulation.media.contrast`.
 * Launched stock WebKit reports `emulation.media` as `partial`. It supports media type, color scheme,
 * reduced motion, and contrast values `"more"` and `"noPreference"`. It refuses forced colors and the
 * other contrast values with `Unsupported` before any overrides in the call are applied.
 *
 * **Example** (Emulating dark mode when supported)
 *
 * ```ts import.meta.vitest
 * import { Browser, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const emulateDarkMode = Effect.fn("emulateDarkMode")(function*(page: Page.Page) {
 *   const browser = yield* Browser.Browser
 *   const capabilities = yield* browser.capabilities
 *   if (capabilities.has("emulation.media.colorScheme")) {
 *     yield* page.emulate({ media: { colorScheme: "dark" } })
 *   }
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Media {
  readonly type?: "screen" | "print" | undefined
  readonly colorScheme?: "light" | "dark" | "noPreference" | undefined
  readonly reducedMotion?: "reduce" | "noPreference" | undefined
  readonly forcedColors?: "active" | "none" | undefined
  readonly contrast?: "more" | "less" | "custom" | "noPreference" | undefined
}

/**
 * Emulated download and upload rates in bytes per second and the added network latency.
 *
 * **Details**
 *
 * Both rates must be finite and non-negative. Zero is valid. An invalid rate fails with `InvalidInput`
 * before the network conditions are applied.
 *
 * **Example** (Loading over a slow connection)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const slowLoad = Effect.fn("slowLoad")(function*(page: Page.Page) {
 *   yield* page.emulate({
 *     network: { download: 50_000, upload: 20_000, latency: "400 millis" }
 *   })
 *   yield* page.goto("https://shop.example.com")
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface NetworkConditions {
  readonly download: number
  readonly upload: number
  /**
   * The simulated network latency, as a non-negative duration that fits in finite milliseconds. An invalid latency
   * fails with `InvalidInput` before the network conditions are applied.
   */
  readonly latency: Duration.Input
}

/**
 * An emulated position, in degrees and metres.
 *
 * **Details**
 *
 * Latitude is a finite number in `[-90, 90]` and longitude is a finite number
 * in `[-180, 180]`. If supplied, accuracy is a finite number at least 0.
 *
 * **Example** (Finding stores near Berlin)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const nearBerlin = Effect.fn("nearBerlin")(function*(page: Page.Page) {
 *   yield* page.context.grant(["geolocation"], { origin: "https://shop.example.com" })
 *   yield* page.emulate({ geolocation: { latitude: 52.52, longitude: 13.405 } })
 *   yield* page.goto("https://shop.example.com/stores")
 *   yield* page.getByRole("button", { name: "Stores near me" }).click()
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Geolocation {
  readonly latitude: number
  readonly longitude: number
  /**
   * Accuracy in metres.
   *
   * @default 0
   */
  readonly accuracy?: number | undefined
}

/**
 * The user-agent client hints that describe an emulated `userAgent`: what Chromium sends in the `Sec-CH-UA-*` request
 * headers and reports in `navigator.userAgentData`.
 *
 * **Details**
 *
 * The brands, the `Sec-CH-UA` header's list, stay the browser's own. Each device in `Device.descriptors` that Chrome
 * DevTools gives hints for carries them.
 *
 * **Example** (Emulating an Android phone's hints)
 *
 * ```ts import.meta.vitest
 * import { Browser } from "@usestrider/browser"
 *
 * const android = Browser.newPage({
 *   emulation: {
 *     userAgent:
 *       "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Mobile Safari/537.36",
 *     clientHints: {
 *       platform: "Android",
 *       platformVersion: "14",
 *       model: "Pixel 8",
 *       mobile: true
 *     }
 *   }
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface ClientHints {
  /** The operating system, such as `"Android"`, `"iOS"`, `"Windows"`, or `"macOS"` (`Sec-CH-UA-Platform`). */
  readonly platform: string
  /**
   * The operating system's version (`Sec-CH-UA-Platform-Version`).
   *
   * @default ""
   */
  readonly platformVersion?: string | undefined
  /**
   * The CPU architecture, such as `"arm"` or `"x86"` (`Sec-CH-UA-Arch`).
   *
   * @default ""
   */
  readonly architecture?: string | undefined
  /**
   * The device's model (`Sec-CH-UA-Model`).
   *
   * @default ""
   */
  readonly model?: string | undefined
  /** Whether the device is a phone or other mobile device (`Sec-CH-UA-Mobile`). */
  readonly mobile: boolean
}

/**
 * Settings to emulate; unset fields are untouched.
 *
 * **Details**
 *
 * One call is one registration: removing it, or closing its scope, removes every field it set. Each field is
 * a capability named for it (`emulation.viewport`, `emulation.media`, …); the call fails with `Unsupported`
 * naming the first the backend can't apply, before anything is applied. Most fields apply to a loaded page at
 * once; JavaScript and touch handlers apply at its next document.
 *
 * - Firefox can't emulate `media`, `touch`, `clientHints`, a mobile `viewport`, network throttling, a CPU slowdown, or an
 *   unavailable position. It turns scripts off (`javaScript`) only when launched with
 *   `Firefox.LaunchOptions.allowSystemAccess`, through its own per-tab switch.
 * - WebKit can emulate only `extraHTTPHeaders`, some {@link Media} fields, `javaScript: "enabled"`, and a `viewport`, which sizes the
 *   window, not mobile, and at the device scale its context was created with (`deviceScaleFactor`). It refuses `javaScript: "disabled"`
 *   (`emulation.javaScript.disabled`): with scripts off, it gives the page no script context, so nothing can read or
 *   act on it. Attached, it can emulate nothing.
 * - Firefox blocks service workers only in a new context's options; WebKit can't block them.
 * - Chromium can emulate every field.
 *
 * **Gotchas**
 *
 * Settings may not cover what a page does in a `pagehide` handler. On Chromium, when a page or a cross-site iframe
 * navigates, requests from `pagehide` can lack the extra headers and use the browser's own user agent. When the page
 * navigates, scripts in `pagehide` can also read the browser's own language and color scheme. When the page navigates
 * or closes, requests from `pagehide` can reach the server even under `network: "offline"`. On Firefox and WebKit,
 * requests sent as the page closes go without `extraHTTPHeaders`.
 *
 * **Example** (Sending headers for a context's life)
 *
 * ```ts import.meta.vitest
 * import { Browser } from "@usestrider/browser"
 *
 * const tenantPage = Browser.newPage({
 *   emulation: { extraHTTPHeaders: { "X-Tenant": "demo" } }
 * })
 * ```
 *
 * **Example** (Going dark and offline for one step)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const offlineDark = Effect.fn("offlineDark")(function*(page: Page.Page) {
 *   yield* page.emulate({ media: { colorScheme: "dark" }, network: "offline" })
 *   yield* page.reload()
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Emulation {
  /**
   * Extra headers for requests initiated by the page, including navigation and subresources.
   * Names are case-insensitive; values must be HTTP field values. Each registration replaces the
   * map within its scope: page headers merge over context headers, with page values winning.
   * An empty page map retains context headers. Removing a registration restores the previous map. Route request overrides take precedence.
   * Header order is not guaranteed. Unset, no extra headers are configured. A context's headers reach its
   * service and shared workers' requests on Chromium only (`network.serviceWorkers`).
   */
  readonly extraHTTPHeaders?: Readonly<Record<string, string>> | undefined
  readonly viewport?: Viewport | undefined
  readonly userAgent?: string | undefined
  /**
   * The client hints that describe `userAgent`, which must be set with them; Chromium only
   * (`emulation.clientHints`). Unset, Chromium sends no `Sec-CH-UA` headers for an emulated `userAgent`, and
   * `navigator.userAgentData` reports no brands, an empty platform, and `mobile: false`. Nothing is derived from the
   * user-agent string. A service or shared worker reports the hints in its own `navigator.userAgentData`, but its
   * requests carry no `Sec-CH-UA` headers, as on Chromium without emulation.
   *
   * @default undefined
   */
  readonly clientHints?: ClientHints | undefined
  readonly locale?: Locale | string | undefined
  readonly timezone?: TimeZoneId | string | undefined
  /**
   * A position, or `"unavailable"` to make position requests fail. A page still needs the `geolocation`
   * permission to ask (`UserContext.grant`).
   *
   * **Details**
   *
   * A position is an object with finite latitude in `[-90, 90]`, finite longitude in
   * `[-180, 180]`, and optional finite accuracy at least 0, which defaults to 0 metres.
   * Invalid values fail with `InvalidInput` naming `geolocation`, `geolocation.latitude`,
   * `geolocation.longitude`, or `geolocation.accuracy` before any emulation field is applied.
   */
  readonly geolocation?: Geolocation | "unavailable" | undefined
  readonly media?: Media | undefined
  /**
   * Network conditions, or `"offline"` to fail every request, though on Chromium one sent from a `pagehide` handler
   * can still reach the server. A context's conditions, like its `userAgent` and `locale`, reach its service and
   * shared workers' requests on Chromium only (`network.serviceWorkers`). Unset, requests use the browser's own
   * network, online and unthrottled.
   *
   * @default undefined
   */
  readonly network?: NetworkConditions | "offline" | undefined
  /**
   * A finite CPU slowdown factor of at least 1, supported on Chromium. A factor of `1` means full speed,
   * and `2` means half speed. Omitting this field adds no CPU override to the registration.
   * Invalid factors fail with `InvalidInput` before any emulation settings are applied.
   *
   * @default undefined
   */
  readonly cpuSlowdown?: number | undefined
  /**
   * Whether the page's scripts run, from its next document. `"disabled"` is the capability
   * `emulation.javaScript.disabled`, which Chromium supports, and Firefox when launched with
   * `Firefox.LaunchOptions.allowSystemAccess`. On Chromium, a script can run for a moment where a frame or page
   * that shared a renderer has just gone away.
   */
  readonly javaScript?: "enabled" | "disabled" | undefined
  /**
   * Whether service workers serve the scope's pages. Under `"block"`, a document loaded in scope can't register
   * one: `navigator.serviceWorker.register` rejects with a `SecurityError`, in its frames of other origins too, and
   * its requests and navigations go to the network. A document already loaded when it's declared keeps registering
   * until it navigates, and one loaded while it was in force keeps the refusal after its scope closes, until it
   * navigates. `"allow"` declares nothing, so it doesn't lift a block a wider scope holds.
   *
   * **Gotchas**
   *
   * Chromium also sends the scope's requests past a worker already registered, so it can be declared at any time
   * (`emulation.serviceWorkers.existing`). Firefox can't: it accepts the block only in the options of a new
   * context, where no worker can exist yet, and refuses it anywhere else with `Unsupported`. WebKit refuses it
   * everywhere (`emulation.serviceWorkers`), since a popup's synchronous initial `about:blank` document can
   * register before context init scripts can run.
   *
   * **Example** (Keeping a context's pages off service workers)
   *
   * ```ts import.meta.vitest
   * import { Browser } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const networkOnly = Effect.fn("networkOnly")(function*() {
   *   const page = yield* Browser.newPage({ emulation: { serviceWorkers: "block" } })
   *   yield* page.goto("https://example.com")
   *   return page
   * })
   * ```
   *
   * @default "allow"
   */
  readonly serviceWorkers?: "allow" | "block" | undefined
  /**
   * Whether the page is told it has a touch screen (five touch points); CDP only.
   */
  readonly touch?: boolean | undefined
}
