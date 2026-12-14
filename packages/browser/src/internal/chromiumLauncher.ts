/**
 * Launches Chromium, Chrome or Edge for the CDP adapter: the executable named by its absolute path, a profile
 * that lives as long as the browser, the launch profile's arguments, and a transport.
 *
 * The pipe is the transport unless a runtime can't pass extra file descriptors (probe 12), in which case the
 * caller asks for the port: the browser picks one and writes it to `DevToolsActivePort` in its profile.
 */
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Scope from "effect/Scope"
import * as Browser from "../Browser.ts"
import * as Transport from "../protocol/Transport.ts"
import * as Reason from "../Reason.ts"
import type * as Adapter from "./adapter.ts"
import * as BrowserClock from "./browserClock.ts"
import * as DevToolsActivePort from "./devToolsActivePort.ts"
import * as Launch from "./launch.ts"
import * as Profiles from "./profiles.ts"
import * as Proxy from "./proxy.ts"

/** A launch profile's name; its arguments are Chromium's own. */
export type Profile = Profiles.Profile

/** Each profile's arguments (`internal/profiles.ts`). */
export const profileArgs = Profiles.chromiumArgs

/** Settings for a launch, beside the executable it names. */
export interface Settings {
  /** @default true */
  readonly headless?: boolean | undefined
  /** @default "automation" */
  readonly profile?: Profile | undefined
  /** The profile's arguments, when a `LaunchProfile` value gives them; otherwise the named profile's. */
  readonly profileArgs?: ReadonlyArray<string> | undefined
  /** Added after the profile's. */
  readonly args?: ReadonlyArray<string> | undefined
  /** A profile directory the caller owns, never deleted; otherwise a temporary one. */
  readonly userDataDir?: string | undefined
  /** Where the temporary profile is made; the system's temporary directory otherwise. */
  readonly temporaryDirectory?: string | undefined
  /** The browser's whole environment; the launching process's otherwise. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  /** @default false */
  readonly coreDumps?: boolean | undefined
  /** The whole browser's proxy, which the default context uses. */
  readonly proxy?: Adapter.ProxyOptions | undefined
  /**
   * Open Chromium's startup window, with its first tab at `about:blank`; without it, `--no-startup-window`. Every
   * launch states it: `Chromium.layer` passes its own default, `false`.
   */
  readonly startupWindow: boolean
}

/** A launch: the executable it names, as an absolute path, and its settings. */
export interface Options extends Settings {
  readonly executablePath: string
}

/**
 * What a headless launch states of its input devices: a fine pointer that can hover, the mouse Strider drives the
 * page with. Headless Chromium has no input devices, so a page would otherwise match `(hover: none)` and
 * `(pointer: none)`; a headed launch reports the machine's own. Mobile and touch emulation still override it.
 */
export const headlessPointerArgs: ReadonlyArray<string> = [
  "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4"
]

/** A proxy a launch can't give Chromium, as a context created with it can't have it either. */
export const refuseProxy = (proxy: Adapter.ProxyOptions): Reason.Unsupported | undefined =>
  proxy.scheme === "socks4"
    ? new Reason.Unsupported({
      capability: "userContexts.proxy.socks4",
      backend: "Chromium",
      hint: "Chromium's SOCKS4 resolves names locally; use socks5://"
    })
    : undefined

/**
 * The bypass list Chromium gets for a proxy. `<-loopback>` lifts Chromium's implicit direct rules, which cover
 * loopback (`localhost` and its subdomains, 127.0.0.0/8 and `[::1]`) and link-local addresses (169.254.0.0/16 and
 * fe80::/10), so those destinations go through the proxy too, and only the caller's bypass list goes direct.
 */
export const proxyBypass = (proxy: Adapter.ProxyOptions): ReadonlyArray<string> => ["<-loopback>", ...proxy.bypass]

/** The browser's proxy as switches, with the same bypass list as a context's proxy. */
export const proxyArgs = (proxy: Adapter.ProxyOptions | undefined): ReadonlyArray<string> =>
  proxy === undefined ? [] : [
    `--proxy-server=${Proxy.endpoint(proxy)}`,
    `--proxy-bypass-list=${proxyBypass(proxy).join(";")}`
  ]

/**
 * The arguments a launch passes, in order: the profile's, headless with its pointer, the proxy's, the caller's, then
 * ours: the first tab's `about:blank` with the startup window, `--no-startup-window` without it. A caller's own
 * `--blink-settings` comes later, so it wins.
 */
export const argsFor = (options: Settings, userDataDir: string, debugging: "pipe" | "port"): ReadonlyArray<string> => [
  ...(options.profileArgs ?? profileArgs[options.profile ?? "automation"]),
  ...(options.headless ?? true ? ["--headless", ...headlessPointerArgs] : []),
  ...proxyArgs(options.proxy),
  ...(options.args ?? []),
  debugging === "pipe" ? "--remote-debugging-pipe" : "--remote-debugging-port=0",
  `--user-data-dir=${userDataDir}`,
  options.startupWindow ? "about:blank" : "--no-startup-window"
]

/**
 * Chromium's command line: it trims ASCII whitespace from each argument, reads a switch with one dash as with two,
 * takes a switch's value only after `=`, reads only the last copy of a switch, and stops at `--`. A launch manages
 * the profile directory.
 */
export const commandLine: Launch.CommandLine = {
  ignoreCase: false,
  trims: true,
  terminator: true,
  owned: [{ switches: ["--user-data-dir", "-user-data-dir"], sets: "the profile directory", option: "userDataDir" }]
}

/** Checks the caller's arguments, the launch profile's and then `args`, in the order the launch passes them. */
const checkArgs = (options: Settings) =>
  Launch.checkArgs([
    { input: "profile", args: options.profileArgs },
    { input: "args", args: options.args }
  ], commandLine)

/**
 * A launch that asks for the startup window and passes the switch that removes it, refused before the browser
 * starts: Chromium would open no window, and the launch would claim one.
 */
const refuseConflict = (options: Settings) =>
  options.startupWindow && options.args?.includes("--no-startup-window") === true
    ? Launch.invalidInput({
      input: "args",
      expected: "no --no-startup-window when startupWindow is true",
      hint: "--no-startup-window removes the startup window that startupWindow: true asks for; set one of them"
    }, "check the options")
    : Effect.void

/** Launches over the pipe. */
export const launch: (
  options: Options
) => Effect.Effect<
  { readonly launched: Launch.Launched; readonly transport: Transport.Transport },
  Browser.BrowserError,
  Scope.Scope | FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner
> = Effect.fnUntraced(function*(options: Options) {
  yield* checkArgs(options)
  yield* refuseConflict(options)
  const path = yield* Launch.executable(options.executablePath)
  const userDataDir = yield* Launch.profileDirectory(options, "strider-chromium-")
  const args = argsFor(options, userDataDir, "pipe")
  yield* Effect.annotateCurrentSpan("browser.launch.args", args)
  const launched = yield* Launch.spawn(path, args, userDataDir, {
    additionalFds: Transport.pipeFds,
    coreDumps: options.coreDumps,
    environment: options.env
  })
  const transport = yield* Transport.pipe(launched.handle)
  return { launched, transport }
}, (effect, options) => Launch.span("Chromium.launch", options)(effect))

/**
 * Launches with a debugging port and connects over a WebSocket, for runtimes that can't pass extra file
 * descriptors. Endpoint readiness and final stderr collection share the `timeout` budget.
 */
export const launchWithPort = Effect.fnUntraced(function*(
  options: Options & { readonly timeout?: Duration.Input | undefined }
) {
  yield* checkArgs(options)
  yield* refuseConflict(options)
  const path = yield* Launch.executable(options.executablePath)
  const userDataDir = yield* Launch.profileDirectory(options, "strider-chromium-")
  const previous = yield* DevToolsActivePort.snapshot(userDataDir).pipe(
    Effect.catch((error) => Launch.refused(`Couldn't read the previous DevToolsActivePort: ${error.message}`))
  )
  const args = argsFor(options, userDataDir, "port")
  yield* Effect.annotateCurrentSpan("browser.launch.args", args)
  const launched = yield* Launch.spawn(path, args, userDataDir, {
    coreDumps: options.coreDumps,
    environment: options.env
  })
  const timeout = options.timeout ?? "30 seconds"
  const deadline = Launch.readinessDeadline(timeout)
  const active = yield* DevToolsActivePort.read(userDataDir, {
    previous,
    timeout: BrowserClock.millisLeft(BrowserClock.live, deadline),
    until: () => launched.handle.isRunning.pipe(Effect.map((running) => !running), Effect.orElseSucceed(() => true))
  }).pipe(Effect.asSome, Effect.catch(() => Effect.succeedNone))
  if (active._tag === "None") {
    return yield* Launch.notReady(
      launched,
      `It didn't write DevToolsActivePort within ${Duration.format(Duration.fromInputUnsafe(timeout))}`,
      deadline
    )
  }
  const { port, browserPath } = active.value
  const transport = yield* Transport.webSocket(`ws://127.0.0.1:${port}${browserPath}`).pipe(
    Effect.catch((error) =>
      Launch.fail(new Browser.ConnectionFailed({ stage: "refused", hint: error.message }), "connect")
    )
  )
  return { launched, transport }
}, (effect, options) => Launch.span("Chromium.launch", options)(effect))
