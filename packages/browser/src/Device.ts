/**
 * Named devices, such as phones and tablets, each with the viewport, scale, user agent, and touch to emulate them.
 *
 * The table is Chrome DevTools' list of emulated devices, so names are the ones its device toolbar shows, such as
 * `"iPhone SE"` and `"Pixel 7"`, with `"iPhone SE landscape"` for a device turned on its side. A descriptor is an
 * `Emulation.Emulation`, so a context or page takes it as it is, or spread with other settings.
 *
 * @stability unstable
 * @since 0.1.0
 */
import type * as Emulation from "./Emulation.ts"
import * as Generated from "./internal/deviceDescriptors.ts"

/**
 * A device's emulated settings: its viewport with scale and mobile flag, its user agent, and touch.
 *
 * **Details**
 *
 * `userAgent` is absent for a laptop, which keeps the browser's own, and `touch` is present only for a device that
 * has a touch screen. Chrome's user agents carry the version of the Chromium Strider is tested with, in its reduced
 * form (`Chrome/155.0.0.0`). DevTools' screen size, user-agent client hints, safe-area insets, and a dual-screen
 * device's spanned mode aren't part of a descriptor.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Descriptor extends Emulation.Emulation {
  readonly viewport: {
    readonly width: number
    readonly height: number
    readonly deviceScaleFactor: number
    readonly mobile: boolean
  }
  readonly userAgent?: string | undefined
  readonly touch?: true | undefined
}

/**
 * A device's name: a title from Chrome DevTools' device list, or that title then `" landscape"`.
 *
 * **Details**
 *
 * Names follow DevTools, not Playwright: `"iPhone SE"`, `"Pixel 7"`, and `"Galaxy Z Fold 5"`. A name not in the
 * table fails to compile.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Name = Generated.Name

/**
 * Every device's descriptor, by name.
 *
 * **When to use**
 *
 * Use to give a context or page a device's size, scale, user agent, and touch in one setting, through
 * `UserContext.Options.emulation` or `emulate`.
 *
 * **Gotchas**
 *
 * Phones and tablets are mobile and have touch, which only Chromium can emulate: Firefox and WebKit refuse such a
 * descriptor with `Unsupported`, naming `emulation.viewport.mobile`, before applying anything. WebKit also emulates a
 * device scale of 1 only. A laptop without touch, such as `"Laptop with MDPI screen"`, is neither, and applies where
 * its scale does.
 *
 * **Example** (A phone, upright and turned)
 *
 * ```ts import.meta.vitest
 * import { Browser, Device } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const turned = Effect.fn("turned")(function*() {
 *   const page = yield* Browser.newPage({ emulation: Device.descriptors["iPhone SE"] })
 *   yield* page.goto("https://example.com")
 *   yield* page.emulate(Device.descriptors["iPhone SE landscape"])
 *   return page
 * })
 * ```
 *
 * **Example** (A device in German)
 *
 * ```ts import.meta.vitest
 * import { Browser, Device } from "@usestrider/browser"
 *
 * const germanPixel = Browser.newPage({
 *   emulation: { ...Device.descriptors["Pixel 7"], locale: "de-DE" }
 * })
 * ```
 *
 * @stability unstable
 * @category constants
 * @since 0.1.0
 */
export const descriptors: { readonly [K in Name]: Descriptor } = Generated.descriptors
