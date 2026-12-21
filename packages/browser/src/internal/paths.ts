/** File paths, without assuming Node's `path`. */

/** Whether a path is absolute, on POSIX or Windows. */
export const isAbsolute = (path: string): boolean =>
  path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\")

/** The directory holding a path, on POSIX or Windows; a root is its own. */
export const dirname = (path: string): string => {
  const at = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
  if (at < 0) return "."
  const head = path.slice(0, at)
  return head === "" || /^[A-Za-z]:$/.test(head) ? path.slice(0, at + 1) : head
}

/** A path's segments, `.` dropped and `..` taking one off, split at `/` or `\`; `undefined` where `..` passes the start. */
const segments = (path: string): ReadonlyArray<string> | undefined => {
  const kept: Array<string> = []
  for (const segment of path.split(/[\\/]/)) {
    if (segment === "" || segment === ".") continue
    if (segment !== "..") kept.push(segment)
    else if (kept.pop() === undefined) return undefined
  }
  return kept
}

/**
 * A path inside a directory as its segments joined by `/`, `""` for the directory itself; `undefined` for a path
 * outside it. Both are absolute, or `path` is relative to `directory`.
 */
export const within = (directory: string, path: string): string | undefined => {
  const base = segments(directory)
  const full = segments(isAbsolute(path) ? path : `${directory}/${path}`)
  if (base === undefined || full === undefined || full.length < base.length) return undefined
  return base.every((segment, at) => full[at] === segment) ? full.slice(base.length).join("/") : undefined
}
