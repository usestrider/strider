/**
 * The `Browser` service, which every backend provides, with its accessors and the settings every backend shares.
 *
 * A backend's layer provides `Browser`: `Chromium.layer({ executablePath })` launches the browser at that path, and
 * `Chromium.layerConnect(endpoint)` attaches to one that's already running. Each backend is an import of its own
 * (`@usestrider/browser/chromium`, `/firefox`, `/webkit`, and `/bidi`), so a program loads only the protocol code it
 * uses. A launched browser gets a temporary profile, made before it starts and deleted after it exits.
 *
 * **Tracing**
 *
 * Every operation you call opens one span, named like `Locator.click`, with attributes in OpenTelemetry's style:
 * `browser.operation`, `browser.page.id`, `url.full` (redacted under the current diagnostics preset), and
 * `error.type`. What happens inside an operation isn't traced, unless `TraceProtocolCommands` adds a span for each
 * protocol command. `SpanNameGenerator` and `TracerDisabledWhen` rename or suppress spans, as their namesakes do
 * for Effect's `HttpClient`.
 *
 * An unparseable browser-reported URL becomes `about:blank` and emits a warning plus a
 * `browser.url.malformed` event on its own short-lived span. It uses the logger, tracer and settings captured
 * when the connection opens, even after its setup span ends. The naming and suppression functions receive
 * `name: "browser.url.malformed"` with a Browser target. Suppression leaves the warning visible.
 * `browser.operation` holds the original operation or diagnostic name, regardless of the generated span name.
 * The warning, span attribute and event carry `browser.url.reported`: `REDACTED` under the default strict
 * diagnostics preset, or the exact reported string under local.
 *
 * @stability unstable
 * @since 0.1.0
 */
import * as Clock from "effect/Clock"
import type * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import type * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import type * as Deadline from "./Deadline.ts"
import * as Diagnostics from "./Diagnostics.ts"
import type * as FilePath from "./FilePath.ts"
import * as BrowserImpl from "./internal/browser.ts"
import * as BrowserClock from "./internal/browserClock.ts"
import * as BrowserService from "./internal/browserService.ts"
import * as Fake from "./internal/fake.ts"
import * as ReasonCause from "./internal/reasonCause.ts"
import * as Tracing from "./internal/tracing.ts"
import type * as LaunchProfile from "./LaunchProfile.ts"
import type * as Page from "./Page.ts"
import * as Reason from "./Reason.ts"
import type * as Target from "./Target.ts"
import type * as UserContext from "./UserContext.ts"
import type * as Watchable from "./Watchable.ts"

const TypeId = "~@usestrider/browser/Browser"

/**
 * What the connected browser is; fixed for the connection.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export class Info extends Schema.Class<Info>("@usestrider/browser/Browser/Info")({
  product: Schema.String,
  version: Schema.String,
  protocol: Schema.Literals(["cdp", "bidi", "webkit", "fake"]),
  revision: Schema.String
}) {}

/**
 * Schema for one capability and how well the connected browser supports it.
 *
 * **Details**
 *
 * `evidence` names the probe or profile behind the status, and `limitations` lists what a partial status
 * leaves out.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const CapabilityEntry = Schema.Struct({
  name: Schema.String,
  status: Schema.Literals(["supported", "partial", "unsupported", "unknown"]),
  evidence: Schema.String,
  limitations: Schema.Array(Schema.String)
})

/**
 * One capability and how well the connected browser supports it.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type CapabilityEntry = typeof CapabilityEntry.Type

/**
 * What the connected browser supports, as its backend describes it, with the `evidence` for each entry.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export class CapabilitySet extends Schema.Class<CapabilitySet>("@usestrider/browser/Browser/CapabilitySet")({
  entries: Schema.Array(CapabilityEntry)
}) {
  /**
   * Whether the capability's status is `"supported"`.
   *
   * **Example** (Emulating a locale only where the browser can)
   *
   * ```ts import.meta.vitest
   * import type { Browser } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const germanPage = Effect.fn("germanPage")(function*(browser: Browser.Browser) {
   *   const capabilities = yield* browser.capabilities
   *   const emulation = capabilities.has("emulation.locale") ? { locale: "de-DE" } : {}
   *   return yield* browser.newPage({ emulation })
   * })
   * ```
   */
  has(name: string): boolean {
    return this.entries.some((entry) => entry.name === name && entry.status === "supported")
  }
}

/**
 * The connected browser.
 *
 * @stability unstable
 * @category services
 * @since 0.1.0
 */
export interface Browser {
  readonly [TypeId]: typeof TypeId
  /**
   * What the browser is; fixed for the connection.
   */
  readonly info: Info
  /**
   * What it supports, as its backend describes it.
   *
   * **Example** (Listing what the browser can't do)
   *
   * ```ts import.meta.vitest
   * import { Browser } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const missing = Effect.gen(function*() {
   *   const browser = yield* Browser.Browser
   *   const { entries } = yield* browser.capabilities
   *   const unsupported = entries.filter((entry) => entry.status === "unsupported")
   *   return unsupported.map((entry) => entry.name)
   * })
   * ```
   */
  readonly capabilities: Watchable.Watchable<CapabilitySet>
  /**
   * Creates a context you own, removed when the scope closes.
   *
   * **Details**
   *
   * Interrupting it while the browser is still making the context ends it at once. A context the browser goes on to
   * make is removed once it exists, and the scope waits for that as it closes, up to `Deadline.DefaultBudget`. A context
   * the browser makes after that can stay until the connection ends, or, if it is reclaimable, past it.
   *
   * **Example** (Two pages sharing one context's storage)
   *
   * ```ts import.meta.vitest
   * import type { Browser } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const shopAndCart = Effect.fn("shopAndCart")(function*(browser: Browser.Browser) {
   *   const context = yield* browser.newContext()
   *   const shop = yield* context.newPage
   *   const cart = yield* context.newPage
   *   yield* shop.goto("https://shop.example.com")
   *   yield* cart.goto("https://shop.example.com/cart")
   * })
   * ```
   */
  newContext(
    options?: UserContext.Options | undefined
  ): Effect.Effect<UserContext.UserContext, UserContext.UserContextError | Deadline.Timeout, Scope.Scope>
  /**
   * Creates a context and a page in it, released together: `newContext`, then its `newPage`.
   *
   * **Example** (A page that accepts every dialog)
   *
   * ```ts import.meta.vitest
   * import type { Browser } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const openShop = Effect.fn("openShop")(function*(browser: Browser.Browser) {
   *   const page = yield* browser.newPage({ dialogs: "accept" })
   *   yield* page.goto("https://shop.example.com")
   *   return page
   * })
   * ```
   */
  newPage(
    options?: UserContext.Options | undefined
  ): Effect.Effect<Page.Page, Page.PageError | Target.TargetGone | Deadline.Timeout, Scope.Scope>
  /**
   * Every page of the browser, kept up to date as pages open and close. A page this connection created, or whose
   * context it created, is a `Page`, and so is a page of a default context the launch configured with
   * `defaultContext`, its first tab included. Any other, such as a launched browser's first tab or an attached
   * browser's tabs, is an observed page, whose `inspect` and `control` give access for a scope.
   *
   * **Example** (Waiting for a second tab)
   *
   * ```ts import.meta.vitest
   * import { Browser } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const secondTab = Effect.gen(function*() {
   *   const browser = yield* Browser.Browser
   *   const pages = yield* browser.pages.waitFor((pages) => pages.length >= 2)
   *   return pages[1]!
   * })
   * ```
   */
  readonly pages: Watchable.Watchable<ReadonlyArray<Page.ObservedPage>>
  /**
   * The browser's default context; fixed, because it exists for the whole connection.
   */
  readonly defaultContext: UserContext.ObservedUserContext
  /**
   * Every context of the browser, kept up to date as contexts open and close: the default context first, then the
   * others in the order they were added. A context this connection created is the `UserContext` that `newContext`
   * returned. Any other is an observed context, the same one each time, whose `control` gives access for a scope;
   * a default context the launch configured with `defaultContext` is controlled for the layer's life instead.
   * The list holds contexts only; each context's `pages` lists its pages.
   *
   * **Details**
   *
   * Connecting to a running browser lists the contexts it already has, even empty ones, on Chromium and Firefox.
   * On stock WebKit, a context someone else created is listed once a page opens in it.
   *
   * **Gotchas**
   *
   * No browser announces a context another client creates after this connection is made: it is listed once a page
   * opens in it. On Chromium, a context another client removes stays listed until the connection ends, though its
   * pages close.
   *
   * **Example** (Counting the contexts)
   *
   * ```ts import.meta.vitest
   * import { Browser } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const count = Effect.gen(function*() {
   *   const browser = yield* Browser.Browser
   *   yield* Browser.newContext()
   *   const contexts = yield* browser.contexts
   *   return contexts.length
   * })
   * ```
   */
  readonly contexts: Watchable.Watchable<ReadonlyArray<UserContext.ObservedUserContext>>
  /**
   * Waits for the browser's connection to end, then gives its close reason.
   *
   * **Details**
   *
   * An explicit close or the layer's scope closing gives `BrowserClosed` without waiting to classify the exit.
   * Attached clients report an unexpected disconnect immediately as `ConnectionLost`. If Strider launched the
   * browser and its connection breaks unexpectedly, Strider uses an exit status it already knows or waits up to
   * 50 ms for one before disconnect cleanup signals the process. An exit code gives `BrowserClosed`, a confirmed
   * signal gives `BrowserCrashed`, and an unknown status at expiry gives `ConnectionLost`.
   *
   * The browser's held targets end with the same reason. On launched stock WebKit, a disconnect in an independent
   * context's MiniBrowser ends that context and its held targets while the main browser stays connected.
   *
   * **Example** (Logging why the browser went away)
   *
   * ```ts import.meta.vitest
   * import { Browser } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const watch = Effect.gen(function*() {
   *   const browser = yield* Browser.Browser
   *   const reason = yield* browser.closed
   *   yield* Effect.logWarning(`The browser went away: ${reason._tag}`)
   * })
   * ```
   */
  readonly closed: Effect.Effect<Target.CloseReason>
  /**
   * Whether the connection to the browser still lives: `false` once `closed` has completed.
   *
   * **Example** (Checking the connection before opening a page)
   *
   * ```ts import.meta.vitest
   * import { Browser } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const ready = Effect.gen(function*() {
   *   const browser = yield* Browser.Browser
   *   return yield* browser.isConnected
   * })
   * ```
   */
  readonly isConnected: Effect.Effect<boolean>
  /**
   * Ends the browser itself, for every client connected to it, and waits for the connection to end. It works
   * the same on a browser the layer launched and one it connected to.
   *
   * **Details**
   *
   * Chromium is sent `Browser.close` and Firefox `browser.close`. For a launched browser, `close` waits for the
   * process to exit, as closing the layer's scope does, which then has nothing left to do. Afterwards `closed`
   * gives `BrowserClosed`, as does each page's and context's `closed`. Calling it on a browser whose connection
   * has already ended does nothing.
   *
   * **Gotchas**
   *
   * Closing the scope of a layer that connected to a running browser only disconnects from it, and leaves it
   * running for its other clients; only `close` ends it. Stock WebKit has no command that ends the browser, so
   * there `close` fails with `Unsupported`, naming `browser.close`; a launched WebKit ends when its layer's scope
   * closes.
   *
   * **Example** (Closing a browser shared with another client)
   *
   * ```ts import.meta.vitest
   * import { Browser } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const shutDown = Effect.gen(function*() {
   *   const browser = yield* Browser.Browser
   *   yield* browser.close
   *   return yield* browser.closed
   * })
   * ```
   */
  readonly close: Effect.Effect<void, BrowserError | Deadline.Timeout>
}

/**
 * The service tag for `Browser`, provided by a backend layer.
 *
 * @stability unstable
 * @category tags
 * @since 0.1.0
 */
export const Browser: Context.Service<Browser, Browser> = BrowserService.Browser

/**
 * Checks whether a value is a `Browser`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isBrowser = (u: unknown): u is Browser => Predicate.hasProperty(u, TypeId)

/**
 * Creates a context and a page in it, using the `Browser` from context; both close when the scope closes.
 *
 * **When to use**
 *
 * Use as the starting point of a test or script. Code that already holds a `Browser` calls its `newPage`
 * member, which does the same.
 *
 * **Example** (Opening a page with a German locale)
 *
 * ```ts import.meta.vitest
 * import { Browser } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const program = Effect.scoped(Effect.gen(function*() {
 *   const page = yield* Browser.newPage({ emulation: { locale: "de-DE" } })
 *   yield* page.goto("https://shop.example.com")
 *   return yield* page.title
 * }))
 * ```
 *
 * @stability unstable
 * @category accessors
 * @since 0.1.0
 */
export const newPage = (
  options?: UserContext.Options | undefined
): Effect.Effect<Page.Page, Page.PageError | Target.TargetGone | Deadline.Timeout, Browser | Scope.Scope> =>
  Effect.flatMap(Effect.service(Browser), (browser) => browser.newPage(options))

/**
 * Creates a context you own, using the `Browser` from context; removed when the scope closes.
 *
 * **Example** (Starting from a saved login)
 *
 * ```ts import.meta.vitest
 * import { Browser, StorageState } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * declare const signedIn: StorageState.StorageState
 *
 * const account = Effect.scoped(Effect.gen(function*() {
 *   const context = yield* Browser.newContext({ storageState: signedIn })
 *   const page = yield* context.newPage
 *   yield* page.goto("https://app.example.com/account")
 *   return yield* page.title
 * }))
 * ```
 *
 * @stability unstable
 * @category accessors
 * @since 0.1.0
 */
export const newContext = (
  options?: UserContext.Options | undefined
): Effect.Effect<UserContext.UserContext, UserContext.UserContextError | Deadline.Timeout, Browser | Scope.Scope> =>
  Effect.flatMap(Effect.service(Browser), (browser) => browser.newContext(options))

/**
 * Settings for launching a browser: the executable to run, and how to run it.
 *
 * **Details**
 *
 * `executablePath` must be absolute, and nothing else is looked up: not `PATH`, not an install location. A relative
 * path or a bare command name fails with `InvalidInput`, and a path with no file there with `ExecutableNotFound`.
 * Code that runs on several machines reads it from the environment with the backend's `layerConfig`.
 *
 * **Gotchas**
 *
 * Strider never downloads or installs a browser. Install it as you would any program (an operating system's
 * package, a vendor's installer, a Nix package) and name its executable here. `strider browsers` lists the ones it
 * can find on this machine, with their versions.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface LaunchOptions {
  /**
   * The browser's executable, as an absolute path.
   */
  readonly executablePath: FilePath.Local | string
  /**
   * Run without a visible window. WebKit has no headless mode, so `true` fails there with `InvalidInput`.
   *
   * **Details**
   *
   * A headless browser has no pointing device of its own, so a headless launch of Chromium or Firefox tells its
   * pages it has a fine pointer that can hover: they match `(hover: hover)` and `(pointer: fine)`, as they would
   * with a mouse. This holds whatever the profile. A launch with a window reports the machine's own devices.
   *
   * **Gotchas**
   *
   * On Chromium, an argument of your own that sets `--blink-settings` replaces the launch's. On Firefox, a profile
   * that sets `ui.primaryPointerCapabilities` or `ui.allPointerCapabilities` keeps its value, and a value in
   * `Firefox.LaunchOptions`' `prefs` overrides both. On Chromium, a context that emulates a mobile device with touch
   * matches `(hover: none)` and `(pointer: coarse)` instead.
   *
   * In a `userDataDir` you keep, the two pointer preferences last as long as the launch: closing the browser takes them
   * back, so a later launch with a window reports the machine's own devices.
   *
   * @default true, except on WebKit, which opens a window
   */
  readonly headless?: boolean | undefined
  /**
   * Extra command-line arguments, added after the profile's.
   *
   * **Details**
   *
   * A page among them opens as the browser's first tab, in place of `about:blank`. On Chromium, that requires
   * `startupWindow: true`, and a page is an argument that doesn't start with `-`; a switch's value is joined to it
   * with `=`, as in `--window-size=800,600`. With `startupWindow: false` (the default), a page among `args` or a
   * custom launch profile's `args` fails the launch with `InvalidInput` before Chromium starts, saying to set
   * `startupWindow: true`. Firefox reads its own arguments, so a value it takes apart, as in `-width 800`, is never a
   * page; with none, it opens its startup page, which a launch makes `about:blank` by writing `browser.startup.page`
   * `0` and `browser.startup.homepage` `"about:blank"`, unless the profile directory's `prefs.js` or `user.js` sets
   * either one already, so a kept profile's session restore or home page stays; the launch's `prefs` set them over
   * both, and closing the browser takes the preferences a launch wrote back. WebKit's MiniBrowser reads its own
   * arguments too, and opens `about:blank` when none is a page.
   *
   * On Chromium and Firefox, a `--remote-debugging-port=N` here opens a debugging port at a known number, so
   * another client can connect to the browser there. Firefox listens on it in place of the port it would otherwise
   * pick for Strider; Chromium, which Strider drives over a pipe, opens it beside the pipe.
   *
   * **Gotchas**
   *
   * On WebKit, the default context keeps a page among `args` as its first tab, while each context created later runs a
   * browser process of its own with those arguments too, so the page starts loading in that process's first window
   * before `newContext` closes it.
   *
   * Firefox serves one WebDriver BiDi session at a time, and Strider holds it, so another client can connect to that
   * port but can't start a session of its own while the browser is open.
   *
   * The launch manages the browser's profile, so an argument that names one fails with `InvalidInput` before the
   * browser starts: `--user-data-dir` on Chromium, `-profile` or `-P` on Firefox, and `--profile-dir` on WebKit. A
   * Chromium launch profile's `args` are checked the same way. On Chromium and Firefox, name a profile directory of
   * your own with `userDataDir`. Launched stock WebKit is always ephemeral and ignores `--profile-dir` in
   * automation mode. Clicking and typing require a launched MiniBrowser. Use `StorageState` to reuse cookies and
   * storage between launches. To inspect or navigate a persistent profile, use `WebKit.layerAttach` with a
   * MiniBrowser started outside Strider with `--profile-dir`.
   *
   * An argument spelled as one of those switches is refused even where the browser would read it as the value of
   * the option before it, as in `["--cookies-file", "--profile-dir"]`. Join such a value to its option with `=`
   * (`--cookies-file=--profile-dir`), which the browser reads as one argument. Only on Chromium does the check
   * stop at `--`: an argument after it isn't checked there, and on Firefox and WebKit it still is.
   *
   * **Example** (Opening a debugging port at a known number)
   *
   * ```ts import.meta.vitest
   * import { NodeServices } from "@effect/platform-node"
   * import { Chromium } from "@usestrider/browser/chromium"
   * import { Layer } from "effect"
   *
   * const ChromiumLive = Chromium.layer({
   *   executablePath: "/usr/bin/chromium",
   *   args: ["--remote-debugging-port=9222"]
   * }).pipe(Layer.provide(NodeServices.layer))
   * ```
   *
   * **Example** (Keeping a profile directory with `userDataDir`, not `--user-data-dir`)
   *
   * ```ts import.meta.vitest
   * import { NodeServices } from "@effect/platform-node"
   * import { Chromium } from "@usestrider/browser/chromium"
   * import { Layer } from "effect"
   *
   * // Not args: ["--user-data-dir=/home/ada/profiles/shop"], which fails
   * const ChromiumLive = Chromium.layer({
   *   executablePath: "/usr/bin/chromium",
   *   userDataDir: "/home/ada/profiles/shop"
   * }).pipe(Layer.provide(NodeServices.layer))
   * ```
   *
   * @default none
   */
  readonly args?: ReadonlyArray<string> | undefined
  /**
   * The browser's flags and preferences, as an inspectable value. WebKit takes neither.
   *
   * **Details**
   *
   * The profile is every flag and preference the launch adds of its own, besides headless mode, the debugging
   * connection, and the profile directory. To launch without them, use `LaunchProfile.stock`; to leave out only
   * some, pass a `LaunchProfile` whose `args` or `prefs` are filtered.
   *
   * **Example** (Launching without one of the automation profile's switches)
   *
   * ```ts import.meta.vitest
   * import { NodeServices } from "@effect/platform-node"
   * import { LaunchProfile } from "@usestrider/browser"
   * import { Chromium } from "@usestrider/browser/chromium"
   * import { Layer } from "effect"
   *
   * const profile = new LaunchProfile.LaunchProfile({
   *   ...LaunchProfile.automation,
   *   args: LaunchProfile.automation.args.filter((arg) =>
   *     !arg.startsWith("--disable-extensions")
   *   )
   * })
   *
   * const ChromiumLive = Chromium.layer({ executablePath: "/usr/bin/chromium", profile })
   *   .pipe(
   *     Layer.provide(NodeServices.layer)
   *   )
   * ```
   *
   * @default LaunchProfile.automation
   */
  readonly profile?: LaunchProfile.LaunchProfile | undefined
  /**
   * A profile directory you own, never deleted. A directory that isn't there is created, with its parents, before
   * the browser starts, and a relative path is taken from the working directory. Chromium and Firefox lock it while
   * they run, so two browsers can't share one. Closing `Chromium.layer` or `Firefox.layer` closes the browser it
   * launched cleanly to preserve recent writes to this profile, stopping it if it does not exit within five seconds.
   * Unsupported on launched stock WebKit, where `MiniBrowser --automation` is always ephemeral: setting `userDataDir`
   * fails with `Unsupported` before creating the directory or starting the browser. Clicking and typing require a
   * launched MiniBrowser. Use `StorageState` to reuse cookies and storage between launches, and
   * `temporaryDirectory` to choose where temporary directories go. To inspect or navigate a persistent profile, use
   * `WebKit.layerAttach` with a MiniBrowser started outside Strider with `--profile-dir`.
   *
   * **Gotchas**
   *
   * On Firefox, closing the browser takes back the preferences the launch wrote to this directory, in `user.js` and
   * `prefs.js`, including the startup page's `browser.startup.page` `0` and `browser.startup.homepage` `"about:blank"`
   * when written: each gets the value it had before, or is unset. A preference changed to another value while Firefox
   * ran stays, as do cookies, storage, and history. If the program is killed first, or taking them back fails, which
   * doesn't fail the close, the next launch in the directory takes them back.
   *
   * A launch fails with `ProfileUnavailable` before the browser starts if the directory can't be created or resolved,
   * on Firefox if `user.js` or `prefs.js` can't be read, leftover `prefs.js` can't be restored, or `user.js` can't be
   * written, or on port-mode Chromium if an existing `DevToolsActivePort` can't be read.
   *
   * On Chromium and Firefox, this is the only way to name the profile directory: the launch manages the profile, so a
   * switch in `args` that names one, such as Chromium's `--user-data-dir`, fails with `InvalidInput`.
   *
   * **Example** (Keeping a profile in a directory beside the program)
   *
   * ```ts import.meta.vitest
   * import { NodeServices } from "@effect/platform-node"
   * import { Chromium } from "@usestrider/browser/chromium"
   * import { Layer } from "effect"
   *
   * // Made at the first launch, with profiles/, if it isn't there
   * const ChromiumLive = Chromium.layer({
   *   executablePath: "/usr/bin/chromium",
   *   userDataDir: "./profiles/ada"
   * }).pipe(Layer.provide(NodeServices.layer))
   * ```
   *
   * @default a temporary profile, deleted after the browser exits
   */
  readonly userDataDir?: FilePath.Local | string | undefined
  /**
   * The directory the temporary profile is made in, as an absolute path. The profile is still deleted after the
   * browser exits. On WebKit, it holds the temporary profile of every process the launch starts.
   *
   * **Gotchas**
   *
   * A relative path fails with `InvalidInput` before the browser starts. On Chromium and Firefox, combining
   * `temporaryDirectory` with `userDataDir` also fails with `InvalidInput`. On stock WebKit, setting `userDataDir`
   * fails with `Unsupported`. If the temporary profile directory can't be created, the launch fails with
   * `ProfileUnavailable` before the browser starts. The default context's `downloads` option sets the downloads directory.
   *
   * **Example** (Making the temporary profile on a larger disk)
   *
   * ```ts import.meta.vitest
   * import { NodeServices } from "@effect/platform-node"
   * import { Chromium } from "@usestrider/browser/chromium"
   * import { Layer } from "effect"
   *
   * const ChromiumLive = Chromium.layer({
   *   executablePath: "/usr/bin/chromium",
   *   temporaryDirectory: "/mnt/scratch"
   * }).pipe(Layer.provide(NodeServices.layer))
   * ```
   *
   * @default the system's temporary directory
   */
  readonly temporaryDirectory?: FilePath.Local | string | undefined
  /**
   * The browser process's whole environment. It replaces the launching process's environment rather than adding
   * to it, so to leave a variable out, pass the environment without it. A variable whose value is `undefined` is
   * left out.
   *
   * **Details**
   *
   * WebKit's launch still sets what it needs over it: `WEBKIT_INSPECTOR_SERVER`, the address it connects on;
   * `XDG_DATA_HOME`, `XDG_CACHE_HOME`, and `XDG_CONFIG_HOME`, inside the profile; and, with a proxy, `http_proxy`,
   * `https_proxy`, `all_proxy`, `no_proxy`, and their upper-case names.
   *
   * **Gotchas**
   *
   * Off Windows, unless `coreDumps` is `true`, the browser starts through `/bin/sh`, which turns core dumps off, so
   * it also gets the variables the shell sets for itself, such as `PWD` and `SHLVL`. Nothing else of the launching
   * process's environment reaches it. With `coreDumps: true`, and on Windows, no shell variables are added: Chromium
   * and Firefox get exactly this environment, and WebKit gets it with the variables listed above set over it.
   *
   * **Example** (Launching without a display, in another time zone)
   *
   * ```ts import.meta.vitest
   * import { NodeServices } from "@effect/platform-node"
   * import { Chromium } from "@usestrider/browser/chromium"
   * import { Layer } from "effect"
   *
   * const { DISPLAY, ...env } = process.env
   *
   * const ChromiumLive = Chromium.layer({
   *   executablePath: "/usr/bin/chromium",
   *   env: { ...env, TZ: "Asia/Tokyo" }
   * }).pipe(Layer.provide(NodeServices.layer))
   * ```
   *
   * @default the launching process's environment
   */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  /**
   * Let the browser write a core dump when it crashes. The browser reports a page's crash once the page's process
   * has exited, and on a host that writes core dumps, a process doesn't exit until its core is written, which can
   * take half a minute or more. So the browser starts with the limit on core dumps at 0, through `sh`, which then
   * becomes the browser, and a crashed process exits without that wait. The crash reaches the page after what the
   * browser sent before it, so it can still wait, as for another page's response that is held for its headers. It
   * does nothing on Windows, which has no such limit. Set it to `true` to debug a crash with its core.
   *
   * @default false
   */
  readonly coreDumps?: boolean | undefined
  /**
   * Options for the browser's default context, as `newContext` takes them. They apply to every page opened in the
   * default context, for as long as the layer lasts, and to the browser's startup page where it has one: Firefox's
   * and WebKit's first tab, and Chromium's with `startupWindow: true`. A Chromium launch has no startup page by
   * default, so the options apply to the pages you open in the default context.
   *
   * **Details**
   *
   * The default context belongs to the browser, so closing the layer releases what these options set but never
   * removes the context. While it lasts, the default context's pages work as a context's pages do: dialogs no
   * handler takes are dismissed, and downloads go to a temporary directory unless `downloads` says otherwise.
   *
   * **Gotchas**
   *
   * Some options can only be set when a context is created. The launch sets `acceptInsecureCerts` itself, for the
   * default context alone, and `proxy` as the whole browser's proxy, which the default context uses; a context
   * created later without a proxy of its own connects directly. A proxy the backend's contexts refuse, such as
   * credentials on stock WebKit, fails the launch with `Unsupported` before the browser starts, and on Firefox a
   * later context for the same proxy endpoint must use the same credentials. `clientCertificates`,
   * `requestTiming`, and `requestSizes` fail with `Unsupported` before the browser starts, and
   * `storageStateTracking` with `InvalidInput`; set them on a context of your own instead. An option the backend
   * lacks, such as `bypassCSP` on Firefox, fails the launch as it fails `newContext`.
   *
   * **Example** (Launching with credentials and a downloads directory for the default context)
   *
   * ```ts import.meta.vitest
   * import { NodeServices } from "@effect/platform-node"
   * import { Browser } from "@usestrider/browser"
   * import { Chromium } from "@usestrider/browser/chromium"
   * import { Effect, Layer, Redacted } from "effect"
   *
   * const ChromiumLive = Chromium.layer({
   *   executablePath: "/usr/bin/chromium",
   *   defaultContext: {
   *     httpCredentials: { username: "admin", password: Redacted.make("secret") },
   *     downloads: { directory: "/tmp/downloads" }
   *   }
   * }).pipe(Layer.provide(NodeServices.layer))
   *
   * const program = Effect.scoped(Effect.gen(function*() {
   *   const browser = yield* Browser.Browser
   *   const context = yield* browser.defaultContext.control
   *   const page = yield* context.newPage
   *   yield* page.goto("https://intranet.example.com")
   * })).pipe(Effect.provide(ChromiumLive))
   * ```
   *
   * @default none, so the default context keeps the browser's own settings
   */
  readonly defaultContext?: UserContext.Options | undefined
}

/**
 * Settings for connecting to a running browser.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface ConnectOptions {
  /**
   * Headers for the WebSocket handshakes and HTTP requests, such as a grid's token.
   *
   * @default none
   */
  readonly headers?: Readonly<Record<string, string | Redacted.Redacted<string>>> | undefined
}

/**
 * Provides a fake `Browser` whose first page plays a scripted timeline, for event and lifecycle tests.
 *
 * **Details**
 *
 * The timeline is marble-style, after RxJS's `TestScheduler`, and runs on Effect's clock, so under `TestClock`
 * it moves only as the test adjusts it. Deadlines run on the clock the browser runs on, so here they are on
 * Effect's clock too: a `next` within 200 ms times out when the test adjusts the clock past it, never before. The
 * first page opened plays it:
 *
 * - `-` is a tick of 10 ms;
 * - `commit` commits a document at `https://example.test/`, and `load` makes it interactive, then complete;
 * - `resp(name)` is a request for `https://example.test/name`, answered with 200 and finished;
 * - `dialog(kind)` opens an `alert`, `confirm`, `prompt`, or `beforeunload` prompt, decided as any dialog is;
 * - `popup` opens a popup with the page as its opener;
 * - `crash` ends the page as crashed, and `|` as closed by its script.
 *
 * The same model that follows a real browser's events follows the fake's, so events, waits, and lifetimes behave
 * as they do with a browser. `goto` and `reload` commit at once; `info.protocol` is `"fake"`.
 *
 * **Gotchas**
 *
 * The fake has no DOM: locator actions and reads fail with `Unsupported`. It tests what happens around
 * events and lifetimes, not page content. A timeline it can't read fails the layer as a defect, naming where.
 *
 * **Example** (Testing a response that arrives before its wait runs)
 *
 * ```ts import.meta.vitest
 * import { Browser, NetworkResponse } from "@usestrider/browser"
 * import { Effect } from "effect"
 * import { TestClock } from "effect/testing"
 *
 * const test = Effect.scoped(Effect.gen(function*() {
 *   const page = yield* Browser.newPage()
 *   const cart = yield* NetworkResponse.next(page, { url: "https://example.test/cart" })
 *   yield* TestClock.adjust("20 millis")
 *   return yield* cart
 * })).pipe(Effect.provide(Browser.layerTest("--resp(cart)--commit--load--|")))
 * ```
 *
 * @stability experimental
 * @category layers
 * @since 0.1.0
 */
export const layerTest = (timeline: string): Layer.Layer<Browser> =>
  Layer.unwrap(Clock.clockWith((clock) =>
    Effect.sync(() =>
      // Its browser is a timeline on Effect's clock, which its deadlines are on too
      Layer.provideMerge(
        BrowserImpl.layer(
          Fake.connect(Fake.parse(timeline), {
            info: new Info(Fake.info),
            capabilities: new CapabilitySet({ entries: Fake.capabilities })
          }),
          true
        ),
        Layer.succeed(BrowserClock.CurrentClock, BrowserClock.fromClock(clock))
      )
    )
  ))

/**
 * What an operation or diagnostic span is about, as given to `SpanNameGenerator` and `TracerDisabledWhen`.
 *
 * **Details**
 *
 * Malformed browser-reported URLs use `name: "browser.url.malformed"` and a Browser target.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Operation extends Tracing.Operation {
  /**
   * The operation, such as `Locator.click` or `Download.next`, or the diagnostic `browser.url.malformed`.
   */
  readonly name: string
  readonly target: Target.Description
}

/**
 * Reference to the function that names operation and diagnostic spans; by default their name, such as
 * `Locator.click`.
 *
 * **Details**
 *
 * Every operation opens one span. Its attributes are `browser.operation`, the id of what it acts on
 * (`browser.page.id`, `browser.context.id`, or `browser.realm.id`), attributes of its own, such as
 * `browser.locator`, and a URL as `url.full`, shown as `Diagnostics.CurrentPreset` allows.
 * The short-lived malformed-URL diagnostic also passes through this function with
 * `name: "browser.url.malformed"` and a Browser target. `browser.operation` holds the original operation or
 * diagnostic name, independent of the generated span name. Its `browser.url.reported` attribute and event follow
 * `Diagnostics.CurrentPreset`: `REDACTED` under strict (the default), or the exact browser string under local.
 * Set this reference around building the browser layer so its connection captures it.
 *
 * **Example** (Prefixing every span with the service's name)
 *
 * ```ts import.meta.vitest
 * import { Browser } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * declare const checkout: Effect.Effect<void>
 *
 * const traced = checkout.pipe(
 *   Effect.provideService(
 *     Browser.SpanNameGenerator,
 *     (operation) => `shop ${operation.name}`
 *   )
 * )
 * ```
 *
 * @stability unstable
 * @category references
 * @since 0.1.0
 */
export const SpanNameGenerator: Context.Reference<(operation: Operation) => string> = Tracing.SpanNameGenerator

/**
 * Reference to a predicate that suppresses an operation or diagnostic span when it returns `true`.
 *
 * **Details**
 *
 * Malformed-URL diagnostics pass `name: "browser.url.malformed"` with a Browser target. Suppressing the diagnostic
 * leaves its warning visible, with `browser.url.reported` redacted under strict or shown in full under local,
 * as `Diagnostics.CurrentPreset` allows. The diagnostic never adds its event to an inherited span.
 * Set this reference around building the browser layer so its connection captures it.
 *
 * **Example** (Leaving visibility checks out of traces)
 *
 * ```ts import.meta.vitest
 * import { Browser } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * declare const checkout: Effect.Effect<void>
 *
 * const quieter = checkout.pipe(
 *   Effect.provideService(
 *     Browser.TracerDisabledWhen,
 *     (operation) => operation.name === "Locator.isVisible"
 *   )
 * )
 * ```
 *
 * @stability unstable
 * @category references
 * @since 0.1.0
 */
export const TracerDisabledWhen: Context.Reference<Predicate.Predicate<Operation>> = Tracing.TracerDisabledWhen

/**
 * Reference to whether each protocol command gets a child span; off unless set, because commands are a hot
 * path.
 *
 * **Details**
 *
 * A command's span is named by its method, such as `Page.navigate` or `browsingContext.navigate`, with
 * `browser.protocol.method` and `browser.protocol.id`, under the span of the operation that sent it. It's read
 * where each command is sent, so it can be set around one operation.
 *
 * **Example** (Tracing the commands of one click)
 *
 * ```ts import.meta.vitest
 * import { Browser, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const placeOrder = Effect.fn("placeOrder")(function*(page: Page.Page) {
 *   yield* page.getByRole("button", { name: "Place order" }).click().pipe(
 *     Effect.provideService(Browser.TraceProtocolCommands, true)
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category references
 * @since 0.1.0
 */
export const TraceProtocolCommands: Context.Reference<boolean> = Tracing.TraceProtocolCommands

/**
 * Reason for a launch that couldn't create or resolve the profile directory or read, restore, or write a profile
 * file before the browser started.
 *
 * **Details**
 *
 * `path` identifies the directory or file involved. If temporary profile creation fails, `path` is the parent
 * supplied as `temporaryDirectory`, if set. Otherwise, it is the path reported by the filesystem, which can be a
 * name prefix, or an empty string if the filesystem reports no path. `cause` carries the underlying filesystem
 * error when available.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class ProfileUnavailable extends Schema.Error<ProfileUnavailable>(
  "@usestrider/browser/Browser/ProfileUnavailable"
)({
  _tag: Schema.tag("ProfileUnavailable"),
  path: Schema.String,
  hint: Schema.String,
  cause: Schema.optional(Schema.Defect())
}) {
  override get message(): string {
    return this.path === ""
      ? `Browser profile unavailable (${this.hint})`
      : `Browser profile unavailable at ${this.path} (${this.hint})`
  }
}

/**
 * Reason for a launch whose `executablePath` names no file.
 *
 * **Details**
 *
 * `searched` is the paths Strider looked at, which the message names.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class ExecutableNotFound
  extends Schema.Error<ExecutableNotFound>("@usestrider/browser/Browser/ExecutableNotFound")({
    _tag: Schema.tag("ExecutableNotFound"),
    searched: Schema.Array(Schema.String),
    hint: Schema.String
  })
{
  override get message(): string {
    const at = this.searched.length === 0 ? "" : ` at ${this.searched.join(", ")}`
    return `No browser executable found${at} (${this.hint})`
  }
}

/** How many of the last lines of a browser's standard error `ProcessExited`'s message shows. */
const stderrLines = 20

/**
 * Reason for a browser process that exited before it was ready.
 *
 * **Details**
 *
 * `stderrTail` is the end of what the browser wrote to its standard error, up to 8 KiB, and `code` its exit
 * code when it has one, such as none for a signal. The message gives the code when there is one and ends with the
 * tail's last 20 lines, so a printed failure shows why the browser exited.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class ProcessExited extends Schema.Error<ProcessExited>("@usestrider/browser/Browser/ProcessExited")({
  _tag: Schema.tag("ProcessExited"),
  code: Schema.Option(Schema.Int),
  stderrTail: Schema.String,
  hint: Schema.String
}) {
  override get message(): string {
    const tail = this.stderrTail.trim().split("\n").slice(-stderrLines).join("\n").trim()
    const code = Option.match(this.code, { onNone: () => "", onSome: (code) => ` with exit code ${code}` })
    const base = `The browser exited before it was ready${code} (${this.hint})`
    return tail === "" ? base : `${base}; its standard error ended:\n${tail}`
  }
}

/**
 * Reason for a browser whose protocol revision this version of Strider doesn't support.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class IncompatibleRevision extends Schema.Error<IncompatibleRevision>(
  "@usestrider/browser/Browser/IncompatibleRevision"
)({
  _tag: Schema.tag("IncompatibleRevision"),
  revision: Schema.String,
  hint: Schema.String
}) {
  override get message(): string {
    return `Unsupported browser revision ${this.revision} (${this.hint})`
  }
}

/**
 * Reason for a connection that was refused, or whose handshake failed.
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class ConnectionFailed extends Schema.Error<ConnectionFailed>("@usestrider/browser/Browser/ConnectionFailed")({
  _tag: Schema.tag("ConnectionFailed"),
  stage: Schema.Literals(["refused", "handshake"]),
  hint: Schema.String,
  cause: Schema.optional(Schema.Defect())
}) {
  override get message(): string {
    return `Connection ${this.stage} failed (${this.hint})`
  }
}

/**
 * Schema for the reasons launching, connecting, or closing can fail.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const BrowserErrorReason = Schema.Union([
  ExecutableNotFound,
  ProfileUnavailable,
  ProcessExited,
  IncompatibleRevision,
  ConnectionFailed,
  Reason.InvalidInput,
  Reason.Unsupported,
  Reason.BackendFailure
])

/**
 * The reasons launching, connecting, or closing can fail.
 *
 * @see [Open output](https://usestrider.dev/docs/versioning#open-outputs)
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type BrowserErrorReason = typeof BrowserErrorReason.Type

const BrowserErrorTypeId = "~@usestrider/browser/Browser/BrowserError"

/**
 * Error for a browser that couldn't be launched, connected to, or closed.
 *
 * **Example** (Logging the output of a browser that exited at launch)
 *
 * ```ts import.meta.vitest
 * import { NodeServices } from "@effect/platform-node"
 * import { Browser } from "@usestrider/browser"
 * import { Chromium } from "@usestrider/browser/chromium"
 * import { Effect, Layer } from "effect"
 *
 * const ChromiumLive = Chromium.layer({ executablePath: "/usr/bin/chromium" }).pipe(
 *   Layer.provide(NodeServices.layer)
 * )
 *
 * const program = Effect.scoped(Effect.gen(function*() {
 *   const page = yield* Browser.newPage()
 *   yield* page.goto("https://shop.example.com")
 * })).pipe(
 *   Effect.provide(ChromiumLive),
 *   Effect.catchReason(
 *     "BrowserError",
 *     "ProcessExited",
 *     (reason) => Effect.logError(reason.stderrTail)
 *   )
 * )
 * ```
 *
 * @stability unstable
 * @category errors
 * @since 0.1.0
 */
export class BrowserError extends Schema.TaggedError<BrowserError>(BrowserErrorTypeId)("BrowserError", {
  reason: BrowserErrorReason,
  diagnostics: Diagnostics.Diagnostics
}) {
  readonly [BrowserErrorTypeId] = BrowserErrorTypeId
  override get message(): string {
    return this.reason.message
  }
  override get cause(): unknown {
    return ReasonCause.of(this.reason)
  }
}

/**
 * Checks whether a value is a `BrowserError`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isBrowserError = (u: unknown): u is BrowserError => Predicate.hasProperty(u, BrowserErrorTypeId)
