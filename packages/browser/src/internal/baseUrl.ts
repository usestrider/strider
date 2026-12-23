/**
 * A context's `baseURL` (`UserContext.Options.baseURL`), and how what its pages are given relative resolves against
 * it. One function for each kind of input, so every operation resolves alike:
 *
 * - A URL to navigate to that parses as absolute is used as given; any other resolves as a link in a document at
 *   the base does: `/a` replaces the base's path, and `a` its last segment.
 * - A URL pattern that starts with `*` or with a scheme is used as given. Any other is joined to the part of the
 *   base it replaces, by how it starts: `//host…` takes the base's scheme, `/…` its scheme and host, `?…` the base
 *   without its query, `#…` the base without its fragment, the empty pattern the base without its fragment, keeping
 *   its path and query, and anything else the base's path up to its last `/`. Then the `.` and `..` segments of the
 *   path, before any `?` or `#`, are removed, `%2e` counting as `.` in either case, as a URL's path does. The
 *   pattern's own text is kept as written, backslashes included, so its `*`, `**` and `URLPattern` syntax mean what
 *   they did. The part of the base that is left matches only as literal text: a `*` or `:name` in the base's path
 *   or query is no syntax, and the pattern's own text alone decides whether it is a glob, a `URLPattern` or an exact
 *   URL. An exact pattern is resolved as `goto` resolves its URL instead (`url`), against the base without its
 *   username and password, which no pattern takes from the base, and used as given when that doesn't parse. Errors
 *   and spans show the joined text. A host after `//` is written as a URL writes it, in lower case and decoded,
 *   only when that adds no pattern syntax (userinfo before it, up to its last `@`, is kept as written): none of
 *   `*+{}()\`, and no `:` before a letter or `_` that the written host didn't have. Otherwise it is kept as written,
 *   so a literal host means what it would in an absolute pattern: `//%2A.example/a` matches no other host, and
 *   `//a%2Bb.example/:id` compiles. A written `\` keeps the host as written too: under a special scheme such as
 *   `https:` the URL parser reads it as the start of the path, and under any other it refuses the host. A `?`, or a
 *   `:` other than a port's or an IPv6 address's, needs no check: a written `?` ends the host before it is parsed,
 *   and the URL parser refuses a host that decodes to either. An IPv6 address's colons are the exception the `:`
 *   check covers, since `[::abcd]` parses.
 * - A WebSocket route's pattern resolves the same way against the base with its `http:` made `ws:` and its `https:`
 *   made `wss:`.
 *
 * Without a base, a URL that isn't absolute doesn't parse, and a pattern is used as given.
 */
import type * as Model from "./model.ts"
import * as UrlPattern from "./urlPattern.ts"

const scheme = /^[a-z][a-z0-9+.-]*:/i

/**
 * The `URLPattern` characters a host must not hold, written or normalised, to be written as a URL writes it: decoding
 * turns `%2A` or a full-width asterisk into `*`, and `%2B`, a full-width or small plus, or a superscript or
 * subscript plus into `+`, the one-or-more modifier. A written `\` keeps the host as written: under a special
 * scheme such as `https:` the URL parser reads it as the start of the path, and under any other it refuses the host;
 * it never decodes a host to one. `?` and `:` need no entry: a written `?` ends the host before it is parsed, the
 * parser refuses a host that decodes to either, and `named` covers the colons of an IPv6 address.
 */
const syntax = /[*+{}()\\]/

/** A `URLPattern` named group's start, which normalising a host must not add. */
const named = /:[A-Za-z_]/g

/** The base URL of a context, or of the context a page is in. */
export const of = (entry: Model.ContextEntry | Model.PageEntry): string | undefined =>
  ("contextEntry" in entry ? entry.contextEntry : entry).state.getUnsafe().settings.baseURL

/** A URL to navigate to, resolved against the base; `undefined` when it doesn't parse. */
export const url = (input: string, base: string | undefined): URL | undefined =>
  typeof input !== "string"
    ? undefined
    : URL.parse(input) ?? (base === undefined ? null : URL.parse(input, base)) ?? undefined

/**
 * A URL pattern resolved against the base: its `text`, the joined pattern that errors and spans show, and its
 * `matcher`, in which the base's part matches only as literal text and the pattern's own part decides its form. As
 * given when it starts with `*` or a scheme, or there is no base.
 */
export interface Resolved {
  readonly text: string
  readonly matcher: UrlPattern.Matcher
}

/** A URL pattern resolved against the base, with the base's part kept apart from the pattern's own. */
export const resolve = (input: string, base: string | undefined): Resolved => {
  const [literal, own] = split(input, base)
  const matcher = UrlPattern.matcherOf(literal, own)
  const text = `${literal}${own}`
  if (matcher.form !== "exact" || literal === "") return { text, matcher }
  // An exact pattern is the URL `goto` navigates to with its text, against the base without its username and
  // password, which the other forms leave out too and a request's URL never carries; when that doesn't parse, the
  // pattern is used as given, as without a base
  const linked = url(input, withoutCredentials(base))
  return { text, matcher: linked === undefined ? UrlPattern.matcherOf("", input) : { form: "exact", url: linked.href } }
}

/** A base URL without its username and password. */
const withoutCredentials = (base: string | undefined): string | undefined => {
  const parsed = base === undefined ? null : URL.parse(base)
  if (parsed === null) return base
  parsed.username = ""
  parsed.password = ""
  return parsed.href
}

/** A URL pattern resolved against the base, as the text `resolve` gives. */
export const pattern = (input: string, base: string | undefined): string => resolve(input, base).text

/** A relative pattern's resolution as the base's part, which is literal text, and the pattern's own. */
const split = (input: string, base: string | undefined): readonly [literal: string, own: string] => {
  const parsed = base === undefined ? null : URL.parse(base)
  if (parsed === null || input.startsWith("*") || scheme.test(input)) return ["", input]
  const authority = `${parsed.protocol}//${parsed.host}`
  if (input.startsWith("//")) {
    const end = input.slice(2).search(/[/?#]/)
    const written = end === -1 ? input.slice(2) : input.slice(2, end + 2)
    const rest = end === -1 ? "" : input.slice(end + 2)
    // Only the host and port are normalised; userinfo, up to the last `@`, is kept as written
    const at = written.lastIndexOf("@") + 1
    const host = normalised(written.slice(at), parsed.protocol)
    return [parsed.protocol, `//${written.slice(0, at)}${host}${withoutDotSegments("", rest)[1]}`]
  }
  if (input.startsWith("/")) return [authority, withoutDotSegments("", input)[1]]
  if (input.startsWith("?")) return [`${authority}${parsed.pathname}`, input]
  // An empty pattern is the base itself, as an empty reference is in a URL
  // `search` is empty for an empty query too, so the `?` that ends `href` without a fragment says it is there
  const query = parsed.search !== "" || !parsed.href.replace(/#.*$/s, "").endsWith("?") ? parsed.search : "?"
  if (input === "" || input.startsWith("#")) return [`${authority}${parsed.pathname}${query}`, input]
  const directory = parsed.pathname.slice(0, parsed.pathname.lastIndexOf("/") + 1)
  const [path, own] = withoutDotSegments(directory, input)
  return [`${authority}${path}`, own]
}

/**
 * A host and port as a URL writes it, when that adds no pattern syntax; otherwise as written, so a literal host means
 * what it would in an absolute pattern. Decoding can add syntax: `%2A` and a full-width asterisk both become `*`, and
 * `%2B` and a full-width plus become `+`.
 */
const normalised = (host: string, protocol: string): string => {
  if (syntax.test(host)) return host
  const written = URL.parse(`${protocol}//${host}/`)?.host
  if (written === undefined || syntax.test(written)) return host
  return (written.match(named)?.length ?? 0) > (host.match(named)?.length ?? 0) ? host : written
}

/** A `.` segment, as the URL parser reads one: `%2e` too, in either case. */
const isDot = (segment: string): boolean => segment === "." || segment.toLowerCase() === "%2e"

/** A `..` segment, as the URL parser reads one: `.%2e`, `%2e.` and `%2e%2e` too, in either case. */
const isDoubleDot = (segment: string): boolean =>
  segment.length >= 2 && segment.toLowerCase().replaceAll("%2e", ".") === ".."

/**
 * A base's directory (empty, or ending in `/`) joined to a pattern's path, with the `.` and `..` segments removed
 * (RFC 3986, 5.2.4) up to the pattern's first `?` or `#`, which stay as written. Returned as what is left of the
 * directory and what follows it, so the directory's part can match literally.
 */
const withoutDotSegments = (directory: string, pathAndRest: string): readonly [directory: string, own: string] => {
  const end = pathAndRest.search(/[?#]/)
  const path = end === -1 ? pathAndRest : pathAndRest.slice(0, end)
  const rest = end === -1 ? "" : pathAndRest.slice(end)
  // The directory's segments, without the empty one after its last `/`, where the pattern's first joins it
  const fromBase = directory === "" ? [] : directory.slice(0, -1).split("/")
  const segments = [
    ...fromBase.map((text) => ({ text, own: false })),
    ...path.split("/").map((text) => ({ text, own: true }))
  ]
  const output: Array<{ readonly text: string; readonly own: boolean }> = []
  segments.forEach((segment, index) => {
    const last = index === segments.length - 1
    if (segment.own && isDot(segment.text)) {
      if (last) output.push({ text: "", own: true })
    } else if (segment.own && isDoubleDot(segment.text)) {
      if (output.length > 1) output.pop()
      if (last) output.push({ text: "", own: true })
    } else {
      output.push(segment)
    }
  })
  const kept = output.filter((segment) => !segment.own).map((segment) => segment.text)
  const own = output.filter((segment) => segment.own).map((segment) => segment.text)
  return kept.length === 0
    ? ["", `${own.join("/")}${rest}`]
    : [own.length === 0 ? kept.join("/") : `${kept.join("/")}/`, `${own.join("/")}${rest}`]
}

/** A WebSocket route's pattern, resolved against the base with its HTTP scheme made the WebSocket one. */
export const webSocketPattern = (input: string, base: string | undefined): Resolved => {
  const parsed = base === undefined ? null : URL.parse(base)
  if (parsed !== null && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
    parsed.protocol = parsed.protocol === "http:" ? "ws:" : "wss:"
  }
  return resolve(input, parsed?.href)
}
