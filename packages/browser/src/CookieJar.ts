/**
 * A context's cookies: reading, setting, and removing them.
 *
 * The jar is `context.cookies`. A `Cookie` is what a browser stores: Effect's cookie attributes, plus a partition
 * key and a priority. Cookie values are secrets, so they arrive `Redacted`; `toCookie` converts a cookie to
 * `effect/http`'s `Cookie`, unredacting its value, where its name is one `effect/http` can represent.
 *
 * @stability unstable
 * @since 0.1.0
 */
import * as DateTime from "effect/DateTime"
import type * as Effect from "effect/Effect"
import * as Cookies from "effect/http/Cookies"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Redacted from "effect/Redacted"
import type * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import type * as Deadline from "./Deadline.ts"
import * as Diagnostics from "./Diagnostics.ts"
import * as ReasonCause from "./internal/reasonCause.ts"
import * as Reason from "./Reason.ts"
import type * as Target from "./Target.ts"
import * as Url from "./Url.ts"

/**
 * Schema for a cookie name.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Name = Schema.String.pipe(Schema.brand("~@usestrider/browser/CookieJar/Name"))

/**
 * A cookie name.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Name = typeof Name.Type

/**
 * Schema for a cookie domain, such as `.example.com`.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Domain = Schema.String.pipe(Schema.brand("~@usestrider/browser/CookieJar/Domain"))

/**
 * A cookie domain, such as `.example.com`.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type Domain = typeof Domain.Type

/**
 * Schema for which storage partition a cookie belongs to.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const PartitionKey = Schema.Union([
  Schema.TaggedStruct("Unpartitioned", {}),
  Schema.TaggedStruct("Partitioned", {
    topLevelSite: Url.Site,
    /**
     * Whether a cross-site frame set the cookie; `None` reads as `false` when setting or removing one.
     *
     * @default false
     */
    crossSiteAncestor: Schema.Option(Schema.Boolean)
  })
])

/**
 * Which storage partition a cookie belongs to.
 *
 * **Details**
 *
 * A `Partitioned` key's `crossSiteAncestor` says whether a cross-site frame set the cookie. Setting or removing a
 * cookie with it `None` reads it as `false`, so one key sets and removes the same partition.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type PartitionKey = typeof PartitionKey.Type

/**
 * A cookie as a browser stores it.
 *
 * **Details**
 *
 * `expires` is `None` for a session cookie. The value is `Redacted`; `Redacted.value` reads it.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export class Cookie extends Schema.Class<Cookie>("@usestrider/browser/CookieJar/Cookie")({
  name: Name,
  value: Schema.Redacted(Schema.String),
  domain: Domain,
  path: Schema.String,
  expires: Schema.Option(Schema.DateTimeUtc),
  httpOnly: Schema.Boolean,
  secure: Schema.Boolean,
  sameSite: Schema.Option(Schema.Literals(["strict", "lax", "none"])),
  partitionKey: PartitionKey,
  priority: Schema.Option(Schema.Literals(["low", "medium", "high"]))
}) {}

/**
 * A cookie to set.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Input {
  /**
   * The cookie's name, without whitespace, `;`, `=`, or `,`. It may be empty: a browser sends a cookie with an empty
   * name as its value alone (`value`, not `=value`), and `remove({ name: "" })` removes it. A name starting with
   * `__Secure-` needs the cookie to be `Secure`, and one starting with `__Host-` needs it `Secure`, without a domain
   * starting with a dot, and with path `/`; browsers match both prefixes in any case, so `__host-` counts too, and
   * `set` fails with `InvalidInput` for a cookie that breaks its prefix's rule.
   */
  readonly name: Name | string
  readonly value: string | Redacted.Redacted<string>
  /**
   * Where the cookie applies: `{ url }`, or `{ domain, path }`. A `{ url }` scope accepts only `http:` and `https:`
   * URLs (taking the URL's host and RFC 6265's default path), and fails with `InvalidInput` for any other scheme or
   * an unparseable URL. A domain with no leading dot is host-only: `{ domain: "example.com", path: "/" }` suits a
   * `__Host-` cookie, `{ domain: ".example.com", path: "/" }` doesn't. A `{ url }` scope's default path is the
   * URL's directory, so a `__Host-` cookie scoped by `https://example.com/app/page` has path `/app` and is refused.
   */
  readonly scope:
    | {
      /**
       * An `http:` or `https:` URL. Any other scheme (such as `about:blank`, `data:`, `file:`, `ftp:`, or `ws:`) or an
       * unparseable URL fails with `InvalidInput`.
       */
      readonly url: Url.Url | string
      readonly domain?: never
      readonly path?: never
    }
    | { readonly domain: Domain | string; readonly path: string; readonly url?: never }
  /**
   * When it expires.
   *
   * @default a session cookie
   */
  readonly expires?: DateTime.DateTime.Input | undefined
  /**
   * Hide the cookie from page scripts.
   *
   * @default false
   */
  readonly httpOnly?: boolean | undefined
  /**
   * Send the cookie over HTTPS only. A cookie with `sameSite: "none"`, a partitioned cookie, and a cookie whose name
   * starts with `__Secure-` or `__Host-` must be `Secure`.
   *
   * @default true for a cookie scoped by an `https:` URL, false otherwise
   */
  readonly secure?: boolean | undefined
  /**
   * Which cross-site requests send the cookie. Left out, the cookie has no SameSite, as one a page sets without
   * saying, and the browser's own default applies, which differs by browser. `list` reports such a cookie with no
   * `sameSite`, except on WebKit, which reports `"lax"`. `"none"` sends it on every cross-site request, and needs the
   * cookie to be `Secure`: browsers refuse a `SameSite=None` cookie that isn't, so `set` fails with `InvalidInput`
   * for one.
   *
   * @default unset, so the browser's own default applies
   */
  readonly sameSite?: "strict" | "lax" | "none" | undefined
  /**
   * The storage partition the cookie belongs to. A `Partitioned` cookie must be `Secure`: browsers refuse one that
   * isn't, so `set` fails with `InvalidInput` for one, before the backend's own support for partitions is checked.
   *
   * @default Unpartitioned
   */
  readonly partitionKey?: PartitionKey | undefined
}

/**
 * Which cookies to remove: those that match every field given.
 *
 * **Details**
 *
 * A pattern is tested against the cookie's name, domain, or path as the browser stores it, and a `g` or `y` flag
 * doesn't carry from one cookie to the next. A match that gives no field matches every cookie.
 *
 * **Gotchas**
 *
 * WebKit can't remove by partition, so there `partitionKey` fails as `Unsupported` (`cookies.partitioned`), even
 * `Unpartitioned`. Firefox's cookie list doesn't say which partition a cookie is in, and its list of one partition
 * holds the top-level site's own unpartitioned cookies too. There `Unpartitioned` fails as `Unsupported`
 * (`cookies.partitioned.reported`), and so does a `Partitioned` key when a cookie that matches may be the site's own:
 * one whose domain shares its last two labels with the site's. A `crossSiteAncestor` of `true` fails there as
 * `Unsupported` (`cookies.partitioned.crossSiteAncestor`).
 *
 * **Example** (Removing an embedded widget's cookies on one site)
 *
 * ```ts import.meta.vitest
 * import { CookieJar, Page, Url } from "@usestrider/browser"
 * import { Effect, Option } from "effect"
 *
 * const widgetOnNews: CookieJar.Match = {
 *   domain: "widget.example",
 *   partitionKey: {
 *     _tag: "Partitioned",
 *     topLevelSite: Url.Site.make("https://news.example"),
 *     crossSiteAncestor: Option.none()
 *   }
 * }
 *
 * const forgetWidget = Effect.fn("forgetWidget")(function*(page: Page.Page) {
 *   yield* page.context.cookies.remove(widgetOnNews)
 * })
 * ```
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface Match {
  /**
   * Remove only cookies with this name, or whose name the pattern matches.
   *
   * @default any name
   */
  readonly name?: Name | string | RegExp | undefined
  /**
   * Remove only cookies for this domain, or whose domain the pattern matches. A string matches the domain with or
   * without its leading dot: `example.com` matches `example.com` and `.example.com`.
   *
   * @default any domain
   */
  readonly domain?: Domain | string | RegExp | undefined
  /**
   * Remove only cookies for this path, or whose path the pattern matches.
   *
   * @default any path
   */
  readonly path?: string | RegExp | undefined
  /**
   * Remove only cookies in this partition: `Unpartitioned` matches only cookies that aren't partitioned, and a
   * `Partitioned` key whose `crossSiteAncestor` is `None` matches it as `false`, as `set` does.
   *
   * @default every partition
   */
  readonly partitionKey?: PartitionKey | undefined
}

/**
 * A context's cookies.
 *
 * **Gotchas**
 *
 * On WebKit, `list` and `listFor` give only the cookies the context's open pages were sent, and `remove` and
 * `clear` remove only those (`cookies` is partial there).
 *
 * Only Chromium says which partition a listed cookie is in (`cookies.partitioned.reported`); Firefox and WebKit list
 * every cookie as `Unpartitioned`. Firefox lists every partition's cookies, so a partitioned cookie set there is
 * listed, and a `remove` without a partition removes it.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface CookieJar {
  /**
   * Every cookie in the context.
   *
   * **Example** (Reading the session cookie)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect, Redacted } from "effect"
   *
   * const sessionId = Effect.fn("sessionId")(function*(page: Page.Page) {
   *   const cookies = yield* page.context.cookies.list
   *   const session = cookies.find((cookie) => cookie.name === "session")
   *   return session === undefined ? undefined : Redacted.value(session.value)
   * })
   * ```
   */
  readonly list: Effect.Effect<ReadonlyArray<Cookie>, CookieJarError | Target.TargetGone | Deadline.Timeout>
  /**
   * The cookies a request to `url` would send.
   *
   * **Details**
   *
   * A `Secure` cookie is sent to an `https:` or `wss:` URL, and, as browsers send it, to any URL on a local host, such
   * as plain http: `localhost`, a host under `localhost`, either written with a final dot (`localhost.`),
   * 127.0.0.0/8 and `[::1]`. A URL that doesn't parse fails with `InvalidInput`, formatted under
   * `Diagnostics.CurrentPreset`.
   *
   * **Example** (Listing what a request would send)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const sentNames = Effect.fn("sentNames")(function*(page: Page.Page) {
   *   const sent = yield* page.context.cookies.listFor("https://app.example.com/account")
   *   return sent.map((cookie) => cookie.name)
   * })
   * ```
   */
  listFor(
    url: Url.Url | string
  ): Effect.Effect<ReadonlyArray<Cookie>, CookieJarError | Target.TargetGone | Deadline.Timeout>
  /**
   * Sets a cookie. A change, not a declaration: it isn't undone when a scope closes.
   *
   * **Gotchas**
   *
   * A `{ url }` scope accepts only `http:` and `https:` URLs; any other scheme (such as `about:blank`, `data:`,
   * `file:`, `ftp:`, or `ws:`) or an unparseable URL fails with `InvalidInput` before reaching the browser. The
   * rejected URL in the error hint is redacted under `Diagnostics.CurrentPreset`: under `"strict"` (the default),
   * every `data:` URL is replaced with `data:REDACTED`, only non-authority `about:blank` and `about:srcdoc` keep their
   * names, other authority URLs (excluding `javascript:`) drop credentials, fragments, and query values, and
   * `javascript:`, other `about:`, unparseable, and other non-authority URLs are omitted.
   *
   * A cookie with an empty name is set on Chromium and sent as its value alone. Firefox and stock WebKit refuse it
   * with `Unsupported` (`cookies.nameless`). A cookie whose name and value are both empty is `InvalidInput`, since a
   * browser ignores one, and so is a cookie a browser refuses for its other attributes: a `sameSite: "none"`,
   * partitioned, or `__Secure-` cookie that isn't `secure`, and a `__Host-` cookie that isn't `secure`, has a domain
   * starting with a dot, or has a path other than `/` (prefixes in any case). The hint names the rule. Browsers differ
   * in what they'd do with these, refusing, storing, or dropping them, so `set` refuses them on every browser.
   *
   * A partitioned cookie that breaks none of these rules is `Unsupported` on WebKit (`cookies.partitioned`). Firefox sets one in its top-level site's
   * partition, but lists it as `Unpartitioned`, and refuses a `crossSiteAncestor` of `true`
   * (`cookies.partitioned.crossSiteAncestor`), since its partitions are named by the top-level site alone.
   *
   * **Example** (Turning on a beta flag)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const enableBeta = Effect.fn("enableBeta")(function*(page: Page.Page) {
   *   yield* page.context.cookies.set({
   *     name: "beta",
   *     value: "1",
   *     scope: { url: "https://app.example.com" }
   *   })
   *   yield* page.goto("https://app.example.com")
   * })
   * ```
   */
  set(cookie: Input): Effect.Effect<void, CookieJarError | Target.TargetGone | Deadline.Timeout>
  /**
   * Removes the cookies that match: by name, domain, or path, each exact or a pattern, and by partition.
   *
   * **Details**
   *
   * A match that gives no field matches every listed cookie. On stock WebKit, if any match has an empty name,
   * the operation fails with `Unsupported` (`cookies.nameless`) before deleting any cookie.
   *
   * **Example** (Forgetting a cookie consent)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const forgetConsent = Effect.fn("forgetConsent")(function*(page: Page.Page) {
   *   yield* page.context.cookies.remove({ name: "consent" })
   *   yield* page.goto("https://shop.example.com")
   * })
   * ```
   *
   * **Example** (Signing out of every subdomain)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const signOut = Effect.fn("signOut")(function*(page: Page.Page) {
   *   yield* page.context.cookies.remove({
   *     name: /^session/,
   *     domain: /(^|\.)example\.com$/
   *   })
   *   yield* page.goto("https://app.example.com")
   * })
   * ```
   */
  remove(match: Match): Effect.Effect<void, CookieJarError | Target.TargetGone | Deadline.Timeout>
  /**
   * Removes every cookie in the context.
   *
   * **Details**
   *
   * On stock WebKit, clears the cookies listed for the context's open pages, including cookies with empty names.
   *
   * **Example** (Visiting an account page signed out)
   *
   * ```ts import.meta.vitest
   * import { Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const visitSignedOut = Effect.fn("visitSignedOut")(function*(page: Page.Page) {
   *   yield* page.context.cookies.clear
   *   yield* page.goto("https://app.example.com/account")
   * })
   * ```
   */
  readonly clear: Effect.Effect<void, CookieJarError | Target.TargetGone | Deadline.Timeout>
}

/**
 * Converts a browser cookie to `effect/http`'s `Cookie`, unredacting its value, or fails with the `CookiesError`
 * `effect/http` gives for a cookie it can't represent.
 *
 * **Gotchas**
 *
 * Browsers store cookies whose names `effect/http` refuses, which allows only the HTTP token characters: an empty
 * name, or one such as `cart[item]` or `a:b`, fails with the reason `InvalidCookieName`.
 *
 * **Example** (Calling an API with the page's session)
 *
 * ```ts import.meta.vitest
 * import { CookieJar, Page } from "@usestrider/browser"
 * import { Array, Effect } from "effect"
 * import { Cookies, HttpClient, HttpClientRequest } from "effect/http"
 *
 * const fetchAccount = Effect.fn("fetchAccount")(function*(page: Page.Page) {
 *   const url = "https://app.example.com/api/account"
 *   const listed = yield* page.context.cookies.listFor(url)
 *   // Skips a cookie whose name effect/http can't represent
 *   const cookies = Cookies.fromIterable(
 *     Array.filterMap(listed, (cookie) => CookieJar.toCookie(cookie))
 *   )
 *   const header = Cookies.toCookieHeader(cookies)
 *   return yield* HttpClient.execute(
 *     HttpClientRequest.get(url).pipe(HttpClientRequest.setHeader("cookie", header))
 *   )
 * })
 * ```
 *
 * @see [Uses unstable Effect types](https://usestrider.dev/docs/versioning#unstable-effect-types): `effect/http/Cookies`
 * @stability unstable
 * @category converting
 * @since 0.1.0
 */
export const toCookie = (cookie: Cookie): Result.Result<Cookies.Cookie, Cookies.CookiesError> =>
  Cookies.makeCookie(cookie.name, Redacted.value(cookie.value), {
    domain: cookie.domain,
    path: cookie.path,
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    partitioned: cookie.partitionKey._tag === "Partitioned",
    ...(Option.isSome(cookie.expires) ? { expires: DateTime.toDateUtc(cookie.expires.value) } : {}),
    ...(Option.isSome(cookie.sameSite) ? { sameSite: cookie.sameSite.value } : {}),
    ...(Option.isSome(cookie.priority) ? { priority: cookie.priority.value } : {})
  })

/**
 * Schema for the reasons a cookie operation can fail.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const CookieJarErrorReason = Schema.Union([
  Reason.InvalidInput,
  Reason.NotPermitted,
  Reason.Unsupported,
  Reason.BackendFailure
])

/**
 * The reasons a cookie operation can fail.
 *
 * @see [Open output](https://usestrider.dev/docs/versioning#open-outputs)
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type CookieJarErrorReason = typeof CookieJarErrorReason.Type

const CookieJarErrorTypeId = "~@usestrider/browser/CookieJar/CookieJarError"

/**
 * Error for a cookie operation that failed.
 *
 * @stability unstable
 * @category errors
 * @since 0.1.0
 */
export class CookieJarError extends Schema.TaggedError<CookieJarError>(CookieJarErrorTypeId)("CookieJarError", {
  operation: Schema.String,
  reason: CookieJarErrorReason,
  diagnostics: Diagnostics.Diagnostics
}) {
  readonly [CookieJarErrorTypeId] = CookieJarErrorTypeId
  override get message(): string {
    return `${this.operation}: ${this.reason.message}`
  }
  override get cause(): unknown {
    return ReasonCause.of(this.reason)
  }
}

/**
 * Checks whether a value is a `CookieJarError`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isCookieJarError = (u: unknown): u is CookieJarError => Predicate.hasProperty(u, CookieJarErrorTypeId)
