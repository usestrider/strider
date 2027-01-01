/**
 * The Chromium backend: Chromium, Chrome, and Edge, over the Chrome DevTools Protocol.
 *
 * A launch runs the executable you name, and nothing is looked up or downloaded; `strider browsers` lists the
 * browsers it can find. A protocol failure's `BackendFailure` carries the CDP error as its `cause`: the
 * `ProtocolError`, with the browser's own code and message.
 *
 * @stability unstable
 * @since 0.1.0
 */
import type * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import type * as Layer from "effect/Layer"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Socket from "effect/socket/Socket"
import type * as Browser from "../Browser.ts"
import type * as Deadline from "../Deadline.ts"
import * as Adapter from "../internal/adapter.ts"
import * as BrowserImpl from "../internal/browser.ts"
import * as BrowserClock from "../internal/browserClock.ts"
import * as CdpAdapter from "../internal/cdpAdapter.ts"
import * as ChromiumIdentity from "../internal/chromiumIdentity.ts"
import * as ChromiumLauncher from "../internal/chromiumLauncher.ts"
import * as Connect from "../internal/connect.ts"
import * as EndpointSource from "../internal/endpointSource.ts"
import * as LaunchOptionsImpl from "../internal/launchOptions.ts"
import * as ProxyHttpClient from "../internal/proxyHttpClient.ts"
import * as CdpConnection from "../protocol/CdpConnection.ts"
import * as Protocol from "../protocol/Protocol.ts"
import type * as Url from "../Url.ts"
import type * as UserContext from "../UserContext.ts"

/**
 * Settings for launching Chromium, Chrome, or Edge: `Browser.LaunchOptions`, and whether the browser opens its
 * startup window.
 *
 * **Example** (Launching headed Chrome with its startup window)
 *
 * ```ts import.meta.vitest
 * import { NodeServices } from "@effect/platform-node"
 * import { Chromium } from "@usestrider/browser/chromium"
 * import { Layer } from "effect"
 *
 * const options: Chromium.LaunchOptions = {
 *   executablePath: "/usr/bin/google-chrome",
 *   headless: false,
 *   args: ["--window-size=1440,900"],
 *   startupWindow: true
 * }
 *
 * const ChromeLive = Chromium.layer(options).pipe(Layer.provide(NodeServices.layer))
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface LaunchOptions extends Browser.LaunchOptions {
  /**
   * Open Chromium's startup window, with its first tab, at launch. With `false`, the launch passes
   * `--no-startup-window` and the browser starts with no page: open one with `Browser.newPage`. With `true`, the
   * default context starts with one page at `about:blank`, or at a page among `args` (or a custom launch profile's
   * `args`) in place of `about:blank`, which `browser.defaultContext.pages` lists once Strider has attached to it;
   * wait for it with `pages.waitFor`.
   *
   * **When to use**
   *
   * Use when a program works in the browser's first tab, or needs the default context's session cookies to last
   * while no page of its own is open.
   *
   * **Gotchas**
   *
   * Without the startup window, the default context's session cookies, those with no expiry, are cleared when its
   * last page closes while the browser runs. Keeping a page open, using a context of your own from
   * `Browser.newContext`, or setting `startupWindow: true` keeps them. With `true`, `--no-startup-window` (or
   * `-no-startup-window`) in `args` or a custom launch profile's `args` fails the launch with `InvalidInput` before
   * the browser starts; with `false`, the same switch changes nothing, while a page among `args` (or a custom launch
   * profile's `args`), an argument that doesn't start with `-`, fails the launch with `InvalidInput` before the
   * browser starts, saying to set `startupWindow: true`. The startup window costs about a tenth of a second of launch
   * and first page.
   *
   * **Example** (Launching with no page, and opening one)
   *
   * ```ts import.meta.vitest
   * import { NodeServices } from "@effect/platform-node"
   * import { Browser } from "@usestrider/browser"
   * import { Chromium } from "@usestrider/browser/chromium"
   * import { Effect, Layer } from "effect"
   *
   * const ChromiumLive = Chromium.layer({
   *   executablePath: "/usr/bin/chromium",
   *   startupWindow: false
   * }).pipe(Layer.provide(NodeServices.layer))
   *
   * const program = Effect.scoped(Effect.gen(function*() {
   *   const page = yield* Browser.newPage()
   *   yield* page.goto("https://example.com")
   * })).pipe(Effect.provide(ChromiumLive))
   * ```
   *
   * **Example** (Working in the browser's first tab)
   *
   * ```ts import.meta.vitest
   * import { NodeServices } from "@effect/platform-node"
   * import { Browser } from "@usestrider/browser"
   * import { Chromium } from "@usestrider/browser/chromium"
   * import { Effect, Layer } from "effect"
   *
   * const ChromiumLive = Chromium.layer({
   *   executablePath: "/usr/bin/chromium",
   *   startupWindow: true
   * }).pipe(Layer.provide(NodeServices.layer))
   *
   * const program = Effect.scoped(Effect.gen(function*() {
   *   const browser = yield* Browser.Browser
   *   const context = yield* browser.defaultContext.control
   *   const [first] = yield* context.pages.waitFor((pages) => pages.length > 0)
   *   yield* first!.goto("https://example.com")
   * })).pipe(Effect.provide(ChromiumLive))
   * ```
   *
   * @default false
   */
  readonly startupWindow?: boolean | undefined
}

/**
 * Launches the Chromium, Chrome, or Edge executable at `executablePath` and provides it as `Browser`.
 *
 * **Details**
 *
 * The browser starts with no page unless `startupWindow` is `true`; open one with `Browser.newPage`. It gets a
 * temporary profile, created before it starts and deleted after it exits, unless
 * `userDataDir` names one you own. Once `Chromium.layer` connects to the browser it launched, closing the
 * layer's scope asks that browser to close and waits up to five seconds for process exit. If it is still
 * running, Strider sends SIGTERM, then SIGKILL five seconds later if it has not exited. A hung browser can take
 * roughly ten seconds to stop, plus process-group cleanup. If startup fails after spawning the browser, cleanup
 * skips the graceful-close wait and uses signals.
 *
 * On Linux, Chromium's crash handler can keep some of the browser's processes from ending after the browser has
 * exited. Strider then ends that handler, and a crash dump it was still writing is lost.
 *
 * The launch is the `Browser.launch` operation, from starting the browser to configuring its default context, so it
 * has the deadline around it, from `Deadline.within`, or else the default budget. A browser still starting when that
 * deadline passes fails the layer with `Deadline.Timeout` and is stopped; one that exited fails it with
 * `ProcessExited`.
 *
 * This best-effort shutdown helps preserve recent storage in a supplied profile; crashes and forced termination
 * can still lose writes. The layer starts the browser with the platform's `ChildProcessSpawner` and `FileSystem`,
 * which `NodeServices.layer` from `@effect/platform-node` provides.
 *
 * The browser starts with core dumps off, so a renderer that crashes exits at once and the page is reported as
 * crashed without waiting for the host to write a core. `coreDumps: true` leaves the limit as the host sets it.
 *
 * **Example** (Keeping core dumps to debug a crash)
 *
 * ```ts import.meta.vitest
 * import { NodeServices } from "@effect/platform-node"
 * import { Chromium } from "@usestrider/browser/chromium"
 * import { Layer } from "effect"
 *
 * const ChromiumLive = Chromium.layer({
 *   executablePath: "/usr/bin/chromium",
 *   coreDumps: true
 * }).pipe(
 *   Layer.provide(NodeServices.layer)
 * )
 * ```
 *
 * **Example** (Launching headless Chromium)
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
 *   yield* page.goto("https://example.com")
 * })).pipe(Effect.provide(ChromiumLive))
 * ```
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/FileSystem`, `effect/process/ChildProcessSpawner`
 * @stability unstable
 * @category layers
 * @since 0.1.0
 */
export const layer = (
  options: LaunchOptions
): Layer.Layer<
  Browser.Browser,
  Browser.BrowserError | UserContext.UserContextError | Deadline.Timeout,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> =>
  BrowserImpl.layerLaunched(
    "Chromium",
    options.defaultContext,
    ChromiumLauncher.refuseProxy,
    (sink, proxy) =>
      Effect.flatMap(
        ChromiumLauncher.launch({
          ...LaunchOptionsImpl.settings(options),
          proxy,
          startupWindow: options.startupWindow ?? false
        }),
        ({ launched, transport }) =>
          CdpAdapter.connect(transport, {
            sink,
            ownership: "launched",
            launched,
            acceptInsecureCerts: options.defaultContext?.acceptInsecureCerts,
            proxy
          })
      ),
    undefined,
    () => LaunchOptionsImpl.networkPolicy("Chromium", options)
  ).pipe(BrowserClock.layerLive)

/**
 * Launches Chromium, Chrome, or Edge as `layer` does, with options read from configuration, such as the
 * executable path from each machine's environment.
 *
 * **Example** (Reading the executable's path from the environment)
 *
 * ```ts import.meta.vitest
 * import { NodeServices } from "@effect/platform-node"
 * import { Browser } from "@usestrider/browser"
 * import { Chromium } from "@usestrider/browser/chromium"
 * import { Config, Effect, Layer } from "effect"
 *
 * const ChromiumLive = Chromium.layerConfig({
 *   executablePath: Config.String("CHROMIUM_PATH")
 * }).pipe(Layer.provide(NodeServices.layer))
 *
 * const program = Effect.scoped(Effect.gen(function*() {
 *   const page = yield* Browser.newPage()
 *   yield* page.goto("https://example.com")
 * })).pipe(Effect.provide(ChromiumLive))
 * ```
 *
 * @see {@link layer}
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/FileSystem`, `effect/process/ChildProcessSpawner`
 * @stability unstable
 * @category layers
 * @since 0.1.0
 */
export const layerConfig = (
  options: Config.Wrap<LaunchOptions>
): Layer.Layer<
  Browser.Browser,
  Browser.BrowserError | UserContext.UserContextError | Deadline.Timeout | Config.ConfigError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> => LaunchOptionsImpl.fromConfig(options, layer)

/**
 * Connects to a running Chromium, Chrome, or Edge at `endpoint` and provides it as `Browser`.
 *
 * **Details**
 *
 * `endpoint` is the browser's WebSocket (`ws://127.0.0.1:9222/devtools/browser/…`), or its HTTP endpoint
 * (`http://127.0.0.1:9222`), whose `/json/version` names the WebSocket. `json/version` is added to the endpoint's
 * path, keeping its query, so a browser a gateway serves under a path (`https://gateway.example.com/browser?token=…`)
 * is asked at `/browser/json/version?token=…`. The pages that were open are observed:
 * `browser.pages` lists them, and `inspect` and `control` give access to one for a scope. A tab whose page had
 * crashed before the connection isn't listed. The service and shared
 * workers already running are listed in their context's `workers` once the layer is built: connecting waits until
 * each has answered its setup, or has ended. It doesn't wait for the dedicated workers of the pages already open:
 * a page's `workers` waits for its own, and the context's `workers` can list them shortly after. `options.headers`
 * go with the handshake and the lookup. Pages and contexts that were already open stay open after the layer's scope
 * closes.
 * The connection needs a `WebSocketConstructor`, such as `NodeSocket.layerWebSocketConstructor` from
 * `@effect/platform-node`.
 *
 * The `/json/version` lookup follows the environment's proxy, read through `Config`: `HTTP_PROXY` for an `http:`
 * endpoint, which the proxy is asked for in absolute form with the endpoint's `Host`, and `HTTPS_PROXY` for an
 * `https:` one, reached through a `CONNECT`, with TLS to the endpoint inside the tunnel. The lower-case names come
 * first. Redirects are followed as `fetch` follows them, up to 20, each asked directly or through the proxy its own
 * URL calls for; one to another origin drops `Authorization` and `Cookie`. `NO_PROXY` lists the hosts
 * asked directly, as Playwright reads it: `*` for all of them, `.example.com` for the hosts ending with it but not
 * `example.com` itself, `*example.com` for every host ending with `example.com`, and `host:port` for one port.
 * Credentials in a proxy's URL go as `Proxy-Authorization`.
 *
 * **Gotchas**
 *
 * - Only the lookup goes through the proxy: the WebSocket it names is connected to directly.
 * - A tab or cross-site iframe that has a dialog open, or a script busy, as Strider connects answers nothing until
 *   that ends. It stays listed however long that takes and works afterwards. Until then, calls that wait for it, such
 *   as evaluations, navigations, and `page.url.waitFor`, fail with `Timeout`; `control`, listing frames, and some
 *   locator reads don't wait; and reading `page.url` or `page.status` directly waits with no deadline, as reading
 *   `page.workers` does where the page has a dedicated worker. A worker that answers nothing holds `page.workers`
 *   only until its setup is given up after `Protocol.CommandTimeout`. A dialog that was already open isn't reported, so no
 *   `Dialog.handle` handler answers it.
 *
 * **Example** (Inspecting a tab of a browser started with `--remote-debugging-port=9222`)
 *
 * ```ts import.meta.vitest
 * import { NodeSocket } from "@effect/platform-node"
 * import { Browser } from "@usestrider/browser"
 * import { Chromium } from "@usestrider/browser/chromium"
 * import { Effect, Layer } from "effect"
 *
 * const Attached = Chromium.layerConnect("http://127.0.0.1:9222").pipe(
 *   Layer.provide(NodeSocket.layerWebSocketConstructor)
 * )
 *
 * const firstHeading = Effect.scoped(Effect.gen(function*() {
 *   const [first] = yield* (yield* Browser.Browser).pages
 *   const page = yield* first!.inspect
 *   return yield* page.getByRole("heading").readText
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
      const url = yield* Connect.chromiumWebSocket(endpoint, options).pipe(Effect.provide(ProxyHttpClient.layer))
      const transport = yield* Connect.webSocket(url, options)
      const sockets = yield* Socket.WebSocketConstructor
      // A claim connects later, from an operation that doesn't know where the endpoint came from
      const variable = yield* EndpointSource.Variable
      const claimClient = Connect.webSocket(url, options).pipe(
        Effect.flatMap(CdpConnection.make),
        Effect.provideService(Socket.WebSocketConstructor, sockets),
        Effect.provideService(EndpointSource.Variable, variable),
        Effect.mapError((error) =>
          Adapter.protocolError(
            new Protocol.ProtocolError({
              reason: new Protocol.Rejected({
                method: "claims.connect",
                reason: "Unrecognized",
                code: "connection",
                description: error.message
              })
            })
          )
        )
      )
      return yield* CdpAdapter.connect(transport, {
        claimClient,
        sink,
        ownership: "attached",
        browserIdentity: ChromiumIdentity.fromWebSocket(url)
      })
    })
  ).pipe(BrowserClock.layerLive)
