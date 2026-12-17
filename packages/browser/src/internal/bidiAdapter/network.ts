/**
 * The network on BiDi: the `network` domain's requests, hops and responses as L1's, and their bodies, which
 * Firefox keeps only for a data collector declared before the request.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Network from "../../bidi-protocol/Network.ts"
import * as NetworkRequest from "../../NetworkRequest.ts"
import * as NetworkResponse from "../../NetworkResponse.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as HeaderFields from "../headerFields.ts"
import * as Sizes from "../requestSizes.ts"
import * as Timing from "../requestTiming.ts"
import * as Urls from "../urls.ts"
import * as Carry from "./carry.ts"
import { bytesOf, fieldsOf, headersOf, resourceType } from "./mapping.ts"
import { continued, pause, probeChallenge, requestSnapshot, settled } from "./obligations.ts"
import {
  challengeFor,
  type Event,
  hasCredentialTarget,
  type HeldChallenge,
  navigableOf,
  networkContextOf,
  placement,
  rememberCredentialTarget,
  rememberUrlCredentials,
  type RequestEntry,
  settleChallenge,
  type State
} from "./state.ts"
import { endNavigation, startNavigation } from "./tree.ts"

// ── Events ────────────────────────────────────────────────────────────────────────────────────────────────

export const register = (handlers: Kit.Handlers<Event>) =>
  handlers
    .on(Network.beforeRequestSent, (params, { state }) => {
      const data = params.request
      let request = state.requests.get(data.request)
      let retry = false
      if (request === undefined && Urls.answeredLocally(data.url)) {
        // The browser answers it itself: no request, and no route sees it, so a pause for it goes on at once
        if (params.isBlocked) state.buffer.later(continued(state, "request", data.request))
        return
      }
      const context = networkContextOf(state, params, request)
      rememberUrlCredentials(state, context, data.url)
      if (
        request === undefined &&
        (state.siteIcons.has(data.request) ||
          (data.initiatorType === null && data.destination === "image" && params.navigation === null &&
            Urls.siteIcon(data.url, navigableOf(state, params.context)?.document?.url)))
      ) {
        // The browser's own ask for the site's icon, or a redirect of it: not the page's request, so it goes on unseen
        state.siteIcons.set(data.request, params.context)
        if (params.isBlocked) state.buffer.later(continued(state, "request", data.request))
        return
      }
      if (request !== undefined && params.redirectCount > request.redirects) {
        // A redirect a route continued went on, so the browser took the route's answer
        settled(state, request, request.answering?.response)
        // The earlier hop's id stays, so a body read for it says it was a redirect (QUIRKS.md, Q39)
        const previous = request.finished
        request.finished = Deferred.makeUnsafe()
        request.terminalRedirect = false
        request.challenge = undefined
        request.releasedChallengeTarget = undefined
        request.fromCache = false
        request.headerBytes = Sizes.noHeaders
        request.fulfilled = false
        request.redirects = params.redirectCount
        request.hop = state.ids.hop(request.id, request.redirects)
        request.bodySizes[request.redirects] = data.bodySize
        state.hops.set(request.hop, request)
        Deferred.doneUnsafe(previous, Effect.void)
      } else if (request?.challenge !== undefined && params.redirectCount === request.redirects) {
        // Firefox retries a request whose challenge got credentials under the same id and redirect count: the same
        // hop, sent again with the credentials, so the 401 or 407 wasn't its response, as Chromium reports it
        rememberCredentialTarget(state, context, request.challenge.target)
        request.challenge = undefined
        request.releasedChallengeTarget = undefined
        request.headerBytes = Sizes.noHeaders
        retry = true
      } else if (request !== undefined && params.redirectCount === request.redirects) {
        // A retry after a 401 or 407 was already released (for example, from credentials Firefox cached outside
        // Strider): remember its target so a wrong guess happens at most once per target.
        if (request.releasedChallengeTarget !== undefined) {
          rememberCredentialTarget(state, context, request.releasedChallengeTarget)
          request.releasedChallengeTarget = undefined
        }
      } else if (request === undefined) {
        let navigation = params.navigation === null ? undefined : state.navigations.get(params.navigation)
        if (
          navigation !== undefined && !navigation.ended && resourceType(data) === "document" &&
          params.navigation !== navigation.bidi && navigation.starts.has(params.navigation!) &&
          navigation.documentHop !== undefined && params.redirectCount === 0
        ) {
          // A new document request is positive evidence of competition, even at the same URL.
          const timestamp = navigation.starts.get(params.navigation!)!
          navigation.navigable.navigations.delete(params.navigation!)
          state.navigations.delete(params.navigation!)
          navigation = startNavigation(
            state,
            navigation.navigable,
            params.navigation!,
            data.url,
            "crossDocument",
            false
          )
          navigation.starts.set(params.navigation!, timestamp)
        }
        const id = state.ids.request()
        request = {
          id,
          bidi: data.request,
          redirects: params.redirectCount,
          hop: state.ids.hop(id, params.redirectCount),
          context,
          navigable: navigableOf(state, params.context),
          navigation: navigation !== undefined && resourceType(data) === "document" ? navigation : undefined,
          cause: Option.none(),
          finished: Deferred.makeUnsafe(),
          terminalRedirect: false,
          fulfilled: false,
          fromCache: false,
          headerBytes: Sizes.noHeaders,
          bodySizes: []
        }
        request.bodySizes[params.redirectCount] = data.bodySize
        state.requests.set(data.request, request)
        state.hops.set(request.hop, request)
      }
      if (request.navigation !== undefined) {
        request.navigation.documentHop = request.hop
        request.navigation.destinations.add(Kit.normalize(data.url))
      } else if (resourceType(data) === "document" && params.navigation !== null && request.navigable !== undefined) {
        // Firefox can send a navigation's document request before its start: the navigation takes it when it
        // starts, as its own request rather than a restart of another navigation to the same URL.
        const early = request.navigable.earlyDocumentRequests.get(params.navigation)
        if (early === undefined) {
          request.navigable.earlyDocumentRequests.set(params.navigation, {
            request,
            urls: new Set([Kit.normalize(data.url)])
          })
        } else if (early.request === request) early.urls.add(Kit.normalize(data.url))
      }
      const navigable = navigableOf(state, params.context)
      request.cause = Kit.requestCause(params.initiator, params.initiator?.stackTrace?.callFrames, 0)
      const snapshot = new NetworkRequest.NetworkRequest({
        hop: request.hop,
        method: Kit.methodOf(data.method),
        url: Urls.reportedSent(data.url),
        ...HeaderFields.of(fieldsOf(data.headers)),
        resourceType: resourceType(data),
        initiator: navigable === undefined
          ? { _tag: "Unattributed" }
          : { _tag: "Document", navigable: navigable.id, navigation: Option.fromUndefinedOr(request.navigation?.id) },
        cause: request.cause,
        at: Adapter.now()
      })
      if (!retry) state.buffer.emit({ _tag: "RequestSent", request: snapshot })
      if (request.navigable?.context.requestTiming) {
        state.buffer.emit({ _tag: "HopTiming", hop: request.hop, timing: Timing.bidi(data.timings, false) })
      }
      if (params.isBlocked) pause(state, params, "request", snapshot, Option.none())
    })
    .on(Network.responseStarted, (params, { state }) => {
      const request = state.requests.get(params.request.request)
      if (request === undefined) {
        if (
          params.isBlocked && (Urls.answeredLocally(params.request.url) || state.siteIcons.has(params.request.request))
        ) {
          state.buffer.later(continued(state, "response", params.request.request))
        }
        return
      }
      const preFacts: Array<Adapter.Fact> = []
      const started = Sizes.bidi(params.response, params.request.headersSize, false)
      // Kept whether or not the context collects sizes, for a HAR's entry should the hop fail
      request.headerBytes = request.fulfilled ? Sizes.noHeaders : Sizes.headerBytes(started)
      if (request.navigable?.context.requestSizes && !request.fulfilled) {
        preFacts.push({ _tag: "HopSizes", hop: state.ids.hop(request.id, params.redirectCount), sizes: started })
      }
      if (request.navigable?.context.requestTiming) {
        preFacts.push({ _tag: "HopTiming", hop: request.hop, timing: Timing.bidi(params.request.timings, false) })
      }
      const sentHeaders = sentFact(state, request, params)
      if (sentHeaders !== undefined) preFacts.push(sentHeaders)
      request.terminalRedirect = [301, 302, 303, 307, 308].includes(params.response.status) &&
        headersOf(params.response.headers)["location"] === undefined
      if (request.navigation !== undefined) request.navigation.status = params.response.status
      request.fromCache = params.response.fromCache
      const response = new NetworkResponse.NetworkResponse({
        hop: request.hop,
        url: Urls.reportedSent(params.response.url),
        status: Math.min(599, Math.max(100, params.response.status || 200)) as NetworkResponse.StatusCode,
        statusText: params.response.statusText,
        httpVersion: Option.fromUndefinedOr(params.response.protocol || undefined),
        serverAddress: Option.none(),
        securityDetails: Option.none(),
        ...HeaderFields.of(fieldsOf(params.response.headers)),
        // BiDi says only whether the network served it: Firefox's fromCache is true for a service
        // worker's response too
        servedBy: request.fulfilled ? "route" : params.response.fromCache ? "cacheOrServiceWorker" : "network",
        at: Adapter.now()
      })
      request.challenge = undefined
      request.releasedChallengeTarget = undefined
      // A response a route holds is reported once the browser accepts the route's decision, as the page gets it
      if (params.isBlocked) {
        const wanted = pause(
          state,
          params,
          "response",
          requestSnapshot(params, request),
          Option.some(response),
          undefined,
          undefined,
          undefined,
          preFacts
        )
        if (!wanted && request.challenge === undefined) {
          for (const fact of preFacts) state.buffer.emit(fact)
          state.buffer.emit({ _tag: "ResponseReceived", response })
        }
        return
      }
      // A challenge is the hop's response unless credentials answer it, which make Firefox send the hop again
      // (beforeRequestSent above). When Firefox may already hold cached credentials for its target, it retries only
      // after reading the challenge's body, so it stays held; otherwise a round trip bounds whether `authRequired`
      // followed in the same task.
      const context = networkContextOf(state, params, request)
      const found = challengeFor(context, params.request.request, params.request.url, response)
      if (found !== undefined) {
        const challenge: HeldChallenge = {
          preFacts,
          response,
          target: found.target,
          context,
          authRequired: false,
          pendingContinue: false
        }
        request.challenge = challenge
        if (!hasCredentialTarget(state, context, found.target)) {
          state.buffer.later(probeChallenge(state, request, challenge))
        }
      } else {
        for (const fact of preFacts) state.buffer.emit(fact)
        state.buffer.emit({ _tag: "ResponseReceived", response })
      }
    })
    .on(Network.responseCompleted, (params, { state }) => {
      ;(state.contextsByBidi.get(params.userContext ?? "") ?? navigableOf(state, params.context)?.context)
        ?.proxyAttempts?.delete(params.request.request)
      // A redirect the browser follows goes on with the same id; one with no Location has no next hop
      if (
        ![301, 302, 303, 307, 308].includes(params.response.status) ||
        headersOf(params.response.headers)["location"] === undefined
      ) state.siteIcons.delete(params.request.request)
      const request = state.requests.get(params.request.request)
      if (request === undefined) return
      const delivered = {
        status: Math.min(599, Math.max(100, params.response.status || 200)) as NetworkResponse.StatusCode,
        statusText: params.response.statusText,
        ...HeaderFields.of(fieldsOf(params.response.headers))
      }
      if (request.challenge !== undefined) {
        settleChallenge(state, request, request.challenge.pendingContinue ? delivered : undefined)
      }
      // Completion can come before the reply to a route's continue: its response, as Firefox delivered it, comes first
      settled(state, request, delivered)
      if (request.navigable?.context.requestSizes && !request.fulfilled) {
        state.buffer.emit({
          _tag: "HopSizes",
          hop: state.ids.hop(request.id, params.redirectCount),
          sizes: Sizes.bidi(params.response, params.request.headersSize, true)
        })
      }
      if (request.navigable?.context.requestTiming) {
        state.buffer.emit({ _tag: "HopTiming", hop: request.hop, timing: Timing.bidi(params.request.timings, true) })
      }
      state.buffer.emit({
        _tag: "RequestFinished",
        hop: request.hop,
        // A response a route fulfilled has no transfer to count
        ...(request.fulfilled
          ? Sizes.unknown
          : Sizes.transferred(Sizes.bidi(params.response, params.request.headersSize, true))),
        at: Adapter.now()
      })
      // Completion belongs to this hop, including a terminal 3xx without a followed redirect.
      // A redirect the browser follows goes on with the same request, which still carries its header change
      if (!([301, 302, 303, 307, 308].includes(params.response.status) && !request.terminalRedirect)) {
        Carry.drop(state, params.request.request)
        disownSkipped(state, request, resourceType(params.request))
      }
      Deferred.doneUnsafe(request.finished, Effect.void)
      state.retire(params.request.request)
    })
    .on(Network.fetchError, (params, { state }) => {
      Carry.drop(state, params.request.request)
      state.siteIcons.delete(params.request.request)
      ;(state.contextsByBidi.get(params.userContext ?? "") ?? navigableOf(state, params.context)?.context)
        ?.proxyAttempts?.delete(params.request.request)
      const request = state.requests.get(params.request.request)
      if (request === undefined) return
      if (request.challenge?.pendingContinue === true) request.challenge = undefined
      else settleChallenge(state, request)
      sent(state, request, params)
      // A route's continue still unanswered when the request fails reports no response
      settled(state, request, undefined)
      state.buffer.emit({
        _tag: "RequestFailed",
        hop: request.hop,
        error: params.errorText,
        ...request.headerBytes,
        canceled: params.errorText.includes("ABORTED"),
        at: Adapter.now()
      })
      Deferred.doneUnsafe(request.finished, Effect.fail(params.errorText))
      state.retire(params.request.request)
      const navigation = request.navigation
      if (navigation === undefined || navigation.ended) return
      if (navigation.status === 204 || navigation.status === 205) {
        endNavigation(state, navigation, {
          _tag: "NoContent",
          status: navigation.status,
          response: Option.fromUndefinedOr(navigation.documentHop)
        }, "bidi:network.fetchError")
      } else if (params.errorText.includes("ABORTED")) {
        navigation.documentAborted = true
      } else if (navigation.navigable.navigationCommands.has(navigation.id)) {
        // Firefox hasn't finished a navigation whose command is unanswered: its error page is still to commit, and
        // a navigation sent now would race it. The navigation ends at that commit, `navigationFailed`, or the
        // command's reply, whichever comes first.
        navigation.fetchFailed = params.errorText
      } else {
        // With no command, Firefox may send nothing more: a request a route failed, or a redirect to a scheme it
        // shows no error page for. An error page that still commits is reported as the document it created
        endNavigation(
          state,
          navigation,
          { _tag: "Failed", error: params.errorText, errorDocument: Option.none() },
          "bidi:network.fetchError"
        )
      }
    })

/**
 * The headers a hop sent, from a response's or a failure's event: Firefox's request event gives them before its
 * HTTP layer adds `Priority`, and these later events carry the set it sent. A response a route fulfilled was never
 * sent, so its hop ends without them and gives the request event's headers.
 */
const sentFact = (
  state: State,
  request: RequestEntry,
  params: { readonly redirectCount: number; readonly request: Network.RequestData }
): Adapter.Fact | undefined =>
  request.fulfilled
    ? undefined
    : {
      _tag: "HopHeaders",
      hop: state.ids.hop(request.id, params.redirectCount),
      phase: "request",
      fields: fieldsOf(params.request.headers)
    }

const sent = (
  state: State,
  request: RequestEntry,
  params: { readonly redirectCount: number; readonly request: Network.RequestData }
) => {
  const fact = sentFact(state, request, params)
  if (fact !== undefined) state.buffer.emit(fact)
}

// ── Bodies ────────────────────────────────────────────────────────────────────────────────────────────────

const hopOf = (state: State, hop: NetworkRequest.HopId): Effect.Effect<RequestEntry, Adapter.AdapterError> =>
  Kit.lookup(
    state.ids,
    state.hops,
    hop,
    () => Kit.unsupported("body.notCollected", "Strider no longer keeps this request: it keeps the last ones finished")
  )

// A collector keeps every body in its scope; Firefox frees one once no collector owns it, so a collection that leaves
// out a resource type gives up its hold on each such response as it ends, and only another collection's keeps it
const disownSkipped = (state: State, request: RequestEntry, type: NetworkRequest.ResourceType) => {
  if (request.navigable === undefined) return
  for (const id of state.registry.bodySkippers(placement(request.navigable), type)) {
    const collector = state.collectors.get(id)
    if (collector === undefined) continue
    state.buffer.later(
      state.send(Network.disownData({ dataType: "response", collector, request: request.bidi })).pipe(Effect.ignore)
    )
  }
}

const notCollected = (error: Parameters<typeof Kit.protocolError>[0]) =>
  error.reason._tag === "Rejected"
    ? Kit.unsupported(
      "body.notCollected",
      "Declare BodyCollection before the request starts; BiDi keeps no body otherwise"
    )
    : Kit.protocolError(error)

// Firefox keeps no data for a response it serves from its cache, though a collector covers it
const notKept = () =>
  Kit.unsupported(
    "network.responseBody.fromCache",
    "Firefox keeps no body for a response served from its cache"
  )

const terminalRedirect = () =>
  Kit.unsupported(
    "network.responseBody.terminalRedirect",
    "Firefox does not answer network.getData for a terminal response with status 301, 302, 303, 307, or 308 without a Location header"
  )

export const responseBody = Effect.fnUntraced(function*(state: State, hop: NetworkRequest.HopId) {
  const request = yield* hopOf(state, hop)
  if (request.hop !== hop) {
    return yield* Effect.fail(Kit.unsupported("body.redirect", "A redirect's body isn't kept; only the last hop's is"))
  }
  if (request.terminalRedirect) return yield* Effect.fail(terminalRedirect())
  yield* Deferred.await(request.finished).pipe(
    Effect.mapError((error) => Kit.unsupported("body.failed", `The request failed (${error}), so it has no body`))
  )
  if (request.hop !== hop) {
    return yield* Effect.fail(Kit.unsupported("body.redirect", "A redirect's body isn't kept; only the last hop's is"))
  }
  if (request.terminalRedirect) return yield* Effect.fail(terminalRedirect())
  const result = yield* state.send(Network.getData({ dataType: "response", request: request.bidi })).pipe(
    Effect.mapError((error) => request.fromCache && error.reason._tag === "Rejected" ? notKept() : notCollected(error)),
    Effect.result
  )
  // The native request id is reused: a successor can arrive while getData is in flight.
  if (request.hop !== hop) {
    return yield* Effect.fail(Kit.unsupported("body.redirect", "A redirect's body isn't kept; only the last hop's is"))
  }
  if (result._tag === "Failure") return yield* Effect.fail(result.failure)
  return yield* bytesOf(result.success.bytes, "network.getData")
})

export const requestBody = Effect.fnUntraced(function*(state: State, hop: NetworkRequest.HopId) {
  const request = yield* hopOf(state, hop)
  const size = request.bodySizes[state.ids.redirectsOf(hop)]
  if (size === 0) return Option.none<Uint8Array>()
  const { bytes } = yield* state.send(Network.getData({ dataType: "request", request: request.bidi })).pipe(
    Effect.mapError(notCollected)
  )
  return Option.some(yield* bytesOf(bytes, "network.getData"))
})

/** BiDi's native data belongs to a request id, not an independently addressable redirect hop. */
export const captureRequestBody = Effect.fnUntraced(
  function*(
    state: State,
    snapshot: NetworkRequest.NetworkRequest,
    limit: number
  ): Effect.fn.Return<Adapter.RequestBody, Adapter.AdapterError> {
    const request = yield* hopOf(state, snapshot.hop)
    if (
      request.navigable === undefined ||
      Option.isNone(state.registry.bodyLimit(placement(request.navigable), "request"))
    ) return { _tag: "Unavailable", why: "notCollected" }
    const size = request.bodySizes[state.ids.redirectsOf(snapshot.hop)]
    if (size === 0) return { _tag: "Absent" }
    // Firefox reports the base64 representation length for binary bodies, not their decoded byte count.
    if (size !== null && size !== undefined && size > Math.ceil(limit / 3) * 4) return { _tag: "OverLimit" }
    // Firefox can retain the first body's data even after a later hop changes it (Q183).
    if (request.hop !== snapshot.hop || request.redirects !== 0) return { _tag: "Unavailable", why: "redirect" }
    const result = yield* state.send(Network.getData({ dataType: "request", request: request.bidi })).pipe(
      Effect.mapError(Kit.protocolError),
      Effect.result
    )
    if (request.hop !== snapshot.hop) return { _tag: "Unavailable", why: "redirect" }
    if (result._tag === "Failure") {
      if (result.failure.reason._tag === "Protocol" && result.failure.reason.error.reason._tag === "Rejected") {
        return {
          _tag: "Unavailable",
          why: "unavailable"
        }
      }
      return yield* Effect.fail(result.failure)
    }
    const bytes = yield* bytesOf(result.success.bytes, "network.getData")
    if (bytes.length > limit) return { _tag: "OverLimit" }
    return { _tag: "Bytes", bytes }
  }
)
