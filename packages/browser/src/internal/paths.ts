/** File paths, without assuming Node's `path`. */
import * as Option from "effect/Option"

/**
 * How the host splits a path: POSIX at `/` alone, where `\` is an ordinary character of a name, and Windows at
 * `/` and `\`, with a drive letter's root (`C:\`) and a UNC share (`\\server\share`).
 */
export type Rules = "posix" | "win32"

/**
 * The host's rules: from Effect's `Path` where the program has it (its separator), and otherwise from the platform
 * Node or Bun reports, POSIX where there is none.
 */
export const hostRules = (path: Option.Option<{ readonly sep: string }>): Rules =>
  Option.match(path, {
    onNone: () =>
      (globalThis as { readonly process?: { readonly platform?: string } }).process?.platform === "win32"
        ? "win32"
        : "posix",
    onSome: (path) => path.sep === "\\" ? "win32" : "posix"
  })

/**
 * Whether a path is absolute, on POSIX or Windows: a spelling check of a path handed to a browser or its launcher,
 * such as a browser's executable or a file for an input. It accepts a path that starts at `/`, at a drive's root
 * (`C:\` or `C:/`), or at `\\`; a Windows path rooted at one `\` (`\work`) isn't.
 * A path the library itself reads or writes on the host, such as a recording's, is read by `absoluteOn` with the
 * host's rules.
 */
export const isAbsolute = (path: string): boolean =>
  path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\")

/** Whether a character is a separator by the given rules. */
const isSeparator = (char: string | undefined, rules: Rules): boolean =>
  char === "/" || (rules === "win32" && char === "\\")

/** Whether a path starts with a drive letter and its colon, as `C:`. */
const hasDrive = (path: string): boolean => /^[A-Za-z]:/.test(path)

/**
 * Whether a path is absolute by the given rules, as Node's `path.posix` and `path.win32` read it: on POSIX, one
 * that starts at `/`; on Windows, one that starts at a separator (rooted on the current drive, or a UNC share) or
 * at a drive's root (`C:\`).
 */
export const absoluteOn = (path: string, rules: Rules): boolean =>
  isSeparator(path[0], rules) || (rules === "win32" && hasDrive(path) && isSeparator(path[2], rules))

/**
 * Where a path's root ends by the given rules, as Node's `path.win32` reads it, or -1 with none; `undefined` for a
 * path that is all root, a UNC share (`\\server\share`) whose parent is itself.
 */
const rootEnd = (path: string, rules: Rules): number | undefined => {
  if (rules === "posix") return isSeparator(path[0], rules) ? 1 : -1
  if (isSeparator(path[0], rules)) {
    if (!isSeparator(path[1], rules)) return 1
    // A UNC path: two separators, a server, separators, and a share
    let at = 2
    while (at < path.length && !isSeparator(path[at], rules)) at++
    if (at === 2 || at === path.length) return 1
    while (at < path.length && isSeparator(path[at], rules)) at++
    if (at === path.length) return 1
    while (at < path.length && !isSeparator(path[at], rules)) at++
    return at === path.length ? undefined : at + 1
  }
  return hasDrive(path) ? (isSeparator(path[2], rules) ? 3 : 2) : -1
}

/**
 * Whether a path is fully qualified by the given rules, naming one place whatever the current directory and drive:
 * on POSIX, one that starts at `/`; on Windows, one at a drive's root (`C:\`) or a UNC share (`\\server\share`):
 * two separators, a server's name, one or more separators, and a share's name, as `rootEnd` reads it. A Windows path
 * rooted at a separator alone (`\work`), at more than two (`///work`), or at a server with no share (`\\server`) is
 * on the current drive, and a drive without a separator (`C:work`) is relative to that drive's current directory, so
 * none of them is.
 */
export const fullyQualified = (path: string, rules: Rules): boolean =>
  rules === "posix"
    ? isSeparator(path[0], rules)
    : (hasDrive(path) && isSeparator(path[2], rules)) || (isSeparator(path[0], rules) && rootEnd(path, rules) !== 1)

/**
 * The directory holding a path by the given rules, as Node's `path.posix.dirname` and `path.win32.dirname` give it:
 * trailing separators are ignored, a bare name's is `.`, and a root, such as `/`, `C:\` or a UNC share, is its own.
 */
export const dirname = (path: string, rules: Rules): string => {
  if (path === "") return "."
  const root = rootEnd(path, rules)
  if (root === undefined) return path
  if (path.length === 1) return isSeparator(path, rules) ? path : "."
  // POSIX keeps a leading `//`, which Node reads as its own root
  const offset = rules === "posix" ? 1 : Math.max(root, 0)
  let end = -1
  let trailing = true
  for (let at = path.length - 1; at >= offset; at--) {
    if (!isSeparator(path[at], rules)) trailing = false
    else if (!trailing) {
      end = at
      break
    }
  }
  if (end === -1) return root === -1 ? "." : path.slice(0, root)
  if (rules === "posix" && root === 1 && end === 1) return "//"
  return path.slice(0, end)
}

/**
 * A path's last name by the given rules, as Node's `path.posix.basename` and `path.win32.basename` give it:
 * trailing separators are ignored. A root such as `/` or `C:\` has `""`, while a UNC share root
 * (`\\server\share`) has its share, `share`.
 */
export const basename = (path: string, rules: Rules): string => {
  const start = rules === "win32" && hasDrive(path) ? 2 : 0
  let end = -1
  for (let at = path.length - 1; at >= start; at--) {
    if (!isSeparator(path[at], rules)) {
      if (end === -1) end = at + 1
    } else if (end !== -1) return path.slice(at + 1, end)
  }
  return end === -1 ? "" : path.slice(start, end)
}

/** A path with its trailing separators by the given rules removed. */
export const trimEnd = (path: string, rules: Rules): string => path.replace(rules === "win32" ? /[\\/]+$/ : /\/+$/, "")

/**
 * A path's segments split by the given rules, `.` dropped and `..` taking one off; `undefined` where `..` passes
 * the start.
 */
const segments = (path: string, rules: Rules): ReadonlyArray<string> | undefined => {
  const kept: Array<string> = []
  for (const segment of path.split(rules === "win32" ? /[\\/]/ : "/")) {
    if (segment === "" || segment === ".") continue
    if (segment !== "..") kept.push(segment)
    else if (kept.pop() === undefined) return undefined
  }
  return kept
}

/**
 * A path inside a directory as its segments joined by `/`, `""` for the directory itself; `undefined` for a path
 * outside it. Both are absolute, or `path` is relative to `directory`, and both are split by the given rules: on
 * POSIX, `/tmp/a/b/c` isn't inside `/tmp/a\b`, a directory whose name holds a backslash.
 */
export const within = (directory: string, path: string, rules: Rules): string | undefined => {
  const base = segments(directory, rules)
  const full = segments(absoluteOn(path, rules) ? path : `${directory}/${path}`, rules)
  if (base === undefined || full === undefined || full.length < base.length) return undefined
  return base.every((segment, at) => full[at] === segment) ? full.slice(base.length).join("/") : undefined
}
