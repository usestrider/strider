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
 * A browser's endpoint as the preset shows it: as `url` does, but `REDACTED` under `"strict"` when no `//` follows its
 * scheme. `url` keeps the path of such a URL, which a page's may be, such as `about:blank`.
 */
export const endpoint = (endpoint: string, preset: Diagnostics.Preset): string => {
  if (preset === "local") return endpoint
  const parsed = URL.parse(endpoint)
  return parsed !== null && hasAuthority(parsed) ? url(endpoint, preset) : "REDACTED"
}

/** An operation's attribute as the preset shows it: one that holds a URL or an endpoint by its rule, any other as is. */
export const attribute = (name: string, value: unknown, preset: Diagnostics.Preset): unknown => {
  if (typeof value !== "string") return value
  switch (name) {
    case "url.full":
      return url(value, preset)
    case "browser.endpoint":
      return endpoint(value, preset)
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
