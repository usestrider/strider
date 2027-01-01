/**
 * The Firefox backend: Firefox, over WebDriver BiDi.
 *
 * A launch runs the executable you name, and nothing is looked up or downloaded; `strider browsers` lists the
 * browsers it can find. A protocol failure's `BackendFailure` carries the WebDriver BiDi error as its `cause`: the
 * `ProtocolError`, with the browser's own code and message.
 *
 * @stability unstable
 * @since 0.1.0
 */
import type * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import type * as Layer from "effect/Layer"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Socket from "effect/socket/Socket"
import type * as Browser from "../Browser.ts"
import type * as Deadline from "../Deadline.ts"
import type * as FilePath from "../FilePath.ts"
import * as BidiAdapter from "../internal/bidiAdapter.ts"
import * as BidiContexts from "../internal/bidiAdapter/contexts.ts"
import * as BrowserImpl from "../internal/browser.ts"
import * as BrowserClock from "../internal/browserClock.ts"
import * as Connect from "../internal/connect.ts"
import * as FirefoxLauncher from "../internal/firefoxLauncher.ts"
import * as LaunchOptionsImpl from "../internal/launchOptions.ts"
import type * as Url from "../Url.ts"
import type * as UserContext from "../UserContext.ts"

/**
 * Settings for launching Firefox: `Browser.LaunchOptions`, and the preferences to write to its profile.
 *
 * @see {@link layer}
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface LaunchOptions extends Browser.LaunchOptions {
  /**
   * Firefox preferences to set at launch, by name, as `about:config` lists them: a string, an integer, or a boolean
   * each.
   *
   * **Details**
   *
   * The launch writes them to the profile's `user.js` after the launch profile's preferences and Strider's own, so
   * where they name the same preference, this value is the one Firefox uses. The launch's span records every
   * preference it wrote, these included.
   *
   * A number is a whole one from -2147483648 to 2147483647, which is what Firefox holds; it keeps a decimal
   * preference as a string, such as `"1.5"`. The launch fails with `InvalidInput`, before Firefox starts, for any
   * other number, and for a name or string with a NUL character or half of a surrogate pair, since Firefox would drop
   * the preference. A custom launch profile's preferences are checked the same way, unless these override them.
   *
   * **Gotchas**
   *
   * Firefox ignores a value of another type than the preference's own, and the launch can't tell:
   * `layout.css.devPixelsPerPx` is a string, so give it `"2"`, not `2`.
   *
   * Overriding a preference Strider sets turns off what it gives: `dom.testing.testutils.enabled: false` makes
   * `Page.collectGarbage` fail, `network.proxy.allow_hijacking_localhost: false` keeps loopback traffic off a
   * context's proxy, and, when headless, `ui.primaryPointerCapabilities` or `ui.allPointerCapabilities` change what
   * pointer pages see.
   *
   * They last as long as the launch. In a `userDataDir` you keep, closing the browser gives each preference back the
   * value it had before, or unsets it, unless it was changed to another value while Firefox ran. To keep a preference
   * in that directory for every launch, set it in the directory's own `user.js`.
   *
   * **Example** (Refusing every connection through a proxy at a closed port)
   *
   * ```ts import.meta.vitest
   * import { NodeServices, NodeSocket } from "@effect/platform-node"
   * import { Firefox } from "@usestrider/browser/firefox"
   * import { Layer } from "effect"
   *
   * const FirefoxLive = Firefox.layer({
   *   executablePath: "/usr/bin/firefox",
   *   prefs: {
   *     "network.proxy.type": 1,
   *     "network.proxy.http": "127.0.0.1",
   *     "network.proxy.http_port": 1,
   *     "network.proxy.share_proxy_settings": true
   *   }
   * }).pipe(
   *   Layer.provide([NodeServices.layer, NodeSocket.layerWebSocketConstructor])
   * )
   * ```
   *
   * @default none
   */
  readonly prefs?: Readonly<Record<string, string | number | boolean>> | undefined
  /**
   * A directory to keep Firefox's startup cache in, so that later launches on temporary profiles start faster.
   *
   * **Details**
   *
   * Without it, every temporary profile starts empty, and Firefox loads its own code uncached. With it, a launch
   * copies the cache files saved there into its profile before Firefox starts. A launch that finds none Firefox can
   * use, such as the first one or the first after Firefox is updated, asks Firefox to quit as the layer closes,
   * then saves the files for the next launch.
   *
   * There's one set of files for each Firefox executable path, about 20 MB: `compatibility.ini`, `scriptCache.bin`,
   * `scriptCache-child.bin`, and `startupCache.8.little`, which hold compiled code of the Firefox build and nothing
   * from a profile or a page, and `sizes.json`, their sizes, so that a set cut short since isn't used. The directory
   * is created, with its parents, if it isn't there, readable by its owner only; one that's there keeps its
   * permissions. A relative path is taken from the working directory. Several programs can share it, and it's safe to
   * delete while no launch is using it.
   *
   * **Gotchas**
   *
   * The launch that saves the files closes more slowly. A CI job that starts from an empty disk gains only from its
   * second launch, unless it restores the directory. Anyone who can write to the directory can run code in the
   * Firefoxes launched with it, so restore it only from somewhere you trust.
   *
   * Nothing is saved when Firefox crashes or has to be stopped with a signal. A save that doesn't happen logs a
   * warning, and the close succeeds. With `userDataDir`, the launch fails with `InvalidInput`. A directory that
   * can't be created fails it with `ProfileUnavailable`.
   *
   * **Example** (Keeping the startup cache beside the project)
   *
   * ```ts import.meta.vitest
   * import { Firefox } from "@usestrider/browser/firefox"
   *
   * const options: Firefox.LaunchOptions = {
   *   executablePath: "/usr/bin/firefox",
   *   startupCacheDirectory: "./.cache/firefox"
   * }
   * ```
   *
   * @default none
   */
  readonly startupCacheDirectory?: FilePath.Local | string | undefined
  /**
   * Launches Firefox with `--remote-allow-system-access`, so Strider can turn scripts off in a context or a page
   * (`javaScript: "disabled"`) through Firefox's own per-tab switch, and cancel a download in progress
   * (`Download.cancel`) through Firefox's own download list, neither of which WebDriver BiDi has a command for.
   *
   * **Details**
   *
   * Without it, `javaScript: "disabled"` and `Download.cancel` fail as unsupported on Firefox. With it, scripts are
   * off as Firefox turns them off: no page script runs, in any frame, and `<noscript>` content shows; Strider's own
   * evaluations still run. A canceled download ends `Canceled`, and Firefox removes its partial file. Strider finds
   * the download in Firefox's list by its page, URL, start time, and the context's downloads folder; when that doesn't
   * pick out exactly one, as in a context with `downloads: "none"`, the cancel fails with `BackendFailure` and nothing
   * is canceled.
   *
   * **Gotchas**
   *
   * Anyone who can reach the browser's remote endpoint can then run privileged browser script, that is, run code as
   * the user who launched Firefox. What it enables rests on Firefox internals, not a protocol, so a Firefox release
   * can remove them; Strider checks for them at connect and reports unsupported only the capability that needs a
   * missing one, naming it, when they are gone. Passing the flag in `args` without this option opens the endpoint but Strider
   * doesn't use it.
   *
   * **Example** (Launching Firefox that can turn scripts off)
   *
   * ```ts import.meta.vitest
   * import { Firefox } from "@usestrider/browser/firefox"
   *
   * const options: Firefox.LaunchOptions = {
   *   executablePath: "/usr/bin/firefox",
   *   allowSystemAccess: true
   * }
   * ```
   *
   * @default false
   */
  readonly allowSystemAccess?: boolean | undefined
}

/**
 * Launches the Firefox executable at `executablePath` and provides it as `Browser`.
 *
 * **Details**
 *
 * The browser gets a temporary profile, created before it starts and deleted after it exits, unless `userDataDir` names
 * one you own. Once `Firefox.layer` connects to the browser it launched, closing the layer's scope ends it. On a
 * temporary profile, which nothing is kept from, Strider sends SIGTERM at once, unless there's a startup cache to save
 * from it: with `startupCacheDirectory`, a launch that finds none Firefox can use there asks it to quit instead. On a
 * `userDataDir`, it asks Firefox to quit, so the profile is saved. Either way, if Firefox is still running five seconds
 * later, Strider sends SIGTERM, a second one where it began with a signal, and SIGKILL five seconds after that, so a
 * hung browser can take roughly ten seconds to stop, plus process-group cleanup. If startup fails after spawning the
 * browser, cleanup uses signals.
 *
 * For Firefox to quit by itself on a temporary profile too, run `browser.close` on the `Browser` service before the
 * layer closes.
 *
 * The launch is the `Browser.launch` operation, from starting the browser to configuring its default context, so it
 * has the deadline around it, from `Deadline.within`, or else the default budget. A browser still starting when that
 * deadline passes fails the layer with `Deadline.Timeout` and is stopped; one that exited fails it with
 * `ProcessExited`.
 *
 * Firefox writes cookies and localStorage to the profile as it quits, so asking it to quit is what keeps them in a
 * supplied profile, as a best effort; crashes and forced termination can still lose writes. The layer starts the browser
 * with the platform's `ChildProcessSpawner` and `FileSystem`, which `NodeServices.layer` from
 * `@effect/platform-node` provides, and reaches it with a `WebSocketConstructor`, such as
 * `NodeSocket.layerWebSocketConstructor`.
 *
 * The browser starts with core dumps off, so a process that crashes exits at once and the page is reported as
 * crashed without waiting for the host to write a core. `coreDumps: true` leaves the limit as the host sets it.
 *
 * **Example** (Keeping core dumps to debug a crash)
 *
 * ```ts import.meta.vitest
 * import { NodeServices, NodeSocket } from "@effect/platform-node"
 * import { Firefox } from "@usestrider/browser/firefox"
 * import { Layer } from "effect"
 *
 * const FirefoxLive = Firefox.layer({
 *   executablePath: "/usr/bin/firefox",
 *   coreDumps: true
 * }).pipe(
 *   Layer.provide([NodeServices.layer, NodeSocket.layerWebSocketConstructor])
 * )
 * ```
 *
 * **Example** (Launching headless Firefox)
 *
 * ```ts import.meta.vitest
 * import { NodeServices, NodeSocket } from "@effect/platform-node"
 * import { Browser } from "@usestrider/browser"
 * import { Firefox } from "@usestrider/browser/firefox"
 * import { Effect, Layer } from "effect"
 *
 * const FirefoxLive = Firefox.layer({ executablePath: "/usr/bin/firefox" }).pipe(
 *   Layer.provide([NodeServices.layer, NodeSocket.layerWebSocketConstructor])
 * )
 *
 * const program = Effect.scoped(Effect.gen(function*() {
 *   const page = yield* Browser.newPage()
 *   yield* page.goto("https://example.com")
 * })).pipe(Effect.provide(FirefoxLive))
 * ```
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/FileSystem`, `effect/process/ChildProcessSpawner`, `effect/socket/Socket`
 * @stability unstable
 * @category layers
 * @since 0.1.0
 */
export const layer = (
  options: LaunchOptions
): Layer.Layer<
  Browser.Browser,
  Browser.BrowserError | UserContext.UserContextError | Deadline.Timeout,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
> =>
  BrowserImpl.layerLaunched(
    "Firefox",
    options.defaultContext,
    BidiContexts.refuseProxy,
    (sink, proxy) =>
      Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
        Effect.flatMap(
          FirefoxLauncher.launch({
            ...LaunchOptionsImpl.settings(options),
            prefs: options.prefs,
            startupCacheDirectory: options.startupCacheDirectory,
            allowSystemAccess: options.allowSystemAccess
          }),
          ({ blocksDataNavigation, launched, temporaryProfile, transport }) =>
            BidiAdapter.connect(transport, {
              sink,
              ownership: "launched",
              launched,
              temporaryProfile,
              blocksDataNavigation,
              acceptInsecureCerts: options.defaultContext?.acceptInsecureCerts,
              proxy,
              allowSystemAccess: options.allowSystemAccess,
              fileSystem
            })
        )),
    undefined,
    () =>
      LaunchOptionsImpl.networkPolicy(
        "Firefox",
        options,
        FirefoxLauncher.prefsFor({ ...LaunchOptionsImpl.settings(options), prefs: options.prefs })
      )
  ).pipe(BrowserClock.layerLive)

/**
 * Launches Firefox as `layer` does, with options read from configuration, such as the executable path from each
 * machine's environment.
 *
 * **Example** (Reading the executable's path from the environment)
 *
 * ```ts import.meta.vitest
 * import { NodeServices, NodeSocket } from "@effect/platform-node"
 * import { Browser } from "@usestrider/browser"
 * import { Firefox } from "@usestrider/browser/firefox"
 * import { Config, Effect, Layer } from "effect"
 *
 * const FirefoxLive = Firefox.layerConfig({
 *   executablePath: Config.String("FIREFOX_PATH")
 * }).pipe(Layer.provide([NodeServices.layer, NodeSocket.layerWebSocketConstructor]))
 *
 * const program = Effect.scoped(Effect.gen(function*() {
 *   const page = yield* Browser.newPage()
 *   yield* page.goto("https://example.com")
 * })).pipe(Effect.provide(FirefoxLive))
 * ```
 *
 * @see {@link layer}
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/FileSystem`, `effect/process/ChildProcessSpawner`, `effect/socket/Socket`
 * @stability unstable
 * @category layers
 * @since 0.1.0
 */
export const layerConfig = (
  options: Config.Wrap<LaunchOptions>
): Layer.Layer<
  Browser.Browser,
  Browser.BrowserError | UserContext.UserContextError | Deadline.Timeout | Config.ConfigError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Socket.WebSocketConstructor
> => LaunchOptionsImpl.fromConfig(options, layer)

/**
 * Connects to a running Firefox at `endpoint` and provides it as `Browser`.
 *
 * **Details**
 *
 * `endpoint` is Firefox's remote agent, as `--remote-debugging-port` starts it (`ws://127.0.0.1:9222`); `/session`
 * is added when the URL has no path. The connection starts a WebDriver BiDi session and ends it when the layer's
 * scope closes. Pages and contexts that were already open stay open, and each page's `workers` lists the dedicated
 * workers it already had as soon as the layer is built. Where a page has a running dedicated worker, connecting also
 * waits for the open pages to say which are theirs. A page that doesn't answer within `Protocol.CommandTimeout`, or
 * that Firefox refuses to read, as its own `about:` pages, lists none of those it had. The connection needs a `WebSocketConstructor`,
 * such as `NodeSocket.layerWebSocketConstructor` from `@effect/platform-node`.
 *
 * **Gotchas**
 *
 * - Firefox allows one session at a time, and keeps a session after its connection closes until something ends
 *   it: a connect while another client holds one fails with `ConnectionFailed`.
 * - An attached session leaves file choosers to the browser, because a session's prompt settings apply to the
 *   whole browser.
 * - Once the connection's handshake has succeeded, a page whose script is busy as Strider connects reads as loading
 *   until the script ends, however long that takes.
 *
 * **Example** (Driving a Firefox started with `--remote-debugging-port=9222`)
 *
 * ```ts import.meta.vitest
 * import { NodeSocket } from "@effect/platform-node"
 * import { Browser } from "@usestrider/browser"
 * import { Firefox } from "@usestrider/browser/firefox"
 * import { Effect, Layer } from "effect"
 *
 * const Attached = Firefox.layerConnect("ws://127.0.0.1:9222").pipe(
 *   Layer.provide(NodeSocket.layerWebSocketConstructor)
 * )
 *
 * const program = Effect.scoped(Effect.gen(function*() {
 *   const page = yield* Browser.newPage()
 *   yield* page.goto("https://shop.example.com")
 *   return yield* page.title
 * })).pipe(Effect.provide(Attached))
 * ```
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/socket/Socket`
 * @stability unstable
 * @category layers
 * @since 0.1.0
 */
export const layerConnect = (
  endpoint: Url.Url | string,
  options?: Browser.ConnectOptions | undefined
): Layer.Layer<Browser.Browser, Browser.BrowserError, Socket.WebSocketConstructor> =>
  BrowserImpl.layer((sink) =>
    Effect.gen(function*() {
      const url = yield* Connect.firefoxWebSocket(endpoint)
      const transport = yield* Connect.webSocket(url, options)
      return yield* BidiAdapter.connect(transport, { sink, ownership: "attached" })
    })
  ).pipe(BrowserClock.layerLive)
