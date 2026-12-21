/**
 * Named devices, such as phones and tablets, each with the viewport, scale, user agent, client hints, and touch to
 * emulate them.
 *
 * The table is Chrome DevTools' list of emulated devices, so names are the ones its device toolbar shows, such as
 * `"iPhone SE"` and `"Pixel 7"`, with `"iPhone SE landscape"` for a device turned on its side. A device DevTools
 * lists in one orientation only, the laptops and `"Nest Hub Max"`, has one entry, under its plain name. A
 * descriptor is an `Emulation.Emulation`, so a context or page takes it as it is, or spread with other settings.
 *
 * @stability unstable
 * @since 0.1.0
 */
import type * as Emulation from "./Emulation.ts"
import * as Generated from "./internal/deviceDescriptors.ts"

/**
 * A device's emulated settings: its viewport with scale and mobile flag, its user agent and client hints, and touch.
 *
 * **Details**
 *
 * `userAgent` is absent for a laptop, which keeps the browser's own, and `touch` is present only for a device that
 * has a touch screen. Chrome's user agents carry the version of the Chromium Strider is tested with, in its reduced
 * form (`Chrome/155.0.0.0`). `clientHints` is present for each device DevTools gives user-agent client hints, which
 * only Chromium applies: Firefox and WebKit refuse such a descriptor, as they already refuse its mobile viewport or
 * touch, and still refuse it, naming `emulation.clientHints`, when its touch and viewport are overridden; leave
 * `clientHints` out to apply the rest there. DevTools' screen size, safe-area insets, and a dual-screen device's
 * spanned mode aren't part of a descriptor.
 *
 * **Example** (Reading a device's size)
 *
 * ```ts import.meta.vitest
 * import { Device } from "@usestrider/browser"
 *
 * const phone: Device.Descriptor = Device.descriptors["iPhone SE"]
 * console.log(phone.viewport.width, phone.viewport.deviceScaleFactor) // 375 2
 * ```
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
  readonly clientHints?: Emulation.ClientHints | undefined
  readonly touch?: true | undefined
}

/**
 * A device's name: a title from Chrome DevTools' device list, or that title then `" landscape"`.
 *
 * **Details**
 *
 * Names follow DevTools, not Playwright: `"iPhone SE"`, `"Pixel 7"`, and `"Galaxy Z Fold 5"`. Each device has a
 * `" landscape"` entry too, except the laptops and `"Nest Hub Max"`, which DevTools lists in one orientation and
 * which have one entry under their plain name. A name not in the table fails to compile.
 *
 * **Example** (Choosing a device by name)
 *
 * ```ts import.meta.vitest
 * import { Browser, Device } from "@usestrider/browser"
 *
 * const onDevice = (name: Device.Name) =>
 *   Browser.newPage({ emulation: Device.descriptors[name] })
 *
 * const tablet = onDevice("iPad Mini landscape")
 * ```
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
 * Phones and tablets are mobile and have touch, which only Chromium can emulate: Firefox and stock WebKit refuse
 * such a descriptor with `Unsupported`, naming `emulation.viewport.mobile`, before applying anything. Launched
 * stock WebKit sets a device scale only as a context is created, in whole numbers: it applies `"Laptop with HiDPI screen"`, at
 * scale 2, given to `newContext` or `newPage`, and refuses it in `emulate` on a page at another scale, naming
 * `emulation.viewport.deviceScaleFactor`. Firefox and stock WebKit refuse `"Laptop with touch"` for its touch.
 * `"Laptop with MDPI screen"`, at scale 1, applies on every backend when given to `newContext`, `newPage`, or the
 * launch's `defaultContext`, or in `emulate` on a context already at scale 1: launched stock WebKit refuses it on a
 * context created at scale 2.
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
