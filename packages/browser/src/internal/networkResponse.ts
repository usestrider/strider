/**
 * The responses a page or a context receives (`NetworkResponse`): which entries a filter takes, and, when the
 * subscription names a body decoder, collecting each body and decoding it as the response is delivered.
 */
import * as ByteSize from "effect/ByteSize"
import type * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type * as Headers from "effect/http/Headers"
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage"
import * as UrlParams from "effect/http/UrlParams"
import * as Inspectable from "effect/Inspectable"
import * as Option from "effect/Option"
import * as Redactable from "effect/Redactable"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as Deadline from "../Deadline.ts"
import type * as Diagnostics from "../Diagnostics.ts"
import type * as MonotonicInstant from "../MonotonicInstant.ts"
import type * as NetworkRequest from "../NetworkRequest.ts"
import * as NetworkResponse from "../NetworkResponse.ts"
import type * as Page from "../Page.ts"
import * as Reason from "../Reason.ts"
import * as Subscription from "../Subscription.ts"
import type * as Target from "../Target.ts"
import type * as Url from "../Url.ts"
import type * as UserContext from "../UserContext.ts"
import * as Access from "./access.ts"
import type * as Adapter from "./adapter.ts"
import * as BaseUrl from "./baseUrl.ts"
import * as BrowserClock from "./browserClock.ts"
import * as EventModule from "./eventModule.ts"
import * as Events from "./events.ts"
import * as Filters from "./filters.ts"
import * as Handles from "./handles.ts"
import type * as Model from "./model.ts"
import * as Operation from "./operation.ts"
import * as Redaction from "./redaction.ts"
import type * as Runtime from "./runtime.ts"

type Target = Page.ObservedPage | UserContext.ObservedUserContext

type AnyFilter = NetworkResponse.Filter & {
  readonly body?: NetworkResponse.BodyDecoder<unknown, unknown, unknown> | "stream" | undefined
}

const subscription = (target: Target, filter: AnyFilter | undefined, operation: string) =>
  Effect.suspend(() => {
    const found = Handles.target(target)
    const method = Filters.among<string>(filter?.method)
    const status = filter?.status
    const statusMatches = (code: NetworkResponse.StatusCode) =>
      status === undefined ? true : typeof status === "function" ? status(code) : code === status
    return Effect.map(Filters.url(operation, filter?.url, BaseUrl.of(found.behind.entry)), (matches) => ({
      found,
      channel: found.behind.entry.events.response,
      accepts: (entry: Events.Entry<Model.ResponseEvent>) =>
        Filters.urlMatches(matches, entry.value.response.url) && method(entry.value.hop.request.method) &&
        statusMatches(entry.value.response.status)
    }))
  })

const deliverResponse = (event: Model.ResponseEvent): NetworkResponse.NetworkResponse => event.response

/** What a filter asks of a response, in words. */
const describe = (filter: AnyFilter | undefined, preset: Diagnostics.Preset) =>
  Filters.described([
    Filters.describeUrl(filter?.url, preset),
    Filters.describeAmong("with method", filter?.method),
    filter?.status === undefined
      ? undefined
      : typeof filter.status === "function"
      ? "whose status a function accepts"
      : `with status ${filter.status}`
  ])

const kind = (
  operation: string,
  filter: AnyFilter | undefined
): Events.Kind<Model.ResponseEvent, NetworkResponse.NetworkResponse> => ({
  operation,
  noun: "a response",
  waitingFor: Events.describe("a response", (preset) => describe(filter, preset)),
  deliver: deliverResponse
})

/** The subscriptions that deliver the response as it is; `next` and `stream` that decode a body are below. */
const plain = EventModule.make<Target, AnyFilter, Model.ResponseEvent, NetworkResponse.NetworkResponse>({
  name: "NetworkResponse",
  noun: "a response",
  describe,
  prepare: (target, filter, operation) =>
    Effect.map(subscription(target, filter, operation), ({ accepts, channel }) => ({
      channel,
      accepts,
      deliver: deliverResponse
    }))
})

export const history = plain.history

const responseError = (url: Url.Url, reason: NetworkResponse.ResponseErrorReason) =>
  new NetworkResponse.ResponseError({ url, reason, diagnostics: Operation.diagnosticsNow() })

const unavailable = (url: Url.Url, why: NetworkResponse.BodyUnavailable["why"], hint: string) =>
  responseError(url, new NetworkResponse.BodyUnavailable({ why, hint }))

const charset = (headers: Headers.Headers) => {
  const match = /charset=([^;]+)/i.exec(headers["content-type"] ?? "")
  try {
    return new TextDecoder(match?.[1]?.trim() ?? "utf-8")
  } catch {
    return new TextDecoder("utf-8")
  }
}

/** A response with its body collected: the response's fields, an `HttpIncomingMessage` over its bytes, and `body`. */
class Captured<B> extends Inspectable.Class
  implements NetworkResponse.CapturedResponse<B>, HttpIncomingMessage.HttpIncomingMessage<NetworkResponse.ResponseError>
{
  readonly [HttpIncomingMessage.TypeId] = HttpIncomingMessage.TypeId
  readonly hop: NetworkRequest.HopId
  readonly url: Url.Url
  readonly status: NetworkResponse.StatusCode
  readonly statusText: string
  readonly httpVersion: Option.Option<string>
  readonly serverAddress: Option.Option<NetworkResponse.ServerAddress>
  readonly securityDetails: Option.Option<NetworkResponse.SecurityDetails>
  readonly headers: Headers.Headers
  readonly headerFields: ReadonlyArray<NetworkRequest.HeaderField>
  readonly servedBy: NetworkResponse.ServedBy
  readonly at: MonotonicInstant.MonotonicInstant
  readonly remoteAddress = Option.none<string>()
  readonly text: Effect.Effect<string>
  readonly json: HttpIncomingMessage.HttpIncomingMessage<NetworkResponse.ResponseError>["json"]
  readonly urlParamsBody: HttpIncomingMessage.HttpIncomingMessage<NetworkResponse.ResponseError>["urlParamsBody"]
  readonly arrayBuffer: Effect.Effect<ArrayBuffer>
  readonly stream: Stream.Stream<Uint8Array>
  readonly body: B

  constructor(response: NetworkResponse.NetworkResponse, bytes: Uint8Array, body: B) {
    super()
    this.body = body
    this.hop = response.hop
    this.url = response.url
    this.status = response.status
    this.statusText = response.statusText
    this.httpVersion = response.httpVersion
    this.serverAddress = response.serverAddress
    this.securityDetails = response.securityDetails
    this.headers = response.headers
    this.headerFields = response.headerFields
    this.servedBy = response.servedBy
    this.at = response.at
    const text = Effect.sync(() => charset(response.headers).decode(bytes))
    this.text = text
    this.json = Effect.flatMap(text, (text) =>
      Effect.try({
        try: () => JSON.parse(text),
        catch: (error) =>
          responseError(
            response.url,
            new NetworkResponse.MalformedBody({ expected: "json", hint: `The body isn't JSON: ${String(error)}` })
          )
      }))
    this.urlParamsBody = Effect.map(text, (text) => UrlParams.fromInput(new URLSearchParams(text)))
    this.arrayBuffer = Effect.sync(() => bytes.slice().buffer)
    this.stream = Stream.suspend(() => Stream.succeed(bytes.slice()))
  }

  [Redactable.symbolRedactable](context: Context.Context<never>): unknown {
    return Redaction.withHeaderFields("NetworkResponse", this, context)
  }

  override toString(): string {
    return `CapturedResponse(${this.url})`
  }

  toJSON(): unknown {
    return HttpIncomingMessage.inspect(this, { _id: "CapturedResponse", url: this.url, status: this.status })
  }
}

/** A response delivered as it arrives, with its body to read as a stream. */
class Streamed extends Inspectable.Class implements NetworkResponse.StreamedResponse {
  readonly hop: NetworkRequest.HopId
  readonly url: Url.Url
  readonly status: NetworkResponse.StatusCode
  readonly statusText: string
  readonly httpVersion: Option.Option<string>
  readonly serverAddress: Option.Option<NetworkResponse.ServerAddress>
  readonly securityDetails: Option.Option<NetworkResponse.SecurityDetails>
  readonly headers: Headers.Headers
  readonly headerFields: ReadonlyArray<NetworkRequest.HeaderField>
  readonly servedBy: NetworkResponse.ServedBy
  readonly at: MonotonicInstant.MonotonicInstant
  readonly body: Stream.Stream<Uint8Array, NetworkResponse.ResponseError>

  constructor(
    response: NetworkResponse.NetworkResponse,
    body: Stream.Stream<Uint8Array, NetworkResponse.ResponseError>
  ) {
    super()
    this.body = body
    this.hop = response.hop
    this.url = response.url
    this.status = response.status
    this.statusText = response.statusText
    this.httpVersion = response.httpVersion
    this.serverAddress = response.serverAddress
    this.securityDetails = response.securityDetails
    this.headers = response.headers
    this.headerFields = response.headerFields
    this.servedBy = response.servedBy
    this.at = response.at
  }

  [Redactable.symbolRedactable](context: Context.Context<never>): unknown {
    return Redaction.withHeaderFields("NetworkResponse", this, context)
  }

  override toString(): string {
    return `StreamedResponse(${this.url})`
  }

  toJSON(): unknown {
    return { _id: "StreamedResponse", url: this.url, status: this.status }
  }
}

/** Why the adapter couldn't hand a body over. */
const bodyError = (runtime: Runtime.Runtime, url: Url.Url, error: Adapter.AdapterError | Deadline.Timeout) =>
  Deadline.isTimeout(error)
    ? unavailable(url, "streaming", "The browser didn't hand the body over before the deadline")
    // The browser followed it, whatever its headers say: the backend keeps only the last hop's body
    : error.reason._tag === "Unsupported" && error.reason.capability === "body.redirect"
    ? unavailable(url, "redirect", "A redirect hop has no body; its next hop has one")
    : error.reason._tag === "Unsupported" && error.reason.capability === "body.failed"
    ? unavailable(url, "failed", `The request failed after its response started: ${error.message}`)
    : error.reason._tag === "Unsupported" && error.reason.capability === "body.overLimit"
    ? unavailable(url, "overLimit", error.reason.hint)
    : error.reason._tag === "Unsupported" && error.reason.capability === "body.undecodable"
    ? unavailable(url, "failed", error.reason.hint)
    : error.reason._tag === "Unsupported" &&
        ["body.notCollected", "network.responseBody.fromCache"].includes(error.reason.capability)
    ? unavailable(url, "notCollected", error.reason.hint)
    : error.reason._tag === "Unsupported" &&
        ["body.forgotten", "body.evicted", "body.refused"].includes(error.reason.capability)
    ? unavailable(url, "evicted", error.reason.hint)
    : error.reason._tag === "Unsupported" && error.reason.capability === "network.responseBody.terminalRedirect"
    ? responseError(url, new Reason.Unsupported({ ...error.reason, backend: runtime.backend }))
    : unavailable(
      url,
      "evicted",
      `The browser no longer has it, as when the page has navigated away from it: ${error.message}`
    )

/** A hop's body as the backend receives it, chunk by chunk, failing once more than `limit` bytes have come. */
const bodyChunks = (
  runtime: Runtime.Runtime,
  chunks: NonNullable<Adapter.AdapterConnection["responseBodyChunks"]>,
  { hop, response }: Model.ResponseEvent,
  limit: number
): Stream.Stream<Uint8Array, NetworkResponse.ResponseError> => {
  const url = response.url
  if (response.status >= 300 && response.status < 400 && response.headers["location"] !== undefined) {
    return Stream.fail(unavailable(url, "redirect", "A redirect hop has no body; its next hop has one"))
  }
  return Stream.suspend(() => {
    // A route's content, as `bodyBytes` reads it
    const given = Option.flatMap(hop.fulfilled, runtime.model.adapter.fulfilledContent)
    if (Option.isSome(given)) {
      const bytes = given.value
      return bytes.length > limit
        ? Stream.fail(unavailable(url, "overLimit", `The body is ${bytes.length} bytes, over BodyLimit's ${limit}`))
        : Stream.succeed(bytes)
    }
    let read = 0
    return chunks(response.hop).pipe(
      Stream.mapError((error) => bodyError(runtime, url, error)),
      Stream.mapEffect((chunk) => {
        read += chunk.length
        return read > limit
          ? Effect.fail(unavailable(url, "overLimit", `The body is over BodyLimit's ${limit} bytes`))
          : Effect.succeed(chunk)
      })
    )
  })
}

/**
 * A finished hop's body length to hold to `BodyLimit` before the browser is asked for the body: what the backend
 * counts, or for a route's content that the adapter doesn't have, which has no transfer to count, the length the
 * route gave, as the browser holds it. With neither, the body is held to the limit as read.
 */
export const sizeBeforeRead = (
  hop: Model.HopEntry,
  end: Extract<Model.HopEnd, { readonly _tag: "Finished" }>
): Option.Option<number> => Option.orElse(end.bodyBytes, () => Option.map(hop.fulfilled, ({ body }) => body.length))

/**
 * A hop's body, once the hop ends: its bytes, or why there are none. `wait` bounds the wait for the hop's end, when it
 * is given.
 */
const bodyBytes = Effect.fnUntraced(function*(
  runtime: Runtime.Runtime,
  { hop, response }: Model.ResponseEvent,
  limit: number,
  wait: Option.Option<Duration.Duration>
) {
  const url = response.url
  if (response.status >= 300 && response.status < 400 && response.headers["location"] !== undefined) {
    return yield* Effect.fail(unavailable(url, "redirect", "A redirect hop has no body; its next hop has one"))
  }
  const overLimit = (bytes: number) =>
    Effect.fail(unavailable(url, "overLimit", `The body is ${bytes} bytes, over BodyLimit's ${limit}`))
  const ended = yield* Option.match(wait, {
    onNone: () => Effect.map(Deferred.await(hop.end), Option.some),
    // On the browser's clock, which TestClock doesn't move (QUIRKS.md, Q235)
    onSome: (duration) => Deferred.await(hop.end).pipe(BrowserClock.timeoutOption(Duration.toMillis(duration)))
  })
  if (Option.isNone(ended)) {
    return yield* Effect.fail(unavailable(
      url,
      "streaming",
      `The response didn't finish loading within ${Duration.format(Option.getOrThrow(wait))}, as a stream doesn't`
    ))
  }
  // A route's content, where the adapter sent it, however the hop ended: the browser doesn't always keep a body
  // it was handed, and the page cancels some loads answered with an error status, as a stylesheet's
  const given = Option.flatMap(hop.fulfilled, runtime.model.adapter.fulfilledContent)
  if (Option.isSome(given)) {
    const bytes = given.value
    return bytes.length > limit ? yield* overLimit(bytes.length) : bytes
  }
  const end = ended.value
  if (end._tag === "Failed") {
    return yield* Effect.fail(
      unavailable(url, "failed", `The request failed after its response started: ${end.error}`)
    )
  }
  if (end._tag === "Forgotten") {
    return yield* Effect.fail(unavailable(url, "evicted", "Too many requests were in flight to keep this one"))
  }
  const size = sizeBeforeRead(hop, end)
  if (Option.isSome(size) && size.value > limit) return yield* overLimit(size.value)
  const bytes = yield* runtime.model.adapter.responseBody(response.hop).pipe(
    Effect.mapError((error) => bodyError(runtime, url, error))
  )
  if (Option.isNone(size) && bytes.length > limit) return yield* overLimit(bytes.length)
  return bytes
})

/**
 * Delivers a response with its body: once its hop ends, the bytes, then the decoder, with the requirements
 * captured when it subscribed. `wait` bounds the wait for the hop's end, when it is given.
 */
const delivery = <B, DE, DR>(
  runtime: Runtime.Runtime,
  grant: Option.Option<Access.Grant>,
  decoder: NetworkResponse.BodyDecoder<B, DE, DR>,
  context: Context.Context<DR>,
  limit: number,
  wait: Option.Option<Duration.Duration>
): Events.Delivery<
  Model.ResponseEvent,
  NetworkResponse.CapturedResponse<B>,
  DE | NetworkResponse.ResponseError | Target.TargetGone
> => ({
  deliver: Effect.fnUntraced(function*(event) {
    yield* Access.check(grant)
    const { response } = event
    // A stream of server-sent events never finishes, so neither does its body (QUIRKS.md, Q40)
    if (/^text\/event-stream\b/i.test(response.headers["content-type"] ?? "")) {
      return yield* Effect.fail(
        unavailable(response.url, "streaming", "The response is a stream of server-sent events, which never finishes")
      )
    }
    const bytes = yield* bodyBytes(runtime, event, limit, wait)
    const message = new Captured(response, bytes, undefined)
    const body = yield* Effect.provideContext(decoder(message), context)
    return new Captured(response, bytes, body)
  }),
  unfinished: ({ response }, preset) =>
    `A response from ${Redaction.describeUrl(response.url, preset)} matched, but its body hadn't finished loading`
})

/**
 * Delivers a response as it arrives, with its body as a stream: the backend's chunks where it reports them
 * (`network.bodyChunks`), otherwise the whole body as one chunk once the hop ends. Reading it waits on nothing but
 * the body, so no deadline bounds it.
 */
const streamedDelivery = (
  runtime: Runtime.Runtime,
  grant: Option.Option<Access.Grant>,
  limit: number,
  released: Deferred.Deferred<void>
): Events.Delivery<Model.ResponseEvent, NetworkResponse.StreamedResponse, Target.TargetGone> => ({
  deliver: (event) =>
    Effect.as(
      Access.check(grant),
      new Streamed(
        event.response,
        (runtime.model.adapter.responseBodyChunks === undefined
          ? Stream.fromEffect(bodyBytes(runtime, event, limit, Option.none()))
          : bodyChunks(runtime, runtime.model.adapter.responseBodyChunks, event, limit)).pipe(
            // The body is kept for the subscription: once its scope closes, or its access is released, a read is
            // refused and one under way ends
            Stream.interruptWhen(Effect.andThen(
              Deferred.await(released),
              Effect.fail(unavailable(
                event.response.url,
                "released",
                "The subscription's scope has closed or its access was released, and its bodies are kept only while both last"
              ))
            ))
          )
      )
    ),
  unfinished: ({ response }, preset) =>
    `A response from ${Redaction.describeUrl(response.url, preset)} matched, but wasn't delivered`
})

/** Declares body collection for the target in the caller's scope, before the subscription returns. */
const collect = (
  found: ReturnType<typeof Handles.target>,
  operation: string,
  limit: number,
  streamed = false
): Effect.Effect<void, Subscription.SubscriptionError | Target.TargetGone | Deadline.Timeout, Scope.Scope> => {
  const { runtime, entry } = found.behind
  const scope: Adapter.DeclarationScope = found._tag === "Page"
    ? { _tag: "Page", page: (entry as Model.PageEntry).id }
    : { _tag: "UserContext", context: (entry as Model.ContextEntry).id }
  return runtime.model.adapter.declare(scope, {
    _tag: "BodyCollection",
    bodies: ["response"],
    maxBytes: limit,
    ...(streamed ? { streamed: true as const } : {})
  }).pipe(
    Effect.asVoid,
    Effect.mapError((error) => {
      const id = Operation.idNow()
      const mapped = Operation.fromAdapter(error, id, runtime.backend)
      return mapped._tag === "Timeout" || mapped._tag === "Gone" ? mapped.error : new Subscription.SubscriptionError({
        operation,
        reason: mapped.reason,
        diagnostics: Operation.diagnostics(id)
      })
    })
  )
}

export const next = (
  target: Target,
  filter: AnyFilter,
  where?: Subscription.Where<any, unknown, unknown>
) => {
  const decoder = filter.body
  if (decoder === undefined) return plain.next(target, filter, where)
  return Effect.flatMap(
    subscription(target, filter, "NetworkResponse.next"),
    ({ accepts, channel, found }) =>
      Access.bound(
        found.behind.grant,
        Effect.gen(function*() {
          const limit = ByteSize.toNumberUnsafe(yield* NetworkResponse.BodyLimit)
          yield* collect(found, "NetworkResponse.next", limit, decoder === "stream")
          const released = yield* Deferred.make<void>()
          yield* Scope.addFinalizer(yield* Effect.scope, Deferred.succeed(released, undefined))
          const context = yield* Effect.context<unknown>()
          return yield* Events.next(
            kind("NetworkResponse.next", filter) as unknown as Events.Kind<
              Model.ResponseEvent,
              NetworkResponse.CapturedResponse<unknown>
            >,
            channel,
            accepts,
            where,
            (decoder === "stream"
              ? streamedDelivery(found.behind.runtime, found.behind.grant, limit, released)
              : delivery(
                found.behind.runtime,
                found.behind.grant,
                decoder,
                context,
                limit,
                Option.none()
              )) as Events.Delivery<
                Model.ResponseEvent,
                NetworkResponse.CapturedResponse<unknown>,
                unknown
              >
          )
        })
      )
  ).pipe(Operation.named("NetworkResponse.next"))
}

export const stream = (
  target: Target,
  filter?: AnyFilter,
  where?: Subscription.Where<any, unknown, unknown>
) => {
  const decoder = filter?.body
  if (decoder === undefined) return plain.stream(target, filter, where)
  return Effect.flatMap(
    subscription(target, filter, "NetworkResponse.stream"),
    ({ accepts, channel, found }) =>
      Access.bound(
        found.behind.grant,
        Effect.gen(function*() {
          const limit = ByteSize.toNumberUnsafe(yield* NetworkResponse.BodyLimit)
          const budget = yield* Deadline.DefaultBudget
          yield* collect(found, "NetworkResponse.stream", limit, decoder === "stream")
          // Body reads run in the consumer's fiber, which closing the subscription's scope doesn't reach. That scope
          // closes with the caller's or when the grant is released.
          const released = yield* Deferred.make<void>()
          yield* Scope.addFinalizer(yield* Effect.scope, Deferred.succeed(released, undefined))
          const context = yield* Effect.context<unknown>()
          const events = yield* Events.stream(
            kind("NetworkResponse.stream", filter) as unknown as Events.Kind<
              Model.ResponseEvent,
              NetworkResponse.CapturedResponse<unknown>
            >,
            channel,
            accepts,
            where,
            (decoder === "stream"
              ? streamedDelivery(found.behind.runtime, found.behind.grant, limit, released)
              : delivery(
                found.behind.runtime,
                found.behind.grant,
                decoder,
                context,
                limit,
                Option.some(budget)
              )) as Events.Delivery<
                Model.ResponseEvent,
                NetworkResponse.CapturedResponse<unknown>,
                unknown
              >
          )
          return events.pipe(Stream.interruptWhen(Deferred.await(released)))
        })
      )
  )
}
