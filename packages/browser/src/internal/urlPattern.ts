/**
 * `Url.Pattern` matching, for event filters, and `Url.Filter` matching, for routes and HAR recording. A pattern
 * with `*` is a glob over the whole URL: `**` matches anything and `*` anything but `/`. A pattern that starts
 * with a scheme and has `:name` groups is a `URLPattern`, matched by the runtime's own. Anything else is the exact
 * URL, written as the browser writes a URL (`normalize`). A `RegExp` is tested against the whole URL, and a
 * `URLPattern` object with its own `test`.
 */
import * as RegExp_ from "effect/RegExp"
import type * as Diagnostics from "../Diagnostics.ts"
import type * as Url from "../Url.ts"
import * as Redaction from "./redaction.ts"

/** A glob's regular expression source, without its anchors: `**` matches anything and `*` anything but `/`. */
const globSource = (pattern: string): string =>
  pattern.split("**").map((part) => part.split("*").map(RegExp_.escape).join("[^/]*")).join(".*")

const scheme = /^[a-z][a-z0-9+.-]*:/i

/**
 * How a string pattern matches, in a form a page's script compiles as well as Node does: a glob as a regular
 * expression's source, a `URLPattern` as its constructor string, and an exact URL as the browser writes it.
 */
export type Matcher =
  | { readonly form: "glob"; readonly source: string }
  | { readonly form: "urlPattern"; readonly pattern: string }
  | { readonly form: "exact"; readonly url: string }

/** `URLPattern` syntax in a pathname, search or opaque host, which a literal escapes with `\`. */
const urlPatternSyntax = /[*+?:{}()\\]/g

/**
 * A URL's leading text written as a `URLPattern` constructor string that matches it literally: the syntax in its
 * scheme, host, path and query escaped, and the delimiters between them (the scheme's and port's `:`, the `//`, and
 * the query's leading `?`) kept.
 */
const literalUrlPattern = (literal: string): string => {
  const protocol = scheme.exec(literal)?.[0]
  if (protocol === undefined) return literal.replace(urlPatternSyntax, "\\$&")
  const escapedScheme = `${protocol.slice(0, -1).replace(urlPatternSyntax, "\\$&")}:`
  let rest = literal.slice(protocol.length)
  let authority = ""
  if (rest.startsWith("//")) {
    const end = rest.slice(2).search(/[/?#]/)
    const host = end === -1 ? rest.slice(2) : rest.slice(2, end + 2)
    rest = end === -1 ? "" : rest.slice(end + 2)
    // A port keeps its colon; an IPv6 host keeps its brackets, and its colons are escaped like any other syntax
    const port = host.startsWith("[") ? host.indexOf("]:") + 1 : host.lastIndexOf(":")
    const name = port > 0 ? host.slice(0, port) : host
    authority = `//${name.replace(urlPatternSyntax, "\\$&")}${port > 0 ? host.slice(port) : ""}`
  }
  const query = rest.indexOf("?")
  const path = query === -1 ? rest : rest.slice(0, query)
  const search = query === -1 ? "" : `?${rest.slice(query + 1).replace(urlPatternSyntax, "\\$&")}`
  return `${escapedScheme}${authority}${path.replace(urlPatternSyntax, "\\$&")}${search}`
}

/**
 * The matcher for a pattern whose leading `literal` text, a base URL's, matches only as itself, and whose `own` text
 * decides the form: a `*` makes a glob, a `:` before a letter or `_` a `URLPattern` (when the whole starts with a
 * scheme), and anything else the exact URL. With no literal text, this is how a pattern given whole matches.
 */
export const matcherOf = (literal: string, own: string): Matcher => {
  const whole = `${literal}${own}`
  if (own.includes("*")) return { form: "glob", source: `${RegExp_.escape(literal)}${globSource(own)}` }
  if (scheme.test(whole) && /:[a-zA-Z_]/.test(literal === "" ? own.replace(scheme, "") : own)) {
    // A `/` before a group is the group's prefix, which an optional group leaves out, so the base's last one is
    // escaped: it stays literal text
    const escaped = literalUrlPattern(literal)
    return {
      form: "urlPattern",
      pattern: `${escaped.endsWith("/") && own !== "" ? `${escaped.slice(0, -1)}\\/` : escaped}${own}`
    }
  }
  return { form: "exact", url: URL.parse(whole)?.href ?? whole }
}

/** A predicate over URLs for a matcher; a `URLPattern` that doesn't compile throws. */
export const compileMatcher = (matcher: Matcher): (url: string) => boolean => {
  switch (matcher.form) {
    case "glob": {
      const regex = new RegExp(`^${matcher.source}$`)
      return (url) => regex.test(url)
    }
    case "urlPattern": {
      const compiled = urlPattern(matcher.pattern)
      return (url) => compiled.test(url)
    }
    case "exact":
      return (url) => url === matcher.url
  }
}

/** A compiled `URLPattern`: its test, and the components it split its constructor string into, canonicalized. */
export interface UrlPatternLike {
  test(input: string): boolean
  readonly protocol: string
  readonly username: string
  readonly password: string
  readonly hostname: string
  readonly port: string
  readonly pathname: string
}

/** Error thrown by `compile` with a static message that never interpolates the caller's pattern. */
class CompileError extends Error {
  override readonly name = "CompileError"
}

const guardedString = (value: unknown): string => {
  try {
    return String(value)
  } catch {
    return "[Unreadable]"
  }
}

/** Compiles a `URLPattern` constructor string with the runtime's `URLPattern`. */
export const urlPattern = (pattern: string): UrlPatternLike => {
  const URLPattern = (globalThis as { URLPattern?: new(pattern: string) => UrlPatternLike }).URLPattern
  if (URLPattern === undefined) throw new CompileError("This runtime has no URLPattern")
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

const objectToString = Object.prototype.toString
const functionToString = Function.prototype.toString
const nativeToStringSource = functionToString.call(objectToString)

type BrandResult =
  | { readonly _tag: "Ok"; readonly value: string }
  | { readonly _tag: "Failed"; readonly error: unknown }

const brandOf = (value: unknown): BrandResult => {
  try {
    return { _tag: "Ok", value: objectToString.call(value) }
  } catch (error) {
    return { _tag: "Failed", error }
  }
}

const isOwnUrlPatternObject = (filter: unknown): filter is URLPattern => {
  const own = (globalThis as { URLPattern?: typeof URLPattern }).URLPattern
  const protocol = own === undefined ? undefined : Object.getOwnPropertyDescriptor(own.prototype, "protocol")?.get
  if (protocol === undefined || typeof filter !== "object" || filter === null) return false
  try {
    protocol.call(filter)
    return true
  } catch {
    return false
  }
}

/**
 * Whether a filter is a `RegExp`, told by its brand rather than `instanceof`, so one made in another realm, such as
 * a `vm` context, is one too. Guarded against revoked proxies and throwing `Symbol.toStringTag` getters.
 */
export const isRegExp = (filter: unknown): filter is RegExp => {
  if (typeof filter !== "object" || filter === null) return false
  const brand = brandOf(filter)
  return brand._tag === "Ok" && brand.value === "[object RegExp]"
}

/**
 * Whether a filter is a `URLPattern` object: one this runtime's `URLPattern` accepts as its own, or one tagged as
 * one, as in another realm. Node before 24.22 doesn't tag its `URLPattern`, so a getter of its prototype is called
 * on the filter, which throws for anything else. Guarded against revoked proxies and throwing `Symbol.toStringTag`
 * getters.
 */
export const isUrlPatternObject = (filter: unknown): filter is URLPattern => {
  if (typeof filter !== "object" || filter === null) return false
  if (isOwnUrlPatternObject(filter)) return true
  const brand = brandOf(filter)
  return brand._tag === "Ok" && brand.value === "[object URLPattern]"
}

type Classified =
  | { readonly _tag: "String"; readonly value: string }
  | { readonly _tag: "RegExp"; readonly value: RegExp }
  | { readonly _tag: "URLPattern"; readonly value: URLPattern; readonly native: boolean }
  | { readonly _tag: "Other"; readonly value: unknown; readonly brand: string | undefined }
  | { readonly _tag: "Failed"; readonly error: unknown }

const classify = (filter: unknown): Classified => {
  if (typeof filter === "string") return { _tag: "String", value: filter }
  if (typeof filter !== "object" || filter === null) return { _tag: "Other", value: filter, brand: undefined }
  if (isOwnUrlPatternObject(filter)) return { _tag: "URLPattern", value: filter, native: true }
  const brand = brandOf(filter)
  if (brand._tag === "Failed") return { _tag: "Failed", error: brand.error }
  if (brand.value === "[object RegExp]") return { _tag: "RegExp", value: filter as RegExp }
  if (brand.value === "[object URLPattern]") return { _tag: "URLPattern", value: filter as URLPattern, native: false }
  return { _tag: "Other", value: filter, brand: brand.value }
}

const isObjectToString = (fn: unknown): boolean => {
  if (fn === objectToString) return true
  if (typeof fn !== "function") return false
  try {
    return functionToString.call(fn) === nativeToStringSource &&
      Reflect.apply(fn, null, []) === "[object Null]" &&
      Reflect.apply(fn, undefined, []) === "[object Undefined]"
  } catch {
    return false
  }
}

const isPrimitive = (value: unknown): boolean =>
  value === null || (typeof value !== "object" && typeof value !== "function")

const primitiveToString = (value: unknown): string => typeof value === "symbol" ? "[Unreadable]" : String(value)

/**
 * Formats a rejected value using string conversion order. A conversion method that is
 * `Object.prototype.toString` from any realm uses the captured brand to avoid re-reading `Symbol.toStringTag`.
 */
const formatOther = (value: unknown, brand: string | undefined): string => {
  if (brand === undefined || typeof value !== "object" || value === null) return guardedString(value)
  try {
    const exotic = (value as Record<PropertyKey, unknown>)[Symbol.toPrimitive]
    if (exotic !== undefined && exotic !== null) {
      if (typeof exotic !== "function") return "[Unreadable]"
      if (isObjectToString(exotic)) return brand
      const result = Reflect.apply(exotic, value, ["string"])
      return isPrimitive(result) ? primitiveToString(result) : "[Unreadable]"
    }
    const toString = (value as Record<PropertyKey, unknown>).toString
    if (typeof toString === "function") {
      if (isObjectToString(toString)) return brand
      const result = Reflect.apply(toString, value, [])
      if (isPrimitive(result)) return primitiveToString(result)
    }
    const valueOf = (value as Record<PropertyKey, unknown>).valueOf
    if (typeof valueOf === "function") {
      if (isObjectToString(valueOf)) return brand
      const result = Reflect.apply(valueOf, value, [])
      if (isPrimitive(result)) return primitiveToString(result)
    }
    return "[Unreadable]"
  } catch {
    return "[Unreadable]"
  }
}

const components = ["protocol", "username", "password", "hostname", "port", "pathname", "search", "hash"] as const

const unreadableSnapshot = (): Redaction.RoutePattern =>
  Redaction.makeRoutePattern({ _tag: "Other", description: "[Unreadable]" })

const invalidFilterError = () => new CompileError("Expected a string, a RegExp, or a URLPattern")

type CapturedRegExp =
  | {
    readonly _tag: "Captured"
    readonly source: string
    readonly flags: string
    readonly snapshot: Redaction.RoutePattern
  }
  | {
    readonly _tag: "Failed"
    readonly error: unknown
    readonly snapshot: Redaction.RoutePattern
  }

const readRegExp = (filter: RegExp): CapturedRegExp => {
  let source: unknown
  let flags: unknown
  try {
    source = filter.source
    flags = filter.flags
  } catch (error) {
    return { _tag: "Failed", error, snapshot: unreadableSnapshot() }
  }
  if (typeof source !== "string" || typeof flags !== "string") {
    return { _tag: "Failed", error: invalidFilterError(), snapshot: unreadableSnapshot() }
  }
  return {
    _tag: "Captured",
    source,
    flags,
    snapshot: Redaction.makeRoutePattern({ _tag: "RegExp", source, flags })
  }
}

const compileCapturedRegExp = (captured: CapturedRegExp): (url: string) => boolean => {
  if (captured._tag === "Failed") throw captured.error
  const regex = new RegExp(captured.source, captured.flags.replace(/[gy]/g, ""))
  return (url) => regex.test(url)
}

const snapshotUrlPattern = (filter: URLPattern, native: boolean): Redaction.RoutePattern => {
  try {
    const entries: Array<readonly [Redaction.PatternComponent, string]> = []
    if (native) {
      const own = (globalThis as { URLPattern?: typeof URLPattern }).URLPattern
      if (own === undefined) return unreadableSnapshot()
      for (const name of components) {
        const getter = Object.getOwnPropertyDescriptor(own.prototype, name)?.get
        if (getter === undefined) continue
        const raw: unknown = getter.call(filter)
        if (raw === undefined) continue
        const value = typeof raw === "string" ? raw : String(raw)
        if (value !== "*") entries.push([name, value])
      }
      return Redaction.makeRoutePattern({ _tag: "URLPattern", entries })
    }
    for (const name of components) {
      const raw: unknown = filter[name]
      if (raw === undefined) continue
      const value = typeof raw === "string" ? raw : String(raw)
      if (value !== "*") entries.push([name, value])
    }
    return Redaction.makeRoutePattern({ _tag: "URLPattern", entries })
  } catch {
    return unreadableSnapshot()
  }
}

const compileUrlPattern = (pattern: URLPattern): (url: string) => boolean => {
  const test: unknown = pattern.test
  if (typeof test !== "function") throw invalidFilterError()
  return (url) => Boolean(Reflect.apply(test, pattern, [url]))
}

/**
 * Captures a branded `Redaction.RoutePattern` snapshot of `filter`, guarded against revoked proxies and throwing
 * getters/`toString` so formatting and strict redaction preserve its original type without re-parsing display text.
 */
export const snapshot = (filter: unknown): Redaction.RoutePattern => {
  const classified = classify(filter)
  switch (classified._tag) {
    case "String":
      return Redaction.makeRoutePattern({ _tag: "String", value: classified.value })
    case "RegExp":
      return readRegExp(classified.value).snapshot
    case "URLPattern":
      return snapshotUrlPattern(classified.value, classified.native)
    case "Other":
      return Redaction.makeRoutePattern({ _tag: "Other", description: formatOther(classified.value, classified.brand) })
    case "Failed":
      return unreadableSnapshot()
  }
}

/**
 * A filter as text, for local errors and spans: a string as it is, a `RegExp` as its literal (`/api/i`), and a
 * `URLPattern` object as `URLPattern { … }` with the components that aren't `*`. Anything else falls back to a
 * guarded `String(filter)` without reading component properties.
 */
export const describe = (filter: unknown): string => Redaction.routePattern(snapshot(filter), "local")

/**
 * Hint for a pattern that failed `compile` or `compileString`, formatted from a captured `RoutePattern` snapshot
 * under the active diagnostics preset. Under `"strict"`, raw runtime `URLPattern` exception text is omitted so
 * runtimes that echo the input in `TypeError` cannot leak it.
 */
export const compileHint = (pattern: Redaction.RoutePattern, error: unknown, preset: Diagnostics.Preset): string => {
  if (preset === "local") {
    const subject = pattern._tag === "String"
      ? JSON.stringify(pattern.value)
      : Redaction.routePattern(pattern, "local")
    const detail = error instanceof Error ? error.message : guardedString(error)
    return `${subject} doesn't compile: ${detail}`
  }
  const subject = pattern._tag === "String"
    ? Redaction.describeUrl(pattern.value, "strict", "the pattern")
    : pattern._tag === "URLPattern"
    ? Redaction.routePattern(pattern, "strict")
    : "the pattern"
  return error instanceof CompileError
    ? `${subject} doesn't compile: ${error.message}`
    : `${subject} doesn't compile`
}

/**
 * A predicate over URLs for a string-only URL pattern (event URL filters and WebSocket routes); any non-string —
 * including `RegExp`, `URLPattern`, or a revoked proxy — throws `CompileError`.
 */
export const compileString = (pattern: unknown): (url: string) => boolean =>
  compileMatcher(matcherOf("", expectString(pattern)))

/** A string pattern as it is; anything else, such as a `RegExp` or a revoked proxy, throws `CompileError`. */
export const expectString = (pattern: unknown): string => {
  if (typeof pattern !== "string") throw new CompileError("Expected a string URL pattern")
  return pattern
}

/**
 * Captures a filter's `RoutePattern` snapshot and prepares its compiler in one pass so `RegExp` getters (`source`,
 * `flags`) and `Symbol.toStringTag` are read once. Native `URLPattern` snapshots describe the native components.
 */
export const prepare = (
  filter: Url.Filter
): { readonly snapshot: Redaction.RoutePattern; readonly compile: () => (url: string) => boolean } => {
  const classified = classify(filter)
  switch (classified._tag) {
    case "String":
      return {
        snapshot: Redaction.makeRoutePattern({ _tag: "String", value: classified.value }),
        compile: () => compileString(classified.value)
      }
    case "RegExp": {
      const captured = readRegExp(classified.value)
      return {
        snapshot: captured.snapshot,
        compile: () => compileCapturedRegExp(captured)
      }
    }
    case "URLPattern":
      return {
        snapshot: snapshotUrlPattern(classified.value, classified.native),
        compile: () => compileUrlPattern(classified.value)
      }
    case "Other":
      return {
        snapshot: Redaction.makeRoutePattern({
          _tag: "Other",
          description: formatOther(classified.value, classified.brand)
        }),
        compile: () => {
          throw invalidFilterError()
        }
      }
    case "Failed":
      return {
        snapshot: unreadableSnapshot(),
        compile: () => {
          throw classified.error
        }
      }
  }
}

/**
 * Compiles a filter in one pass, returning either the compiled matcher or both the failure and a `RoutePattern`
 * snapshot captured from the same read (without reading `URLPattern` component getters on the success path).
 */
export const tryCompile = (
  filter: Url.Filter
):
  | { readonly _tag: "Success"; readonly matches: (url: string) => boolean }
  | { readonly _tag: "Failure"; readonly snapshot: Redaction.RoutePattern; readonly error: unknown } =>
{
  const classified = classify(filter)
  switch (classified._tag) {
    case "String":
      try {
        return { _tag: "Success", matches: compileString(classified.value) }
      } catch (error) {
        return {
          _tag: "Failure",
          snapshot: Redaction.makeRoutePattern({ _tag: "String", value: classified.value }),
          error
        }
      }
    case "RegExp": {
      const captured = readRegExp(classified.value)
      try {
        return { _tag: "Success", matches: compileCapturedRegExp(captured) }
      } catch (error) {
        return { _tag: "Failure", snapshot: captured.snapshot, error }
      }
    }
    case "URLPattern":
      try {
        return { _tag: "Success", matches: compileUrlPattern(classified.value) }
      } catch (error) {
        return {
          _tag: "Failure",
          snapshot: snapshotUrlPattern(classified.value, classified.native),
          error
        }
      }
    case "Other":
      return {
        _tag: "Failure",
        snapshot: Redaction.makeRoutePattern({
          _tag: "Other",
          description: formatOther(classified.value, classified.brand)
        }),
        error: invalidFilterError()
      }
    case "Failed":
      return {
        _tag: "Failure",
        snapshot: unreadableSnapshot(),
        error: classified.error
      }
  }
}

/** `tryCompile` for a string pattern resolved against a base URL; a failure's snapshot is its joined text. */
export const tryCompileResolved = (resolved: {
  readonly text: string
  readonly matcher: Matcher
}):
  | { readonly _tag: "Success"; readonly matches: (url: string) => boolean }
  | { readonly _tag: "Failure"; readonly snapshot: Redaction.RoutePattern; readonly error: unknown } =>
{
  try {
    return { _tag: "Success", matches: compileMatcher(resolved.matcher) }
  } catch (error) {
    return { _tag: "Failure", snapshot: Redaction.makeRoutePattern({ _tag: "String", value: resolved.text }), error }
  }
}

/**
 * A predicate over URLs for a filter; an invalid one throws, which the caller reports as `InvalidInput`. A `RegExp`
 * is copied without its `g` and `y` flags, whose `lastIndex` would otherwise carry from one URL to the next.
 */
export const compile = (pattern: Url.Filter): (url: string) => boolean => {
  const classified = classify(pattern)
  switch (classified._tag) {
    case "String":
      return compileString(classified.value)
    case "RegExp":
      return compileCapturedRegExp(readRegExp(classified.value))
    case "URLPattern":
      return compileUrlPattern(classified.value)
    case "Other":
      throw invalidFilterError()
    case "Failed":
      throw classified.error
  }
}
