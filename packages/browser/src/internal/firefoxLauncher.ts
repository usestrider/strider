/**
 * Launches Firefox for the BiDi adapter: the executable named by its absolute path, a profile that lives as
 * long as the browser, with the launch profile's preferences in its `user.js`, and a WebSocket to the WebDriver BiDi
 * endpoint Firefox reports on stderr.
 *
 * Firefox takes a preference in `user.js` for one the user set, and saves it into `prefs.js` as it quits. So in a
 * profile directory the caller keeps, a launch records what it overrides and takes its preferences back once Firefox
 * has exited (`takeBack`).
 *
 * Firefox's remote agent also applies its own recommended preferences for automation
 * (`remote.prefs.recommended`); the profiles here only state, visibly, the ones a run depends on.
 */
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import type * as PlatformError from "effect/PlatformError"
import * as Browser from "../Browser.ts"
import * as Transport from "../protocol/Transport.ts"
import * as StartupCache from "./firefoxStartupCache.ts"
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
  /**
   * Keeps Firefox's startup cache files here, for later temporary profiles to start with. A launch that finds none it
   * can use leaves its profile to be saved, so Firefox is to be asked to quit.
   */
  readonly startupCacheDirectory?: string | undefined
  /** The browser's whole environment; the launching process's otherwise. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  /** @default false */
  readonly coreDumps?: boolean | undefined
  /**
   * How long to wait for Firefox to report its WebDriver BiDi endpoint, in place of the launch operation's deadline,
   * which a test sets shorter.
   *
   * @default the deadline in force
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
 * The arguments a launch passes. Firefox opens a page it's given among them as its first tab, and otherwise its startup
 * page, which `startupPagePrefs` makes `about:blank` unless the profile sets it; so Firefox, not Strider, reads which
 * arguments are pages, and a value such as `-width 800`'s is never taken for one. Firefox takes the first
 * `--remote-debugging-port` it's given, so ours, `=0`, which lets Firefox pick a free port, is left out when the
 * caller's `args` set one.
 */
export const argsFor = (options: Settings, profile: string): ReadonlyArray<string> => [
  ...(options.headless ?? true ? ["--headless"] : []),
  ...(debuggingPort(options.args ?? []) === undefined ? ["--remote-debugging-port=0"] : []),
  "--no-remote",
  ...(options.allowSystemAccess === true ? ["--remote-allow-system-access"] : []),
  "--profile",
  profile,
  ...(options.args ?? [])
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
 * overrides, `untaggedPdfPrefs` and `startupPagePrefs`, go before those lines.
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
 * Lets a context's proxy carry loopback traffic, so a proxied context sends local destinations through its proxy
 * unless its bypass list names them, and a client certificate context reaches local sites through its own.
 */
export const loopbackProxyPrefs: Prefs = { "network.proxy.allow_hijacking_localhost": true }

/**
 * Gives each window the `TestUtils` global, whose `gc()` is how `Page.collectGarbage` collects garbage: WebDriver
 * BiDi has no command for it. A page's own scripts can see the global too.
 */
export const testUtilsPrefs: Prefs = { "dom.testing.testutils.enabled": true }

/**
 * Makes the page Firefox starts with, when no argument names one, `about:blank` rather than its home page:
 * `browser.startup.page` `0` and `browser.startup.homepage` `"about:blank"`. A launch writes both, or neither when the
 * profile sets either already, in its `prefs.js` or its own `user.js` lines: the two decide together what Firefox opens
 * during the launch, so a profile that keeps one of them, such as a home page whose mode is Firefox's default and so
 * never saved, keeps opening it. A temporary profile sets neither. Written before the caller's `user.js` lines, so the
 * launch's `prefs` sets them otherwise, and taken back on close with the launch's other preferences.
 */
export const startupPagePrefs: Prefs = { "browser.startup.page": 0, "browser.startup.homepage": "about:blank" }

/** The startup page preferences a launch writes into a profile whose `prefs.js` and `user.js` lines are these. */
export const startupPrefsFor = (saved: string, userLines: string): Prefs => {
  const set = new Set([...statements(saved), ...statements(userLines)].map(({ name }) => name))
  return Object.keys(startupPagePrefs).some((name) => set.has(name)) ? {} : startupPagePrefs
}

/** The escapes `JSON.stringify` writes that Firefox's parser lacks, as the ones it has. */
const unicodeEscapes: Readonly<Record<string, string>> = { b: "\\u0008", t: "\\u0009", f: "\\u000c" }

/** A name or value as Firefox's parser reads it. Each escape is matched whole, so `\\t`'s `t` stays a letter. */
const literal = (value: Prefs[string]): string =>
  JSON.stringify(value).replace(/\\([\s\S])/g, (escape, character: string) => unicodeEscapes[character] ?? escape)

/** A `user.js` that sets preferences. */
export const userJs = (prefs: Prefs): string =>
  Object.entries(prefs).map(([name, value]) => `user_pref(${literal(name)}, ${literal(value)});\n`).join("")

/** What no escape can write: Firefox drops a string with a NUL character or half of a surrogate pair. */
const unwritable = /[\0\p{Surrogate}]/u

/**
 * What a launch can't write of the preferences it would, if anything: Firefox drops the line, and says nothing. A
 * string's value is left out of the error, since it can be a credential.
 */
const refusedPref = (prefs: Prefs, theirs: Prefs | undefined) => {
  for (const [name, value] of Object.entries<unknown>(prefs)) {
    const input = theirs !== undefined && Object.hasOwn(theirs, name) ? "prefs" : "profile"
    const named = JSON.stringify(name)
    const dropped = "Firefox drops a preference with a NUL character or half of a surrogate pair"
    if (unwritable.test(name)) {
      return { input, expected: `a preference name Firefox can read, not ${named}`, hint: dropped }
    }
    if (typeof value === "string") {
      if (unwritable.test(value)) {
        return { input, expected: `a string Firefox can read for ${named}`, hint: dropped }
      }
    } else if (typeof value === "number") {
      if (!Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff) {
        return {
          input,
          expected: `a whole number from -2147483648 to 2147483647 for ${named}`,
          hint: Number.isFinite(value) && !Number.isInteger(value)
            ? `Firefox drops ${value}; it keeps a decimal preference as a string, so give it as "${value}"`
            : `Firefox drops ${value}; its numbers are 32-bit integers`
        }
      }
    } else if (typeof value !== "boolean") {
      return {
        input,
        expected: `a boolean, a string, or an integer for ${named}`,
        hint: `it was ${value === null ? "null" : typeof value}`
      }
    }
  }
  return undefined
}

const defaultsBlock = {
  start: "// Strider's launch defaults, written at each launch: a line below sets them otherwise",
  end: "// End of Strider's launch defaults"
}
const profileBlock = {
  start: "// Strider's launch profile, written at each launch: edit outside this block",
  end: "// End of Strider's launch profile"
}

/** A `user_pref` statement of a `prefs.js` or `user.js`: what it sets, how it's written, and where it is. */
interface Statement {
  readonly name: string
  readonly value: Prefs[string]
  /** As written, through its semicolon. */
  readonly text: string
  readonly start: number
  readonly end: number
}

// The scanners below step through the text rather than match a repetition, which a long comment or string would
// exhaust the stack with

/** Where a comment that starts at `at` ends: the line's end, or past a block comment's; `at` when none starts there. */
const commentEnd = (text: string, at: number): number => {
  if (text.startsWith("/*", at)) {
    const end = text.indexOf("*/", at + 2)
    return end === -1 ? text.length : end + 2
  }
  if (text[at] !== "#" && !text.startsWith("//", at)) return at
  let end = at
  while (end < text.length && text[end] !== "\n" && text[end] !== "\r") end++
  return end
}

/** What Firefox's parser reads as whitespace; any other, such as a no-break space, is an error to it. */
const whitespace = /[\t\n\v\f\r ]/

/** Where the whitespace and comments from `at` end. */
const gapEnd = (text: string, at: number): number => {
  let end = at
  while (end < text.length) {
    const next = whitespace.test(text[end]!) ? end + 1 : commentEnd(text, end)
    if (next === end) break
    end = next
  }
  return end
}

/** Past the closing quote of the string that opens at `at`; `undefined` when it's never closed. */
const stringEnd = (text: string, at: number): number | undefined => {
  for (let index = at + 1; index < text.length; index++) {
    if (text[index] === "\\") index++
    else if (text[index] === text[at]) return index + 1
  }
  return undefined
}

const escapes: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f" }

/** The text a quoted string stands for, whether Firefox or `JSON.stringify` escaped it. */
const unquoted = (quoted: string): string =>
  quoted.slice(1, -1).replace(
    /\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|([\s\S]))/g,
    (_, two: string | undefined, four: string | undefined, other: string) => {
      const code = two ?? four
      return code === undefined ? escapes[other] ?? other : String.fromCharCode(Number.parseInt(code, 16))
    }
  )

/** The string that opens at `at`, unless Firefox rejects it, as when it's never closed or has an escape it lacks. */
const stringAt = (text: string, at: number) => {
  if (text[at] !== "\"" && text[at] !== "'") return undefined
  const end = stringEnd(text, at)
  if (end === undefined) return undefined
  const quoted = text.slice(at, end)
  // Matches one escape at a time, which a long string can't exhaust the stack with
  for (const [, known] of quoted.matchAll(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|["'\\nr])?/g)) {
    if (known === undefined) return undefined
  }
  return { value: unquoted(quoted), end }
}

/**
 * The value at `at`, as Firefox reads one: a string, a boolean, or a 32-bit integer, whose sign may be apart from its
 * digits. `undefined` when there's none.
 */
const literalAt = (text: string, at: number): { readonly value: Prefs[string]; readonly end: number } | undefined => {
  if (text[at] === "\"" || text[at] === "'") return stringAt(text, at)
  const sign = text[at] === "-" || text[at] === "+" ? text[at] : undefined
  const unsigned = /true|false|\d+/y
  unsigned.lastIndex = sign === undefined ? at : gapEnd(text, at + 1)
  const literal = unsigned.exec(text)?.[0]
  if (literal === undefined) return undefined
  const end = unsigned.lastIndex
  if (literal === "true" || literal === "false") {
    return sign === undefined ? { value: literal === "true", end } : undefined
  }
  const value = sign === "-" ? -Number(literal) : Number(literal)
  return value < -0x80000000 || value > 0x7fffffff ? undefined : { value, end }
}

/**
 * The statement that starts at `start`, whose `user_pref` ends at `at`; `undefined` when it isn't a whole one, through
 * its semicolon.
 */
const statementAt = (text: string, start: number, at: number): Statement | undefined => {
  const open = gapEnd(text, at)
  if (text[open] !== "(") return undefined
  const name = stringAt(text, gapEnd(text, open + 1))
  if (name === undefined) return undefined
  const comma = gapEnd(text, name.end)
  if (text[comma] !== ",") return undefined
  const literal = literalAt(text, gapEnd(text, comma + 1))
  if (literal === undefined) return undefined
  const close = gapEnd(text, literal.end)
  if (text[close] !== ")") return undefined
  const semicolon = gapEnd(text, close + 1)
  if (text[semicolon] !== ";") return undefined
  const end = semicolon + 1
  return { name: name.value, value: literal.value, text: text.slice(start, end), start, end }
}

/** A `prefs.js` or `user.js` as Firefox's parser reads it. */
interface Scan {
  /**
   * The `user_pref` statements Firefox applies, in order: each is outside comments and strings and has its semicolon,
   * and nothing unfinished comes before it.
   */
  readonly statements: ReadonlyArray<Statement>
  /** Whether it ends inside a block comment. */
  readonly comment: boolean
  /** The quote of the string it ends inside. */
  readonly quote: string | undefined
  /** Whether it ends partway through a statement, or after an error that no semicolon has ended. */
  readonly open: boolean
}

/**
 * Reads a `prefs.js` or `user.js`. Comments run from `//` or `#` to the line's end, or are block comments. Either
 * quote style is read. After an error, Firefox skips to the next semicolon outside a comment or string, so anything but
 * a whole statement leaves one open until then. A NUL character ends the file.
 */
const scan = (file: string): Scan => {
  const text = file.split("\0", 1)[0]!
  const statements: Array<Statement> = []
  let comment = false
  let quote: string | undefined
  let open = false
  const word = /\w+/y
  let at = 0
  while (at < text.length) {
    const char = text[at]!
    const past = commentEnd(text, at)
    if (past !== at) {
      comment = text.startsWith("/*", at) && text.indexOf("*/", at + 2) === -1
      at = past
    } else if (whitespace.test(char)) {
      at++
    } else if (char === ";") {
      open = false
      at++
    } else if (char === "\"" || char === "'") {
      const end = stringEnd(text, at)
      if (end === undefined) quote = char
      open = true
      at = end ?? text.length
    } else if (char === "/") {
      // Firefox reads the character after a lone slash with it, so a semicolon there ends nothing
      open = true
      at += text[at + 1] === "\n" || text[at + 1] === "\r" ? 1 : 2
    } else {
      word.lastIndex = at
      const name = word.exec(text)?.[0]
      const statement = name === "user_pref" ? statementAt(text, at, word.lastIndex) : undefined
      if (statement === undefined) {
        open = true
        at += name?.length ?? 1
      } else {
        // Its semicolon ends what was open before it
        if (!open) statements.push(statement)
        open = false
        at = statement.end
      }
    }
  }
  return { statements, comment, quote, open }
}

/** The `user_pref` statements of a `prefs.js` or `user.js` that Firefox applies, in order. */
export const statements = (text: string): ReadonlyArray<Statement> => scan(text).statements

/** What a launch did to a profile's saved preferences: the values it wrote, and the statements they replaced. */
interface Overrides {
  readonly written: ReadonlyMap<string, Prefs[string]>
  /** The `prefs.js` statement each had; a preference that isn't here wasn't set. */
  readonly before: ReadonlyMap<string, string>
}

/**
 * A `prefs.js` with a launch's preferences taken back. One that still has the value the launch wrote gets its old
 * statement back, or goes when it had none. So does one Firefox left out, as it does a preference set to Firefox's
 * default. One with any other value was changed while Firefox ran, and stays. Only the last statement for a preference
 * is touched: a file Firefox saved has one, and any earlier one in a file it didn't save is the caller's.
 */
export const restoredPrefsJs = (saved: string, { before, written }: Overrides): string => {
  const all = statements(saved)
  // The last statement for a preference is the one in force
  const current = new Map(all.map((statement) => [statement.name, statement]))
  let restored = ""
  let at = 0
  for (const statement of all) {
    if (current.get(statement.name) !== statement) continue
    if (!written.has(statement.name) || statement.value !== written.get(statement.name)) continue
    const old = before.get(statement.name)
    restored += saved.slice(at, statement.start) + (old ?? "")
    at = statement.end
    // A statement alone on its line takes the line with it
    if (old === undefined && (restored === "" || restored.endsWith("\n"))) {
      if (saved.startsWith("\r\n", at)) at += 2
      else if (saved[at] === "\n") at += 1
    }
  }
  restored += saved.slice(at)
  for (const name of written.keys()) {
    const old = before.get(name)
    if (old === undefined || current.has(name)) continue
    restored += `${restored === "" || restored.endsWith("\n") ? "" : "\n"}${old}\n`
  }
  return restored
}

/** Where a block of Strider's is in a `user.js`'s lines, from its first line to past its last. */
const rangeOf = (lines: ReadonlyArray<string>, block: typeof profileBlock): readonly [number, number] | undefined => {
  const start = lines.indexOf(block.start)
  const end = lines.indexOf(block.end, start)
  return start === -1 || end === -1 ? undefined : [start, end + 1]
}

/** A `user.js`'s lines outside a block of Strider's. */
const outside = (lines: ReadonlyArray<string>, block: typeof profileBlock): ReadonlyArray<string> => {
  const range = rangeOf(lines, block)
  return range === undefined ? lines : [...lines.slice(0, range[0]), ...lines.slice(range[1])]
}

/** A `user.js` without Strider's blocks: the caller's own. */
export const ownUserJs = (text: string): string =>
  outside(outside(text.split("\n"), defaultsBlock), profileBlock).join("\n")

/**
 * A `user.js` with each block of Strider's replaced by the one `earlier` has, or taken out when it has none; what is
 * outside the blocks stays.
 */
const withBlocksOf = (text: string, earlier: string): string => {
  const from = earlier.split("\n")
  return [defaultsBlock, profileBlock].reduce((lines: ReadonlyArray<string>, block) => {
    const range = rangeOf(lines, block)
    if (range === undefined) return lines
    const old = rangeOf(from, block)
    return [...lines.slice(0, range[0]), ...(old === undefined ? [] : from.slice(...old)), ...lines.slice(range[1])]
  }, text.split("\n")).join("\n")
}

/** Starts a comment in a block that records, as a JSON string, the `prefs.js` statement a preference there replaced. */
const recorded = "// Saved before this launch: "

/**
 * The line that ends what a `user.js` leaves unfinished, so Firefox applies what follows; nothing when it leaves
 * nothing, since a stray semicolon is an error. The colon makes the unfinished statement one Firefox still drops,
 * rather than one the semicolon completes. After a comment or string, the line starts as a comment: read with its
 * block alone, as `leftOverrides` reads it, it opens neither.
 */
const closingLine = (text: string): string => {
  const { comment, open, quote } = scan(text)
  const closing = `${comment ? "*/" : quote ?? ""}${open ? ":;" : ""}`
  if (closing === "") return ""
  return `${comment || quote !== undefined ? "// " : ""}${closing}\n`
}

/**
 * A block of Strider's that sets preferences, with the statements they replaced, or nothing when it sets none. It ends
 * what the text before it leaves unfinished.
 */
const blockOf = (block: typeof profileBlock, prefs: Prefs, before: Overrides["before"], preceding = ""): string => {
  const lines = userJs(prefs)
  if (lines === "") return ""
  const old = Object.keys(prefs).flatMap((name) => {
    const statement = before.get(name)
    return statement === undefined ? [] : [`${recorded}${JSON.stringify(statement)}\n`]
  })
  // Worked out through the block's first line, whose apostrophe closes a string in single quotes
  const closing = closingLine(`${preceding}${block.start}\n`)
  return `${block.start}\n${closing}${old.join("")}${lines}${block.end}\n`
}

/** The values in force of the preferences a launch writes around a `user.js`'s own lines. */
const writtenAround = (own: string, defaults: Iterable<[string, Prefs[string]]>, prefs: typeof defaults) => {
  // A line of the caller's overrides a default, so its value there isn't the launch's
  const theirs = new Set(statements(own).map(({ name }) => name))
  return new Map([...[...defaults].filter(([name]) => !theirs.has(name)), ...prefs])
}

/** What a launch overrides in a profile, from its `prefs.js` and its own `user.js` lines before the launch. */
export const overridesOf = (saved: string, own: string, prefs: Prefs, defaults: Prefs): Overrides => {
  const written = writtenAround(own, Object.entries(defaults), Object.entries(prefs))
  return {
    written,
    before: new Map(statements(saved).filter(({ name }) => written.has(name)).map(({ name, text }) => [name, text]))
  }
}

/**
 * What the launch that left its blocks in a `user.js` overrode, as when its program was killed before it could take
 * them back; `undefined` when there are none. A block that records no statement for a preference, as one from a
 * version that recorded none, says it wasn't set.
 */
export const leftOverrides = (userJs: string): Overrides | undefined => {
  const lines = userJs.split("\n")
  const [defaults, profile] = [defaultsBlock, profileBlock].map((block) => {
    const range = rangeOf(lines, block)
    return range === undefined ? [] : lines.slice(...range)
  }) as [Array<string>, Array<string>]
  if (defaults.length === 0 && profile.length === 0) return undefined
  const entries = (block: ReadonlyArray<string>) =>
    statements(block.join("\n")).map(({ name, value }): [string, Prefs[string]] => [name, value])
  const before = new Map<string, string>()
  for (const line of [...defaults, ...profile]) {
    // A JSON string is read as a quoted one, so a line someone edited sets nothing rather than failing the launch
    const statement = line.startsWith(recorded) ? statements(unquoted(line.slice(recorded.length)))[0] : undefined
    if (statement !== undefined) before.set(statement.name, statement.text)
  }
  return { written: writtenAround(ownUserJs(userJs), entries(defaults), entries(profile)), before }
}

/**
 * A profile's `user.js` around the lines it had: the defaults in a block before them, and the launch profile's
 * preferences in a block after them, each with the `prefs.js` statements it replaces, as comments. Firefox applies
 * `user.js` in order, the last line for a preference winning, so a line of a profile directory you own overrides a
 * default, and the launch profile's preferences override it. A block already there is replaced. Firefox reads nothing
 * from a NUL character on, so the launch profile's block goes before the first one.
 */
export const profileUserJs = (
  existing: string,
  prefs: Prefs,
  defaults: Prefs = {},
  before: Overrides["before"] = new Map()
): string => {
  const own = ownUserJs(existing)
  const nul = own.indexOf("\0")
  let end = nul === -1 ? own.length : nul
  if (nul === -1) {
    while (own[end - 1] === "\n") end--
  }
  const kept = own.slice(0, end)
  const head = `${blockOf(defaultsBlock, defaults, before)}${kept}${kept === "" || kept.endsWith("\n") ? "" : "\n"}`
  return `${head}${blockOf(profileBlock, prefs, before, head)}${nul === -1 ? "" : own.slice(nul)}`
}

/**
 * Firefox's command line: it reads a switch with one dash or two, in any case. A launch manages the profile, which
 * `-profile` names by its directory and `-P` by its name; Firefox reads only the first copy of `-profile`.
 */
export const commandLine: Launch.CommandLine = {
  ignoreCase: true,
  trims: false,
  terminator: false,
  owned: [{ switches: ["-profile", "--profile", "-P", "--P"], sets: "the profile", option: "userDataDir" }]
}

/** A profile's file, or `undefined` when it isn't there. */
const readProfileFile = (file: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(file)).pipe(
    Effect.catch((error) => error.reason._tag === "NotFound" ? Effect.succeed(undefined) : Effect.fail(error))
  )

/**
 * Takes a launch's preferences back from a profile's `prefs.js`. The file is replaced by a rename, so a program killed
 * meanwhile leaves the old one or the new one, whole; it keeps its mode, and a link to it stays one.
 */
const restorePrefsJs = Effect.fnUntraced(function*(profile: string, saved: string, overrides: Overrides) {
  const restored = restoredPrefsJs(saved, overrides)
  if (restored === saved) return restored
  const fs = yield* FileSystem.FileSystem
  const file = yield* fs.realPath(`${profile}/prefs.js`)
  const mode = (yield* fs.stat(file)).mode & 0o7777
  const temporary = `${file}.strider`
  yield* fs.writeFileString(temporary, restored, { mode }).pipe(
    // The mode a file is created with loses what the process's umask takes
    Effect.andThen(fs.chmod(temporary, mode)),
    Effect.andThen(fs.rename(temporary, file)),
    Effect.onError(() => Effect.ignore(fs.remove(temporary, { force: true })))
  )
  return restored
})

/** A profile directory the caller keeps, as a launch found it, and what the launch writes there. */
interface Kept {
  readonly profile: string
  /** Its `user.js` without Strider's blocks; `undefined` when there was none. */
  readonly own: string | undefined
  /** Its `user.js` as it was, when an earlier launch left its blocks there; `undefined` otherwise. */
  readonly left: string | undefined
  readonly defaults: Prefs
  readonly userJs: string
  readonly overrides: Overrides
  /** What `blocksDataNavigation` says of the profile and this launch. */
  readonly blocksDataNavigation: boolean
}

/**
 * Takes back what a launch wrote in a profile directory the caller keeps, once its Firefox has exited and saved the
 * profile. Only then does `user.js` lose its blocks, so a failure on the way leaves them for the next launch there.
 *
 * A launch whose Firefox reported no endpoint (`ready` is false) puts back the blocks an earlier launch left. That
 * launch's Firefox may still be running, which locks the directory, and will save its preferences as it quits: its
 * blocks are then the only record of what they replaced. Taking the same preferences back twice changes nothing.
 */
const takeBack = Effect.fnUntraced(function*({ left, overrides, own, profile, userJs }: Kept, ready: boolean) {
  const fs = yield* FileSystem.FileSystem
  const saved = yield* readProfileFile(`${profile}/prefs.js`)
  if (saved !== undefined) yield* restorePrefsJs(profile, saved, overrides)
  const current = yield* readProfileFile(`${profile}/user.js`)
  if (current === undefined) return
  const untouched = current === userJs
  const restored = ready || left === undefined
    ? untouched ? own ?? "" : ownUserJs(current)
    : untouched
    ? left
    : withBlocksOf(current, left)
  if (restored === current) return
  yield* restored === "" && own === undefined
    ? fs.remove(`${profile}/user.js`)
    : fs.writeFileString(`${profile}/user.js`, restored)
})

/** Fails a launch whose profile couldn't be read, restored, or written before Firefox started. */
const profileUnavailable = (path: string, action: string, step: string) => (error: PlatformError.PlatformError) =>
  Launch.fail(
    new Browser.ProfileUnavailable({
      path,
      hint: `Couldn't ${action}: ${error.message}`,
      cause: error
    }),
    step
  )

/**
 * Whether Firefox will block a page from sending its own tab to most `data:` URLs, as it does by default: what the
 * preferences the launch writes say, else the last line of the profile's own `user.js` that sets it, else of its
 * `prefs.js`. It is only read, never written.
 */
export const blocksDataNavigation = (prefs: Prefs, userJs: string, prefsJs: string): boolean => {
  const name = "security.data_uri.block_toplevel_data_uri_navigations"
  const inFile = (text: string) => statements(text).findLast((statement) => statement.name === name)?.value
  return (prefs[name] ?? inFile(userJs) ?? inFile(prefsJs)) !== false
}

/**
 * Reads a profile directory the caller keeps, after taking back from its `prefs.js` what an earlier launch left
 * there, as one whose program was killed does. This launch's blocks replace the earlier ones in `user.js`.
 */
const readKept = Effect.fnUntraced(function*(profile: string, prefs: Prefs, defaults: Prefs) {
  const userJsPath = `${profile}/user.js`
  const prefsJsPath = `${profile}/prefs.js`
  const existing = yield* readProfileFile(userJsPath).pipe(
    Effect.catch(profileUnavailable(userJsPath, "read the profile's user.js", "read the profile"))
  )
  const saved = (yield* readProfileFile(prefsJsPath).pipe(
    Effect.catch(profileUnavailable(prefsJsPath, "read the profile's prefs.js", "read the profile"))
  )) ?? ""
  const earlier = existing === undefined ? undefined : leftOverrides(existing)
  const before = earlier === undefined || saved === ""
    ? saved
    : yield* restorePrefsJs(profile, saved, earlier).pipe(
      Effect.catch(profileUnavailable(prefsJsPath, "restore the profile's prefs.js", "restore the profile"))
    )
  // A user.js that held only an earlier launch's blocks is one Strider made
  const text = existing === undefined ? "" : ownUserJs(existing)
  const own = existing === undefined || (text === "" && earlier !== undefined) ? undefined : text
  const launchDefaults: Prefs = { ...defaults, ...startupPrefsFor(before, text) }
  const overrides = overridesOf(before, text, prefs, launchDefaults)
  return {
    profile,
    own,
    left: earlier === undefined ? undefined : existing,
    defaults: launchDefaults,
    overrides,
    userJs: profileUserJs(text, prefs, launchDefaults, overrides.before),
    blocksDataNavigation: blocksDataNavigation(prefs, text, before)
  } satisfies Kept
})

/** Saves a filling launch's startup cache, never failing the close. */
const saveStartupCache = (
  cache: StartupCache.StartupCache,
  profile: string,
  { rejected }: { readonly rejected: string | undefined },
  launched: Launch.Launched
) =>
  Effect.gen(function*() {
    const quit = !(yield* launched.handle.isRunning) && (yield* launched.handle.exitCode) === 0
    if (!quit) return yield* Effect.fail("Firefox didn't quit by itself")
    yield* StartupCache.save(cache, profile, rejected)
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Couldn't save Firefox's startup cache", cache.directory, cause))
  )

/** Launches Firefox and connects to its WebDriver BiDi endpoint. */
export const launch = Effect.fnUntraced(function*(options: Options) {
  yield* Launch.checkArgs([{ input: "args", args: options.args }], commandLine)
  const fs = yield* FileSystem.FileSystem
  const path = yield* Launch.executable(options.executablePath)
  if (options.startupCacheDirectory !== undefined && options.userDataDir !== undefined) {
    return yield* Launch.invalidInput({
      input: "startupCacheDirectory",
      expected: "no startupCacheDirectory when userDataDir is set",
      hint:
        "startupCacheDirectory is for temporary profiles, and a userDataDir keeps a cache of its own; set one of them"
    }, "check the profile")
  }
  const prefs = prefsFor(options)
  const refused = refusedPref(prefs, options.prefs)
  if (refused !== undefined) return yield* Launch.invalidInput(refused, "check the preferences")
  const profile = yield* Launch.profileDirectory(options, "strider-firefox-")
  const args = argsFor(options, profile)
  yield* Effect.annotateCurrentSpan("browser.launch.args", args)
  let ready = false
  const userJsPath = `${profile}/user.js`
  // A temporary profile has no preferences of its own
  let blocksData = blocksDataNavigation(prefs, "", "")
  if (options.userDataDir === undefined) {
    const launchDefaults: Prefs = { ...untaggedPdfPrefs, ...startupPagePrefs }
    yield* Effect.annotateCurrentSpan("browser.launch.prefs", JSON.stringify({ ...launchDefaults, ...prefs }))
    yield* fs.writeFileString(userJsPath, profileUserJs("", prefs, launchDefaults)).pipe(
      Effect.catch(profileUnavailable(userJsPath, "write the profile's user.js", "write the profile"))
    )
  } else {
    const kept = yield* readKept(profile, prefs, untaggedPdfPrefs)
    blocksData = kept.blocksDataNavigation
    yield* Effect.annotateCurrentSpan("browser.launch.prefs", JSON.stringify({ ...kept.defaults, ...prefs }))
    // Before the browser starts, so it runs after the process release, once Firefox has exited and saved its profile.
    // Closing never fails for it, not even by a defect: what it couldn't take back is left to the next launch
    yield* Effect.addFinalizer(() => Effect.ignoreCause(takeBack(kept, ready)))
    yield* fs.writeFileString(userJsPath, kept.userJs).pipe(
      Effect.catch(profileUnavailable(userJsPath, "write the profile's user.js", "write the profile"))
    )
  }
  const cache = options.startupCacheDirectory === undefined
    ? undefined
    : yield* StartupCache.prepare(options.startupCacheDirectory, path, profile)
  const launched = yield* Launch.spawn(path, args, profile, {
    coreDumps: options.coreDumps,
    environment: options.env
  })
  // What to save once Firefox has exited: set when it's ready and didn't start from a set
  let filling: { readonly rejected: string | undefined } | undefined
  if (cache !== undefined) {
    // Before the process release, which signals a Firefox still running: only one that already quit by itself has
    // written its cache whole
    yield* Effect.addFinalizer(() =>
      filling === undefined ? Effect.void : saveStartupCache(cache, profile, filling, launched)
    )
  }
  const deadline = yield* Launch.deadlineOf(options.timeout)
  yield* Launch.waiting("Firefox to report its WebDriver BiDi endpoint")
  const port = debuggingPort(options.args ?? [])
  const description = `It didn't report a WebDriver BiDi endpoint before the launch's deadline${
    port === undefined || port === "0"
      ? ""
      : `; Firefox exits when it can't listen on port ${port}, the one its args select, as when another process listens there`
  }`
  const listening = yield* Launch.awaitStderrLine(
    launched,
    /WebDriver BiDi listening on (ws:\/\/\S+)/,
    description,
    deadline
  )
  if (Option.isNone(listening)) {
    return yield* Launch.notReady(launched, description, deadline)
  }
  ready = true
  if (cache !== undefined) {
    // Firefox has written its `compatibility.ini` by now
    const reused = yield* StartupCache.accepted(cache, profile)
    if (!reused) filling = { rejected: cache.found }
    yield* Effect.annotateCurrentSpan("browser.launch.startupCache", reused ? "reuse" : "fill")
  }
  const transport = yield* Transport.webSocket(`${listening.value[1]}/session`).pipe(
    Effect.catch((error) => Launch.webSocketRefused(launched, error.message, deadline))
  )
  yield* Launch.waiting("Firefox to start its WebDriver BiDi session")
  // A profile whose cache is to be saved is closed as one that's kept: Firefox writes it as it quits
  const temporaryProfile = options.userDataDir === undefined && filling === undefined
  return { launched, transport, temporaryProfile, blocksDataNavigation: blocksData }
}, (effect, options) => Launch.span("Firefox.launch", options)(effect))
