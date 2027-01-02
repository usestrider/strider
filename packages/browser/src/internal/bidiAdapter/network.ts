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
import { bytesOf, fieldsOf, headersOf, reportedUrl, resourceType } from "./mapping.ts"
import { dropHeld, settleDataResponse, settleDropped } from "./navigation.ts"
import { continued, pause, requestSnapshot, settled } from "./obligations.ts"
import {
  type Event,
  heldBy,
  type HeldCommand,
  isChallengeResponse,
  type NavigableEntry,
  navigableOf,
  navigationOfRequest,
  networkContextOf,
  observeStamp,
  placement,
  type RequestEntry,
  settleChallenge,
  type State
} from "./state.ts"
import { endHeld, endNavigation, handOver, heldNoContent, startNavigation } from "./tree.ts"

// ── Events ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Whether Firefox dropped a request rather than failed to load it: its page navigated elsewhere or stopped loading.
 * For a document response the page no longer has a channel for, Firefox 158 reports
 * `NS_ERROR_DOCUMENT_LOAD_LISTENER_NO_PARENT_CHANNEL` in place of the abort, an outcome it calls expected rather
 * than a failed load.
 */
const isDropped = (errorText: string) =>
  errorText.includes("ABORTED") || errorText === "NS_ERROR_DOCUMENT_LOAD_LISTENER_NO_PARENT_CHANNEL"

export const register = (handlers: Kit.Handlers<Event>) =>
  handlers
    .on(Network.beforeRequestSent, (params, { state }) => {
      const data = params.request
      let request = state.requests.get(data.request)
      let retry = false
      // The event starts a hop: a new request or a redirect, rather than the same hop sent again
      let newHop = false
      // The command's navigation that hasn't started yet and takes this request
      let held = request === undefined ? undefined : heldBy(request)
      let claim: Pick<HeldCommand, "expected" | "from"> | undefined
      if (request === undefined && Urls.answeredLocally(data.url)) {
        // The browser answers it itself: no request, and no route sees it. Nothing is continued, at either phase:
        // Firefox announces a `data:` load as blocked as its channel opens, and never holds it.
        return
      }
      const context = networkContextOf(state, params, request)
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
        request.fromCache = false
        request.headerBytes = Sizes.noHeaders
        request.fulfilled = false
        request.redirects = params.redirectCount
        request.hop = state.ids.hop(request.id, request.redirects)
        newHop = true
        request.wallTime = Kit.wallTime(params.timestamp)
        request.bodySizes[request.redirects] = data.bodySize
        state.hops.set(request.hop, request)
        Deferred.doneUnsafe(previous, Effect.void)
      } else if (request?.challenge !== undefined && params.redirectCount === request.redirects) {
        // Firefox retries a request whose challenge got credentials under the same id and redirect count: the same
        // hop, sent again with the credentials, so the 401 or 407 wasn't its response, as Chromium reports it
        request.challenge = undefined
        request.respondedHop = undefined
        request.headerBytes = Sizes.noHeaders
        retry = true
      } else if (request === undefined) {
        let navigation = params.navigation === null ? undefined : state.navigations.get(params.navigation)
        observeStamp(state, params.timestamp)
        const url = Kit.normalize(data.url)
        const overlapped = navigation?.overlaps
        if (
          overlapped !== undefined && resourceType(data) === "document" && params.redirectCount === 0 &&
          !navigation!.destinations.has(url) && overlapped.destinations.has(url)
        ) {
          // Firefox can label a document request of two overlapping navigations with the other's identity
          navigation = overlapped
        } else if (
          navigation !== undefined && !navigation.sameDocument && resourceType(data) === "document" &&
          params.redirectCount === 0 && !navigation.destinations.has(url) &&
          waitingFor(navigation.navigable, url) !== undefined
        ) {
          // Firefox can send a command's document request before starting its navigation, labeled with another
          // navigation in flight, which isn't going there
          claim = { expected: waitingFor(navigation.navigable, url)!, from: navigation }
          navigation = undefined
        } else if (
          navigation !== undefined && !navigation.ended && resourceType(data) === "document" &&
          params.navigation !== navigation.bidi && navigation.starts.has(params.navigation!) &&
          navigation.documentHop !== undefined && params.redirectCount === 0
        ) {
          // A new document request is positive evidence of competition, even at the same URL.
          const timestamp = navigation.starts.get(params.navigation!)!
          navigation.navigable.navigations.delete(params.navigation!)
          state.navigations.delete(params.navigation!)
          // A command took the first by URL alone: this one, a command's, is the command's
          if (navigation.guess !== undefined && navigation.navigable.navigationCommands.has(navigation.id)) {
            navigation.starts.delete(params.navigation!)
            handOver(state, navigation, params.navigation!)
          }
          // Nor did it restart after all, so the one that interrupted it still stands
          const lost = navigation.overlaps
          if (lost?.interrupted?.lost) {
            lost.interrupted.by = undefined
            lost.interrupted.lost = false
            navigation.interrupted = { by: lost }
          }
          navigation = startNavigation(
            state,
            navigation.navigable,
            params.navigation!,
            data.url,
            "crossDocument",
            false
          )
          navigation.starts.set(params.navigation!, timestamp)
          navigation.startedAt = timestamp
        }
        const id = state.ids.request()
        request = {
          id,
          bidi: data.request,
          redirects: params.redirectCount,
          hop: state.ids.hop(id, params.redirectCount),
          wallTime: Kit.wallTime(params.timestamp),
          context,
          navigable: navigableOf(state, params.context),
          hopNavigable: undefined,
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
        newHop = true
        if (claim !== undefined) {
          held = { ...claim, request, urls: new Set() }
          claim.from.navigable.heldCommands.set(claim.expected.id, held)
        }
      }
      if (held !== undefined) held.urls.add(Kit.normalize(data.url))
      else if (request.navigation !== undefined) {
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
      if (data.bodySize !== 0) request.heldBody = data
      // A hop keeps the frame its first event named, so a retry sent after its frame was removed keeps it too
      if (newHop) request.hopNavigable = navigableOf(state, params.context)
      const navigable = request.hopNavigable
      request.cause = Kit.requestCause(params.initiator, params.initiator?.stackTrace?.callFrames, 0)
      const snapshot = new NetworkRequest.NetworkRequest({
        hop: request.hop,
        method: Kit.methodOf(data.method),
        url: Urls.reportedSent(reportedUrl(data)),
        ...HeaderFields.of(fieldsOf(data.headers)),
        resourceType: resourceType(data),
        initiator: navigable === undefined
          ? { _tag: "Unattributed" }
          : {
            _tag: "Document",
            navigable: navigable.id,
            navigation: Option.fromUndefinedOr(navigationOfRequest(request))
          },
        cause: request.cause,
        wallTime: request.wallTime,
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
        // A site icon's response is held, unlike a local URL's (beforeRequestSent above)
        if (params.isBlocked && state.siteIcons.has(params.request.request)) {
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
      else {
        const held = heldBy(request)
        if (held !== undefined) held.status = params.response.status
      }
      request.fromCache = params.response.fromCache
      const response = new NetworkResponse.NetworkResponse({
        hop: request.hop,
        url: Urls.reportedSent(reportedUrl(params.request, params.response.url)),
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
      const context = networkContextOf(state, params, request)
      // No document commits until a response is let go: one a route holds has answered only once it is (`resolve`)
      const answered = () => request.respondedHop = request.hop
      if (!isChallengeResponse(context, params.request.request, response)) {
        for (const fact of preFacts) state.buffer.emit(fact)
        // A response a route holds is reported once the browser accepts the route's decision, as the page gets it
        const held = params.isBlocked &&
          pause(state, params, "response", requestSnapshot(params, request), Option.some(response))
        if (!held) {
          answered()
          state.buffer.emit({ _tag: "ResponseReceived", response })
        }
        return
      }
      // A challenged 401 or 407 is the hop's response unless credentials answer it, which makes Firefox send the hop
      // again (beforeRequestSent above). Hold it and its pre-facts until Firefox answers without credentials, retries,
      // completes or fails the hop, or closes the page.
      if (params.isBlocked) {
        const held = pause(
          state,
          params,
          "response",
          requestSnapshot(params, request),
          Option.some(response),
          undefined,
          undefined,
          preFacts
        )
        if (!held) answered()
        return
      }
      answered()
      request.challenge = { preFacts, response, pendingContinue: false }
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
      if (request === undefined) {
        // No request is recorded for a `data:` load, yet its response still says what became of its navigation
        if (params.request.url.startsWith("data:")) settleDataResponse(state, params)
        return
      }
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
        canceled: isDropped(params.errorText),
        at: Adapter.now()
      })
      Deferred.doneUnsafe(request.finished, Effect.fail(params.errorText))
      state.retire(params.request.request)
      const held = heldBy(request)
      if (held !== undefined) {
        const dropped = isDropped(params.errorText)
        if (dropped) held.dropped = params.errorText
        else held.fetchFailed = params.errorText
        if (held.error !== undefined) {
          const { navigable } = held.from
          const outcome = heldNoContent(held) ?? (dropped
            ? undefined
            : { _tag: "Failed" as const, error: params.errorText, errorDocument: Option.none() })
          if (outcome === undefined) dropHeld(state, navigable, held, held.error)
          else endHeld(state, navigable, held, outcome, "bidi:network.fetchError")
        }
        return
      }
      const navigation = request.navigation
      if (navigation === undefined || navigation.ended) return
      if (navigation.status === 204 || navigation.status === 205) {
        endNavigation(state, navigation, {
          _tag: "NoContent",
          status: navigation.status,
          response: Option.fromUndefinedOr(navigation.documentHop)
        }, "bidi:network.fetchError")
      } else if (isDropped(params.errorText)) {
        navigation.documentDropped = params.errorText
        // Its request dropped, the navigation that interrupted it is the one that goes on, or the replaced load whose
        // document the page already has
        const by = navigation.interrupted !== undefined && !navigation.interrupted.lost
          ? navigation.interrupted.by?.id
          : undefined
        const winner = by ?? navigation.displacedBy
        if (winner !== undefined) {
          endNavigation(state, navigation, { _tag: "Superseded", by: winner }, "bidi:network.fetchError")
        } else settleDropped(state, navigation)
      } else if (
        navigation.interrupted === undefined && navigation.navigable.navigationCommands.has(navigation.id)
      ) {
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

/** The oldest navigate or reload command waiting to start at a URL whose document request hasn't been seen. */
const waitingFor = (navigable: NavigableEntry, url: string): Kit.Expected | undefined =>
  [...navigable.commandNavigations.values(), ...navigable.expected.list].find((expected) =>
    expected.initiatedAs !== "traversal" && !navigable.heldCommands.has(expected.id) &&
    Kit.normalize(expected.url) === url
  )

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
    () => Kit.unsupported("body.forgotten", "Strider no longer keeps this request: it keeps the last ones finished")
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

// Firefox's answer doesn't say why it has no data
const noData = "The browser kept no data for this body"

// Firefox doesn't keep every response it serves from its cache, though a collector covers it
const notKept = () =>
  Kit.unsupported(
    "network.responseBody.fromCache",
    `${noData}; Firefox doesn't keep every response it serves from its cache`
  )

/** Why Firefox refused `network.getData`, by the code and message of its error. */
const refusedData = (error: Parameters<typeof Kit.protocolError>[0], fromCache: boolean) => {
  if (error.reason._tag !== "Rejected") return Kit.protocolError(error)
  const { code, description = "" } = error.reason
  // Firefox reports such a load as finished, and decodes the body only when asked for it, from its cache too
  if (code === "unknown error" && description.includes("NS_ERROR_INVALID_CONTENT_ENCODING")) {
    return Kit.unsupported("body.undecodable", "The browser couldn't decode it by its Content-Encoding")
  }
  // Its other unavailable data, of an aborted load, is no matter of room
  if (code === "unavailable network data" && description.includes("(reason: evicted)")) {
    return Kit.unsupported("body.evicted", "The browser dropped it to make room for later bodies")
  }
  if (code !== "no such network data") {
    // Its message can hold a URL, which a hint mustn't show
    return Kit.unsupported("body.refused", `The browser refused to hand over the body, with the error "${code}"`)
  }
  return fromCache ? notKept() : Kit.unsupported("body.notCollected", noData)
}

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
    Effect.mapError((error) => refusedData(error, request.fromCache)),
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
    Effect.mapError((error) => refusedData(error, false))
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
