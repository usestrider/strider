/** The host exchange for a request-phase route. */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as Headers from "effect/http/Headers"
import * as HttpBody from "effect/http/HttpBody"
import * as HttpClient from "effect/http/HttpClient"
import type * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import type * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as UrlParams from "effect/http/UrlParams"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as Diagnostics from "../Diagnostics.ts"
import * as NetworkRequest from "../NetworkRequest.ts"
import * as Reason from "../Reason.ts"
import * as Route from "../Route.ts"
import * as Target from "../Target.ts"
import type * as Url from "../Url.ts"
import * as UserContext from "../UserContext.ts"
import * as Operation from "./operation.ts"
import * as Redaction from "./redaction.ts"
import type { Owner } from "./routes.ts"
import * as Urls from "./urls.ts"

/** Shared by the handles of a request-phase registration. */
export interface Source {
  readonly owner: Owner
  readonly pattern: Redaction.RoutePattern
  readonly registrationScope: Scope.Scope
  readonly routeScope: Scope.Scope
}

const release = (scope: Scope.Closeable) => Scope.close(scope, Exit.void)

let sourceOf: (handle: Route.RequestPhase) => Source | undefined
let openResponseScope: (handle: Route.RequestPhase) => Scope.Closeable | undefined

/** Stops new exchanges and tells the decision whether it may be reading a host response. */
export let decided: (handle: Route.Intercepted) => boolean

/** Encoding a fulfill may still need the response after the handler returns. */
export let releaseResponses: (handle: Route.Intercepted) => Effect.Effect<void>

/** A handle belongs to the route deciding it. Its host-response scope starts with the first exchange. */
export class RequestHandle implements Route.RequestPhase {
  readonly phase = "request"
  readonly request: Route.RequestPhase["request"]
  readonly requestBody: Route.RequestPhase["requestBody"]
  #source: Source | undefined
  #responses: Scope.Closeable | undefined

  constructor(request: Route.RequestPhase["request"], requestBody: Route.RequestPhase["requestBody"], source: Source) {
    this.request = request
    this.requestBody = requestBody
    this.#source = source
  }

  static {
    // Only the route implementation can reach the owning context through the handle.
    sourceOf = (handle) => handle instanceof RequestHandle && #source in handle ? handle.#source : undefined
    openResponseScope = (handle) => {
      if (!(handle instanceof RequestHandle)) return undefined
      const source = handle.#source
      return source === undefined || source.routeScope.state._tag === "Closed"
        ? undefined
        : handle.#responses ??= Scope.forkUnsafe(source.routeScope)
    }
    decided = (handle) => {
      if (!(handle instanceof RequestHandle)) return false
      handle.#source = undefined
      return handle.#responses !== undefined
    }
    releaseResponses = (handle) => {
      if (!(handle instanceof RequestHandle)) return Effect.void
      handle.#source = undefined
      const responses = handle.#responses
      handle.#responses = undefined
      return responses === undefined ? Effect.void : release(responses)
    }
  }
}

const validUrl = (url: URL | undefined): url is URL =>
  url !== undefined && (url.protocol === "http:" || url.protocol === "https:") && url.username === "" &&
  url.password === ""

const remove = (request: HttpClientRequest.HttpClientRequest, names: ReadonlyArray<string>) => {
  for (const name of names) request = HttpClientRequest.removeHeader(request, name)
  return request
}

const notForwarded = [
  "connection",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade"
]
const originHeaders = ["authorization", "baggage", "cookie", "cookie2"]

const redirect = (status: number) =>
  status === 301 || status === 302 || status === 303 || status === 307 || status === 308

const basicChallenge = (header: string | undefined) =>
  // Commas in a quoted string belong to its challenge's parameters.
  header?.match(/(?:[^",]|"(?:[^"\\]|\\.)*")+/g)?.some((part) => /^\s*Basic(?:\s+(?!\s*=)|\s*$)/i.test(part)) === true

const responseFor = (
  response: HttpClientResponse.HttpClientResponse,
  encoding: Route.FetchOptions["responseBodyEncoding"]
): HttpClientResponse.HttpClientResponse => {
  const contentEncoding = response.headers["content-encoding"]
  if (
    encoding === "encoded" || contentEncoding === undefined || contentEncoding.trim().toLowerCase() === "identity" ||
    response.request.method === "HEAD" || response.status < 200 ||
    response.status === 204 || response.status === 205 || response.status === 304
  ) return response
  // Keep body operations on the transport's response, including its caches and cancellation.
  const headers = Headers.removeMany(response.headers, ["content-encoding", "content-length"])
  const view: HttpClientResponse.HttpClientResponse = Object.create(response, { headers: { value: headers } })
  return new Proxy(view, {
    get(target, key, receiver) {
      if (key === "headers" || key === "pipe") return Reflect.get(target, key, receiver)
      const value: unknown = Reflect.get(response, key, response)
      return typeof value === "function" ? value.bind(response) : value
    }
  })
}

const invalid = (input: string, expected: string, hint: string) => new Reason.InvalidInput({ input, expected, hint })

export const fetch = (paused: Route.RequestPhase, options?: Route.FetchOptions) =>
  Effect.suspend(() => {
    const source = sourceOf(paused)
    const fail = Effect.fnUntraced(function*(reason: Route.RouteErrorReason) {
      const preset = yield* Diagnostics.CurrentPreset
      const pattern = source === undefined ? "<request phase>" : Redaction.routePattern(source.pattern, preset)
      const error = new Route.RouteError({
        pattern: pattern as Url.Pattern,
        reason,
        diagnostics: Operation.diagnostics(Operation.idNow())
      })
      if (source === undefined) return yield* Effect.fail(error)
      return yield* Effect.fail(Redaction.withErrorMessage(
        error,
        (p) => `${Redaction.routePattern(source.pattern, p)}: ${reason.message}`,
        preset
      ))
    })
    return Effect.gen(function*() {
      if (source === undefined) {
        return yield* fail(
          invalid("paused", "a request paused in its route handler", "The route is no longer deciding this request")
        )
      }
      const { owner, registrationScope } = source
      const gone = Effect.flatMap(Deferred.await(owner.routes.closed), (reason) =>
        Effect.fail(
          new Target.TargetGone({
            target: owner.target,
            reason,
            diagnostics: Operation.diagnostics(Operation.idNow())
          })
        ))
      if (yield* Deferred.isDone(owner.routes.closed)) return yield* gone
      const entry = "contextEntry" in owner.routes ? owner.routes.contextEntry : owner.routes
      const policy = entry.routeFetchPolicy
      if (policy === undefined || policy === "unverified" || policy === "proxy" || policy === "tls") {
        return yield* fail(
          new Reason.Unsupported({
            capability: "interception.fetch.networkPolicy",
            backend: owner.runtime.backend,
            hint: policy === "proxy" ?
              "The host HTTP client cannot honor the context's proxy"
              : policy === "tls" ?
              "The host HTTP client cannot honor the context's TLS settings"
              : "This connection cannot verify the context's inherited network settings"
          })
        )
      }
      const limit = options?.maxRedirects ?? 20
      if (!Number.isSafeInteger(limit) || limit < 0) {
        return yield* fail(
          invalid("maxRedirects", "a non-negative safe integer", "Use zero to return the first response")
        )
      }

      const bytes = yield* paused.requestBody
      const client = yield* HttpClient.HttpClient
      const { headers, ...init } = Option.getOrUndefined(yield* Effect.serviceOption(FetchHttpClient.RequestInit)) ?? {}
      const defaults = Headers.fromInput(headers as Headers.Input | undefined)
      // A WebSocket's handshake, which Firefox pauses, is requested from the host by the URL it is sent to
      const browserRequest = HttpClientRequest.setUrl(
        NetworkRequest.toHttpClientRequest(paused.request),
        Urls.httpScheme(paused.request.url)
      )
      const original = HttpClientRequest.setHeaders(browserRequest, Headers.merge(defaults, browserRequest.headers))
      const withBody = Option.isSome(bytes)
        ? HttpClientRequest.bodyUint8Array(original, bytes.value, original.headers["content-type"])
        : HttpClientRequest.removeHeader(original, "content-length")
      const prepared = remove(withBody, ["cookie", "cookie2"])
      let next = options?.change?.(prepared) ?? prepared
      const first = Option.getOrUndefined(HttpClientRequest.toUrl(next))
      if (!validUrl(first)) {
        return yield* fail(invalid("change", "an HTTP(S) URL without credentials", "The host request URL is invalid"))
      }
      const originalOrigin = URL.parse(Urls.httpScheme(paused.request.url))?.origin
      const changedOrigin = first.origin !== originalOrigin
      const connection = next.headers.connection?.split(",").map((name) => name.trim().toLowerCase()) ?? []
      next = remove(next, [
        ...notForwarded,
        ...connection,
        ...originHeaders.filter((name) => changedOrigin && next.headers[name] === prepared.headers[name])
      ])
      const singleHop = HttpClient.makeWith(
        (
          request: Effect.Effect<
            HttpClientRequest.HttpClientRequest,
            HttpClientError.HttpClientError | Route.RouteError
          >
        ) => Effect.flatMap(request, (prepared) => client.postprocess(Effect.succeed(prepared))),
        (request) =>
          Effect.flatMap(client.preprocess(request), (prepared) => {
            const expected = Option.getOrUndefined(HttpClientRequest.toUrl(request))
            const actual = Option.getOrUndefined(HttpClientRequest.toUrl(prepared))
            return actual?.href === expected?.href
              ? Effect.succeed(prepared)
              : fail(invalid("HttpClient", "a client that sends the requested URL", "Set the destination with change"))
          })
      )
      const wrapped = HttpClient.withScope(UserContext.withCookies(singleHop, owner.context))
      const callerScope = yield* Effect.scope
      const record = yield* Operation.record
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function*() {
          const handlerScope = openResponseScope(paused)
          if (handlerScope === undefined) {
            return yield* fail(
              invalid("paused", "a request paused in its route handler", "The route is no longer deciding this request")
            )
          }
          const fetchScope = yield* Scope.fork(callerScope === registrationScope ? handlerScope : callerScope)
          if (callerScope !== registrationScope) {
            yield* Scope.addFinalizer(handlerScope, release(fetchScope))
          }
          const exchanges = Effect.gen(function*() {
            let count = 0
            let authenticated = false
            let url = first
            while (true) {
              const hop = yield* Scope.fork(fetchScope)
              const response = yield* wrapped.execute(next).pipe(
                Scope.provide(hop),
                Effect.provideService(FetchHttpClient.RequestInit, { ...init, redirect: "manual" })
              )
              if (
                typeof policy === "object" && !authenticated && response.status === 401 &&
                next.headers.authorization === undefined &&
                (policy.origin === undefined || policy.origin === url.origin) &&
                basicChallenge(response.headers["www-authenticate"])
              ) {
                authenticated = true
                next = HttpClientRequest.basicAuth(next, policy.username, policy.password)
                yield* release(hop)
                continue
              }
              const location = response.headers.location
              if (limit === 0 || location === undefined || !redirect(response.status)) {
                return responseFor(response, options?.responseBodyEncoding)
              }
              yield* release(hop)
              if (count === limit) {
                return yield* fail(
                  invalid(
                    "maxRedirects",
                    "a limit that covers the redirect chain",
                    "The host request exceeded its redirect limit"
                  )
                )
              }
              const destination = URL.parse(location, url) ?? undefined
              if (!validUrl(destination)) {
                return yield* fail(
                  invalid(
                    "Location",
                    "an HTTP(S) URL without credentials",
                    "A host redirect had an invalid destination"
                  )
                )
              }
              const rewrite = (response.status === 303 && next.method !== "GET" && next.method !== "HEAD") ||
                ((response.status === 301 || response.status === 302) && next.method === "POST")
              if (rewrite) {
                next = remove(HttpClientRequest.setBody(HttpClientRequest.setMethod(next, "GET"), HttpBody.empty), [
                  "content-encoding",
                  "content-language",
                  "content-location"
                ])
              }
              destination.hash = ""
              next = HttpClientRequest.makeWith(
                next.method,
                destination.href,
                UrlParams.empty,
                Option.none(),
                next.headers,
                next.body
              )
              next = remove(next, ["cookie", "cookie2"])
              if (destination.origin !== url.origin) {
                for (const name of originHeaders) next = HttpClientRequest.removeHeader(next, name)
              }
              url = destination
              count++
            }
          })
          return yield* restore(record.bound(Effect.raceFirst(gone, exchanges))).pipe(
            Effect.onExit((exit) => Exit.isFailure(exit) ? release(fetchScope) : Effect.void)
          )
        })
      )
    }).pipe(Operation.named("Route.fetch", {
      attributes: source === undefined ? undefined : source.owner.scope._tag === "Page"
        ? { "browser.page.id": source.owner.scope.page }
        : source.owner.scope._tag === "UserContext"
        ? { "browser.context.id": source.owner.scope.context }
        : undefined
    }))
  })
