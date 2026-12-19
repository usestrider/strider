/**
 * Launches Chromium, Chrome or Edge for the CDP adapter: the executable named by its absolute path, a profile
 * that lives as long as the browser, the launch profile's arguments, and a transport.
 *
 * The pipe is the transport unless a runtime can't pass extra file descriptors (probe 12), in which case the
 * caller asks for the port: the browser picks one and writes it to `DevToolsActivePort` in its profile, or listens on
 * the one the caller's `args` set and reports it on stderr.
 */
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Scope from "effect/Scope"
import * as Browser from "../Browser.ts"
import type * as MonotonicInstant from "../MonotonicInstant.ts"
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
  /**
   * Added after the profile's. A `--remote-debugging-port=N` here replaces ours, `=0`, when launching with a port, so
   * Chromium listens on the caller's port; over the pipe, Chromium listens on it beside the pipe.
   */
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
   * Open Chromium's startup window, with its first tab at `about:blank` (or a page among arguments); without it,
   * `--no-startup-window`, refusing a page among arguments. Every launch states it: `Chromium.layer` passes its own
   * default, `false`.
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
 * Whether Chromium opens a page from these arguments: it reads one that doesn't start with `-` as a page to open, and
 * a switch's value is always joined to it with `=`, so no value is read as a page.
 */
export const opensPage = (args: ReadonlyArray<string>): boolean => args.some((arg) => !arg.startsWith("-"))

/**
 * The debugging port arguments set, if any: the last `--remote-debugging-port=N` or `-remote-debugging-port=N`, the
 * one Chromium reads.
 */
export const debuggingPort = (args: ReadonlyArray<string>): string | undefined =>
  args.map((arg) => /^--?remote-debugging-port=(.*)$/s.exec(arg)?.[1]).findLast((port) => port !== undefined)

/**
 * The arguments a launch passes, in order: the profile's, headless with its pointer, the proxy's, the caller's, then
 * ours: with the startup window, `about:blank` as its first tab unless the caller's name a page, which Chromium opens
 * instead; without it, `--no-startup-window`. A caller's own `--blink-settings` comes later, so it wins. Chromium
 * takes the last `--remote-debugging-port` it's given, so a launch with a port leaves out ours, `=0`, which lets
 * Chromium pick a free one, when the caller's `args` set one.
 */
export const argsFor = (options: Settings, userDataDir: string, debugging: "pipe" | "port"): ReadonlyArray<string> => [
  ...(options.profileArgs ?? profileArgs[options.profile ?? "automation"]),
  ...(options.headless ?? true ? ["--headless", ...headlessPointerArgs] : []),
  ...proxyArgs(options.proxy),
  ...(options.args ?? []),
  ...(debugging === "pipe"
    ? ["--remote-debugging-pipe"]
    : debuggingPort(options.args ?? []) === undefined
    ? ["--remote-debugging-port=0"]
    : []),
  `--user-data-dir=${userDataDir}`,
  ...(!options.startupWindow
    ? ["--no-startup-window"]
    : opensPage([...(options.profileArgs ?? []), ...(options.args ?? [])])
    ? []
    : ["about:blank"])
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

/** The switches that tell Chromium to open no startup window. */
const noStartupWindowSwitches = ["--no-startup-window", "-no-startup-window"] as const

/** Whether `args` contains a switch that removes Chromium's startup window, under Chromium's command-line rules. */
export const removesStartupWindow = (args: ReadonlyArray<string> | undefined): boolean =>
  Launch.findSwitch([{ input: "args", args }], commandLine, noStartupWindowSwitches) !== undefined

/** Checks the caller's arguments, the launch profile's and then `args`, in the order the launch passes them. */
const checkArgs = (options: Settings) =>
  Launch.checkArgs([
    { input: "profile", args: options.profileArgs },
    { input: "args", args: options.args }
  ], commandLine)

/**
 * A launch whose arguments conflict with `startupWindow`, refused before the browser starts: `startupWindow: true`
 * with `--no-startup-window` or `-no-startup-window` in `profileArgs` or `args` (Chromium would open no window while
 * the launch claims one), or `startupWindow: false` with a page among `profileArgs` or `args` (Chromium's
 * `--no-startup-window` would ignore the page).
 */
const refuseConflict = (options: Settings) => {
  if (options.startupWindow) {
    const found = Launch.findSwitch(
      [
        { input: "profile", args: options.profileArgs },
        { input: "args", args: options.args }
      ],
      commandLine,
      noStartupWindowSwitches
    )
    return found === undefined
      ? Effect.void
      : Launch.invalidInput({
        input: found.input,
        expected: "no --no-startup-window or -no-startup-window when startupWindow is true",
        hint: `${
          JSON.stringify(found.raw)
        } removes the startup window that startupWindow: true asks for; set one of them`
      }, "check the options")
  }
  const source = options.profileArgs !== undefined && opensPage(options.profileArgs)
    ? "profile"
    : options.args !== undefined && opensPage(options.args)
    ? "args"
    : undefined
  return source === undefined
    ? Effect.void
    : Launch.invalidInput({
      input: source,
      expected: "no page among arguments when startupWindow is false",
      hint: "a page among arguments needs a startup window to open in; set startupWindow: true or remove the page"
    }, "check the options")
}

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
  yield* Launch.waiting("the browser to answer over its pipe")
  return { launched, transport }
}, (effect, options) => Launch.span("Chromium.launch", options)(effect))

/**
 * Launches with a debugging port and connects over a WebSocket, for runtimes that can't pass extra file
 * descriptors. Endpoint readiness and final stderr collection end at the launch operation's deadline, or `timeout`
 * from the spawn where a test gives one.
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
  const callerPort = debuggingPort(options.args ?? [])
  yield* Effect.annotateCurrentSpan("browser.launch.args", args)
  const launched = yield* Launch.spawn(path, args, userDataDir, {
    coreDumps: options.coreDumps,
    environment: options.env
  })
  const deadline = yield* Launch.deadlineOf(options.timeout)
  yield* Launch.waiting(
    callerPort === undefined
      ? "the browser to write DevToolsActivePort"
      : `the browser to report listening on port ${callerPort}`
  )
  const description = callerPort === undefined
    ? "It didn't write DevToolsActivePort before the launch's deadline"
    : `It didn't report listening on port ${callerPort}, which args set, before the launch's deadline`
  const endpoint = callerPort === undefined
    ? yield* activePortEndpoint(launched, userDataDir, previous, deadline)
    : yield* listeningEndpoint(launched, description, deadline)
  if (endpoint._tag === "None") {
    return yield* Launch.notReady(launched, description, deadline)
  }
  if (endpoint.value === undefined) {
    return yield* Launch.refused(
      `Chromium couldn't listen on port ${callerPort}, which args set, as when another process listens there`
    )
  }
  const transport = yield* Transport.webSocket(endpoint.value).pipe(
    Effect.catch((error) =>
      Effect.flatMap(
        // If the browser exited between reporting its endpoint and the WebSocket dial, report ProcessExited rather
        // than ConnectionFailed; a still-running browser keeps the immediate refusal.
        launched.handle.isRunning.pipe(Effect.orElseSucceed(() => true)),
        (running) =>
          running
            ? Launch.fail(new Browser.ConnectionFailed({ stage: "refused", hint: error.message }), "connect")
            : Launch.notReady(launched, error.message, deadline)
      )
    )
  )
  yield* Launch.waiting("the browser to answer over its WebSocket")
  return { launched, transport }
}, (effect, options) => Launch.span("Chromium.launch", options)(effect))

/** The endpoint of the port Chromium picked, which it writes to `DevToolsActivePort`; `None` if it doesn't by the deadline. */
const activePortEndpoint = (
  launched: Launch.Launched,
  userDataDir: string,
  previous: ReturnType<typeof DevToolsActivePort.parse>,
  deadline: MonotonicInstant.MonotonicInstant
) =>
  DevToolsActivePort.read(userDataDir, {
    previous,
    timeout: BrowserClock.millisLeft(BrowserClock.live, deadline),
    until: () => launched.handle.isRunning.pipe(Effect.map((running) => !running), Effect.orElseSucceed(() => true))
  }).pipe(
    Effect.map(({ browserPath, port }): string | undefined => `ws://127.0.0.1:${port}${browserPath}`),
    Effect.asSome,
    Effect.catch(() => Effect.succeedNone)
  )

/**
 * The endpoint of a port the caller's `args` set, which Chromium reports on stderr and doesn't write to
 * `DevToolsActivePort`; `undefined` when Chromium reports it can't listen there, and `None` if it reports neither by
 * the deadline. Chromium listens on IPv6 loopback when IPv4's port is taken, and reports that endpoint.
 */
const listeningEndpoint = (
  launched: Launch.Launched,
  description: string,
  deadline: MonotonicInstant.MonotonicInstant
) =>
  Launch.awaitStderrLine(
    launched,
    /DevTools listening on (ws:\/\/\S+)|Cannot start http server for devtools/,
    description,
    deadline
  ).pipe(Effect.map(Option.map((match): string | undefined => match[1])))
