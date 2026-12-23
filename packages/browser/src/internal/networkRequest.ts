import * as ByteSize from "effect/ByteSize"
import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage"
import * as UrlParams from "effect/http/UrlParams"
import * as Inspectable from "effect/Inspectable"
import * as Redactable from "effect/Redactable"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as Reason from "../Reason.ts"
import * as Subscription from "../Subscription.ts"
import type * as Url from "../Url.ts"
import * as Access from "./access.ts"
import * as Adapter from "./adapter.ts"
import * as BaseUrl from "./baseUrl.ts"
import * as Events from "./events.ts"
import type * as Model from "./model.ts"
import type * as Runtime from "./runtime.ts"
import * as SentHeaders from "./sentHeaders.ts"
/**
 * The requests a page or a context makes (`NetworkRequest`): which entries a filter takes, and the headers the
 * browser sent.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Filter from "effect/Filter"
import type * as Headers from "effect/http/Headers"
import * as Option from "effect/Option"
import * as Deadline from "../Deadline.ts"
import type * as Diagnostics from "../Diagnostics.ts"
import * as NetworkRequest from "../NetworkRequest.ts"
import type * as NetworkResponse from "../NetworkResponse.ts"
import type * as Page from "../Page.ts"
import type * as UserContext from "../UserContext.ts"
import * as EventModule from "./eventModule.ts"
import * as Filters from "./filters.ts"
import * as Handles from "./handles.ts"
import * as HeaderFields from "./headerFields.ts"
import * as Operation from "./operation.ts"
import * as Sizes from "./requestSizes.ts"
import * as Timing from "./requestTiming.ts"

/** What a filter asks of a request, in words. */
const describe = (filter: NetworkRequest.Filter | undefined, preset: Diagnostics.Preset) =>
  Filters.described([
    Filters.describeUrl(filter?.url, preset),
    Filters.describeAmong("with method", filter?.method),
    Filters.describeAmong("of type", filter?.resourceType)
  ])

const plain = EventModule.make<
  Page.ObservedPage | UserContext.ObservedUserContext,
  NetworkRequest.Filter,
  NetworkRequest.NetworkRequest,
  NetworkRequest.NetworkRequest
>({
  name: "NetworkRequest",
  noun: "a request",
  describe,
  prepare: (target, filter, operation) => {
    const channel = Handles.target(target).behind.entry.events.request
    const method = Filters.among<string>(filter?.method)
    const resourceType = Filters.among(filter?.resourceType)
    return Effect.map(
      Filters.url(operation, filter?.url, BaseUrl.of(Handles.target(target).behind.entry)),
      (matches) => ({
        channel,
        accepts: (entry) =>
          Filters.urlMatches(matches, entry.value.url) && method(entry.value.method) &&
          resourceType(entry.value.resourceType),
        deliver: (request) => request
      })
    )
  }
})

/** The headers the browser sent for a request, once it has said which. */
export const headersSent = (
  target: Page.ObservedPage | UserContext.ObservedUserContext,
  request: NetworkRequest.NetworkRequest
): Effect.Effect<Headers.Headers, Deadline.Timeout> =>
  Effect.gen(function*() {
    const { runtime } = Handles.target(target as Page.Page | UserContext.UserContext).behind
    const record = yield* Operation.record
    const kept = runtime.model.hop(request.hop)
    let hop: Model.HopEntry
    if (Option.isSome(kept)) hop = kept.value
    else {
      // A route's request can reach its handler before the browser reports the request itself
      const issued = runtime.model.issuedHop(request.hop)
      if (Option.isNone(issued)) return request.headers
      const settled = yield* record.bound(
        Deferred.await(issued.value),
        () => Option.some("The browser hadn't reported the request by the deadline"),
        "waitingForEvent"
      )
      if (settled._tag === "Withdrawn") return request.headers
      hop = settled.hop
    }
    yield* record.bound(
      Deferred.await(hop.sentKnown),
      () => Option.some("The browser hadn't said which headers it sent by the deadline"),
      "waitingForEvent"
    )
    return HeaderFields.headersOf(SentHeaders.of(hop, yield* hop.state.get))
  }).pipe(Operation.named("NetworkRequest.headersSent", { attributes: { "browser.hop.id": request.hop } }))

/** The request as a route's changes sent it, once the browser took them. */
export const continued = (
  target: Page.ObservedPage | UserContext.ObservedUserContext,
  request: NetworkRequest.NetworkRequest
): Effect.Effect<Option.Option<NetworkRequest.Continued>> =>
  Effect.gen(function*() {
    const { runtime } = Handles.target(target as Page.Page | UserContext.UserContext).behind
    const hop = runtime.model.hop(request.hop)
    if (Option.isNone(hop)) return Option.none()
    return Option.map((yield* hop.value.state.get).continued, ({ body, headers, method, url }) =>
      new NetworkRequest.Continued({
        url,
        method,
        headers: Option.match(headers, {
          onNone: () =>
            hop.value.request.headers,
          onSome: (given) => HeaderFields.headersOf(HeaderFields.fieldsOf(given))
        }),
        // A copy, so a caller's change to it isn't what a HAR records
        body: Option.map(body, (bytes) => bytes.slice())
      }))
  }).pipe(Operation.named("NetworkRequest.continued", { attributes: { "browser.hop.id": request.hop } }))

export const history = plain.history

type Target = Page.ObservedPage | UserContext.ObservedUserContext

type BodyFilter = NetworkRequest.Filter & {
  readonly body?: NetworkRequest.BodyDecoder<unknown, unknown, unknown> | undefined
}

const otherOwner = "Read it through the page or context that observed it"

const requestUnavailableHints: Record<NetworkRequest.RequestUnavailable["why"], string> = {
  notRetained:
    "Strider no longer holds this request; a snapshot, a decoded copy, or an evicted request has no live state",
  foreignTarget: otherOwner,
  ownerLost: "Its page, context, frame, worker, or browser connection is gone",
  timingNotEnabled: "Create the context with `requestTiming: true` to collect timings",
  sizesNotEnabled: "Create the context with `requestSizes: true` to collect sizes"
}

/** `NetworkRequest.response`'s hints: it fails only while no response is known. */
const responseWaitHints: Record<NetworkRequest.ResponseUnavailable["why"], string> = {
  evicted: "Strider's bounded request index no longer retains this request; acquire the wait sooner",
  foreignTarget: otherOwner,
  released: "The scope that acquired the response closed; wait for it inside that scope",
  targetClosed: "The page or context closed, or the browser connection was lost, before the request had a response"
}

/** `NetworkRequest.end`'s hints: it can fail after a response arrived, until the request ends. */
const endWaitHints: Record<NetworkRequest.ResponseUnavailable["why"], string> = {
  evicted: "Strider's bounded request index no longer retains this request; acquire the wait sooner",
  foreignTarget: otherOwner,
  released: "The scope that acquired the end closed; wait for it inside that scope",
  targetClosed: "The page or context closed, or the browser connection was lost, before the request ended"
}

const redirectUnavailableHints: Record<NetworkRequest.RedirectUnavailable["why"], string> = {
  evicted: "Strider no longer holds this request or its neighbor in the chain",
  foreignTarget: otherOwner,
  unavailable: "The request was reconstructed, or the browser never reported what the link needs",
  released: "The scope that acquired the chain closed; read it inside that scope",
  targetClosed: "The page, context, or browser connection closed"
}

const redirectUnknownHints: Record<NetworkRequest.RedirectUnknown["why"], string> = {
  inFlight: "The request hasn't ended; read the link again once it has",
  completedRedirect: "The browser didn't report what followed the redirect"
}

const requestError = (request: NetworkRequest.NetworkRequest, reason: NetworkRequest.RequestErrorReason) =>
  new NetworkRequest.RequestError({
    hop: request.hop,
    url: request.url,
    reason,
    diagnostics: Operation.diagnosticsNow()
  })

/** Owned decoder input. Native WebKit text is never presented as original bytes. */
class Message extends Inspectable.Class
  implements HttpIncomingMessage.HttpIncomingMessage<NetworkRequest.RequestError>
{
  readonly [HttpIncomingMessage.TypeId] = HttpIncomingMessage.TypeId
  readonly remoteAddress = Option.none<string>()
  readonly headers: Headers.Headers
  readonly headerFields: ReadonlyArray<NetworkRequest.HeaderField>
  readonly text: Effect.Effect<string>
  readonly json: HttpIncomingMessage.HttpIncomingMessage<NetworkRequest.RequestError>["json"]
  readonly urlParamsBody: Effect.Effect<UrlParams.UrlParams>
  readonly arrayBuffer: Effect.Effect<ArrayBuffer, NetworkRequest.RequestError>
  readonly stream: Stream.Stream<Uint8Array, NetworkRequest.RequestError>

  constructor(
    request: NetworkRequest.NetworkRequest,
    body: Extract<Adapter.RequestBody, { _tag: "Bytes" | "ReportedText" }>
  ) {
    super()
    this.headers = request.headers
    this.headerFields = request.headerFields
    const bytes = body._tag === "Bytes" ? body.bytes.slice() : undefined
    const unavailable = requestError(
      request,
      new NetworkRequest.BodyUnavailable({
        why: "unsupportedRepresentation",
        hint: "The browser reports text, not the original request bytes"
      })
    )
    this.arrayBuffer = bytes === undefined ? Effect.fail(unavailable) : Effect.sync(() => bytes.slice().buffer)
    this.stream = bytes === undefined ? Stream.fail(unavailable) : Stream.suspend(() => Stream.succeed(bytes.slice()))
    this.text = Effect.sync(() => {
      if (body._tag === "ReportedText") return body.text
      const charset =
        /charset=([^;]+)/i.exec(request.headers["content-type"] ?? "")?.[1]?.trim().replace(/^"|"$/g, "") ?? "utf-8"
      let decoder: TextDecoder
      try {
        decoder = new TextDecoder(charset)
      } catch {
        decoder = new TextDecoder("utf-8")
      }
      return decoder.decode(bytes)
    })
    this.json = Effect.flatMap(this.text, (text) =>
      Effect.try({
        try: () => JSON.parse(text),
        catch: () =>
          requestError(
            request,
            new NetworkRequest.MalformedBody({ expected: "json", hint: "The collected body is not valid JSON" })
          )
      }))
    this.urlParamsBody = Effect.map(this.text, (text) => UrlParams.fromInput(new URLSearchParams(text)))
  }

  toJSON(): unknown {
    return { _id: "RequestBody" }
  }
}

class Captured<B> extends Inspectable.Class implements NetworkRequest.CapturedRequest<B> {
  readonly hop: NetworkRequest.HopId
  readonly method: NetworkRequest.NetworkRequest["method"]
  readonly url: NetworkRequest.NetworkRequest["url"]
  readonly headers: Headers.Headers
  readonly headerFields: ReadonlyArray<NetworkRequest.HeaderField>
  readonly resourceType: NetworkRequest.ResourceType
  readonly initiator: NetworkRequest.Initiator
  readonly cause: Option.Option<NetworkRequest.Cause>
  readonly wallTime: number
  readonly at: NetworkRequest.NetworkRequest["at"]
  readonly body: Option.Option<B>
  constructor(request: NetworkRequest.NetworkRequest, body: Option.Option<B>) {
    super()
    this.hop = request.hop
    this.method = request.method
    this.url = request.url
    this.headers = request.headers
    this.headerFields = request.headerFields
    this.resourceType = request.resourceType
    this.initiator = request.initiator
    this.cause = request.cause
    this.wallTime = request.wallTime
    this.at = request.at
    this.body = body
  }
  toJSON(): unknown {
    return { _id: "CapturedRequest", ...new NetworkRequest.NetworkRequest(this) }
  }
  [Redactable.symbolRedactable](context: Context.Context<never>): unknown {
    return new NetworkRequest.NetworkRequest(this)[Redactable.symbolRedactable](context)
  }
}

const delivery = (
  runtime: Runtime.Runtime,
  grant: Option.Option<Access.Grant>,
  decoder: NetworkRequest.BodyDecoder<unknown, unknown, unknown>,
  context: Context.Context<unknown>,
  limit: number,
  budget: Duration.Duration
): Events.Delivery<NetworkRequest.NetworkRequest, NetworkRequest.CapturedRequest<unknown>, unknown> => ({
  deliver: Effect.fnUntraced(function*(request) {
    yield* Access.check(grant)
    const result = yield* runtime.model.adapter.captureRequestBody(request, limit).pipe(Effect.mapError((error) => {
      const mapped = Operation.fromAdapter(error, Operation.idNow(), runtime.backend)
      return mapped._tag === "Timeout"
        ? mapped.error
        : mapped._tag === "Gone"
        ? mapped.error
        : requestError(request, mapped.reason)
    }))
    if (result._tag === "Absent") return new Captured(request, Option.none())
    if (result._tag === "Unavailable") {
      return yield* Effect.fail(requestError(
        request,
        new NetworkRequest.BodyUnavailable({
          why: result.why,
          hint: "The browser cannot supply this hop's collected request body"
        })
      ))
    }
    if (result._tag === "Incomplete" || result._tag === "OverLimit") {
      return yield* Effect.fail(requestError(
        request,
        new NetworkRequest.BodyTruncated({
          why: result._tag === "Incomplete" ? "incomplete" : "overLimit",
          hint: "The request body is incomplete or exceeds the subscription's collection limit"
        })
      ))
    }
    const size = result._tag === "Bytes" ? result.bytes.length : new TextEncoder().encode(result.text).length
    if (size > limit) {
      return yield* Effect.fail(requestError(
        request,
        new NetworkRequest.BodyTruncated({
          why: "overLimit",
          hint: "The request body exceeds the subscription's collection limit"
        })
      ))
    }
    const body = yield* Effect.provideContext(decoder(new Message(request, result)), context)
    return new Captured(request, Option.some(body))
  }, (self) =>
    Effect.flatMap(Operation.record, (record) =>
      record.bound(
        self,
        () => Option.some("The request body could not be collected and decoded before the deadline"),
        "resolving"
      )), Operation.apart("NetworkRequest.body", budget)),
  unfinished: () => "A request matched, but its body has not been collected and decoded"
})

/** Shares filtering with metadata subscriptions, without changing their default path. */
const prepare = (target: Target, filter: BodyFilter, operation: string) => {
  const found = Handles.target(target)
  const method = Filters.among<string>(filter.method)
  const resourceType = Filters.among(filter.resourceType)
  return Effect.map(Filters.url(operation, filter.url, BaseUrl.of(found.behind.entry)), (matches) => ({
    found,
    channel: found.behind.entry.events.request,
    accepts: (entry: Events.Entry<NetworkRequest.NetworkRequest>) =>
      Filters.urlMatches(matches, entry.value.url) && method(entry.value.method) &&
      resourceType(entry.value.resourceType)
  }))
}

const collect = (found: ReturnType<typeof Handles.target>, limit: number, operation: string) => {
  const { runtime, entry } = found.behind
  const scope: Adapter.DeclarationScope = found._tag === "Page"
    ? { _tag: "Page", page: (entry as Model.PageEntry).id }
    : { _tag: "UserContext", context: (entry as Model.ContextEntry).id }
  return runtime.model.adapter.declare(scope, {
    _tag: "BodyCollection",
    bodies: ["request"],
    maxBytes: limit,
    decodedRequestBytes: true
  }).pipe(
    Effect.asVoid,
    Effect.mapError((error) => {
      const mapped = Operation.fromAdapter(error, Operation.idNow(), runtime.backend)
      return mapped._tag === "Timeout" ? mapped.error : new Subscription.SubscriptionError({
        operation,
        reason: mapped._tag === "Gone"
          ? new Reason.BackendFailure({
            kind: "Rejected",
            method: "BodyCollection",
            hint: "The collection target closed"
          })
          : mapped.reason,
        diagnostics: Operation.diagnosticsNow()
      })
    })
  )
}

const kind = (
  operation: string,
  filter: NetworkRequest.Filter | undefined
): Events.Kind<NetworkRequest.NetworkRequest, NetworkRequest.CapturedRequest<unknown>> => ({
  operation,
  noun: "a request",
  waitingFor: Events.describe("a request", (preset) => describe(filter, preset)),
  deliver: (request) => new Captured(request, Option.none())
})

export const next = (
  target: Target,
  filter: BodyFilter & { readonly url: string | Url.Pattern },
  where?: Subscription.Where<any, unknown, unknown>
) => {
  if (filter.body === undefined) return plain.next(target, filter, where)
  const decoder = filter.body
  return Effect.flatMap(
    prepare(target, filter, "NetworkRequest.next"),
    ({ found, channel, accepts }) =>
      Access.bound(
        found.behind.grant,
        Effect.gen(function*() {
          const limit = ByteSize.toNumberUnsafe(yield* NetworkRequest.BodyLimit)
          const budget = yield* Deadline.DefaultBudget
          yield* collect(found, limit, "NetworkRequest.next")
          const context = Context.omit(Context.Service<never, unknown>(Operation.CurrentKey), Deadline.CurrentDeadline)(
            yield* Effect.context<unknown>()
          )
          return yield* Events.next(
            kind("NetworkRequest.next", filter),
            channel,
            accepts,
            where,
            delivery(found.behind.runtime, found.behind.grant, decoder, context, limit, budget)
          )
        })
      )
  ).pipe(Operation.named("NetworkRequest.next"))
}

export const stream = (target: Target, filter?: BodyFilter, where?: Subscription.Where<any, unknown, unknown>) => {
  if (filter?.body === undefined) return plain.stream(target, filter, where)
  const decoder = filter.body
  return Effect.flatMap(
    prepare(target, filter, "NetworkRequest.stream"),
    ({ found, channel, accepts }) =>
      Access.bound(
        found.behind.grant,
        Effect.gen(function*() {
          const limit = ByteSize.toNumberUnsafe(yield* NetworkRequest.BodyLimit)
          const budget = yield* Deadline.DefaultBudget
          yield* collect(found, limit, "NetworkRequest.stream")
          const context = Context.omit(Context.Service<never, unknown>(Operation.CurrentKey), Deadline.CurrentDeadline)(
            yield* Effect.context<unknown>()
          )
          const stream = yield* Events.unreadStream(
            kind("NetworkRequest.stream", filter),
            channel,
            accepts,
            undefined,
            delivery(found.behind.runtime, found.behind.grant, decoder, context, limit, budget)
          )
          const filtered = where === undefined ?
            stream :
            stream.pipe(
              Stream.filterEffect((request) =>
                Effect.provideContext(where(request), context).pipe(Operation.apart("NetworkRequest.where", budget))
              )
            )
          // Start capture at acquisition, rather than waiting for the caller to consume the stream.
          const queue = yield* Stream.toQueue(filtered, { capacity: yield* Subscription.Capacity }).pipe(
            Operation.detached
          )
          return Events.readEnd(Stream.fromQueue(queue))
        })
      )
  ).pipe(Operation.named("NetworkRequest.stream"))
}
/** Whether a retained hop belongs to this exact page or context entry. */
const ownsHop = (target: ReturnType<typeof Handles.target>, hop: Model.HopEntry): boolean =>
  (target._tag === "Page" ? Option.getOrUndefined(hop.page) : Option.getOrUndefined(hop.context)) ===
    target.behind.entry

/** An immediate read of existing terminal facts, valid only while the original owner remains observable. */
const observation = <A>(
  target: Page.ObservedPage | UserContext.ObservedUserContext,
  request: NetworkRequest.NetworkRequest,
  kind: "timing" | "sizes",
  read: (context: Model.ContextEntry) => Map<NetworkRequest.HopId, A> | undefined,
  empty: () => A
): Effect.Effect<A, NetworkRequest.RequestError> => {
  const owner = Handles.target(target)
  return Effect.gen(function*() {
    const { model } = owner.behind.runtime
    const unavailable = (why: NetworkRequest.RequestUnavailable["why"]) =>
      Effect.fail(
        new NetworkRequest.RequestError({
          hop: request.hop,
          reason: new NetworkRequest.RequestUnavailable({ why, hint: requestUnavailableHints[why] }),
          diagnostics: Operation.diagnosticsNow()
        })
      )
    // The hop's own request, or one this runtime handed a route for it; keyed by the hop's id from here on, which a
    // route's request paused before its request event doesn't carry
    const found = model.observedHop(request)
    if (Option.isNone(found)) return yield* unavailable("notRetained")
    const hop = found.value
    const id = hop.request.hop
    return yield* Effect.suspend(() => {
      // Validate ownership at the read, even when phase data was retained before the owner ended.
      if (Option.getOrUndefined(model.hop(id)) !== hop) return unavailable("notRetained")
      if (!ownsHop(owner, hop)) return unavailable("foreignTarget")
      if (
        Deferred.isDoneUnsafe(model.lost) || Deferred.isDoneUnsafe(owner.behind.entry.closed) ||
        Option.exists(hop.page, (page) => Deferred.isDoneUnsafe(page.closed)) ||
        Option.exists(hop.context, (context) => Deferred.isDoneUnsafe(context.closed))
      ) return unavailable("ownerLost")
      const initiator = hop.request.initiator
      if (initiator._tag === "Document") {
        const page = Option.getOrUndefined(hop.page)
        if (
          page === undefined || (page.id !== initiator.navigable &&
            !page.state.getUnsafe().frames.some((frame) => frame.id === initiator.navigable))
        ) return unavailable("ownerLost")
      } else if (initiator._tag === "Worker") {
        const workers = Option.isSome(hop.context)
          ? hop.context.value.state.getUnsafe().workers
          : Option.isSome(hop.page)
          ? hop.page.value.state.getUnsafe().workers
          : []
        if (!workers.some((worker) => worker.realm === initiator.realm && !Deferred.isDoneUnsafe(worker.closed))) {
          return unavailable("ownerLost")
        }
      }
      const context = Option.getOrUndefined(hop.context)
      const store = context === undefined ? undefined : read(context)
      if (store === undefined) return unavailable(kind === "timing" ? "timingNotEnabled" : "sizesNotEnabled")
      return Effect.succeed(store.get(id) ?? empty())
    })
  }).pipe(Operation.named(`NetworkRequest.${kind}`, {
    attributes: {
      "browser.hop.id": request.hop,
      [owner._tag === "Page" ? "browser.page.id" : "browser.context.id"]: owner.behind.entry.id
    }
  }))
}

export const timing = (
  target: Page.ObservedPage | UserContext.ObservedUserContext,
  request: NetworkRequest.NetworkRequest
): Effect.Effect<NetworkRequest.Timing, NetworkRequest.RequestError> =>
  observation(target, request, "timing", (context) => context.timings, Timing.empty)

export const sizes = (
  target: Page.ObservedPage | UserContext.ObservedUserContext,
  request: NetworkRequest.NetworkRequest
): Effect.Effect<NetworkRequest.Sizes, NetworkRequest.RequestError> =>
  observation(target, request, "sizes", (context) => context.sizes, Sizes.empty)

/**
 * Holds a hop until the scope closes, `released` then. A hop the browser hasn't reported yet, as a route's request
 * can be, is held from the moment its request event folds; the read that waits for that event does so under its
 * own deadline, and checks the hop's owner once it has it.
 */
const holdHop = Effect.fnUntraced(function*(
  found: ReturnType<typeof Handles.target>,
  id: NetworkRequest.HopId,
  released: Deferred.Deferred<void>,
  unavailable: (why: NetworkRequest.ResponseUnavailable["why"]) => NetworkRequest.RequestError
) {
  const { model } = found.behind.runtime
  const kept = model.hop(id)
  if (Option.isSome(kept) && !ownsHop(found, kept.value)) return yield* Effect.fail(unavailable("foreignTarget"))
  const issued = Option.isSome(kept) ? undefined : Option.getOrUndefined(model.issuedHop(id))
  if (Option.isNone(kept) && issued === undefined) return yield* Effect.fail(unavailable("evicted"))
  // Only these hold the hop, and the scope's close clears both
  let held: Model.HopEntry | undefined = Option.getOrUndefined(kept)
  let pending: Deferred.Deferred<Model.IssuedHop> | undefined = issued
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      held = undefined
      pending = undefined
      Deferred.doneUnsafe(released, Effect.void)
    })
  )
  const release = Deferred.await(released).pipe(Effect.andThen(Effect.fail(unavailable("released"))))
  return Effect.gen(function*() {
    if (Deferred.isDoneUnsafe(released)) return yield* Effect.fail(unavailable("released"))
    if (held !== undefined) return held
    const waiting = pending
    if (waiting === undefined) return yield* Effect.fail(unavailable("released"))
    const record = yield* Operation.record
    const settled = yield* record.bound(
      Effect.raceFirst(Deferred.await(waiting), release),
      () => Option.some("The browser hadn't reported the request by the deadline"),
      "waitingForEvent"
    )
    if (settled._tag === "Withdrawn") {
      return yield* Effect.fail(unavailable(settled.targetClosed ? "targetClosed" : "evicted"))
    }
    if (!ownsHop(found, settled.hop)) return yield* Effect.fail(unavailable("foreignTarget"))
    if (Deferred.isDoneUnsafe(released)) return yield* Effect.fail(unavailable("released"))
    held = settled.hop
    pending = undefined
    return settled.hop
  })
})

/** Opt-in retention of one existing hop; no model or adapter work is installed. */
export const response = (
  target: Page.ObservedPage | UserContext.ObservedUserContext,
  request: NetworkRequest.NetworkRequest
): Effect.Effect<
  Effect.Effect<Option.Option<NetworkResponse.NetworkResponse>, NetworkRequest.RequestError | Deadline.Timeout>,
  NetworkRequest.RequestError,
  Scope.Scope
> =>
  Effect.gen(function*() {
    const found = Handles.target(target)
    const unavailable = (why: NetworkRequest.ResponseUnavailable["why"]) =>
      new NetworkRequest.RequestError({
        hop: request.hop,
        reason: new NetworkRequest.ResponseUnavailable({ why, hint: responseWaitHints[why] }),
        diagnostics: Operation.diagnosticsNow()
      })
    const targetClosed = found.behind.entry.closed
    const released = Deferred.makeUnsafe<void>()
    const held = yield* holdHop(found, request.hop, released, unavailable)
    return Effect.gen(function*() {
      const hop = yield* held
      const existing = (yield* hop.state.get).response
      if (Option.isSome(existing)) return existing
      const record = yield* Operation.record
      const ended = Effect.flatMap(Deferred.await(hop.end), (end) =>
        Effect.flatMap(hop.state.get, (state) =>
          Option.isSome(state.response) ?
            Effect.succeed(state.response)
            : end._tag === "Failed" && end.connectionLost === true ?
            Effect.fail(unavailable("targetClosed"))
            : end._tag === "Forgotten" ?
            Effect.fail(unavailable("evicted"))
            : Effect.succeed(Option.none<NetworkResponse.NetworkResponse>())))
      const arrived = hop.state.changes.pipe(
        Stream.filterMap(Filter.fromPredicateOption((state: Model.HopState) =>
          state.response
        )),
        Stream.runHead
      )
      const closed = Deferred.await(targetClosed).pipe(
        Effect.andThen(Effect.suspend(() =>
          Deferred.isDoneUnsafe(hop.end) ? ended : Effect.fail(unavailable("targetClosed"))
        ))
      )
      const release = Deferred.await(released).pipe(Effect.andThen(Effect.fail(unavailable("released"))))
      return yield* record.bound(
        Effect.raceFirst(Effect.raceFirst(arrived, ended), Effect.raceFirst(closed, release)),
        () => Option.some("The request had not received a response by the deadline"),
        "waitingForEvent"
      )
    }).pipe(Operation.named("NetworkRequest.response", { attributes: { "browser.hop.id": request.hop } }))
  }).pipe(Operation.named("NetworkRequest.response.acquire", { attributes: { "browser.hop.id": request.hop } }))

/** Opt-in retention of one existing hop until the caller's scope closes; installs no model or adapter work. */
export const end = (
  target: Target,
  request: NetworkRequest.NetworkRequest
): Effect.Effect<
  Effect.Effect<NetworkRequest.End, NetworkRequest.RequestError | Deadline.Timeout>,
  NetworkRequest.RequestError,
  Scope.Scope
> =>
  Effect.gen(function*() {
    const found = Handles.target(target)
    const { model } = found.behind.runtime
    const deliver = endOf(model.adapter.info.protocol)
    const unavailable = (why: NetworkRequest.ResponseUnavailable["why"]) =>
      new NetworkRequest.RequestError({
        hop: request.hop,
        reason: new NetworkRequest.ResponseUnavailable({ why, hint: endWaitHints[why] }),
        diagnostics: Operation.diagnosticsNow()
      })
    const targetClosed = found.behind.entry.closed
    const released = Deferred.makeUnsafe<void>()
    const held = yield* holdHop(found, request.hop, released, unavailable)
    return Effect.gen(function*() {
      const hop = yield* held
      const ended = Effect.flatMap(Deferred.await(hop.end), (end) =>
        end._tag === "Forgotten" ?
          Effect.fail(unavailable("evicted"))
          : end._tag === "Failed" && end.connectionLost === true ?
          Effect.fail(unavailable("targetClosed"))
          : Effect.succeed(deliver({ hop, end })))
      if (Deferred.isDoneUnsafe(hop.end)) return yield* ended
      const record = yield* Operation.record
      const closed = Deferred.await(targetClosed).pipe(
        Effect.andThen(
          Effect.suspend(() => Deferred.isDoneUnsafe(hop.end) ? ended : Effect.fail(unavailable("targetClosed")))
        )
      )
      const release = Deferred.await(released).pipe(Effect.andThen(Effect.fail(unavailable("released"))))
      return yield* record.bound(
        Effect.raceFirst(ended, Effect.raceFirst(closed, release)),
        () => Option.some("The request had not ended by the deadline"),
        "waitingForEvent"
      )
    }).pipe(Operation.named("NetworkRequest.end", { attributes: { "browser.hop.id": request.hop } }))
  }).pipe(Operation.named("NetworkRequest.end.acquire", { attributes: { "browser.hop.id": request.hop } }))

/** A failed hop's `Failure`: whether it was a cancellation is known only where the protocol reports it. */
export const failureOf = (
  protocol: string,
  end: Extract<Model.HopEnd, { readonly _tag: "Failed" }>
): NetworkRequest.Failure =>
  new NetworkRequest.Failure({
    errorText: end.error,
    canceled: protocol === "cdp" || protocol === "webkit" ? Option.some(end.canceled) : Option.none()
  })

/** The `End` a hop's reported end makes, with the hop's original request. */
export const endOf = (protocol: string) => (value: Model.RequestEndEvent): NetworkRequest.End =>
  value.end._tag === "Finished"
    ? new NetworkRequest.Finished({ request: value.hop.request, at: value.end.at })
    : new NetworkRequest.Failed({
      request: value.hop.request,
      failure: failureOf(protocol, value.end),
      at: value.end.at
    })

/** An immediate read of existing terminal facts, valid only while the original owner remains observable. */
export const failure = (
  target: Page.ObservedPage | UserContext.ObservedUserContext,
  request: NetworkRequest.NetworkRequest
): Effect.Effect<Option.Option<NetworkRequest.Failure>, NetworkRequest.RequestError> => {
  const owner = Handles.target(target)
  return Effect.gen(function*() {
    const { model } = owner.behind.runtime
    const unavailable = (why: NetworkRequest.RequestUnavailable["why"]) =>
      Effect.fail(
        new NetworkRequest.RequestError({
          hop: request.hop,
          reason: new NetworkRequest.RequestUnavailable({ why, hint: requestUnavailableHints[why] }),
          diagnostics: Operation.diagnosticsNow()
        })
      )
    // The hop's own request, or one this runtime handed a route for it; keyed by the hop's id from here on, which a
    // route's request paused before its request event doesn't carry
    const found = model.observedHop(request)
    if (Option.isNone(found)) return yield* unavailable("notRetained")
    const hop = found.value
    const id = hop.request.hop
    const polled = yield* Deferred.poll(hop.end)
    return yield* Effect.suspend(() => {
      // Validate after polling, before reading the captured terminal value. In particular, the fold's
      // synthetic disconnect failure is cleanup evidence, not a browser-reported network failure.
      if (Option.getOrUndefined(model.hop(id)) !== hop) return unavailable("notRetained")
      if (!ownsHop(owner, hop)) return unavailable("foreignTarget")
      if (
        Deferred.isDoneUnsafe(model.lost) || Deferred.isDoneUnsafe(owner.behind.entry.closed) ||
        Option.exists(hop.page, (page) => Deferred.isDoneUnsafe(page.closed)) ||
        Option.exists(hop.context, (context) => Deferred.isDoneUnsafe(context.closed))
      ) return unavailable("ownerLost")
      const initiator = hop.request.initiator
      if (initiator._tag === "Document") {
        const page = Option.getOrUndefined(hop.page)
        if (
          page === undefined || (page.id !== initiator.navigable &&
            !page.state.getUnsafe().frames.some((frame) => frame.id === initiator.navigable))
        ) return unavailable("ownerLost")
      } else if (initiator._tag === "Worker") {
        const workers = Option.isSome(hop.context)
          ? hop.context.value.state.getUnsafe().workers
          : Option.isSome(hop.page)
          ? hop.page.value.state.getUnsafe().workers
          : []
        if (!workers.some((worker) => worker.realm === initiator.realm && !Deferred.isDoneUnsafe(worker.closed))) {
          return unavailable("ownerLost")
        }
      }
      if (Option.isNone(polled)) return Effect.succeedNone
      return Effect.flatMap(polled.value, (end) => {
        if (end._tag === "Forgotten") return unavailable("notRetained")
        return Effect.succeed(
          end._tag === "Failed" ? Option.some(failureOf(model.adapter.info.protocol, end)) : Option.none()
        )
      })
    })
  }).pipe(Operation.named("NetworkRequest.failure", {
    attributes: {
      "browser.hop.id": request.hop,
      [owner._tag === "Page" ? "browser.page.id" : "browser.context.id"]: owner.behind.entry.id
    }
  }))
}

/** Reads existing evidence only; creating access must never start background tracking. */
export const redirects: (
  target: Page.ObservedPage | UserContext.ObservedUserContext
) => Effect.Effect<NetworkRequest.Redirects, never, Scope.Scope> = Effect.fnUntraced(
  function*(target: Page.ObservedPage | UserContext.ObservedUserContext) {
    let owner: ReturnType<typeof Handles.target> | undefined = Handles.target(target)
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        owner = undefined
      })
    )
    const ids = Adapter.makeIds()
    const read = Effect.fnUntraced(
      function*(request: NetworkRequest.NetworkRequest, direction: -1 | 1) {
        const fail = (why: NetworkRequest.RedirectUnavailable["why"]) =>
          Effect.fail(
            new NetworkRequest.RequestError({
              hop: request.hop,
              reason: new NetworkRequest.RedirectUnavailable({ why, hint: redirectUnavailableHints[why] }),
              diagnostics: Operation.diagnosticsNow()
            })
          )
        const unknown = (why: NetworkRequest.RedirectUnknown["why"]) =>
          Effect.fail(
            new NetworkRequest.RequestError({
              hop: request.hop,
              reason: new NetworkRequest.RedirectUnknown({ why, hint: redirectUnknownHints[why] }),
              diagnostics: Operation.diagnosticsNow()
            })
          )
        const current = owner
        if (current === undefined) return yield* fail("released")
        const { entry, runtime } = current.behind
        if (Deferred.isDoneUnsafe(entry.closed) || Deferred.isDoneUnsafe(runtime.model.lost)) {
          return yield* fail("targetClosed")
        }
        const owned = (hop: Model.HopEntry) =>
          current._tag === "Page"
            ? Option.exists(hop.page, (page) => page === current.behind.entry)
            : Option.exists(hop.context, (context) => context === current.behind.entry)
        if (Option.isNone(runtime.model.hop(request.hop))) return yield* fail("evicted")
        // The hop's own request, or one this runtime handed a route for it; its neighbors are found from the hop's
        // id, which a route's request paused before its request event doesn't carry
        const source = runtime.model.observedHop(request)
        if (Option.isNone(source)) return yield* fail("unavailable")
        if (!owned(source.value)) return yield* fail("foreignTarget")
        const id = source.value.request.hop
        const separator = id.lastIndexOf(".")
        const ordinal = ids.redirectsOf(id)
        if (direction === -1 && ordinal === 0) return Option.none()
        const adjacent = runtime.model.hop(
          ids.hop(id.slice(0, separator) as NetworkRequest.Id, ordinal + direction)
        )
        if (Option.isSome(adjacent)) {
          if (!owned(adjacent.value)) return yield* fail("foreignTarget")
          return Option.some(adjacent.value.request)
        }
        if (direction === -1) return yield* fail("evicted")
        const end = yield* Deferred.poll(source.value.end)
        if (Option.isNone(end)) return yield* unknown("inFlight")
        const terminal = yield* end.value
        if (terminal._tag === "Forgotten") return yield* fail("evicted")
        if (terminal._tag === "Failed") return Option.none()
        const response = (yield* source.value.state.get).response
        if (Option.isNone(response)) return yield* fail("unavailable")
        if ([301, 302, 303, 307, 308].includes(response.value.status)) {
          const initiator = source.value.request.initiator
          const navigation = initiator._tag === "Document" ? initiator.navigation : Option.none()
          if (Option.isSome(navigation) && Option.isSome(source.value.page)) {
            const channel = source.value.page.value.events.navigation
            const ended = channel.entries.find(({ value }) => value.navigation === navigation.value)
            if (
              ended?.value.outcome._tag === "Committed" && Option.contains(ended.value.outcome.response, id)
            ) {
              return Option.none()
            }
            // Incomplete history cannot distinguish missing terminal evidence from discarded evidence.
            if (ended === undefined && (channel.dropped > 0 || channel.cap() === 0)) return yield* fail("unavailable")
          }
          return yield* unknown("completedRedirect")
        }
        return Option.none()
      },
      (effect, request, direction) =>
        effect.pipe(
          Operation.named(direction === -1 ? "NetworkRequest.redirects.from" : "NetworkRequest.redirects.to", {
            attributes: { "browser.hop.id": request.hop }
          })
        )
    )
    return {
      from: (request: NetworkRequest.NetworkRequest) => read(request, -1),
      to: (request: NetworkRequest.NetworkRequest) => read(request, 1)
    }
  }
)
