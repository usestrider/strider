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

const glob = (pattern: string): RegExp =>
  new RegExp(`^${pattern.split("**").map((part) => part.split("*").map(RegExp_.escape).join("[^/]*")).join(".*")}$`)

interface UrlPatternLike {
  test(input: string): boolean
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

const urlPattern = (pattern: string): UrlPatternLike => {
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

type BrandResult =
  | { readonly _tag: "Ok"; readonly value: string }
  | { readonly _tag: "Failed"; readonly error: unknown }

const brandOf = (value: unknown): BrandResult => {
  try {
    return { _tag: "Ok", value: Object.prototype.toString.call(value) }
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

const nativeToStringSource = Function.prototype.toString.call(Object.prototype.toString)

const isRootObjectToString = (value: object, fn: unknown): boolean => {
  if (fn === Object.prototype.toString) return true
  if (typeof fn !== "function") return false
  try {
    const seen = new Set<object>()
    let current: object | null = value
    let rootProto: object | null = null
    while (current !== null) {
      if (seen.has(current)) return false
      seen.add(current)
      const next = Object.getPrototypeOf(current)
      if (next === null) {
        rootProto = current === value ? null : current
        break
      }
      current = next
    }
    if (rootProto === null) return false
    if (Object.getOwnPropertyDescriptor(rootProto, "toString")?.value !== fn) return false
    if (Function.prototype.toString.call(fn) !== nativeToStringSource) return false
    return Reflect.apply(fn, null, []) === "[object Null]"
  } catch {
    return false
  }
}

const isPrimitive = (value: unknown): boolean =>
  value === null || (typeof value !== "object" && typeof value !== "function")

const primitiveToString = (value: unknown): string => typeof value === "symbol" ? "[Unreadable]" : String(value)

/**
 * Formats a rejected non-string/non-pattern value without re-reading `Symbol.toStringTag` when `toString` is the
 * root `Object.prototype.toString` (in this realm or another), mirroring `ToString(ToPrimitive(value, "string"))`.
 */
const formatOther = (value: unknown, brand: string | undefined): string => {
  if (brand === undefined || typeof value !== "object" || value === null) return guardedString(value)
  try {
    const exotic = (value as Record<PropertyKey, unknown>)[Symbol.toPrimitive]
    if (exotic !== undefined && exotic !== null) {
      if (typeof exotic !== "function") return "[Unreadable]"
      const result = Reflect.apply(exotic, value, ["string"])
      return isPrimitive(result) ? primitiveToString(result) : "[Unreadable]"
    }
    const toString = (value as Record<PropertyKey, unknown>).toString
    if (typeof toString === "function") {
      if (isRootObjectToString(value, toString)) return brand
      const result = Reflect.apply(toString, value, [])
      if (isPrimitive(result)) return primitiveToString(result)
    }
    const valueOf = (value as Record<PropertyKey, unknown>).valueOf
    if (typeof valueOf === "function") {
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

const compileUrlPattern = (pattern: URLPattern, native: boolean): (url: string) => boolean => {
  if (native) {
    const own = (globalThis as { URLPattern?: typeof URLPattern }).URLPattern
    const test = own === undefined ? undefined : Object.getOwnPropertyDescriptor(own.prototype, "test")?.value
    if (typeof test !== "function") throw invalidFilterError()
    return (url) => Boolean(Reflect.apply(test, pattern, [url]))
  }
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
export const compileString = (pattern: unknown): (url: string) => boolean => {
  if (typeof pattern !== "string") throw new CompileError("Expected a string URL pattern")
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

/**
 * Captures a filter's `RoutePattern` snapshot and prepares its compiler in one pass so `RegExp` getters (`source`,
 * `flags`) and `Symbol.toStringTag` are read once and the snapshot matches what `compile` builds.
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
        compile: () => compileUrlPattern(classified.value, classified.native)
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
        return { _tag: "Success", matches: compileUrlPattern(classified.value, classified.native) }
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
      return compileUrlPattern(classified.value, classified.native)
    case "Other":
      throw invalidFilterError()
    case "Failed":
      throw classified.error
  }
}
