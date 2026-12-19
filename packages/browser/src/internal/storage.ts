/**
 * Cookies and origin storage. Cookies are a context's, through the adapter; origin
 * storage is a document's, read and written from the caller's isolated world, which shares the page's storage.
 * A change acts once: a scope doesn't undo it.
 *
 * - **A cookie's `sameSite`** is `None` where the cookie didn't say, since the browsers' defaults differ; WebKit
 *   reports `Lax` for it. `set` without one leaves it unset too, so a listed cookie sets back unchanged.
 *   `priority` is Chromium's alone, and only CDP reports a partition.
 * - **`remove`** reads the jar, filters it by the match, and has the adapter delete each cookie that matches, in its
 *   own partition: a browser by setting it again with an expiry in the past, the test backend by dropping it.
 * - **`listFor`** filters the context's cookies as a top-level request to the URL would send them: by domain, path,
 *   `Secure` and expiry, and a partitioned cookie only in its own top-level site. `Secure` admits an `https:` or `wss:`
 *   URL, and any URL to a local host, as the browsers do: `localhost`, a host under it, either with a final dot,
 *   127.0.0.0/8 and `[::1]`.
 */
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpUrl from "effect/http/Url"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as CookieJar from "../CookieJar.ts"
import type * as Deadline from "../Deadline.ts"
import * as Diagnostics from "../Diagnostics.ts"
import * as OriginStorage from "../OriginStorage.ts"
import * as Reason from "../Reason.ts"
import type * as Target from "../Target.ts"
import * as Url from "../Url.ts"
import type * as UserContext from "../UserContext.ts"
import type * as Adapter from "./adapter.ts"
import * as Evaluation from "./evaluation.ts"
import type * as Model from "./model.ts"
import * as Operation from "./operation.ts"
import * as Redaction from "./redaction.ts"
import * as Runtime from "./runtime.ts"

// ── Cookies ───────────────────────────────────────────────────────────────────────────────────────────────

const cookieError = (operation: string, reason: CookieJar.CookieJarErrorReason, id: Diagnostics.OperationId) =>
  new CookieJar.CookieJarError({ operation, reason, diagnostics: Operation.diagnostics(id) })

/** An adapter's failure, as a cookie jar's: a context that ended is `TargetGone` (QUIRKS.md, Q131). */
const cookieFailure = (runtime: Runtime.Runtime, operation: string, id: Diagnostics.OperationId) =>
(
  error: Adapter.AdapterError | Deadline.Timeout
): CookieJar.CookieJarError | Target.TargetGone | Deadline.Timeout => {
  const mapped = Operation.fromAdapter(error, id, runtime.backend)
  return mapped._tag !== "Reason" ? mapped.error : cookieError(operation, mapped.reason, id)
}

/** A cookie as the adapter has it, as the `Cookie` schema says it. */
export const fromAdapter = (cookie: Adapter.Cookie): CookieJar.Cookie =>
  new CookieJar.Cookie({
    name: CookieJar.Name.make(cookie.name),
    value: cookie.value,
    domain: CookieJar.Domain.make(cookie.domain),
    path: cookie.path,
    expires: Option.map(cookie.expires, (seconds) => DateTime.makeUnsafe(seconds * 1000)),
    httpOnly: cookie.httpOnly,
    secure: cookie.secure,
    sameSite: Option.map(cookie.sameSite, (value) => value.toLowerCase() as "strict" | "lax" | "none"),
    partitionKey: Option.match(cookie.partitionKey, {
      onNone: () => ({ _tag: "Unpartitioned" }) as const,
      onSome: (key) =>
        ({
          _tag: "Partitioned",
          topLevelSite: Url.Site.make(key.topLevelSite),
          crossSiteAncestor: key.crossSiteAncestor
        }) as const
    }),
    priority: Option.map(cookie.priority, (value) => value.toLowerCase() as "low" | "medium" | "high")
  })

const capitalized = <A extends string>(value: A) => `${value[0]!.toUpperCase()}${value.slice(1)}` as Capitalize<A>

/** A `Cookie` as the adapter takes it. */
export const toAdapter = (cookie: CookieJar.Cookie): Adapter.Cookie => ({
  name: cookie.name,
  value: cookie.value,
  domain: cookie.domain,
  path: cookie.path,
  expires: Option.map(cookie.expires, (when) => DateTime.toEpochMillis(when) / 1000),
  httpOnly: cookie.httpOnly,
  secure: cookie.secure,
  sameSite: Option.map(cookie.sameSite, capitalized),
  partitionKey: cookie.partitionKey._tag === "Partitioned"
    ? Option.some({
      topLevelSite: cookie.partitionKey.topLevelSite,
      crossSiteAncestor: cookie.partitionKey.crossSiteAncestor
    })
    : Option.none(),
  priority: Option.map(cookie.priority, capitalized)
})

/** RFC 6265's default path: the URL's path up to its last `/`. */
const defaultPath = (pathname: string) => {
  if (!pathname.startsWith("/")) return "/"
  const last = pathname.lastIndexOf("/")
  return last <= 0 ? "/" : pathname.slice(0, last)
}

/**
 * How a rejected scope URL appears in an `InvalidInput` hint under `preset`: whole under `"local"`, and under
 * `"strict"` `"data:REDACTED"` for every `data:` URL, `"about:blank"`/`"about:srcdoc"` for those non-authority
 * `about:` URLs, `"the URL"` for any other `about:` URL, every `javascript:` URL, and unparseable or other
 * non-authority inputs, and `Redaction.url` for other authority URLs.
 */
const describeScopeUrl = (raw: string, parsed: URL | undefined, preset: Diagnostics.Preset): string => {
  if (preset === "local") return JSON.stringify(raw)
  if (parsed === undefined) return "the URL"
  if (parsed.protocol === "data:") return JSON.stringify("data:REDACTED")
  if (parsed.protocol === "about:") {
    return !Redaction.hasAuthority(parsed) && (parsed.pathname === "blank" || parsed.pathname === "srcdoc")
      ? JSON.stringify(`${parsed.protocol}${parsed.pathname}`)
      : "the URL"
  }
  if (parsed.protocol === "javascript:") return "the URL"
  if (Redaction.hasAuthority(parsed)) return JSON.stringify(Redaction.url(raw, preset))
  return "the URL"
}

/** A cookie to set, as the adapter takes it, or why it can't be one. */
const fromInput = (input: CookieJar.Input, preset: Diagnostics.Preset): Adapter.Cookie | Reason.InvalidInput => {
  const invalid = (field: string, expected: string, hint: string) =>
    new Reason.InvalidInput({ input: field, expected, hint })
  if (/[\s;=,]/.test(input.name)) {
    return invalid("name", "a cookie name, without whitespace, ;, =, or ,", `${JSON.stringify(input.name)} isn't one`)
  }
  const value = Redacted.isRedacted(input.value) ? input.value : Redacted.make(input.value)
  if (/[;\r\n]/.test(Redacted.value(value))) {
    return invalid("value", "a cookie value, without ; or a line break", "It has one")
  }
  // A browser ignores a cookie whose name and value are both empty, so it could never be stored
  if (input.name === "" && Redacted.value(value) === "") {
    return invalid("value", "a value, for a cookie with an empty name", "Both are empty")
  }
  let domain: string
  let path: string
  let secure = input.secure ?? false
  if (input.scope.url !== undefined) {
    const parsed = HttpUrl.fromString(input.scope.url)
    if (Result.isFailure(parsed)) {
      return invalid(
        "scope",
        "an http or https URL",
        `${describeScopeUrl(input.scope.url, undefined, preset)} doesn't parse`
      )
    }
    const url = parsed.success
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return invalid(
        "scope",
        "an http or https URL",
        `${describeScopeUrl(input.scope.url, url, preset)} isn't one`
      )
    }
    domain = url.hostname
    path = defaultPath(url.pathname)
    // A cookie for an https URL is Secure unless the caller says otherwise, so SameSite=None, which needs Secure, is kept
    secure = input.secure ?? url.protocol === "https:"
  } else {
    domain = input.scope.domain
    path = input.scope.path
    if (domain === "" || !path.startsWith("/")) {
      return invalid("scope", "a domain and a path starting with /", `${domain}${path} isn't one`)
    }
  }
  let expires = Option.none<number>()
  if (input.expires !== undefined) {
    const when = DateTime.make(input.expires)
    if (Option.isNone(when)) return invalid("expires", "a date", "It isn't one")
    expires = Option.some(DateTime.toEpochMillis(when.value) / 1000)
  }
  // Every browser refuses a SameSite=None cookie that isn't Secure, so it could never be stored
  if (input.sameSite === "none" && !secure) {
    return invalid("sameSite", "\"lax\" or \"strict\", for a cookie that isn't Secure", "SameSite=None needs Secure")
  }
  const partition = input.partitionKey
  return {
    name: input.name,
    value,
    domain,
    path,
    expires,
    httpOnly: input.httpOnly ?? false,
    secure,
    sameSite: Option.map(Option.fromUndefinedOr(input.sameSite), capitalized),
    partitionKey: partition === undefined || partition._tag === "Unpartitioned"
      ? Option.none()
      : Option.some({ topLevelSite: partition.topLevelSite, crossSiteAncestor: partition.crossSiteAncestor }),
    priority: Option.none()
  }
}

/** Whether a host is in a cookie's domain: the domain itself, or under it for a domain cookie. */
const domainMatches = (host: string, domain: string) =>
  domain.startsWith(".") ? host === domain.slice(1) || host.endsWith(domain) : host === domain

/** RFC 6265's path-match. */
const pathMatches = (requestPath: string, cookiePath: string) =>
  requestPath === cookiePath ||
  (requestPath.startsWith(cookiePath) && (cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/"))

/**
 * Whether a URL is a secure context's, to which browsers send `Secure` cookies: an `https:` or `wss:` URL, or any URL
 * to a local host, which is `localhost`, a host under `localhost`, either written with a final dot, 127.0.0.0/8 or
 * `[::1]`.
 */
const secure = (url: URL) => {
  if (url.protocol === "https:" || url.protocol === "wss:") return true
  const host = url.hostname.endsWith(".") ? url.hostname.slice(0, -1) : url.hostname
  return host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host)
}

/** Whether a top-level request to `url` sends the cookie. */
const sends = (url: URL, cookie: CookieJar.Cookie, now: number) => {
  if (!domainMatches(url.hostname, cookie.domain)) return false
  if (!pathMatches(url.pathname === "" ? "/" : url.pathname, cookie.path)) return false
  if (cookie.secure && !secure(url)) return false
  if (Option.isSome(cookie.expires) && DateTime.toEpochMillis(cookie.expires.value) <= now) return false
  if (cookie.partitionKey._tag === "Partitioned") {
    // A partitioned cookie is sent only in its own top-level site, which a top-level request is in
    const site = new URL(cookie.partitionKey.topLevelSite)
    return url.protocol === site.protocol &&
      (url.hostname === site.hostname || url.hostname.endsWith(`.${site.hostname}`))
  }
  return true
}

/**
 * Whether a field of a cookie matches: any value when the match doesn't give one, a pattern by testing a copy of it
 * without `g` or `y`, so neither the caller's `lastIndex` nor one cookie's test affects another's, and a string by
 * `exact`.
 */
const matches = (
  wanted: string | RegExp | undefined,
  value: string,
  exact: (wanted: string) => boolean
) => {
  if (wanted === undefined) return true
  if (typeof wanted === "string") return exact(wanted)
  // A sticky pattern matches only at the start, as it would from a `lastIndex` of 0
  const source = wanted.sticky ? `^(?:${wanted.source})` : wanted.source
  return new RegExp(source, wanted.flags.replace(/[gy]/g, "")).test(value)
}

/**
 * Whether a cookie is in the partition a match names. An absent `crossSiteAncestor` is false on both sides, as
 * setting a cookie reads it, so a key removes the partition it sets.
 */
const samePartition = (wanted: CookieJar.PartitionKey, key: Adapter.Cookie["partitionKey"]) =>
  Option.match(key, {
    onNone: () => wanted._tag === "Unpartitioned",
    onSome: (key) =>
      wanted._tag === "Partitioned" && key.topLevelSite === wanted.topLevelSite &&
      Option.getOrElse(key.crossSiteAncestor, () => false) ===
        Option.getOrElse(wanted.crossSiteAncestor, () => false)
  })

/** A context's cookies. */
export const cookieJar = (
  runtime: Runtime.Runtime,
  context: UserContext.Id,
  recordCookie?: ((cookie: Adapter.Cookie) => void) | undefined
): CookieJar.CookieJar => {
  const adapter = runtime.model.adapter
  const setCookies = recordCookie === undefined ?
    adapter.setCookies :
    (context: UserContext.Id, cookies: ReadonlyArray<Adapter.Cookie>) =>
      Effect.sync(() => cookies.forEach(recordCookie)).pipe(Effect.andThen(adapter.setCookies(context, cookies)))
  const list = (operation: string, id: Diagnostics.OperationId) =>
    adapter.cookies(context).pipe(
      Effect.map((cookies) => cookies.map(fromAdapter)),
      Effect.mapError(cookieFailure(runtime, operation, id))
    )
  const attributes = { attributes: { "browser.context.id": context } }
  return {
    get list() {
      return Effect.flatMap(Operation.record, ({ id }) => list("CookieJar.list", id)).pipe(
        Operation.named("CookieJar.list", attributes)
      )
    },
    listFor: Operation.fn("CookieJar.listFor", attributes)(function*(url: Url.Url | string) {
      const { id } = yield* Operation.record
      const result = typeof url === "string" ? HttpUrl.fromString(url) : Result.fail(undefined)
      if (Result.isFailure(result)) {
        const preset = yield* Diagnostics.CurrentPreset
        const make = (p: Diagnostics.Preset) =>
          cookieError(
            "CookieJar.listFor",
            new Reason.InvalidInput({
              input: "url",
              expected: "an absolute URL",
              hint: `${Redaction.describeUrl(url, p)} doesn't parse`
            }),
            id
          )
        return yield* Effect.fail(Redaction.withErrorMessage(make(preset), (p) => make(p).message))
      }
      const parsed = result.success
      const now = Date.now()
      return (yield* list("CookieJar.listFor", id)).filter((cookie) => sends(parsed, cookie, now))
    }),
    set: Operation.fn("CookieJar.set", attributes)(function*(input: CookieJar.Input) {
      const { id } = yield* Operation.record
      const preset = yield* Diagnostics.CurrentPreset
      const cookie = fromInput(input, preset)
      if (cookie instanceof Reason.InvalidInput) return yield* Effect.fail(cookieError("CookieJar.set", cookie, id))
      if (Option.isSome(cookie.partitionKey)) {
        yield* requirePartitions(runtime, "CookieJar.set", id, cookie.partitionKey.value.crossSiteAncestor)
      }
      if (cookie.name === "") {
        yield* requireCookies(runtime, "cookies.nameless", "can't set a cookie with an empty name", "CookieJar.set", id)
      }
      yield* setCookies(context, [cookie]).pipe(Effect.mapError(cookieFailure(runtime, "CookieJar.set", id)))
    }),
    remove: Operation.fn("CookieJar.remove", attributes)(function*(match: CookieJar.Match) {
      const { id } = yield* Operation.record
      const wanted = match.partitionKey
      let within: string | undefined
      if (wanted !== undefined) {
        yield* requirePartitions(
          runtime,
          "CookieJar.remove",
          id,
          wanted._tag === "Partitioned" ? wanted.crossSiteAncestor : Option.none()
        )
        // Where the backend's list doesn't say which partition a cookie is in, it lists one partition instead, so
        // no cookie can be matched as unpartitioned
        if (!(yield* reportsPartitions(runtime))) {
          if (wanted._tag === "Unpartitioned") yield* requireReported(runtime, "CookieJar.remove", id)
          else within = wanted.topLevelSite
        }
      }
      const fields = (cookie: Adapter.Cookie) =>
        matches(match.name, cookie.name, (name) => cookie.name === name) &&
        matches(match.domain, cookie.domain, (domain) => cookie.domain === domain || cookie.domain === `.${domain}`) &&
        matches(match.path, cookie.path, (path) => cookie.path === path)
      const listed = (yield* adapter.cookies(context, within).pipe(
        Effect.mapError(cookieFailure(runtime, "CookieJar.remove", id))
      )).filter(fields)
      // A cookie in that list with no partition may be the top-level site's own: removing it could be wrong either way
      if (within !== undefined && listed.some((cookie) => Option.isNone(cookie.partitionKey))) {
        yield* requireReported(runtime, "CookieJar.remove", id)
      }
      const matching = listed.filter((cookie) => wanted === undefined || samePartition(wanted, cookie.partitionKey))
      if (matching.length === 0) return
      yield* adapter.deleteCookies(context, matching).pipe(
        Effect.mapError(cookieFailure(runtime, "CookieJar.remove", id))
      )
    }),
    get clear() {
      return Effect.flatMap(
        Operation.record,
        ({ id }) => adapter.clearCookies(context).pipe(Effect.mapError(cookieFailure(runtime, "CookieJar.clear", id)))
      ).pipe(Operation.named("CookieJar.clear", attributes))
    }
  }
}

/** Fails with `Unsupported` where the backend's capability table says it lacks a cookie capability. */
const requireCookies = (
  runtime: Runtime.Runtime,
  capability: string,
  lacks: string,
  operation: string,
  id: Diagnostics.OperationId
) =>
  Effect.flatMap(SubscriptionRef.get(runtime.model.adapter.capabilities), (capabilities) => {
    const entry = capabilities.entries.find((each) => each.name === capability)
    return entry === undefined || entry.status !== "unsupported" ? Effect.void : Effect.fail(cookieError(
      operation,
      new Reason.Unsupported({
        capability,
        backend: runtime.backend,
        hint: entry.limitations.join("; ") || `${runtime.backend} ${lacks}`
      }),
      id
    ))
  })

/**
 * Fails with `Unsupported` where the backend can't set a partitioned cookie (`cookies.partitioned`), or one whose
 * partition has a cross-site ancestor (`cookies.partitioned.crossSiteAncestor`).
 */
const requirePartitions = (
  runtime: Runtime.Runtime,
  operation: string,
  id: Diagnostics.OperationId,
  crossSiteAncestor: Option.Option<boolean>
) =>
  requireCookies(runtime, "cookies.partitioned", "can't set a partitioned cookie", operation, id).pipe(
    Effect.andThen(
      Option.getOrElse(crossSiteAncestor, () => false)
        ? requireCookies(
          runtime,
          "cookies.partitioned.crossSiteAncestor",
          "can't set a partition with a cross-site ancestor",
          operation,
          id
        )
        : Effect.void
    )
  )

/** Whether the backend's cookie list says which partition each cookie is in (`cookies.partitioned.reported`). */
const reportsPartitions = (runtime: Runtime.Runtime) =>
  Effect.map(
    SubscriptionRef.get(runtime.model.adapter.capabilities),
    (capabilities) =>
      capabilities.entries.every((entry) =>
        entry.name !== "cookies.partitioned.reported" || entry.status !== "unsupported"
      )
  )

/** Fails with `Unsupported` where the backend's cookie list doesn't say which partition a cookie is in. */
const requireReported = (runtime: Runtime.Runtime, operation: string, id: Diagnostics.OperationId) =>
  requireCookies(
    runtime,
    "cookies.partitioned.reported",
    "doesn't say which partition a listed cookie is in",
    operation,
    id
  )

// ── Origin storage ────────────────────────────────────────────────────────────────────────────────────────

const storageError = (operation: string, reason: OriginStorage.OriginStorageErrorReason, id: Diagnostics.OperationId) =>
  new OriginStorage.OriginStorageError({ operation, reason, diagnostics: Operation.diagnostics(id) })

/** An evaluation's failure, as origin storage's: what the page threw is the browser refusing. */
const storageFailure = (operation: string, record: Operation.Record) =>
(
  failure: Evaluation.Failure
): OriginStorage.OriginStorageError | Target.TargetGone | Deadline.Timeout => {
  const id = record.id
  if (failure._tag === "Gone") return failure.error
  // The deadline is a Timeout, as everywhere else (QUIRKS.md, Q131): once the call was sent, a write may have happened
  if (failure._tag === "Deadline") {
    return record.timeout(
      record.dispatch._tag === "MayHaveBeenSent"
        ? Option.some("The page didn't answer before the deadline; a write may have happened")
        : Option.fromUndefinedOr(failure.hint)
    )
  }
  const reason = failure.reason
  if (reason._tag === "EvaluationThrown") {
    const { message, name } = reason.exception
    if (name === "QuotaExceededError") {
      return storageError(
        operation,
        new Reason.InvalidInput({ input: "value", expected: "a value the origin's quota holds", hint: message }),
        id
      )
    }
    return storageError(
      operation,
      new Reason.BackendFailure({
        kind: "Rejected",
        method: operation,
        hint: name === "SecurityError"
          ? `The document's origin has no storage, as an opaque one hasn't (${message})`
          : `${name}: ${message}`
      }),
      id
    )
  }
  return storageError(
    operation,
    reason._tag === "Unsupported" || reason._tag === "BackendFailure"
      ? reason
      : new Reason.BackendFailure({ kind: "Rejected", method: operation, hint: reason.message }),
    id
  )
}

/** One area of the page's current document's origin storage, from the isolated world. */
export const originStorage = (
  runtime: Runtime.Runtime,
  page: Model.PageEntry,
  area: "local" | "session"
): OriginStorage.OriginStorage => {
  const name = area === "local" ? "localStorage" : "sessionStorage"
  const run = <A>(member: string, fn: string, args: ReadonlyArray<string>, decode: (value: unknown) => A) => {
    const operation = `Page.${name}.${member}`
    return Effect.gen(function*() {
      const record = yield* Operation.record
      const id = record.id
      const budget = record.budget
      return yield* Effect.gen(function*() {
        const realm = yield* Evaluation.pageRealm(
          runtime,
          page,
          yield* Runtime.ownWorld(runtime, Evaluation.isolatedWorld),
          id,
          budget.at
        )
        const value = yield* Evaluation.call(runtime, {
          dispatch: record,
          realm,
          functionDeclaration: fn,
          arguments: [area, ...args].map((arg) => ({ _tag: "Value", value: { type: "string", value: arg } })),
          result: "value",
          userActivation: false,
          page: Option.some(page),
          at: budget.at,
          id
        })
        return decode(yield* Evaluation.fromRemote(value))
      }).pipe(Effect.mapError(storageFailure(operation, record)))
    }).pipe(Operation.named(operation, { attributes: { "browser.page.id": page.id } }))
  }
  const areaOf = `(area) => area === "local" ? localStorage : sessionStorage`
  return {
    get entries() {
      return run(
        "entries",
        `(area) => { const storage = (${areaOf})(area); const out = []; for (let i = 0; i < storage.length; i++) { const key = storage.key(i); out.push([key, storage.getItem(key)]) } return out }`,
        [],
        (value) => value as ReadonlyArray<readonly [string, string]>
      )
    },
    get: (key) =>
      run(
        "get",
        `(area, key) => (${areaOf})(area).getItem(key)`,
        [key],
        (value) => Option.fromNullishOr(value as string | null)
      ),
    // A `Redacted` value is written as its value, and never logged: the span has the key alone
    set: (key, value) =>
      run(
        "set",
        `(area, key, value) => { (${areaOf})(area).setItem(key, value) }`,
        [key, Redacted.isRedacted(value) ? Redacted.value(value) : value],
        () => undefined
      ),
    remove: (key) => run("remove", `(area, key) => { (${areaOf})(area).removeItem(key) }`, [key], () => undefined),
    get clear() {
      return run("clear", `(area) => { (${areaOf})(area).clear() }`, [], () => undefined)
    }
  }
}
