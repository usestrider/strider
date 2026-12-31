/**
 * The WebKit backend: stock WebKitGTK and WPE, launched in automation mode or attached through their inspector.
 *
 * A launch runs the MiniBrowser you name, and nothing is looked up or downloaded; `strider browsers` lists the ones
 * it can find. Strider drives the MiniBrowser through its inspector server's socket, with WebKit's Automation
 * protocol and its inspector protocol, both generated from WebKitGTK's source
 * (`@usestrider/browser/webkit-automation-protocol` and `/webkit-stock-protocol`). An attach reaches a running
 * browser's inspector server over HTTP. A protocol failure's `BackendFailure` carries the `ProtocolError` as its
 * `cause`, with the browser's own code and message.
 *
 * @stability unstable
 * @since 0.1.0
 */
import * as Config from "effect/Config"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Layer from "effect/Layer"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Socket from "effect/socket/Socket"
import type * as Browser from "../Browser.ts"
import type * as Deadline from "../Deadline.ts"
import * as BrowserImpl from "../internal/browser.ts"
import * as BrowserClock from "../internal/browserClock.ts"
import * as Connect from "../internal/connect.ts"
import * as LaunchSettings from "../internal/launchOptions.ts"
import * as WebKitAdapter from "../internal/webkitAdapter.ts"
import * as WebKitAutomation from "../internal/webkitAutomation.ts"
import * as WebKitVideo from "../internal/webkitVideo.ts"
import type * as SocketConnector from "../protocol/SocketConnector.ts"
import type * as Url from "../Url.ts"
import type * as UserContext from "../UserContext.ts"

/**
 * WebKit launch settings, including explicitly enabled PNG-polled video.
 *
 * **Example** (Choosing video sampling and its output directory)
 *
 * ```ts import.meta.vitest
 * import { WebKit } from "@usestrider/browser/webkit"
 *
 * const options: WebKit.LaunchOptions = {
 *   executablePath: "/opt/MiniBrowser",
 *   video: { polled: "100 millis", directory: "/tmp/videos" }
 * }
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface LaunchOptions extends Browser.LaunchOptions {
  /**
   * Enables serial PNG polling for video with a supplied `VideoWriter`. The initial capture is immediate;
   * subsequent captures wait at least `polled` after capture completes, with backpressure from the writer. The interval must be finite and positive.
   * The directory must already exist and be writable, and its files remain caller-owned. This does not enable downloads.
   * No audio is recorded; each sample keeps its time in a variable-rate file. States between captures can be missed.
   *
   * @default undefined — video is disabled
   */
  readonly video?: { readonly polled: Duration.Input; readonly directory: string } | undefined
}

/**
 * WebKit inspector connection settings, including the same polled-video opt-in as `LaunchOptions`.
 *
 * **Example** (Choosing polling for an attached browser)
 *
 * ```ts import.meta.vitest
 * import { WebKit } from "@usestrider/browser/webkit"
 *
 * const options: WebKit.ConnectOptions = {
 *   video: { polled: "100 millis", directory: "/tmp/videos" }
 * }
 * ```
 *
 * @see {@link LaunchOptions}
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface ConnectOptions extends Browser.ConnectOptions {
  /**
   * Enables PNG-polled video with a supplied `VideoWriter` and `FileSystem`, using an existing writable output directory.
   *
   * @default undefined — video is disabled
   */
  readonly video?: LaunchOptions["video"]
}

/**
 * Launches WebKitGTK's or WPE's MiniBrowser in automation mode and provides it as `Browser`.
 *
 * **Details**
 *
 * An executable not named `MiniBrowser` fails with `InvalidInput`. The layer starts it with the platform's
 * `ChildProcessSpawner` and `FileSystem`, which `NodeServices.layer` from `@effect/platform-node` provides. The
 * browser's inspector server listens on a local port, which Strider reaches through the `SocketConnector` in
 * context: provide one with `SocketConnector.layer` (`@usestrider/browser/protocol`). Each context is a browser
 * process of its own, with an ephemeral automation profile; the default context's process holds the browser's first
 * tab. `userDataDir` fails with `Unsupported` before creating the directory or starting MiniBrowser (`temporaryDirectory`
 * still chooses where each process's temporary XDG directories go).
 * The launch is the `Browser.launch` operation, from starting the browser to configuring its default context, so it
 * has the deadline around it, from `Deadline.within`, or else the default budget; a new context's process has its
 * `newContext`'s. A process still starting when that deadline passes fails with `Deadline.Timeout` and is stopped. The
 * window opens on the display that `DISPLAY` or `WAYLAND_DISPLAY` names. The browser exits when the layer's scope
 * closes.
 *
 * The browser starts with core dumps off, so a process that crashes exits at once and the page is reported as
 * crashed without waiting for the host to write a core. `coreDumps: true` leaves the limit as the host sets it.
 *
 * Launch requires Linux with readable child procfs (`/proc/<pid>/net/tcp` and `/proc/<pid>/fd`). Before and after
 * connecting, the spawned PID itself must hold the same inspector listener; its descriptors are read only once a
 * listener on the port exists. A wrapper must exec MiniBrowser rather
 * than only fork it. Unsupported operating systems and unverifiable ownership fail with `ConnectionFailed`.
 * A procfs read failure stops ownership attempts and closes any rejected connection, then waits for the child's
 * exit event within the remaining launch deadline. If no exit is observed, refusal retains the access error.
 * A child exit observed during startup fails with `ProcessExited`, with an exit code when available and stderr
 * collected within that same deadline. Explicit ownership and access refusals use `ConnectionFailed`'s `refused`
 * stage. `ProcessExited` and `ConnectionFailed` explain the applicable launch requirements
 * and the attach alternative. Use `layerAttach` with an externally managed inspector HTTP endpoint when launch
 * ownership cannot be verified.
 *
 * Video is disabled unless `video` and a `VideoWriter` service are both provided. `polled` is a finite positive
 * delay after each completed PNG capture; 100 ms is a starting point, not a default or a responsiveness guarantee.
 * Captures add work to the page and can miss short states. The variable-rate file keeps each sample until the next or recording end. The output directory
 * must already exist and be writable; a relative one is resolved against the program's working directory, which
 * needs Effect's `Path`. Invalid video settings fail with `InvalidInput` before launch.
 * Files remain in that caller-owned directory. Downloads and native screencasts remain unsupported.
 *
 * **Gotchas**
 *
 * - WebKitGTK has no headless mode: `headless: true` fails with `InvalidInput`. Give it a display, such as Xvfb's.
 * - `MiniBrowser --automation` is always ephemeral: `userDataDir` fails with `Unsupported` before directory creation or
 *   launch, and `--profile-dir` in `args` fails with `InvalidInput`. Clicking and typing require a launched
 *   MiniBrowser. Use `StorageState` to reuse cookies and storage between launches, and `temporaryDirectory` to
 *   choose where temporary directories live. To inspect or navigate a persistent profile, use `layerAttach` with a
 *   MiniBrowser started outside Strider with `--profile-dir`.
 * - Stock WebKit has no isolated worlds: `evaluate` fails with `Unsupported`, so use `evaluateInMainWorld`. The
 *   locator engine and init scripts run in the page's own world, where its scripts can see them.
 * - `alert`, `confirm`, and `prompt` dialogs arrive as `Unknown`, with their message: stock WebKit's Automation
 *   doesn't say which kind is open. `beforeunload` prompts never open on navigation, reload, or close (WebKit answers
 *   leave for every automated page per WebDriver), and `close({ runBeforeUnload: true })` fails with `Unsupported`
 *   (`close.runBeforeUnload`).
 * - A page another page opens has no opener, so `Popup.next` fails with `Unsupported`; find the page in the
 *   context's `pages`.
 * - A context's cookie list is the cookies its open pages are sent, and a host-only cookie is set as a domain
 *   cookie.
 * - A plain `page.reload()` refetches the main document without `If-Modified-Since` or `If-None-Match`. WebKit can
 *   reuse eligible subresources from its memory cache or revalidate them with those conditional headers. The
 *   launched MiniBrowser has no HTTP disk cache, so neither documents nor `fetch()` responses can come from that
 *   cache.
 * - MiniBrowser's automation session is always ephemeral, so `CacheStorage` entries do not survive a reload (and
 *   subsequent writes to the same cache name read back empty), and the origin-private file system
 *   (`storageState.opfs`) is unavailable both because WebKitGTK disables `StorageAPI` and `FileSystem` by default
 *   and because ephemeral sessions reject `navigator.storage.getDirectory()`.
 * - Each new context starts a browser process, which takes about 0.6 seconds.
 * - History traversal, the locale, the time zone, the user agent, a mobile viewport, touch, keyboard layouts,
 *   permissions, downloads, screencasts, PDFs, and JPEG screenshots fail with `Unsupported`.
 *   `Browser.capabilities` lists what it offers.
 * - Media emulation supports type, color scheme, reduced motion, and contrast values `"more"` and
 *   `"noPreference"`. Forced colors and other contrast values fail with `Unsupported`. In `defaultContext`,
 *   the layer refuses them before starting the browser.
 * - File choosers are reported, but the browser cancels each as it opens, so the input gets a `cancel` event
 *   before any decision; the files a handler chooses arrive after it. A chooser opened by an input inside a closed
 *   shadow root, other than by a script's `click` or `showPicker`, is reported without its input, and files for it
 *   are refused (`fileChooser`).
 * - Linux only: WebKitGTK and WPE are the stock WebKit ports with an automation mode.
 * - A MiniBrowser from Nix needs `glib-networking`'s modules on `GIO_EXTRA_MODULES` for HTTPS, which otherwise
 *   fails with "TLS support is not available"; other distributions install them where GIO looks.
 * - A MiniBrowser from Nix also needs `shared-mime-info`'s `share` directory on `XDG_DATA_DIRS`: WebKitGTK reads a
 *   local file's type from its name's extension there, and without it a file `setInputFiles` sets from a path has
 *   an empty `type`. Other distributions install it in `/usr/share`, where WebKitGTK looks by default.
 * - A MiniBrowser from Nix needs Mesa's driver paths (`LIBGL_DRIVERS_PATH`, `__EGL_VENDOR_LIBRARY_FILENAMES`,
 *   `GBM_BACKENDS_PATH`, with `LIBGL_ALWAYS_SOFTWARE=1` and `GALLIUM_DRIVER=llvmpipe` for software rendering) on
 *   machines without `/run/opengl-driver` or system OpenGL drivers, or WebGL hangs.
 *   With software GL, set `GSK_RENDERER=cairo` to keep the MiniBrowser's GTK4 window renderer on Cairo and
 *   `WEBKIT_SKIA_ENABLE_CPU_RENDERING=1` to make WebKit paint pages with Skia's CPU backend. The web process
 *   still uses llvmpipe for WebGL and WebGL2.
 * - A MiniBrowser from Nix needs GStreamer plugins (`gstreamer.out`, `gst-plugins-base`, `gst-plugins-good`, and
 *   `gst-libav` on `GST_PLUGIN_SYSTEM_PATH_1_0`) for `<audio>` and `<video>` playback, which otherwise hangs; other
 *   distributions install them on GStreamer's default plugin path.
 *
 * **Example** (Enabling polled video)
 *
 * ```ts import.meta.vitest
 * import { NodeServices, NodeSocket } from "@effect/platform-node"
 * import { VideoWriter } from "@usestrider/browser"
 * import { SocketConnector } from "@usestrider/browser/protocol"
 * import { WebKit } from "@usestrider/browser/webkit"
 * import { Layer } from "effect"
 *
 * const Sockets = SocketConnector.layer((endpoint) =>
 *   NodeSocket.makeNet({ host: endpoint.host, port: endpoint.port })
 * )
 * const WebKitLive = WebKit.layer({
 *   executablePath: "/opt/MiniBrowser",
 *   video: { polled: "100 millis", directory: "/tmp/videos" }
 * }).pipe(
 *   Layer.provide(VideoWriter.layerFfmpeg({ path: "/opt/ffmpeg" })),
 *   Layer.provide([NodeServices.layer, Sockets])
 * )
 * ```
 *
 * **Example** (Keeping core dumps to debug a crash)
 *
 * ```ts import.meta.vitest
 * import { NodeServices, NodeSocket } from "@effect/platform-node"
 * import { SocketConnector } from "@usestrider/browser/protocol"
 * import { WebKit } from "@usestrider/browser/webkit"
 * import { Layer } from "effect"
 *
 * const Sockets = SocketConnector.layer((endpoint) =>
 *   NodeSocket.makeNet({ host: endpoint.host, port: endpoint.port })
 * )
 *
 * const WebKitLive = WebKit.layer({
 *   executablePath: "/usr/libexec/webkitgtk-6.0/MiniBrowser",
 *   coreDumps: true
 * }).pipe(Layer.provide([NodeServices.layer, Sockets]))
 * ```
 *
 * **Example** (Launching WebKitGTK's MiniBrowser)
 *
 * ```ts import.meta.vitest
 * import { NodeServices, NodeSocket } from "@effect/platform-node"
 * import { Browser } from "@usestrider/browser"
 * import { SocketConnector } from "@usestrider/browser/protocol"
 * import { WebKit } from "@usestrider/browser/webkit"
 * import { Effect, Layer } from "effect"
 *
 * const Sockets = SocketConnector.layer((endpoint) =>
 *   NodeSocket.makeNet({ host: endpoint.host, port: endpoint.port })
 * )
 *
 * const WebKitLive = WebKit.layer({
 *   executablePath: "/usr/libexec/webkitgtk-6.0/MiniBrowser"
 * }).pipe(Layer.provide([NodeServices.layer, Sockets]))
 *
 * const program = Effect.scoped(Effect.gen(function*() {
 *   const page = yield* Browser.newPage()
 *   yield* page.goto("https://example.com")
 * })).pipe(Effect.provide(WebKitLive))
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
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | SocketConnector.SocketConnector
> =>
  BrowserImpl.layerLaunched(
    "WebKit",
    options.defaultContext,
    WebKitAutomation.refuseProxy,
    (sink, proxy) =>
      Effect.gen(function*() {
        const video = yield* WebKitVideo.settings(options.video)
        // The default context's process accepts insecure certificates from its session's start, and takes the
        // proxy from its environment, and its device scale, which WebKitGTK reads only at launch; every other context
        // is a process of its own
        const group = yield* WebKitAutomation.start(LaunchSettings.settings(options), {
          acceptInsecureCerts: options.defaultContext?.acceptInsecureCerts,
          proxy,
          deviceScaleFactor: options.defaultContext?.emulation?.viewport?.deviceScaleFactor
        })
        return yield* WebKitAdapter.connect(group.transport, {
          sink,
          ownership: "launched",
          automation: group,
          video
        })
      }),
    WebKitAutomation.refuseDefault,
    () => LaunchSettings.networkPolicy("WebKit", options)
  ).pipe(BrowserClock.layerLive)

/**
 * Launches the MiniBrowser as `layer` does, requiring Linux and readable child procfs, with options read from
 * configuration, such as the executable path from
 * each machine's environment.
 *
 * **Example** (Reading the executable's path from the environment)
 *
 * ```ts import.meta.vitest
 * import { NodeServices, NodeSocket } from "@effect/platform-node"
 * import { Browser } from "@usestrider/browser"
 * import { SocketConnector } from "@usestrider/browser/protocol"
 * import { WebKit } from "@usestrider/browser/webkit"
 * import { Config, Effect, Layer } from "effect"
 *
 * const Sockets = SocketConnector.layer((endpoint) =>
 *   NodeSocket.makeNet({ host: endpoint.host, port: endpoint.port })
 * )
 *
 * const WebKitLive = WebKit.layerConfig({
 *   executablePath: Config.String("WEBKIT_PATH")
 * }).pipe(Layer.provide([NodeServices.layer, Sockets]))
 *
 * const program = Effect.scoped(Effect.gen(function*() {
 *   const page = yield* Browser.newPage()
 *   yield* page.goto("https://example.com")
 * })).pipe(Effect.provide(WebKitLive))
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
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | SocketConnector.SocketConnector
> => Layer.unwrap(Effect.map(Config.unwrap(options), layer))

/**
 * Attaches to a running WebKitGTK or WPE browser through its remote inspector and provides it as `Browser`.
 *
 * **Details**
 *
 * Start the browser with `WEBKIT_INSPECTOR_HTTP_SERVER=host:port`. `endpoint` is that server's HTTP endpoint
 * (`http://127.0.0.1:9333`), whose list names a WebSocket for each page; Strider reads the list again every 250 ms
 * for new pages. `options.headers` go with the HTTP requests and the WebSocket handshakes. The pages are observed in
 * one default context: `browser.pages` lists them, and `inspect` and `control` give access to one for a scope. They
 * stay open after the layer's scope closes. The connection needs a `WebSocketConstructor`, such as
 * `NodeSocket.layerWebSocketConstructor` from `@effect/platform-node`.
 *
 * The optional `video` settings enable the same PNG polling as `layer`, with both `VideoWriter` and `FileSystem`
 * provided to this layer. Without both the video options and a writer, video remains unsupported. Invalid video
 * settings fail with `InvalidInput` before connecting; the output directory is independent of downloads.
 *
 * **Gotchas**
 *
 * - The inspector can look but not drive: it has no input, dialogs, emulation, isolated worlds, or browser session.
 *   `newContext`, `newPage`, clicks, typing, dialog handling, and `evaluate` fail with `Unsupported`;
 *   `evaluateInMainWorld` runs in the page's world. `Browser.capabilities` lists what it offers.
 * - The locator engine and init scripts run in the page's own world, where its scripts can see them.
 * - `goto` navigates by setting `location.href`, and fails with `Unsupported` for a fragment of the current
 *   document. Stock WebKit reports no same-document navigation, so `page.url` doesn't follow `history.pushState`
 *   either.
 * - A plain `page.reload()` refetches the main document without `If-Modified-Since` or `If-None-Match`. WebKit can
 *   reuse eligible subresources from its memory cache or revalidate them with those conditional headers.
 * - After a failed load, when the browser shows an error page, at `about:blank`, it is the failed navigation's document.
 * - `screenshot` writes PNG, and JPEG or WebP re-encoded from it in the page by WebKit's own encoder.
 * - An `alert` the page opens stops its scripts, unreported, until a person dismisses it.
 * - A page that has an `alert` open, or a script busy, as Strider attaches answers nothing until that ends. It stays
 *   listed however long that takes and works afterwards. Until then, calls that wait for it, such as evaluations,
 *   navigations, and `page.url.waitFor`, fail with `Timeout`; `control`, listing frames, and some locator reads don't
 *   wait; and reading `page.url` or `page.status` directly waits with no deadline.
 * - Safari's inspector, and proxies to it such as ios-webkit-debug-proxy, list their pages in a format Strider
 *   doesn't read.
 *
 * **Example** (Inspecting a page of a browser started with `WEBKIT_INSPECTOR_HTTP_SERVER=127.0.0.1:9333`)
 *
 * ```ts import.meta.vitest
 * import { NodeSocket } from "@effect/platform-node"
 * import { Browser } from "@usestrider/browser"
 * import { WebKit } from "@usestrider/browser/webkit"
 * import { Effect, Layer } from "effect"
 *
 * const Device = WebKit.layerAttach("http://127.0.0.1:9333").pipe(
 *   Layer.provide(NodeSocket.layerWebSocketConstructor)
 * )
 *
 * const firstHeading = Effect.scoped(Effect.gen(function*() {
 *   const [first] = yield* (yield* Browser.Browser).pages
 *   const page = yield* first!.inspect
 *   return yield* page.getByRole("heading").readText
 * })).pipe(Effect.provide(Device))
 * ```
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/socket/Socket`
 * @stability unstable
 * @category layers
 * @since 0.1.0
 */
export const layerAttach = (
  endpoint: Url.Url | string,
  options?: ConnectOptions | undefined
): Layer.Layer<Browser.Browser, Browser.BrowserError, Socket.WebSocketConstructor> =>
  BrowserImpl.layer((sink) =>
    Effect.gen(function*() {
      const video = yield* WebKitVideo.settings(options?.video)
      const transport = yield* Connect.webkitInspector(endpoint, options).pipe(Effect.provide(FetchHttpClient.layer))
      return yield* WebKitAdapter.connect(transport, { sink, ownership: "attached", video })
    })
  ).pipe(BrowserClock.layerLive)
