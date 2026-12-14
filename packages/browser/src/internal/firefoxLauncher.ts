/**
 * Launches Firefox for the BiDi adapter: the executable named by its absolute path, a profile that lives as
 * long as the browser, with the launch profile's preferences in its `user.js`, and a WebSocket to the WebDriver BiDi
 * endpoint Firefox reports on stderr.
 *
 * Firefox's remote agent also applies its own recommended preferences for automation
 * (`remote.prefs.recommended`); the profiles here only state, visibly, the ones a run depends on.
 */
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Browser from "../Browser.ts"
import * as Transport from "../protocol/Transport.ts"
import * as BrowserClock from "./browserClock.ts"
import * as Launch from "./launch.ts"
import * as Profiles from "./profiles.ts"

/** A launch profile's name; its preferences are Firefox's own. */
export type Profile = Profiles.Profile

type Prefs = Profiles.Prefs

/** Each profile's preferences (`internal/profiles.ts`). */
export const profilePrefs = Profiles.firefoxPrefs

/** Settings for a launch, beside the executable it names. */
export interface Settings {
  /** @default true */
  readonly headless?: boolean | undefined
  /** @default "automation" */
  readonly profile?: Profile | undefined
  /** The profile's preferences, when a `LaunchProfile` value gives them; otherwise the named profile's. */
  readonly profilePrefs?: Prefs | undefined
  /** The caller's preferences, written after every other, so their values win. */
  readonly prefs?: Prefs | undefined
  /**
   * Added after ours. A `--remote-debugging-port` here replaces ours, `=0`, so Firefox listens on the caller's port.
   */
  readonly args?: ReadonlyArray<string> | undefined
  /** Passes `--remote-allow-system-access`, opening the privileged channel the BiDi adapter uses. @default false */
  readonly allowSystemAccess?: boolean | undefined
  /** A profile directory the caller owns, never deleted; otherwise a temporary one. */
  readonly userDataDir?: string | undefined
  /** Where the temporary profile is made; the system's temporary directory otherwise. */
  readonly temporaryDirectory?: string | undefined
  /** The browser's whole environment; the launching process's otherwise. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  /** @default false */
  readonly coreDumps?: boolean | undefined
  /**
   * How long to wait for Firefox to report its WebDriver BiDi endpoint.
   *
   * @default "30 seconds"
   */
  readonly timeout?: Duration.Input | undefined
}

/** A launch: the executable it names, as an absolute path, and its settings. */
export interface Options extends Settings {
  readonly executablePath: string
}

/**
 * The debugging port Firefox uses for arguments that set one, if any, read as Firefox 158's remote agent reads it
 * (`#handleRemoteDebuggingPortFlag` in `RemoteAgent.sys.mjs`): the first `--remote-debugging-port` or
 * `-remote-debugging-port`, whose value, after `=` or as the next argument, is converted with `Number`, so `+12345`,
 * `0x3039` and `1e4` are ports and an empty value is `0`, a port Firefox picks. Firefox splits `--flag=value` into two
 * arguments first, and takes one that starts with `-` as a flag, so a value that starts with `-` counts as none either
 * way. Without a value, or with one `Number` can't read, Firefox keeps its default, 9222.
 */
export const debuggingPort = (args: ReadonlyArray<string>): string | undefined => {
  const index = args.findIndex((arg) => /^--?remote-debugging-port(=|$)/i.test(arg))
  if (index === -1) return undefined
  const [, equals] = args[index]!.split(/=(.*)/s)
  const value = equals ?? args[index + 1]
  const port = value === undefined || value.startsWith("-") ? Number.NaN : Number(value)
  return Number.isNaN(port) ? "9222" : String(port)
}

/**
 * The arguments a launch passes. Firefox takes the first `--remote-debugging-port` it's given, so ours, `=0`, which
 * lets Firefox pick a free port, is left out when the caller's `args` set one.
 */
export const argsFor = (options: Settings, profile: string): ReadonlyArray<string> => [
  ...(options.headless ?? true ? ["--headless"] : []),
  ...(debuggingPort(options.args ?? []) === undefined ? ["--remote-debugging-port=0"] : []),
  "--no-remote",
  ...(options.allowSystemAccess === true ? ["--remote-allow-system-access"] : []),
  "--profile",
  profile,
  ...(options.args ?? []),
  "about:blank"
]

/**
 * What a headless launch states of its input devices: a fine pointer that can hover (6), the mouse Strider drives the
 * page with. Headless Firefox reports no pointer, so a page would otherwise match `(hover: none)` and
 * `(pointer: none)`; a headed launch reports the machine's own.
 */
export const headlessPointerPrefs: Prefs = {
  "ui.primaryPointerCapabilities": 6,
  "ui.allPointerCapabilities": 6
}

/**
 * The preferences a launch writes after the caller's `user.js` lines: the profile's, and when headless, its pointer's,
 * unless the profile sets them; then the caller's `prefs`, over all of them. The defaults a caller's line or `prefs`
 * overrides, `untaggedPdfPrefs`, go before those lines.
 */
export const prefsFor = (options: Settings): Prefs => {
  const profile = {
    ...(options.profilePrefs ?? profilePrefs[options.profile ?? "automation"]),
    ...loopbackProxyPrefs,
    ...testUtilsPrefs
  }
  return {
    ...(options.headless ?? true ? { ...headlessPointerPrefs, ...profile } : profile),
    ...options.prefs
  }
}

/**
 * Prints untagged PDFs, as Strider asks for and declares on Firefox. With tagging on, Firefox's default, each print
 * builds an accessibility tree of the page's print copy to tag the PDF, and Firefox 158's parent process can refuse
 * the content process's message announcing that tree and kill the content process mid-print. Written before the
 * caller's `user.js` lines, so a line of theirs, a profile's own preference, or the launch's `prefs` sets it otherwise.
 */
export const untaggedPdfPrefs: Prefs = { "accessibility.tagged_pdf_output.enabled": false }

/**
 * Lets a context's proxy carry loopback traffic, which a client certificate context needs for local sites. Every
 * other proxied context lists loopback in its bypass, so loopback stays direct there (`bidiAdapter/contexts.ts`).
 */
export const loopbackProxyPrefs: Prefs = { "network.proxy.allow_hijacking_localhost": true }

/**
 * Gives each window the `TestUtils` global, whose `gc()` is how `Page.collectGarbage` collects garbage: WebDriver
 * BiDi has no command for it. A page's own scripts can see the global too.
 */
export const testUtilsPrefs: Prefs = { "dom.testing.testutils.enabled": true }

/** A `user.js` that sets preferences. */
export const userJs = (prefs: Prefs): string =>
  Object.entries(prefs).map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});\n`)
    .join("")

const defaultsBlock = {
  start: "// Strider's launch defaults, written at each launch: a line below sets them otherwise",
  end: "// End of Strider's launch defaults"
}
const profileBlock = {
  start: "// Strider's launch profile, written at each launch: edit outside this block",
  end: "// End of Strider's launch profile"
}

/** A `user.js`'s lines outside a block of Strider's. */
const outside = (lines: ReadonlyArray<string>, block: typeof profileBlock): ReadonlyArray<string> => {
  const start = lines.indexOf(block.start)
  const end = lines.indexOf(block.end, start)
  return start === -1 || end === -1 ? lines : [...lines.slice(0, start), ...lines.slice(end + 1)]
}

/** A block of Strider's that sets preferences, or nothing when it sets none. */
const blockOf = (block: typeof profileBlock, prefs: Prefs): string => {
  const lines = userJs(prefs)
  return lines === "" ? "" : `${block.start}\n${lines}${block.end}\n`
}

/**
 * A profile's `user.js` around the lines it had: the defaults in a block before them, and the launch profile's
 * preferences in a block after them. Firefox applies `user.js` in order, the last line for a preference winning, so a
 * line of a profile directory you own overrides a default, and the launch profile's preferences override it. A later
 * launch replaces both blocks instead of adding others.
 */
export const profileUserJs = (existing: string, prefs: Prefs, defaults: Prefs = {}): string => {
  const kept = outside(outside(existing.split("\n"), defaultsBlock), profileBlock).join("\n").replace(/\n+$/, "")
  return `${blockOf(defaultsBlock, defaults)}${kept === "" ? "" : `${kept}\n`}${blockOf(profileBlock, prefs)}`
}

/** Launches Firefox and connects to its WebDriver BiDi endpoint. */
export const launch = Effect.fnUntraced(function*(options: Options) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Launch.executable(options.executablePath)
  const profile = yield* Launch.profileDirectory(options, "strider-firefox-")
  // A profile directory of the caller's keeps the preferences its user.js already sets
  const existing = options.userDataDir === undefined
    ? ""
    : yield* fs.readFileString(`${profile}/user.js`).pipe(Effect.orElseSucceed(() => ""))
  const prefs = prefsFor(options)
  const args = argsFor(options, profile)
  yield* Effect.annotateCurrentSpan({
    "browser.launch.args": args,
    "browser.launch.prefs": JSON.stringify({ ...untaggedPdfPrefs, ...prefs })
  })
  yield* fs.writeFileString(`${profile}/user.js`, profileUserJs(existing, prefs, untaggedPdfPrefs)).pipe(
    Effect.catch((error) =>
      Launch.fail(
        new Browser.ConnectionFailed({ stage: "refused", hint: `Couldn't write the profile: ${error.message}` }),
        "write the profile"
      )
    )
  )
  const launched = yield* Launch.spawn(path, args, profile, {
    coreDumps: options.coreDumps,
    environment: options.env
  })
  const timeout = options.timeout ?? "30 seconds"
  const deadline = Launch.readinessDeadline(timeout)
  const listening = yield* launched.stderrLine(/WebDriver BiDi listening on (ws:\/\/\S+)/).pipe(
    BrowserClock.timeoutOn(BrowserClock.live, BrowserClock.millisLeft(BrowserClock.live, deadline)),
    Effect.map(Option.flatten),
    // The browser starts in real time, whatever clock the program's fiber has (QUIRKS.md, Q235)
    BrowserClock.onLive
  )
  if (Option.isNone(listening)) {
    const port = debuggingPort(options.args ?? [])
    return yield* Launch.notReady(
      launched,
      `It didn't report a WebDriver BiDi endpoint within ${Duration.format(Duration.fromInputUnsafe(timeout))}${
        port === undefined || port === "0"
          ? ""
          : `; Firefox exits when it can't listen on port ${port}, the one its args select, as when another process listens there`
      }`,
      deadline
    )
  }
  const transport = yield* Transport.webSocket(`${listening.value[1]}/session`).pipe(
    Effect.catch((error) =>
      Launch.fail(new Browser.ConnectionFailed({ stage: "refused", hint: error.message }), "connect")
    )
  )
  return { launched, transport }
}, (effect, options) => Launch.span("Firefox.launch", options)(effect))
