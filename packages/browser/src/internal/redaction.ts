/**
 * How values with preset-dependent detail show: the URL rule the span helper applies to attributes, the same rule for
 * the URLs inside a text, such as an error's message, and the
 * `Redactable` form of the values that carry a URL, which Effect's logger, formatter and inspection render under
 * the preset in the current fiber's context.
 */
import * as Context from "effect/Context"
import * as Fiber from "effect/Fiber"
import * as Headers from "effect/http/Headers"
import * as Diagnostics from "../Diagnostics.ts"

/** The preset in the running fiber, for diagnostics constructed synchronously. */
export const presetNow = (): Diagnostics.Preset => {
  const fiber = Fiber.getCurrent()
  return Context.get(fiber?.context ?? Context.empty(), Diagnostics.CurrentPreset)
}

const redactQuery = (params: URLSearchParams): void => {
  for (const key of new Set(params.keys())) params.set(key, "REDACTED")
}

/**
 * A URL as the preset shows it: whole under `"local"`; under `"strict"`, its origin and path, each query value
 * `REDACTED`, credentials and fragment dropped.
 */
export const url = (url: string, preset: Diagnostics.Preset): string => {
  if (preset === "local") return url
  const parsed = URL.parse(url)
  if (parsed === null) return "REDACTED"
  parsed.username = ""
  parsed.password = ""
  parsed.hash = ""
  redactQuery(parsed.searchParams)
  return parsed.href
}

/**
 * Whether `//` follows a URL's scheme. Without it, what's before the first colon may be no scheme at all:
 * `user:password@host` parses, with the scheme `user:` and the password in its path.
 */
export const hasAuthority = (url: URL): boolean => url.href.startsWith(`${url.protocol}//`)

/**
 * A URL string as `"strict"` shows it, or `undefined` when it must be withheld: unparseable, `javascript:`,
 * `about:` other than non-authority `blank`/`srcdoc`, or any other non-authority URL (such as schemeless
 * `user:password@host`, `blob:https://...`, or `view-source:https://...`). `data:` collapses to `data:REDACTED`.
 */
const strictUrlValue = (raw: string): string | undefined => {
  const parsed = URL.parse(raw)
  if (parsed === null) return undefined
  if (parsed.protocol === "data:") return "data:REDACTED"
  if (parsed.protocol === "about:") {
    return !hasAuthority(parsed) && (parsed.pathname === "blank" || parsed.pathname === "srcdoc")
      ? `${parsed.protocol}${parsed.pathname}`
      : undefined
  }
  if (parsed.protocol === "javascript:") return undefined
  return hasAuthority(parsed) ? url(raw, "strict") : undefined
}

/** A URL to store in a failure reason, or `undefined` if the preset withholds it. */
export const urlValue = (raw: string, preset: Diagnostics.Preset): string | undefined =>
  preset === "local" ? raw : strictUrlValue(raw)

/**
 * A rejected or referenced URL as the preset shows it in an error message: quoted whole (or guarded `String`)
 * under `"local"`; under `"strict"`, quoted after redaction (`strictUrlValue`), or `fallback` when withheld or
 * not a string.
 */
export const describeUrl = (
  raw: unknown,
  preset: Diagnostics.Preset,
  fallback = "the URL"
): string => {
  if (preset === "local") return typeof raw === "string" ? JSON.stringify(raw) : guarded(() => String(raw))
  if (typeof raw !== "string") return fallback
  const value = strictUrlValue(raw)
  return value === undefined ? fallback : JSON.stringify(value)
}

/** Components of a `URLPattern` object kept in a `RoutePattern` snapshot. */
export type PatternComponent =
  | "protocol"
  | "username"
  | "password"
  | "hostname"
  | "port"
  | "pathname"
  | "search"
  | "hash"

/**
 * Structured snapshot of a route filter captured at registration time so display formatting and strict redaction
 * preserve the distinction between raw strings, `RegExp`s, `URLPattern` objects, and other runtime values.
 */
export type RoutePattern =
  | { readonly _tag: "String"; readonly value: string }
  | { readonly _tag: "RegExp"; readonly source: string; readonly flags: string }
  | { readonly _tag: "URLPattern"; readonly entries: ReadonlyArray<readonly [PatternComponent, string]> }
  | { readonly _tag: "Other"; readonly description: string }

const routePatterns = new WeakSet<object>()

/** Creates a branded internal `RoutePattern` snapshot recognized by `attribute("browser.route.pattern", ...)`. */
export const makeRoutePattern = (pattern: RoutePattern): RoutePattern => {
  routePatterns.add(pattern)
  return pattern
}

const isRoutePattern = (value: unknown): value is RoutePattern =>
  typeof value === "object" && value !== null && routePatterns.has(value)

const hierarchicalSchemes = new Set(["http", "https", "ws", "wss", "ftp", "file"])

const formatUrlPatternEntries = (entries: ReadonlyArray<readonly [PatternComponent, string]>): string =>
  entries.length === 0
    ? "URLPattern {}"
    : `URLPattern { ${entries.map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join(", ")} }`

/**
 * A structured `RoutePattern` snapshot as the preset shows it in `RouteError.pattern`, spans, and exported traces.
 * Under `"strict"`:
 * - `"String"` keeps only `strictUrlValue(value)` or collapses to `"REDACTED"` (never parsed as a `URLPattern`).
 * - `"RegExp"` and `"Other"` collapse to `"REDACTED"`.
 * - `"URLPattern"` applies an explicit scheme allowlist: empty components (or only `username`/`password`/`hash`)
 *   render as `"URLPattern {}"`; `protocol: "data"` collapses to `URLPattern { protocol: "data", pathname: "REDACTED" }`;
 *   `protocol: "about"` is kept only for non-host/non-port `blank`/`srcdoc` (redacting `search`); explicit
 *   hierarchical schemes (`http`, `https`, `ws`, `wss`, `ftp`, `file`) keep safe components with `search` redacted;
 *   any other `URLPattern` (including unrestricted `"*"`, wildcards such as `"data*"`/`"javascript*"`, `"blob"`, or
 *   `"user"`) collapses to `"REDACTED"`.
 */
export const routePattern = (pattern: RoutePattern, preset: Diagnostics.Preset): string => {
  if (preset === "local") {
    switch (pattern._tag) {
      case "String":
        return pattern.value
      case "RegExp":
        return `/${pattern.source}/${pattern.flags}`
      case "URLPattern":
        return formatUrlPatternEntries(pattern.entries)
      case "Other":
        return pattern.description
    }
  }
  switch (pattern._tag) {
    case "String":
      return strictUrlValue(pattern.value) ?? "REDACTED"
    case "RegExp":
    case "Other":
      return "REDACTED"
    case "URLPattern": {
      const visible = pattern.entries.filter(([key]) => key !== "username" && key !== "password" && key !== "hash")
      if (visible.length === 0) return "URLPattern {}"
      const byKey = new Map(visible)
      const protocol = byKey.get("protocol")?.toLowerCase()
      if (protocol === "data") return `URLPattern { protocol: "data", pathname: "REDACTED" }`
      if (protocol === "about") {
        const host = byKey.get("hostname")
        const port = byKey.get("port")
        const pathname = byKey.get("pathname")
        if (
          (host !== undefined && host !== "") ||
          (port !== undefined && port !== "") ||
          (pathname !== "blank" && pathname !== "srcdoc")
        ) {
          return "REDACTED"
        }
        return formatUrlPatternEntries(
          visible.map(([key, value]) => [key, key === "search" ? "REDACTED" : value] as const)
        )
      }
      if (protocol !== undefined && hierarchicalSchemes.has(protocol)) {
        return formatUrlPatternEntries(
          visible.map(([key, value]) => [key, key === "search" ? "REDACTED" : value] as const)
        )
      }
      return "REDACTED"
    }
  }
}

const errorMessages = new WeakMap<object, { readonly strict: string; readonly local: string }>()

/**
 * Evaluates and freezes both preset messages (`"strict"` and `"local"`) at error creation so trace exports select
 * between two immutable strings and never re-read caller-owned objects, options, or getters. When `activePreset` is
 * supplied, `error.message` is reused for that preset so stateful non-string inputs are not formatted twice.
 */
export const withErrorMessage = <E extends { readonly message: string }>(
  error: E,
  format: (preset: Diagnostics.Preset) => string,
  activePreset?: Diagnostics.Preset
): E => {
  errorMessages.set(error, {
    strict: activePreset === "strict" ? error.message : format("strict"),
    local: activePreset === "local" ? error.message : format("local")
  })
  return error
}

/** Builds the active reason and retains both messages for trace export. */
export const presetReason = <A extends { readonly message: string }>(make: (preset: Diagnostics.Preset) => A): A => {
  const active = presetNow()
  return withErrorMessage(make(active), (preset) => make(preset).message, active)
}

/** Whether an error or reason object carries frozen preset-dependent messages. */
export const hasErrorMessage = (error: unknown): boolean =>
  typeof error === "object" && error !== null && errorMessages.has(error)

/**
 * Formats a recorded error's message under `preset`: selecting its frozen preset message when present, or falling
 * back to `text(fallback, preset)`.
 */
export const errorMessage = (error: unknown, fallback: string, preset: Diagnostics.Preset): string => {
  if (typeof error === "object" && error !== null) {
    const frozen = errorMessages.get(error)
    if (frozen !== undefined) return frozen[preset]
  }
  return text(fallback, preset)
}

/** Carries a reason's frozen messages through its operation error and applies text redaction to the prefix. */
export const withReasonMessage = <
  E extends {
    readonly operation: string
    readonly reason: { readonly message: string }
    readonly message: string
  }
>(error: E, prefix = error.operation): E => {
  const frozen = errorMessages.get(error.reason)
  return frozen === undefined
    ? error
    : withErrorMessage(error, (preset) => `${text(prefix, preset)}: ${frozen[preset]}`)
}

/**
 * A browser's endpoint as the preset shows it: as `url` does, but `REDACTED` under `"strict"` when no `//` follows its
 * scheme. `url` keeps the path of such a URL, which a page's may be, such as `about:blank`.
 */
export const endpoint = (endpoint: string, preset: Diagnostics.Preset): string => {
  if (preset === "local") return endpoint
  const parsed = URL.parse(endpoint)
  return parsed !== null && hasAuthority(parsed) ? url(endpoint, preset) : "REDACTED"
}

const locatorAttributeStart =
  /(?<attribute>(?<![\w.:\\|-])(?<name>(?:\*?\|)?[a-zA-Z][\w.-]*(?:(?:\\?:|\|)[a-zA-Z][\w.-]*)?)\s*(?<operator>[~|^$*]?=)\s*(?<quote>["'])\s*)/
const xpathAttributeStart =
  /(?<xpathAttribute>\b(?<xpathMatcher>contains|starts-with)\s*\(\s*@(?<xpathName>[a-zA-Z][\w.:-]*)\s*,\s*(?<xpathQuote>["'])\s*)/
const locatorUrlStart = /\b(?<scheme>[a-zA-Z][a-zA-Z\d+.-]*):(?<authority>\/\/)?/
const locatorTokens = [locatorAttributeStart, xpathAttributeStart, locatorUrlStart].map((pattern) => pattern.source)
  .join("|")
const locatorUrlAttributes = new Set([
  "action",
  "background",
  "cite",
  "data",
  "formaction",
  "href",
  "ping",
  "poster",
  "src",
  "srcset",
  "xlink:href"
])
const opaqueLocatorSchemes = new Set(["data", "javascript", "about", "blob", "view-source", "mailto", "tel", "sms"])
// oxlint-disable-next-line no-control-regex -- JSON requires these characters to be escaped inside string literals
const locatorString = /"(?:\\(?:["\\/bfnrt]|u[\da-fA-F]{4})|[^"\\\x00-\x1f])*"/

const strictLocatorQuery = (query: string): string => {
  const params = new URLSearchParams(query)
  redactQuery(params)
  return params.toString()
}

/** Keeps the spelling of a relative path, which cannot be resolved without the page's base URL. */
const strictLocatorReference = (raw: string, queryFragment: boolean): string => {
  // oxlint-disable-next-line no-control-regex -- URL parsing trims leading and trailing C0 controls and spaces
  const reference = raw.replace(/[\t\r\n]/g, "").replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, "")
  if (/^[a-z][a-z\d+.-]*:/i.test(reference)) return strictUrlValue(reference) ?? "REDACTED"
  let host = ""
  let path = reference
  if (reference.startsWith("//")) {
    const authority = /^\/{2,}([^/?#]+)/.exec(reference)
    if (authority === null || URL.parse("https:" + reference) === null) return "REDACTED"
    // Preserve the explicit port and path spelling instead of serializing under the validation scheme.
    const userInfoAndHost = authority[1]!
    host = "//" + userInfoAndHost.slice(userInfoAndHost.lastIndexOf("@") + 1)
    path = reference.slice(authority[0].length)
  }
  const withoutFragment = host + path.split("#", 1)[0]!
  const query = withoutFragment.indexOf("?")
  if (queryFragment) {
    const separator = /&+/.exec(withoutFragment)
    const head = withoutFragment.slice(0, separator?.index)
    const assignment = /^[^/?=\s]*=/.test(head)
    const padded = /^(?:[a-z\d+/_-]|%2[bf])+(?:=|%3d){1,2}$/i.test(head)
    // A matcher can start inside a value, including one with a slash or padding before the first separator.
    if (padded || !assignment && separator !== null && (query < 0 || separator.index < query)) {
      if (separator === null) return "REDACTED"
      const tail = withoutFragment.slice(separator.index + separator[0].length)
      return (head === "" ? "" : "REDACTED") + separator[0] + strictLocatorQuery(tail)
    }
    if (assignment) return strictLocatorQuery(withoutFragment)
  }
  return query < 0
    ? withoutFragment
    : withoutFragment.slice(0, query + 1) + strictLocatorQuery(withoutFragment.slice(query + 1))
}

// https://html.spec.whatwg.org/multipage/images.html#parsing-a-srcset-attribute
// A URL token can contain commas, as data URLs do. Whitespace starts the descriptors, and trailing commas end a token.
const srcsetCandidate = /([^,\t\n\f\r ][^\t\n\f\r ]*)(?:(?<!,)([^,]*))?/g
const srcsetDescriptors = /^(?:[\t\n\f\r ]+(?:\d+[wh]|-?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?x))*[\t\n\f\r ]*$/i

const strictLocatorAttribute = (name: string, value: string, queryFragment: boolean): string => {
  // A selector escape can encode a URL delimiter. Withhold the value when its URL syntax is ambiguous.
  if (value.includes("\\")) return "REDACTED"
  if (name === "ping") {
    return value.replace(/[^\t\n\f\r ]+/g, (reference) => strictLocatorReference(reference, queryFragment))
  }
  if (name === "srcset") {
    let malformed = false
    const shown = value.replace(srcsetCandidate, (_, token: string, descriptors: string | undefined) => {
      if (descriptors !== undefined && !srcsetDescriptors.test(descriptors)) malformed = true
      const reference = token.replace(/,+$/, "")
      return strictLocatorReference(reference, queryFragment) + token.slice(reference.length) + (descriptors ?? "")
    })
    return malformed ? "REDACTED" : shown
  }
  return strictLocatorReference(value, queryFragment)
}

/** A quoted attribute can contain spaces and escaped quotes. An unquoted opaque URL can contain the remaining input. */
const redactLocator = (value: string, decodeStrings: boolean, selector = false): string => {
  if (!/[:=@]/.test(value)) return value
  const starts = new RegExp(decodeStrings ? locatorString.source + "|" + locatorTokens : locatorTokens, "g")
  let result = ""
  let from = 0
  for (let match = starts.exec(value); match !== null; match = starts.exec(value)) {
    const start = match.index + (match.groups?.attribute ?? match.groups?.xpathAttribute ?? "").length
    result += value.slice(from, start)
    if (match[0].startsWith("\"")) {
      const decoded: string = JSON.parse(match[0])
      const shown = redactLocator(decoded, false, value.slice(0, start).endsWith("locator("))
      result += shown === decoded ? match[0] : JSON.stringify(shown)
      from = starts.lastIndex
      continue
    }
    const rest = value.slice(start)
    const quote = match.groups?.quote ?? match.groups?.xpathQuote ?? value[start - 1]
    const attributeName = (match.groups?.name ?? match.groups?.xpathName)
      ?.toLowerCase().replace(/^\*?\|/, "").replace("\\:", ":").replace("|", ":")
    const authority = match.groups?.authority !== undefined
    const afterColon = value[starts.lastIndex]
    const opaque = opaqueLocatorSchemes.has(match.groups?.scheme?.toLowerCase() ?? "") &&
      afterColon !== undefined && afterColon !== quote && !/\s/.test(afterColon)
    if (
      attributeName === undefined && !authority &&
      (!opaque || selector && quote !== "'" && quote !== "\"" && quote !== "(")
    ) {
      result += match[0]
      from = starts.lastIndex
      continue
    }
    const quoted = quote === "'" ?
      /^(?:\\[\s\S]|[^'\\])*'/.exec(rest)
      : quote === "\"" ?
      /^(?:\\[\s\S]|[^"\\])*"/.exec(rest)
      : null
    const length = quoted !== null
      ? quoted[0].length - 1
      : !authority
      ? rest.length
      : /^[^\s"<>]+/.exec(rest)![0].replace(/[)\]'\x60.,:;]+$/, "").length
    const end = start + length
    const raw = value.slice(start, end)
    if (attributeName === undefined) {
      result += strictUrlValue(raw) ?? "REDACTED"
    } else if (locatorUrlAttributes.has(attributeName)) {
      const operator = match.groups?.operator
      const queryFragment = operator === "*=" || operator === "$=" || match.groups?.xpathMatcher === "contains"
      result += strictLocatorAttribute(attributeName, raw, queryFragment)
    } else {
      // The surrounding quotes already identify this as text inside an attribute.
      result += redactLocator(raw, false)
    }
    if (quoted !== null) result += value[end]!
    starts.lastIndex = from = end + (quoted === null ? 0 : 1)
  }
  return result + value.slice(from)
}

/** URLs inside raw selector text, before quoting it for display. */
export const locatorText = (value: string, preset: Diagnostics.Preset): string =>
  preset === "local" ? value : redactLocator(value, false, true)

/** URLs inside locator descriptions, including their JSON-quoted arguments. */
export const locatorDescription = (description: string, preset: Diagnostics.Preset): string =>
  preset === "local" ? description : redactLocator(description, true)

/** An invalid-selector diagnostic, including the engine's explanation. */
export const selectorError = (selector: string, message: string, preset: Diagnostics.Preset): string =>
  `${JSON.stringify(locatorText(selector, preset))}: ${locatorDescription(message, preset)}`

/** Descriptions rendered from the locator's steps for both diagnostic presets. */
export interface LocatorDescription {
  readonly local: string
  readonly strict: string
}

const locatorDescriptions = new WeakSet<object>()

export const makeLocatorDescription = (local: string, strict: string): LocatorDescription => {
  const description = { local, strict }
  locatorDescriptions.add(description)
  return description
}

const isLocatorDescription = (value: unknown): value is LocatorDescription =>
  typeof value === "object" && value !== null && locatorDescriptions.has(value)

/** An operation's attribute as the preset shows it: one that holds a URL, an endpoint, a locator description, or a route pattern by its rule, any other as is. */
export const attribute = (name: string, value: unknown, preset: Diagnostics.Preset): unknown => {
  if (isLocatorDescription(value)) return value[preset]
  if (name === "browser.route.pattern") {
    if (isRoutePattern(value)) return routePattern(value, preset)
    if (typeof value === "string") return routePattern({ _tag: "String", value }, preset)
    return value
  }
  if (typeof value !== "string") return value
  switch (name) {
    case "url.full":
      return url(value, preset)
    case "browser.endpoint":
      return endpoint(value, preset)
    case "browser.locator":
    case "browser.locator.target":
      return locatorDescription(value, preset)
    default:
      return value
  }
}

/**
 * A text with each URL in it as `url` shows it. A URL runs to the next space, double quote, or angle bracket, which
 * one that was parsed has only escaped: an apostrophe or a bracket can be part of its query, so only the punctuation
 * at its end is taken as the text's.
 */
export const text = (text: string, preset: Diagnostics.Preset): string =>
  preset === "local"
    ? text
    : text.replace(/\b(?:https?|wss?):\/\/[^\s"<>]+/gi, (found) => {
      const end = /[)\]'`.,:;]*$/.exec(found)!.index
      return url(found.slice(0, end), preset) + found.slice(end)
    })

/**
 * An error as the preset shows it, whole: itself under `"local"`; under `"strict"`, a copy with `text` applied to its
 * message, its stack, and all it holds, such as its causes, an `AggregateError`'s errors, and its fields. The copy
 * keeps the name and fields such as `code`, not the class. For an error another library made, whose causes a span or
 * a log shows too.
 *
 * It always returns, unless a read of the error never does, and shows nothing a read threw: what can't be read is
 * `[Unreadable]`, beside the rest.
 */
export const error = (error: unknown, preset: Diagnostics.Preset): unknown => {
  if (preset === "local") return error
  try {
    return redacted(error, new Map())
  } catch {
    return new Error(unreadable)
  }
}

const unreadable = "[Unreadable]"

/**
 * What `read` gives, or `[Unreadable]` when it throws. A getter, a proxy's trap, or a `toString` of an unknown value
 * can, and what it throws can name the URL too, so it's dropped.
 */
const guarded = <A>(read: () => A): A | typeof unreadable => {
  try {
    return read()
  } catch {
    return unreadable
  }
}

const define = (target: object, key: string, value: unknown, enumerable: boolean) =>
  Object.defineProperty(target, key, { value, configurable: true, enumerable, writable: true })

/**
 * A value's redacted copy. `seen` holds the copies made so far, so a cycle ends at its own copy. It throws only where
 * nothing of the value itself can be read, so each call for a value inside another is guarded.
 */
const redacted = (value: unknown, seen: Map<object, unknown>): unknown => {
  if (typeof value === "string") return text(value, "strict")
  if (typeof value === "function") return "[Function]"
  if (typeof value === "symbol") return text(String(value), "strict")
  if (typeof value !== "object" || value === null) return value
  if (seen.has(value)) return seen.get(value)
  if (value instanceof URL) return endpoint(value.href, "strict")
  if (Array.isArray(value)) {
    const copy: Array<unknown> = []
    const length = value.length
    seen.set(value, copy)
    for (let i = 0; i < length; i++) copy.push(guarded(() => redacted(value[i], seen)))
    return copy
  }
  if (value instanceof Error) return redactedError(value, seen)
  const prototype = Object.getPrototypeOf(value)
  // Another class's instance, such as a buffer of what was sent or a socket, can hold anything
  if (prototype !== null && prototype !== Object.prototype) {
    return `[${text(String(value.constructor?.name ?? "Object"), "strict")}]`
  }
  const keys = Object.keys(value)
  const copy = {}
  seen.set(value, copy)
  for (const key of keys) {
    define(copy, text(key, "strict"), guarded(() => redacted((value as Record<string, unknown>)[key], seen)), true)
  }
  return copy
}

const redactedError = (value: Error, seen: Map<object, unknown>): Error => {
  const shown = (read: () => unknown) => guarded(() => text(String(read()), "strict"))
  const copy = new Error(shown(() => value.message))
  seen.set(value, copy)
  define(copy, "name", shown(() => value.name), false)
  define(copy, "stack", shown(() => value.stack ?? `${value.name}: ${value.message}`), false)
  for (const key of ["cause", "errors"] as const) {
    const held = guarded(() => redacted((value as { readonly cause?: unknown; readonly errors?: unknown })[key], seen))
    if (held !== undefined) define(copy, key, held, false)
  }
  // Node's error for a URL that doesn't parse holds it, which `text` may not find as one
  const unparsed = guarded(() => (value as { readonly code?: unknown }).code) === "ERR_INVALID_URL"
  const keys = guarded(() => Object.keys(value))
  for (const key of keys === unreadable ? [] : keys) {
    if (["message", "name", "stack", "cause", "errors"].includes(key)) continue
    const field = guarded(() => {
      const held = (value as unknown as Record<string, unknown>)[key]
      return unparsed && (key === "input" || key === "base") ? endpoint(String(held), "strict") : redacted(held, seen)
    })
    define(copy, text(key, "strict"), field, true)
  }
  return copy
}

/**
 * The `Redactable` form of a value that carries a URL: its fields, named by `_id` as handles' descriptions are,
 * with the URL as the preset in `context` shows it.
 */
export const withUrl = <A extends { readonly url: string }>(
  id: string,
  value: A,
  context: Context.Context<never>
): Record<string, unknown> => ({
  _id: id,
  ...value,
  url: url(value.url, Context.get(context, Diagnostics.CurrentPreset))
})

/** A value with a URL and header fields, as `withUrl` gives it, its header fields redacted too. */
export const withHeaderFields = <
  A extends {
    readonly url: string
    readonly headerFields: ReadonlyArray<{ readonly name: string; readonly value: string }>
  }
>(
  id: string,
  value: A,
  context: Context.Context<never>
): Record<string, unknown> => ({
  ...withUrl(id, value, context),
  headerFields: headerFields(value.headerFields, context)
})

/** Fields with the values of the names `Headers` redacts in `context` redacted, as `Headers` redacts its own. */
export const headerFields = (
  fields: ReadonlyArray<{ readonly name: string; readonly value: string }>,
  context: Context.Context<never>
): Array<unknown> => {
  const names = Context.get(context, Headers.CurrentRedactedNames)
  return fields.map(({ name, value }) => ({
    name,
    value: Headers.redact(Headers.fromInput({ [name]: value }), names)[name.toLowerCase()]
  }))
}
