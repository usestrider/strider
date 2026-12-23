/**
 * URLs, URL patterns, origins, and sites, as branded strings.
 *
 * A `Url` is an absolute URL after WHATWG parsing. Unlike `URL`, it's immutable and equal by value, so it works as
 * a key and with `Equal`. Outputs are always branded; inputs such as `goto(url)` also take a plain string, parsed
 * when it's used, which fails at once when it's bad. `Url.Url.make(string)` checks a string the same way and throws
 * when it isn't a URL; `Schema.decodeUnknownResult(Url.Url)` returns a `Result` instead.
 *
 * **Gotchas**
 *
 * `effect/http` also exports a `Url` module, for working with `URL` objects, which is how a `Url` is changed. A
 * file that needs both aliases one of them.
 *
 * @stability unstable
 * @since 0.1.0
 */
import * as Schema from "effect/Schema"

/** Whether a string is what a `URL`'s `origin` serializes: a tuple origin, lower case, with no path. */
function isOrigin(input: string): boolean {
  return URL.parse(input)?.origin === input
}

/**
 * Schema for an absolute URL after WHATWG parsing.
 *
 * **Details**
 *
 * It decodes a string that `URL.canParse` accepts, and keeps it as written: `"HTTPS://Example.com"` stays that
 * string, which `new URL(...).href` would write as `https://example.com/`. Anything else, such as `"/path"` or
 * `"nope"`, fails.
 *
 * **Example** (Checking a string)
 *
 * ```ts import.meta.vitest
 * import { Url } from "@usestrider/browser"
 * import { Result, Schema } from "effect"
 *
 * const ok = Url.Url.make("https://example.com/a") // a Url.Url
 * const bad = Schema.decodeUnknownResult(Url.Url)("/a") // a failed Result
 * console.log(ok, Result.isFailure(bad))
 * ```
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Url = Schema.String.pipe(
  Schema.check(Schema.makeFilter((input: string) => URL.canParse(input), { expected: "an absolute URL" })),
  Schema.brand("~@usestrider/browser/Url/Url")
)

/**
 * An absolute URL after WHATWG parsing; immutable and equal by value.
 *
 * **Details**
 *
 * To work on one, use `effect/http`'s `Url` module: `Url.fromString(url)` gives a `URL`, its setters change it,
 * and `href` is a string again.
 *
 * **Example** (Reading the path of a page's URL)
 *
 * ```ts import.meta.vitest
 * import { Page } from "@usestrider/browser"
 * import { Effect, Result } from "effect"
 * import { Url as HttpUrl } from "effect/http"
 *
 * const pathOf = Effect.fn("pathOf")(function*(page: Page.ObservedPage) {
 *   const url = yield* page.url
 *   return HttpUrl.fromString(url).pipe(Result.map((parsed) => parsed.pathname))
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Url = typeof Url.Type

/**
 * Schema for a URL pattern: a glob such as `https://*.example.com/api/**`, a `URLPattern` string, or an exact URL,
 * compared as the browser writes a URL.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Pattern = Schema.String.pipe(Schema.brand("~@usestrider/browser/Url/Pattern"))

/**
 * A URL pattern, matched against URLs and never navigated to.
 *
 * **Details**
 *
 * The string's form decides how it matches:
 *
 * - With `*`, it's a glob over the whole URL: `**` matches anything, and `*` anything but `/`.
 * - Starting with a scheme and containing `:name` groups, it's a `URLPattern`.
 * - Anything else matches that exact URL, compared as the browser writes a URL: `"ws://localhost:8080"` matches
 *   `ws://localhost:8080/`, and `"HTTP://Example.com:80"` matches `http://example.com/`. A string that isn't an
 *   absolute URL is compared as it is.
 *
 * Given to a page or a context whose `baseURL` is set, a pattern that doesn't start with `*` or a scheme is joined to
 * the part of the base it replaces: `"//host/…"` takes the base's scheme, `"/…"` its scheme and host, `"?…"` the
 * base without its query, `"#…"` the base without its fragment, `""` the base without its fragment, keeping its path
 * and query, and any other the base's path up to its last `/`.
 * The `.` and `..` segments of its path are then removed, counting `%2e` as `.` as a link does. The pattern's own
 * text is kept as written, so its `*`, `**`, and `:name` parts mean what they did: with a base of
 * `http://localhost:3000/`, `"/api/**"` is the glob `"http://localhost:3000/api/**"`, and `"/products/:id"` a
 * `URLPattern`. The pattern's own text alone decides which of the three forms it is, and the part taken from the base
 * matches only as itself: with a base of `"https://example.com/wiki/Special:Random"`, `""` matches that one URL and
 * `"?q=*"` is a glob over its query, since the base's `:Random` is no group, and a `*` in a base's path is no
 * wildcard. An exact pattern matches the URL `goto` navigates to with the same text, `"a\\b"` matching `.../a/b`,
 * except that the base's username and password are left out of it, as they are of every pattern, since a request's
 * URL never carries them, while `goto` keeps them. One `goto` couldn't resolve is used as given. Errors show the
 * joined pattern. A host after `//` is written as a URL
 * writes it, in lower case and decoded, only when that adds no pattern syntax: none of `*`, `+`, `{`, `}`, `(`, `)`,
 * or `\`, and no `:` before a letter or `_` that the host as given didn't have. Otherwise it is kept as given, so a
 * literal host means what it would in an absolute pattern: `"//%2A.example/a"` matches no other host. Userinfo before
 * the host, up to its last `@`, is kept as given: `"//user@EXAMPLE.com/a"` is `"http://user@example.com/a"`.
 *
 * An invalid pattern fails with `InvalidInput` at once, formatted under `Diagnostics.CurrentPreset`.
 *
 * **Example** (Matching with a glob and a `URLPattern`)
 *
 * ```ts import.meta.vitest
 * import { NetworkRequest, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const productLoads = Effect.fn("productLoads")(function*(page: Page.Page) {
 *   const api = yield* NetworkRequest.next(page, { url: "https://*.example.com/api/**" })
 *   const product = yield* NetworkRequest.next(page, {
 *     url: "https://shop.example.com/products/:id"
 *   })
 *   yield* page.goto("https://shop.example.com/products/42")
 *   return { api: yield* api, product: yield* product }
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Pattern = typeof Pattern.Type

/**
 * What a route or a HAR recording's `url` filter accepts: a URL pattern, as a `Url.Pattern` or a plain string, a
 * `RegExp`, or a `URLPattern` object.
 *
 * **Details**
 *
 * A string is read as `Url.Pattern` says, and joined to a `baseURL` as it says. A `RegExp` is tested against the
 * whole URL, such as `https://shop.example.com/api/items?page=2`; its `g` and `y` flags are dropped, so each URL is
 * tested from its start. A `URLPattern` object matches as its own `test` does, so one made with
 * `{ ignoreCase: true }` ignores case. Neither is joined to a `baseURL`. Both are recognized by their type rather
 * than `instanceof`, so one made in another realm, such as a `node:vm` context, works too.
 *
 * Every filter is matched against the request's URL without its fragment, which is never sent: a navigation to
 * `https://example.com/docs#intro` is matched as `https://example.com/docs`.
 *
 * **Gotchas**
 *
 * - The browser can't match a `RegExp` or a `URLPattern` object itself, so a route given one pauses every request
 *   while it is registered, and Strider decides in Node whether it matches. Each request, matched or not, waits for
 *   that round trip. A string pattern can pause fewer: a glob, an exact URL, or the fixed start of a `URLPattern`
 *   string, up to its first `:name` or other variable part (and the `/` before an optional group, such as
 *   `/:id?`, which it leaves out, unless that `/` starts the path), or up to a `*` in the part of a `baseURL` it was
 *   joined to, so it can still pause some requests it doesn't match. A pattern whose scheme isn't one of the web's
 *   own, such as `resource:`, and that has no fixed, non-empty host pauses under the scheme alone:
 *   `resource:/assets/:id` pauses every `resource:` request, and the route then picks those under `/assets/`.
 *
 * **Example** (Routing with a `RegExp` and a case-insensitive `URLPattern`)
 *
 * ```ts import.meta.vitest
 * import { Page, Route } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const blockTracking = Effect.fn("blockTracking")(function*(page: Page.Page) {
 *   yield* page.route(/\.(png|jpe?g)$/, () => Route.abort())
 *   yield* page.route(
 *     new URLPattern({ pathname: "/Analytics/*" }, { ignoreCase: true }),
 *     () => Route.abort()
 *   )
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Filter = Pattern | string | RegExp | URLPattern

/**
 * Schema for an origin: scheme, host, and port, such as `https://shop.example.com`.
 *
 * **Details**
 *
 * It decodes a serialized origin: the string a `URL`'s `origin` gives, in lower case with no path and no default
 * port. `"https://shop.example.com:8443"` is one; `"https://shop.example.com/"`, `"HTTPS://Shop.example.com"`, and
 * the opaque `"null"` are not.
 *
 * **Example** (Checking a string)
 *
 * ```ts import.meta.vitest
 * import { Url } from "@usestrider/browser"
 * import { Result, Schema } from "effect"
 *
 * const ok = Url.Origin.make("https://shop.example.com:8443") // a Url.Origin
 * const bad = Schema.decodeUnknownResult(Url.Origin)("https://shop.example.com/a") // a failed Result
 * console.log(ok, Result.isFailure(bad))
 * ```
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Origin = Schema.String.pipe(
  Schema.check(Schema.makeFilter(isOrigin, { expected: "a serialized origin, such as https://example.com" })),
  Schema.brand("~@usestrider/browser/Url/Origin")
)

/**
 * An origin: scheme, host, and port.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Origin = typeof Origin.Type

/**
 * Schema for a site: a scheme and registrable domain, such as `https://example.com`.
 *
 * **Details**
 *
 * It decodes a serialized origin without a port, such as `"https://example.com"`. Whether the host is a registrable
 * domain, rather than a subdomain of one, depends on the public suffix list, which the schema doesn't carry, so
 * `"https://www.example.com"` passes too.
 *
 * **Example** (Checking a string)
 *
 * ```ts import.meta.vitest
 * import { Url } from "@usestrider/browser"
 * import { Result, Schema } from "effect"
 *
 * const ok = Url.Site.make("https://example.com") // a Url.Site
 * const bad = Schema.decodeUnknownResult(Url.Site)("https://example.com:8443") // a failed Result
 * console.log(ok, Result.isFailure(bad))
 * ```
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Site = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter((input: string) => isOrigin(input) && URL.parse(input)!.port === "", {
      expected: "a site, such as https://example.com"
    })
  ),
  Schema.brand("~@usestrider/browser/Url/Site")
)

/**
 * A site: a scheme and registrable domain, as used in storage partition keys.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Site = typeof Site.Type
