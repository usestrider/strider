/** File paths, without assuming Node's `path`. */
import * as Option from "effect/Option"

/**
 * How the host splits a path: POSIX at `/` alone, where `\` is an ordinary character of a name, and Windows at
 * `/` and `\`, with a drive letter's root (`C:\`) and a UNC share (`\\server`).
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
 * Whether a path is absolute, on POSIX or Windows. It checks a path a caller passes, which is absolute when either
 * platform would read it so; `absoluteOn` reads one by the host's rules.
 */
export const isAbsolute = (path: string): boolean =>
  path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\")

/** Whether a path is absolute by the given rules: on POSIX, one that starts at `/`. */
export const absoluteOn = (path: string, rules: Rules): boolean =>
  rules === "win32" ? isAbsolute(path) : path.startsWith("/")

/** The index of a path's last separator by the given rules, or -1. */
const lastSeparator = (path: string, rules: Rules): number =>
  rules === "win32" ? Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) : path.lastIndexOf("/")

/** The directory holding a path, split by the given rules; a root is its own. */
export const dirname = (path: string, rules: Rules): string => {
  const at = lastSeparator(path, rules)
  if (at < 0) return "."
  const head = path.slice(0, at)
  return head === "" || (rules === "win32" && /^[A-Za-z]:$/.test(head)) ? path.slice(0, at + 1) : head
}

/**
 * A path's name after its directory, by the given rules: what follows `dirname`, its separators dropped. A root's
 * is `""`.
 */
export const basename = (path: string, rules: Rules): string => {
  const parent = dirname(path, rules)
  if (parent === path) return ""
  return path.slice(parent.length).replace(rules === "win32" ? /^[\\/]+/ : /^\/+/, "")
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
