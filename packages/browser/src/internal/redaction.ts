/**
 * How values with preset-dependent detail show: the URL rule the span helper applies to attributes, the same rule for
 * the URLs inside a text, such as an error's message, and the
 * `Redactable` form of the values that carry a URL, which Effect's logger, formatter and inspection render under
 * the preset in the current fiber's context.
 */
import * as Context from "effect/Context"
import * as Headers from "effect/http/Headers"
import * as Diagnostics from "../Diagnostics.ts"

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
  for (const key of new Set(parsed.searchParams.keys())) parsed.searchParams.set(key, "REDACTED")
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

const patternComponents = [
  "protocol",
  "username",
  "password",
  "hostname",
  "port",
  "pathname",
  "search",
  "hash"
] as const
type PatternComponent = (typeof patternComponents)[number]

/** Strictly parses `UrlPattern.describe`'s `URLPattern { key: "json", ... }` format, or `undefined` if malformed. */
const parseUrlPatternDescription = (described: string): Map<PatternComponent, string> | undefined => {
  if (described === "URLPattern {}") return new Map()
  if (!described.startsWith("URLPattern { ") || !described.endsWith(" }")) return undefined
  const body = described.slice("URLPattern { ".length, -2)
  if (body.length === 0) return undefined
  const entries = new Map<PatternComponent, string>()
  let i = 0
  while (i < body.length) {
    const keyMatch = /^(protocol|username|password|hostname|port|pathname|search|hash): /.exec(body.slice(i))
    if (keyMatch === null) return undefined
    const key = keyMatch[1] as PatternComponent
    if (entries.has(key)) return undefined
    i += keyMatch[0].length
    if (body[i] !== "\"") return undefined
    const start = i
    i++
    let closed = false
    while (i < body.length) {
      const ch = body[i]
      if (ch === "\\") {
        i += 2
        continue
      }
      if (ch === "\"") {
        i++
        closed = true
        break
      }
      i++
    }
    if (!closed) return undefined
    let value: unknown
    try {
      value = JSON.parse(body.slice(start, i))
    } catch {
      return undefined
    }
    if (typeof value !== "string") return undefined
    entries.set(key, value)
    if (i < body.length) {
      if (!body.startsWith(", ", i)) return undefined
      i += 2
      if (i >= body.length) return undefined
    }
  }
  return entries
}

/**
 * A described route pattern (`UrlPattern.describe`) as the preset shows it in `RouteError.pattern`, spans, and
 * exported traces. Under `"strict"`, `URLPattern { ... }` descriptions drop `username`, `password`, and `hash`,
 * redact `search`, collapse `protocol: "data"` payloads, and withhold `javascript` and unsafe `about` patterns;
 * other strings keep only `strictUrlValue` or collapse to `"REDACTED"`.
 */
export const routePattern = (described: string, preset: Diagnostics.Preset): string => {
  if (preset === "local") return described
  if (described.startsWith("URLPattern {")) {
    const entries = parseUrlPatternDescription(described)
    if (entries === undefined) return "REDACTED"
    const protocol = entries.get("protocol")?.toLowerCase()
    if (protocol === "data") return `URLPattern { protocol: "data", pathname: "REDACTED" }`
    if (protocol === "javascript") return "REDACTED"
    if (protocol === "about") {
      const host = entries.get("hostname")
      const port = entries.get("port")
      const pathname = entries.get("pathname")
      if (
        (host !== undefined && host !== "") ||
        (port !== undefined && port !== "") ||
        (pathname !== "blank" && pathname !== "srcdoc")
      ) {
        return "REDACTED"
      }
    }
    const kept: Array<string> = []
    for (const [key, value] of entries) {
      if (key === "username" || key === "password" || key === "hash") continue
      kept.push(`${key}: ${JSON.stringify(key === "search" ? "REDACTED" : value)}`)
    }
    return kept.length === 0 ? "URLPattern {}" : `URLPattern { ${kept.join(", ")} }`
  }
  return strictUrlValue(described) ?? "REDACTED"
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

/** An operation's attribute as the preset shows it: one that holds a URL, an endpoint, or a route pattern by its rule, any other as is. */
export const attribute = (name: string, value: unknown, preset: Diagnostics.Preset): unknown => {
  if (typeof value !== "string") return value
  switch (name) {
    case "url.full":
      return url(value, preset)
    case "browser.endpoint":
      return endpoint(value, preset)
    case "browser.route.pattern":
      return routePattern(value, preset)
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
