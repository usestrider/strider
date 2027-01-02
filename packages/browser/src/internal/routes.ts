/**
 * Routes: handlers of paused requests at one phase, registered as
 * `Dialog.handle`'s handlers are. Each declares an intercept wide enough for its pattern, which L0 pauses for,
 * and matches the pattern itself with `Url.Pattern`'s rules. The model asks a paused request's routes in
 * precedence order (`Model.decideRequest`); asking one runs its handler in a fiber of the registration's scope,
 * with the requirements captured at `route` and `Deadline.DefaultBudget` as read then, and turns what it
 * returns into the adapter's decision.
 */
import * as Cause from "effect/Cause"
import * as Data from "effect/Data"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FiberSet from "effect/FiberSet"
import * as Headers from "effect/http/Headers"
import * as HttpBody from "effect/http/HttpBody"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as HttpUrl from "effect/http/Url"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as Deadline from "../Deadline.ts"
import * as Diagnostics from "../Diagnostics.ts"
import * as NetworkRequest from "../NetworkRequest.ts"
import * as Reason from "../Reason.ts"
import * as Route from "../Route.ts"
import type * as Target from "../Target.ts"
import type * as Url from "../Url.ts"
import type * as UserContext from "../UserContext.ts"
import type * as Adapter from "./adapter.ts"
import * as BaseUrl from "./baseUrl.ts"
import * as BrowserClock from "./browserClock.ts"
import * as BrowserOwnedHeaders from "./browserOwnedHeaders.ts"
import * as Handlers from "./handlers.ts"
import * as HeaderFields from "./headerFields.ts"
import type * as Model from "./model.ts"
import * as Operation from "./operation.ts"
import * as Redaction from "./redaction.ts"
import * as RouteDecision from "./routeDecision.ts"
import * as RouteFetch from "./routeFetch.ts"
import type * as Runtime from "./runtime.ts"
import * as Spans from "./spans.ts"
import * as UrlPattern from "./urlPattern.ts"
import * as Urls from "./urls.ts"
import * as Watchable from "./watchable.ts"

/** Where a route is registered: a page or a context. */
export interface Owner {
  readonly runtime: Runtime.Runtime
  readonly scope: Adapter.DeclarationScope
  /** The page or context the route is added to. */
  readonly routes: Model.PageEntry | Model.ContextEntry
  readonly context: UserContext.UserContext
  readonly target: Target.Description
  /** `Page.route` or `UserContext.route`. */
  readonly operation: string
}

/**
 * The L0 intercept that covers a string pattern, resolved, read from the form its matcher has; `undefined`, for a
 * `RegExp` or a `URLPattern` object, which L0 can't read, is every request (`*`), and the route decides which match. A
 * glob is passed as its text, since L0's `*` matches more than ours (`/` included), and a literal `*` from a base URL
 * as well; an exact URL as the browser writes it, which is what L0 compares it with, or every request when it isn't
 * an absolute URL; a `URLPattern`, which L0 can't
 * read, as the fixed prefix of the components `URLPattern` parses its constructor string into, which reads a base's
 * escaped characters as literals and stops before a base's `*` (Q106).
 */
export const covering = (resolved: BaseUrl.Resolved | undefined): string => {
  if (resolved === undefined) return "*"
  const { matcher } = resolved
  switch (matcher.form) {
    case "glob":
      return resolved.text
    case "exact":
      // One that isn't an absolute URL matches no request, and L0 may refuse it
      return URL.canParse(matcher.url) ? matcher.url : "*"
    case "urlPattern":
      return `${fixedPrefix(matcher.pattern)}*`
  }
}

/** The schemes whose URLs always have an authority, written after `//`. */
const specialSchemes: ReadonlySet<string> = new Set(["http", "https", "ws", "wss", "ftp", "file"])

/**
 * A `URLPattern`'s fixed prefix: the scheme through the path up to its first variable part, so every URL it
 * matches starts with it. It is read from the components `URLPattern` splits the constructor string into and
 * canonicalizes, so an escaped `/`, `?` or `#` separates them as it does there, and a dot segment is already gone.
 * An escaped character, such as a base URL's `\/` or an IPv6 host's `\:`, is the literal it stands for. The origin is
 * written as a URL has it (its host in lower case, a default port left out). A host or port that isn't fixed, or a
 * username or password other than `*` or empty, keeps only the scheme. The path is cut before a character a URL would
 * encode, `%` included, or one the intercept can't write as itself, such as a base's `*`. A special scheme (`http`,
 * `https`, `ws`, `wss`, `ftp` or `file`) is written with `//`, as its URLs always are. A URL under any other scheme has
 * `//` only when it has a host, and a pattern with an empty host matches it either way, so without a fixed, non-empty
 * host such a scheme is written as itself and its colon alone (`resource:`).
 */
const fixedPrefix = (pattern: string): string => {
  let compiled: UrlPattern.UrlPatternLike
  try {
    compiled = UrlPattern.urlPattern(pattern)
  } catch {
    return ""
  }
  const protocol = fixedText(compiled.protocol)
  if (protocol === undefined) return ""
  const lower = protocol.toLowerCase()
  const hostname = fixedText(compiled.hostname)
  const special = specialSchemes.has(lower)
  if (!special && (hostname === undefined || hostname === "")) return `${lower}:`
  const scheme = `${lower}://`
  const port = fixedText(compiled.port)
  const anyone = (component: string) => component === "*" || component === ""
  if (
    hostname === undefined || port === undefined || !anyone(compiled.username) || !anyone(compiled.password)
  ) return scheme
  const origin = URL.parse(`${scheme}${hostname}${port === "" ? "" : `:${port}`}/`)
  if (origin === null) return scheme
  const path = fixedPath(compiled.pathname)
  const encoded = /[^A-Za-z0-9\-._~:/@!$&'+,;=]/.exec(path)
  return `${origin.protocol}//${origin.host}${encoded === null ? path : path.slice(0, encoded.index)}`
}

/** Whether `char` at `at` in a `URLPattern` component starts a group, a wildcard or a modifier. */
const variableAt = (component: string, at: number): boolean => {
  const char = component[at]!
  return (char === ":" && groupName.test(component.slice(at + 1))) || "(){}?+*".includes(char)
}

/** A `URLPattern` component's text with its escapes read, when it is all fixed; `undefined` when it isn't. */
const fixedText = (component: string): string | undefined => {
  let fixed = ""
  for (let at = 0; at < component.length; at++) {
    if (component[at] === "\\") fixed += component[++at] ?? ""
    else if (variableAt(component, at)) return undefined
    else fixed += component[at]
  }
  return fixed
}

/**
 * A `URLPattern` pathname's fixed start, with its escapes read. A `/` just before a named or regexp group is the
 * group's prefix, which an optional (`?`) group leaves out; the path's first `/` stays, since a URL with a host
 * always has it.
 */
const fixedPath = (pathname: string): string => {
  let fixed = ""
  // Where in `fixed` the last unescaped `/` is, the only kind that can be a group's prefix
  let slash = -1
  for (let at = 0; at < pathname.length; at++) {
    const char = pathname[at]!
    if (char === "\\") {
      fixed += pathname[++at] ?? ""
      continue
    }
    if (variableAt(pathname, at)) {
      if (
        (char === ":" || char === "(") && slash === fixed.length - 1 && slash > 0 &&
        pathname[groupEnd(pathname, at)] === "?"
      ) fixed = fixed.slice(0, -1)
      return fixed
    }
    if (char === "/") slash = fixed.length
    fixed += char
  }
  return fixed
}

/** A `URLPattern` group's name, as it reads one: what follows a `:` that starts a named group. */
const groupName = /^[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*/u

/** Where a `URLPattern` group that starts at `start` ends: past a `:name`, then past its regexp in `(…)`, if any. */
const groupEnd = (pattern: string, start: number): number => {
  let at = start
  if (pattern[at] === ":") at += 1 + (groupName.exec(pattern.slice(at + 1))?.[0].length ?? 0)
  if (pattern[at] !== "(") return at
  let depth = 0
  for (; at < pattern.length; at++) {
    if (pattern[at] === "\\") at++
    else if (pattern[at] === "(") depth++
    else if (pattern[at] === ")" && --depth === 0) return at + 1
  }
  return at
}

/** A header's value as the browser sends it: a redacted one unwrapped, since it is going back where it came from. */
const plain = (headers: Readonly<Record<string, unknown>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(headers).map(([name, value]): [string, string] => [
      name,
      Redacted.isRedacted(value) ? String(Redacted.value(value)) : String(value)
    ])
  )

const bytesOf = (body: { arrayBuffer(): Promise<ArrayBuffer> }) =>
  Effect.map(Effect.promise(() => body.arrayBuffer()), (buffer) => new Uint8Array(buffer))

/** Why a route's decision can't be sent: a handler failure, so the default applies. */
class Undecidable extends Data.TaggedError("Undecidable")<{ readonly message: string }> {}

/**
 * A body's bytes, read from its own variant rather than through a web `Request`, which drops the body of a GET or
 * HEAD, with the content type its serialization chose for a raw value or a form, such as a form's boundary.
 */
const sentBody = (
  body: Exclude<HttpBody.HttpBody, HttpBody.Empty>,
  preset: Diagnostics.Preset
): Effect.Effect<{ readonly bytes: Uint8Array; readonly contentType: string | undefined }, Undecidable> => {
  const unsendable = (cause: unknown) => {
    const message = cause instanceof Error ? cause.message : String(cause)
    return new Undecidable({
      message: preset === "local" && message !== "" ? `its body can't be sent: ${message}` : "its body can't be sent"
    })
  }
  switch (body._tag) {
    case "Uint8Array":
      return Effect.succeed({ bytes: body.body, contentType: undefined })
    case "Raw":
    case "FormData":
      return Effect.tryPromise({
        try: async () => {
          const response = new Response(body._tag === "Raw" ? body.body as BodyInit : body.formData)
          const bytes = new Uint8Array(await response.arrayBuffer())
          return { bytes, contentType: response.headers.get("content-type") ?? undefined }
        },
        catch: unsendable
      })
    case "Stream":
      return body.stream.pipe(
        Stream.runCollect,
        Effect.map((chunks) => {
          const bytes = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0))
          let offset = 0
          for (const chunk of chunks) {
            bytes.set(chunk, offset)
            offset += chunk.length
          }
          return { bytes, contentType: undefined }
        }),
        Effect.mapError(unsendable)
      )
  }
}

/** Two sets of headers alike, as the browser would be sent them. */
const sameHeaders = (a: Readonly<Record<string, unknown>>, b: Readonly<Record<string, unknown>>): boolean => {
  const entries = (headers: Readonly<Record<string, unknown>>) =>
    JSON.stringify(Object.entries(plain(headers)).sort(([x], [y]) => x < y ? -1 : x > y ? 1 : 0))
  return entries(a) === entries(b)
}

/**
 * The paused request as a change is given it. Its body is an empty one of its own, not `HttpBody.empty`, so a
 * change that clears the body with `HttpBody.empty` is told from one that leaves it alone. It is set without
 * `setBody`, which would drop the request's `Content-Type` and `Content-Length` for an empty body: the headers
 * stay as the browser paused them.
 */
const unchanged = (paused: Model.PausedRequestEvent): HttpClientRequest.HttpClientRequest => {
  const request = NetworkRequest.toHttpClientRequest(paused.request)
  return HttpClientRequest.makeWith(
    request.method,
    request.url,
    request.urlParams,
    request.hash,
    request.headers,
    new HttpBody.Empty()
  )
}

/**
 * `request` with the browser's own headers as `original` has them: a change can't set or remove one. Each header but
 * `Content-Length`, which follows the body a change sets.
 */
const keepingBrowserOwned = (
  request: HttpClientRequest.HttpClientRequest,
  original: HttpClientRequest.HttpClientRequest
): HttpClientRequest.HttpClientRequest => {
  const owned = (headers: Headers.Headers) =>
    Object.entries(plain(headers)).filter(([name, value]) =>
      name.toLowerCase() !== "content-length" && BrowserOwnedHeaders.owned(name, value)
    )
  const changed = owned(request.headers)
  const kept = owned(original.headers)
  if (changed.length === 0 && kept.length === 0) return request
  return HttpClientRequest.makeWith(
    request.method,
    request.url,
    request.urlParams,
    request.hash,
    Headers.setAll(Headers.removeMany(request.headers, changed.map(([name]) => name)), Object.fromEntries(kept)),
    request.body
  )
}

/**
 * A paused request, changed by `change` on top of the changes before it: what the routes below see, and what
 * continuing it sends, which is only what differs from the request the browser paused, so a header added doesn't
 * resend the body. A body a change set, an empty one included, is read once, without building a web `Request`, and
 * the changed request carries its bytes and content type on, so later changes that keep it keep both. A
 * `Content-Type` a change sets itself wins over the body's.
 * A new URL with another scheme than the paused request's is never continued to, so the request continues unchanged;
 * the routes below still see it, and one of them may fulfill it.
 * The browser's own headers stay as it paused them, and a continue leaves out `Cookie`, so the browser sends its
 * store's cookies as they are when the request goes.
 */
const changedTo = (
  paused: Model.PausedRequestEvent,
  change: (request: HttpClientRequest.HttpClientRequest) => HttpClientRequest.HttpClientRequest,
  previous: Model.ChangedRequest | undefined,
  preset: Diagnostics.Preset
): Effect.Effect<Model.ChangedRequest, Undecidable> =>
  Effect.gen(function*() {
    const original = unchanged(paused)
    const base = previous?.request ?? original
    const changed = keepingBrowserOwned(change(base), original)
    // Resolved as a web `Request` would resolve it, without building one, which would read or consume the body
    const url = (request: HttpClientRequest.HttpClientRequest) =>
      Result.match(HttpUrl.make(request.url, request.urlParams, Option.getOrUndefined(request.hash)), {
        onSuccess: (resolved) => Effect.succeed(resolved.href),
        onFailure: (error) =>
          Effect.fail(
            new Undecidable({
              message: preset === "local" && error.message !== ""
                ? `its URL doesn't parse: ${error.message}`
                : `its URL doesn't parse (${Redaction.describeUrl(request.url, preset)})`
            })
          )
      })
    // A fragment is never sent: the routes below see the URL without it, and one that changes only the fragment
    // changes nothing the browser is sent
    const before = Urls.sent(yield* url(original))
    const after = Urls.sent(yield* url(changed))
    let request = changed
    let body: Uint8Array | undefined
    if (changed.body !== base.body) {
      if (changed.body._tag === "Empty") {
        body = new Uint8Array(0)
      } else {
        // A new body is read once, and the request carries its bytes on, so the routes below see the same body and
        // can read it again. It says what it is, unless the change set the header itself: the body's own type, or
        // the one its serialization chose, as a form's boundary
        const read = yield* sentBody(changed.body, preset)
        body = read.bytes
        const stated = Object.keys(changed.headers).some((name) => name.toLowerCase() === "content-type")
        const contentType = changed.body.contentType ?? read.contentType
        request = HttpClientRequest.makeWith(
          changed.method,
          changed.url,
          changed.urlParams,
          changed.hash,
          stated || contentType === undefined
            ? changed.headers
            : Headers.set(changed.headers, "content-type", contentType),
          HttpBody.uint8Array(read.bytes, contentType)
        )
      }
    } else if (previous !== undefined && Option.isSome(previous.body)) {
      body = previous.body.value
    }
    const typed = sameHeaders(request.headers, original.headers) ? undefined : plain(request.headers)
    // The browser says a body's length: Chromium refuses the header from a client. Without a cookie, it sends the
    // store's current ones
    const withType = typed === undefined
      ? typed
      : Object.fromEntries(
        Object.entries(typed).filter(([name]) =>
          name.toLowerCase() !== "content-length" && name.toLowerCase() !== "cookie"
        )
      )
    return {
      request,
      seen: new NetworkRequest.NetworkRequest({
        ...paused.request,
        method: request.method as typeof paused.request.method,
        url: after as Url.Url,
        ...HeaderFields.of(HeaderFields.fieldsOf(request.headers))
      }),
      body: Option.fromUndefinedOr(body),
      preset,
      decision: new URL(after).protocol !== new URL(before).protocol
        ? Result.fail((shown: Diagnostics.Preset) =>
          `its new URL, ${Redaction.describeUrl(after, shown)}, has another scheme than the request's, ${
            Redaction.describeUrl(before, shown)
          }`
        )
        : Result.succeed({
          _tag: "Continue",
          overrides: Option.some({
            ...(after === before ? {} : { url: after }),
            ...(request.method === original.method ? {} : { method: request.method }),
            ...(withType === undefined ? {} : { headers: withType }),
            ...(body === undefined ? {} : { body })
          })
        })
    }
  })

/** Continuing a changed request, unless it can't be continued with its changes. */
const continued = (
  changed: Model.ChangedRequest,
  preset: Diagnostics.Preset
): Effect.Effect<Adapter.Decision, Undecidable> =>
  Result.isSuccess(changed.decision)
    ? Effect.succeed(changed.decision.success)
    : Effect.fail(new Undecidable({ message: changed.decision.failure(preset) }))

/**
 * The adapter's decision for a route's, about the request as the routes before it changed it. `continue` sends
 * their changes, and `continueWith` its own on top of them.
 */
const toAdapter = (
  data: Exclude<RouteDecision.Data, { readonly _tag: "Fallthrough" | "FallthroughWith" }>,
  paused: Model.PausedRequestEvent,
  changed: Model.ChangedRequest | undefined,
  preset: Diagnostics.Preset
): Effect.Effect<Adapter.Decision, Undecidable> =>
  Effect.gen(function*() {
    switch (data._tag) {
      case "Continue":
        return paused.phase === "auth"
          ? { _tag: "CancelAuth" }
          : changed === undefined
          ? { _tag: "Continue", overrides: Option.none() }
          : yield* continued(changed, preset)
      case "ContinueWith": {
        return yield* continued(yield* changedTo(paused, data.change, changed, preset), preset)
      }
      case "ContinueResponse": {
        let headers: Record<string, string> | undefined
        if (data.headers !== undefined) {
          // Object.fromEntries defines each name as the record's own, `__proto__` too
          headers = Object.fromEntries(
            Object.entries(plain(data.headers)).map(([name, value]) => [
              name,
              // Several cookies in one record, a line each, as a fulfilled response's are
              name === "set-cookie" ? HeaderFields.splitCookies(value).join("\n") : value
            ])
          )
        }
        return {
          _tag: "ContinueResponse",
          status: Option.fromUndefinedOr(data.status),
          headers: Option.fromUndefinedOr(headers)
        }
      }
      case "Fulfill": {
        const context = yield* Effect.context<never>()
        // A web Response can't hold a status below 200, which a browser fulfills: such a response is converted
        // as a 200 for its headers and body, and keeps its own status and text. Any other takes the converted
        // one's, which a raw web Response sets
        const informational = data.response.status < 200
        const web = HttpServerResponse.toWeb(
          informational ? HttpServerResponse.setStatus(data.response, 200) : data.response,
          { context }
        )
        const status = informational ? data.response.status : web.status
        const statusText = informational ? data.response.statusText : web.statusText
        // Object.fromEntries defines each name as the record's own, `__proto__` too
        const fields: Array<[string, string]> = []
        web.headers.forEach((value, name) => {
          if (name !== "set-cookie") fields.push([name, value])
        })
        // Node's `Headers` drops the name `__proto__` from a record, which is how the response is converted. It keeps
        // it from a pair, and trims and checks the value as it does the others'. `web` may be the caller's own raw
        // response, so it isn't changed
        if (Object.hasOwn(data.response.headers, "__proto__")) {
          const own = new globalThis.Headers([["__proto__", data.response.headers["__proto__"]!]])
          fields.push(["__proto__", own.get("__proto__")!])
        }
        const headers: Record<string, string> = Object.fromEntries(fields)
        // Several cookies in one record, a line each, which the adapters send as separate headers
        const cookies = web.headers.getSetCookie()
        if (cookies.length > 0) headers["set-cookie"] = cookies.join("\n")
        const body = yield* bytesOf(web)
        // No browser sizes a fulfilled body itself, and Effect sizes only its text and byte array bodies
        if (body.length > 0 && headers["content-length"] === undefined) {
          headers["content-length"] = String(body.length)
        }
        // A HEAD response keeps the length of the body it stands for, but never sends it
        const head = paused.request.method === "HEAD"
        return { _tag: "Fulfill", status, statusText, headers, body: head ? new Uint8Array() : body }
      }
      case "Abort":
        return { _tag: "Fail", error: data.reason }
      case "ProvideCredentials":
        // Submitted once across a request and its redirect chain, as the configured pair is: a later challenge on
        // the chain gets the server's response, so a rejected pair can't loop
        return {
          _tag: "ProvideCredentials",
          username: data.username,
          password: Redacted.value(data.password),
          once: true
        }
    }
  })

/** A body read for a handler, failing as a route does under the preset active at body-read time. */
const bodyError =
  (owner: Owner, pattern: Redaction.RoutePattern) =>
  (
    error: Adapter.AdapterError | Deadline.Timeout
  ): Effect.Effect<never, Route.RouteError | Target.TargetGone | Deadline.Timeout> =>
    Effect.flatMap(Diagnostics.CurrentPreset, (preset) => {
      const id = Operation.idNow()
      const mapped = Operation.fromAdapter(error, id, owner.runtime.backend)
      const failure: Route.RouteError | Target.TargetGone | Deadline.Timeout = mapped._tag !== "Reason"
        ? mapped.error
        : Redaction.withErrorMessage(
          new Route.RouteError({
            pattern: Redaction.routePattern(pattern, preset) as Url.Pattern,
            reason: mapped.reason,
            diagnostics: Operation.diagnostics(id)
          }),
          (p) => `${Redaction.routePattern(pattern, p)}: ${mapped.reason.message}`,
          preset
        )
      return Effect.fail(failure)
    })

/** What a handler is given for a paused request. */
const intercepted = (
  owner: Owner,
  pattern: Redaction.RoutePattern,
  obligation: Adapter.ObligationId,
  paused: Model.PausedRequestEvent,
  changed: Model.ChangedRequest | undefined,
  source: RouteFetch.Source | undefined
): Route.Intercepted => {
  const adapter = owner.runtime.model.adapter
  const failed = bodyError(owner, pattern)
  const request = changed?.seen ?? paused.request
  owner.runtime.model.handedOut(request)
  const base = {
    request,
    // A body a change cleared is none, as a request without one has
    requestBody: changed !== undefined && Option.isSome(changed.body)
      ? Effect.succeed(Option.filter(changed.body, (bytes) => bytes.length > 0))
      : adapter.pausedRequestBody(obligation).pipe(Effect.catch(failed))
  }
  switch (paused.phase) {
    case "request":
      return source === undefined
        ? { ...base, phase: "request" }
        : new RouteFetch.RequestHandle(base.request, base.requestBody, source)
    case "response":
      return {
        ...base,
        phase: "response",
        response: Option.getOrThrow(paused.response),
        responseBody: adapter.pausedResponseBody(obligation).pipe(Effect.catch(failed))
      }
    case "auth":
      return {
        ...base,
        phase: "auth",
        // Schemes are case-insensitive, and Chromium lowercases them: so does every backend here
        challenge: Option.match(paused.challenge, {
          onNone: () => ({ origin: "", scheme: "", realm: "" }),
          onSome: (challenge) => ({ ...challenge, scheme: challenge.scheme.toLowerCase() })
        })
      }
  }
}

/**
 * Registers a route for the caller's scope. Removing it stops it matching new requests and releases its intercept
 * once the handlers still running have decided; closing the scope releases it at once, interrupting them, and their
 * requests fall through. With `times`, it runs its handler for that many requests, then removes itself.
 */
export const register = <E, R, P extends Route.Phase>(
  owner: Owner,
  given: Url.Filter,
  handler: Route.Handler<E, R, P>,
  phase: P,
  times: number | undefined
): Effect.Effect<Route.Registration, Route.RouteError | Target.TargetGone | Deadline.Timeout, Scope.Scope | R> => {
  const prepared = UrlPattern.prepare(given)
  const snapshot = prepared.snapshot
  return Effect.gen(function*() {
    const { id } = yield* Operation.record
    const preset = yield* Diagnostics.CurrentPreset
    const adapter = owner.runtime.model.adapter
    const fail = (reason: Route.RouteErrorReason, formatReason?: (preset: Diagnostics.Preset) => string) => {
      const routeError = new Route.RouteError({
        pattern: Redaction.routePattern(snapshot, preset) as Url.Pattern,
        reason,
        diagnostics: Operation.diagnostics(id)
      })
      return Redaction.withErrorMessage(
        routeError,
        (p) =>
          `${Redaction.routePattern(snapshot, p)}: ${formatReason === undefined ? reason.message : formatReason(p)}`,
        preset
      )
    }
    // A relative pattern resolves against the context's base URL, or the page's context's; a RegExp or a URLPattern
    // object is used as given
    const resolved = typeof given === "string" ? BaseUrl.resolve(given, BaseUrl.of(owner.routes)) : undefined
    const filterSnapshot = resolved === undefined ? snapshot : UrlPattern.snapshot(resolved.text)
    const pattern = Redaction.routePattern(filterSnapshot, preset)
    const matches = yield* Effect.try({
      try: () => resolved === undefined ? prepared.compile() : UrlPattern.compileMatcher(resolved.matcher),
      catch: (error) => {
        const invalid = (p: Diagnostics.Preset) =>
          new Reason.InvalidInput({
            input: "pattern",
            expected: "a glob such as https://*.example.com/api/**, a URLPattern, a URL, or a RegExp",
            hint: UrlPattern.compileHint(filterSnapshot, error, p)
          })
        return fail(invalid(preset), (p) => invalid(p).message)
      }
    })
    if (times !== undefined && !(Number.isSafeInteger(times) && times > 0)) {
      return yield* fail(
        new Reason.InvalidInput({
          input: "times",
          expected: "a positive integer",
          hint: `${String(times)} isn't one; leave times out for a route that stays until it's removed`
        })
      )
    }
    const context = yield* Effect.context<R>()
    const budget = yield* Effect.service(Deadline.DefaultBudget)
    const clock = yield* Effect.service(BrowserClock.CurrentClock)
    const registrationScope = yield* Effect.scope
    const scope = yield* Scope.fork(registrationScope)
    const fibers = yield* FiberSet.make<Route.Decision<P>, E>().pipe(Scope.provide(scope))
    const hits = yield* SubscriptionRef.make(0)
    const source = phase === "request" ? { owner, pattern: snapshot, registrationScope, routeScope: scope } : undefined
    // Requests are decided concurrently, so a use is claimed before the handler runs: between yields, nothing else
    // runs. A route that has run out of uses, or was removed, claims no more, and closes its scope once the last
    // request it claimed is decided, not before, since closing it interrupts the handlers still running and
    // releasing its intercept could let a request go on undecided.
    let left = times ?? Number.POSITIVE_INFINITY
    let deciding = 0
    const close = Effect.suspend(() =>
      deciding === 0 && left === 0 ? Operation.detached(Scope.close(scope, Exit.void)) : Effect.void
    )
    // A request paused before the scope closed may still ask the route; it claims nothing then, and falls through.
    // Added after the handlers' FiberSet, so it runs before they are interrupted, and a handler interrupted then can
    // be told from one that interrupted itself.
    let closed = false
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => {
        left = 0
        closed = true
      })
    )
    const settled = Effect.suspend(() => {
      deciding--
      return close
    })
    const route: Model.RouteEntry = {
      phase,
      preset,
      pattern: snapshot,
      matches,
      ask: (obligation, paused, changed) =>
        Effect.suspend((): Effect.Effect<Model.RouteAnswer> => {
          if (left === 0) return Effect.succeed({ _tag: "Fallthrough" } as const)
          left--
          deciding++
          const given = intercepted(owner, snapshot, obligation, paused, changed, source)
          return decide(obligation, paused, changed, given).pipe(
            Effect.map((answer): Model.RouteAnswer => ({ ...answer, settled })),
            Effect.onExit((exit) => {
              const release = RouteFetch.releaseResponses(given)
              return Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)
                ? release.pipe(Effect.ensuring(settled))
                : release
            })
          )
        })
    }
    const encode = (
      data: Exclude<RouteDecision.Data, { readonly _tag: "Fallthrough" | "FallthroughWith" }>,
      paused: Model.PausedRequestEvent,
      changed: Model.ChangedRequest | undefined
    ) => toAdapter(data, paused, changed, preset).pipe(Effect.provideContext(context), Effect.exit)
    const withResponseBody = (
      obligation: Adapter.ObligationId,
      data: Extract<RouteDecision.Data, { readonly _tag: "ContinueResponse" }>,
      paused: Model.PausedRequestEvent,
      changed: Model.ChangedRequest | undefined
    ): Effect.Effect<Exit.Exit<Adapter.Decision, Undecidable>> =>
      encode(data, paused, changed).pipe(
        Effect.flatMap((encoded) => {
          if (Exit.isFailure(encoded) || encoded.value._tag !== "ContinueResponse") return Effect.succeed(encoded)
          const decision = encoded.value
          // The read is part of the decision: one that fails, as for a request that ended, fails the decision,
          // which is reported and continued by default, as any decision that couldn't be made is
          return adapter.continuedResponseBody(obligation, decision).pipe(
            Effect.map(Option.match({
              onNone: () => decision,
              onSome: (body): Adapter.Decision => ({ ...decision, body })
            })),
            Effect.mapError((error) =>
              new Undecidable({
                message: preset === "local" && error.message !== ""
                  ? `the response's body couldn't be read: ${error.message}`
                  : "the response's body couldn't be read"
              })
            ),
            Effect.exit
          )
        })
      )
    type HandlerResult = Exit.Exit<Route.Decision<P>, E> | {
      readonly _tag: "Encoded"
      readonly decision: Exit.Exit<Adapter.Decision, Undecidable>
    }
    const decide = Effect.fnUntraced(
      function*(
        obligation: Adapter.ObligationId,
        paused: Model.PausedRequestEvent,
        changed: Model.ChangedRequest | undefined,
        given: Route.Intercepted
      ) {
        yield* SubscriptionRef.update(hits, (count) => count + 1)
        const request = changed?.seen ?? paused.request
        // Each decision has the route's budget from when it starts, not the deadline in force at `route`
        const fiber = yield* FiberSet.run(
          fibers,
          Effect.provideContext(
            handler(given as Route.Intercepted<P>).pipe(Operation.apart(owner.operation, budget)),
            context
          )
        )
        const exit = yield* Fiber.await(fiber).pipe(
          Effect.flatMap((exit): Effect.Effect<HandlerResult> => {
            const fetched = RouteFetch.decided(given)
            const data = Exit.isSuccess(exit) ? RouteDecision.data(exit.value) : undefined
            // A streamed fulfill can still be reading the host response while encoding the browser decision.
            if (fetched && data?._tag === "Fulfill") {
              return Effect.map(encode(data, paused, changed), (decision) => ({ _tag: "Encoded" as const, decision }))
            }
            // A response change the backend sends with the server's body, which it reads whole first, as Chromium
            // does for one that sets a cookie: the read is part of the decision, within the route's budget. One that
            // outruns it is reported as a route that took too long and continues unchanged, but the browser has
            // begun reading the body, so the page still gets it only once the server finishes it
            if (data?._tag === "ContinueResponse" && paused.phase === "response") {
              return Effect.map(withResponseBody(obligation, data, paused, changed), (decision) => ({
                _tag: "Encoded" as const,
                decision
              }))
            }
            return Effect.succeed(exit)
          }),
          BrowserClock.timeoutOn(clock, Duration.toMillis(budget))
        )
        const failed = (why: string, cause: Cause.Cause<unknown> = Cause.empty) =>
          Handlers.report(
            `${owner.operation}: the route ${pattern} didn't decide ${request.method} ${
              Redaction.describeUrl(request.url, preset)
            }: ${why}, so it continues`,
            cause
          ).pipe(Diagnostics.withPreset(preset), Effect.as({ _tag: "Failed" } as const))
        if (Option.isNone(exit)) {
          yield* Fiber.interrupt(fiber)
          return yield* failed(`it took more than ${Duration.format(budget)}`)
        }
        if (exit.value._tag === "Encoded") {
          const { decision } = exit.value
          if (Exit.isFailure(decision)) return yield* failed("its decision couldn't be made", decision.cause)
          return { _tag: "Decided", decision: decision.value } as const
        }
        // Interrupted by its route's scope closing while it ran: the routes below decide, as they would had it
        // never matched. A handler that interrupted itself gets the default, as for any other failure.
        if (closed && Exit.isFailure(exit.value) && Cause.hasInterruptsOnly(exit.value.cause)) {
          return { _tag: "Fallthrough" } as const
        }
        if (Exit.isFailure(exit.value)) return yield* failed("it failed", exit.value.cause)
        const data = RouteDecision.data(exit.value.value)
        if (data === undefined) return yield* failed("it returned something that isn't a Route decision")
        if (data._tag === "Fallthrough") return { _tag: "Fallthrough" } as const
        if (!RouteDecision.phases[data._tag].includes(paused.phase)) {
          return yield* failed(`its decision, ${data._tag}, isn't one for the ${paused.phase} phase`)
        }
        if (data._tag === "FallthroughWith") {
          const next = yield* changedTo(paused, data.change, changed, preset).pipe(Effect.exit)
          if (Exit.isFailure(next)) return yield* failed("its change couldn't be made", next.cause)
          return { _tag: "Fallthrough", changed: next.value } as const
        }
        const decision = yield* encode(data, paused, changed)
        if (Exit.isFailure(decision)) return yield* failed("its decision couldn't be made", decision.cause)
        return { _tag: "Decided", decision: decision.value } as const
      }
    )
    // Added before its intercept is declared, so no request the intercept pauses misses it
    yield* owner.runtime.model.route(owner.routes, route).pipe(Scope.provide(scope))
    yield* adapter.declare(owner.scope, { _tag: "Intercept", patterns: [covering(resolved)], phases: [phase] }).pipe(
      Scope.provide(scope),
      Effect.mapError((error) => {
        const mapped = Operation.fromAdapter(error, id, owner.runtime.backend)
        // A target that went is TargetGone, as for every operation on it (QUIRKS.md, Q143)
        return mapped._tag !== "Reason" ? mapped.error : fail(mapped.reason)
      }),
      Effect.onError(() => Scope.close(scope, Exit.void))
    )
    const registration: Route.Registration = {
      // A handler still running finishes within its budget, and may fall through to the routes below
      remove: Effect.suspend(() => {
        left = 0
        return close
      }),
      hits: Watchable.make({
        ref: hits,
        project: Option.some,
        ended: () => Option.none(),
        target: owner.target,
        operation: `${owner.operation}.hits.waitFor`
      })
    }
    return registration
  }).pipe(
    Operation.named(owner.operation, {
      attributes: {
        ...Spans.scopeAttributes(owner.scope),
        "browser.route.pattern": snapshot,
        "browser.route.phase": phase
      }
    })
  )
}
