/**
 * `Url.Pattern` matching, for event filters, and `Url.Filter` matching, for routes and HAR recording. A pattern
 * with `*` is a glob over the whole URL: `**` matches anything and `*` anything but `/`. A pattern that starts
 * with a scheme and has `:name` groups is a `URLPattern`, matched by the runtime's own. Anything else is the exact
 * URL, written as the browser writes a URL (`normalize`). A `RegExp` is tested against the whole URL, and a
 * `URLPattern` object with its own `test`.
 */
import * as RegExp_ from "effect/RegExp"
import type * as Url from "../Url.ts"

const glob = (pattern: string): RegExp =>
  new RegExp(`^${pattern.split("**").map((part) => part.split("*").map(RegExp_.escape).join("[^/]*")).join(".*")}$`)

interface UrlPatternLike {
  test(input: string): boolean
}

const urlPattern = (pattern: string): UrlPatternLike => {
  const URLPattern = (globalThis as { URLPattern?: new(pattern: string) => UrlPatternLike }).URLPattern
  if (URLPattern === undefined) throw new Error(`This runtime has no URLPattern to match ${pattern} with`)
  return new URLPattern(pattern)
}

const isUrlPattern = (pattern: string): boolean =>
  /^[a-z][a-z0-9+.-]*:/i.test(pattern) && /:[a-zA-Z_]/.test(pattern.replace(/^[a-z][a-z0-9+.-]*:/i, ""))

/**
 * A pattern with its exact URL written as the browser writes it, which is how the browser reports every URL: `ws://h`
 * becomes `ws://h/`, `HTTP://H:80/` becomes `http://h/`, and a space becomes `%20`. A glob, a `URLPattern`, and an
 * exact pattern that isn't an absolute URL are returned as they are.
 */
export const normalize = (pattern: Url.Pattern | string): string =>
  pattern.includes("*") || isUrlPattern(pattern) ? pattern : URL.parse(pattern)?.href ?? pattern

/**
 * Whether a filter is a `RegExp`, told by its brand rather than `instanceof`, so one made in another realm, such as
 * a `vm` context, is one too.
 */
export const isRegExp = (filter: Url.Filter): filter is RegExp =>
  Object.prototype.toString.call(filter) === "[object RegExp]"

/**
 * Whether a filter is a `URLPattern` object: one tagged as one, as in another realm, or one this runtime's
 * `URLPattern` accepts as its own. Node before 24.22 doesn't tag its `URLPattern`, so a getter of its prototype is
 * called on the filter, which throws for anything else.
 */
export const isUrlPatternObject = (filter: Url.Filter): filter is URLPattern => {
  if (Object.prototype.toString.call(filter) === "[object URLPattern]") return true
  const own = (globalThis as { URLPattern?: typeof URLPattern }).URLPattern
  const protocol = own === undefined ? undefined : Object.getOwnPropertyDescriptor(own.prototype, "protocol")?.get
  if (protocol === undefined || typeof filter !== "object") return false
  try {
    protocol.call(filter)
    return true
  } catch {
    return false
  }
}

const components = ["protocol", "username", "password", "hostname", "port", "pathname", "search", "hash"] as const

/**
 * A filter as text, for errors and spans: a string as it is, a `RegExp` as its literal (`/api/i`), and a
 * `URLPattern` object as `URLPattern { … }` with the components that aren't `*`, which no string pattern starts
 * with.
 */
export const describe = (filter: Url.Filter): string => {
  if (typeof filter === "string") return filter
  if (isRegExp(filter)) return `/${filter.source}/${filter.flags}`
  const fixed = components.filter((name) => filter[name] !== "*")
  return fixed.length === 0
    ? "URLPattern {}"
    : `URLPattern { ${fixed.map((name) => `${name}: ${JSON.stringify(filter[name])}`).join(", ")} }`
}

/**
 * A predicate over URLs for a filter; an invalid one throws, which the caller reports as `InvalidInput`. A `RegExp`
 * is copied without its `g` and `y` flags, whose `lastIndex` would otherwise carry from one URL to the next.
 */
export const compile = (pattern: Url.Filter): (url: string) => boolean => {
  if (isRegExp(pattern)) {
    const regex = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""))
    return (url) => regex.test(url)
  }
  if (isUrlPatternObject(pattern)) return (url) => pattern.test(url)
  if (typeof pattern !== "string") throw new Error(`${String(pattern)} is neither a string, a RegExp, nor a URLPattern`)
  if (pattern.includes("*")) {
    const regex = glob(pattern)
    return (url) => regex.test(url)
  }
  if (isUrlPattern(pattern)) {
    const compiled = urlPattern(pattern)
    return (url) => compiled.test(url)
  }
  const exact = normalize(pattern)
  return (url) => url === exact
}
