/**
 * The network on CDP: the `Network` domain's requests, one hop per redirect, keyed by session and request id;
 * their headers as the network sent and received them (`ExtraInfo`, QUIRKS.md, Q158); WebSocket and EventSource
 * connections; and the bodies kept for them.
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Stream from "effect/Stream"
import * as Network from "../../cdp/Network.ts"
import { Frame as NetworkConnectionFrame } from "../../NetworkConnection.ts"
import * as NetworkRequest from "../../NetworkRequest.ts"
import * as NetworkResponse from "../../NetworkResponse.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import type * as ProtocolClient from "../protocolClient.ts"
import * as Sizes from "../requestSizes.ts"
import * as Timing from "../requestTiming.ts"
import * as Urls from "../urls.ts"
import { carryIntercepts } from "./declare.ts"
import { postData, resourceTypes } from "./mapping.ts"
import { emitResponse, release, servedBy } from "./responses.ts"
import {
  credentialsScope,
  dropPending,
  type Event,
  type ExtraInfo,
  type FrameEntry,
  frameOf,
  pendingAttributionOf,
  placementOf,
  type RequestEntry,
  requestInitiator,
  requestKey,
  type State,
  streamOwner,
  type TargetEntry,
  withdrawHop
} from "./state.ts"
import { endNavigation } from "./tree.ts"

/** A hop this connection no longer keeps: it keeps the last finished requests while there is room (Q177). */
const notKept = (state: State, hop: NetworkRequest.HopId) =>
  Kit.missing(
    state.ids,
    hop,
    () => Kit.unsupported("body.notCollected", "Strider no longer keeps this request: it keeps the last ones finished")
  )

/** A request's body is kept as its event carried it where a body collection covers the page and it fits. */
const sentBody = (state: State, target: TargetEntry, request: Network.Request) => {
  const where = placementOf(state, target)
  const limit = where === undefined ? Option.none<number>() : state.registry.bodyLimit(where, "request")
  return {
    hasBody: request.hasPostData === true,
    carried: Option.isNone(limit)
      ? Option.none<Uint8Array>()
      : Option.filter(postData(request), (bytes) => bytes.length <= limit.value)
  }
}

/** Reports headers the network sent or received for a hop; the current hop's received ones go with its response. */
const deliver = (
  state: State,
  request: RequestEntry,
  hop: NetworkRequest.HopId,
  { headers, phase, statusCode }: ExtraInfo
) => {
  // A 304 says only here that the response is the cache's, revalidated
  if (statusCode === 304 && hop === request.hop) request.network = false
  state.buffer.emit({ _tag: "HopHeaders", hop, phase, headers: Kit.headersOf(headers) })
  if (hop !== request.hop) return
  if (phase === "response") {
    request.received = headers
    release(state, request)
  } else request.sentReported = true
}

/**
 * Gives a hop the headers the network sent or received for it. A request's `ExtraInfo` comes in hop order, for
 * the hops that get one, but can overtake the page's events; and a hop says whether it gets one only as it ends:
 * one from a cache or a service worker gets none, and would otherwise take the next hop's. So an `ExtraInfo` goes
 * to the earliest hop that said it would get one and hasn't, or waits for a hop to say so (QUIRKS.md, Q158).
 */
const assign = (state: State, request: RequestEntry, extra: ExtraInfo) => {
  const owed = request.owed.findIndex((entry) => entry.phase === extra.phase)
  if (owed === -1) return void request.ahead.push(extra)
  const { hop } = request.owed.splice(owed, 1)[0]!
  deliver(state, request, hop, extra)
}

/** The current hop gets `ExtraInfo`: what of it waits is its own, as hops come in order, and the rest is owed it. */
const expectExtraInfo = (state: State, request: RequestEntry, phases: ReadonlyArray<ExtraInfo["phase"]>) => {
  const hop = request.hop
  for (const phase of phases) {
    if (phase === "request" ? request.sentReported : request.received !== undefined) continue
    const waiting = request.ahead.findIndex((extra) => extra.phase === phase)
    if (waiting === -1) request.owed.push({ hop, phase })
    else deliver(state, request, hop, request.ahead.splice(waiting, 1)[0]!)
  }
}

/** The current hop gets no `ExtraInfo`: it was sent with the request event's headers, if it was sent at all. */
const noExtraInfo = (state: State, request: RequestEntry) => {
  if (request.sentReported) return
  request.sentReported = true
  state.buffer.emit({
    _tag: "HopHeaders",
    hop: request.hop,
    phase: "request",
    headers: Kit.headersOf(request.requestHeaders)
  })
}

/** The headers as sent and received: to the hop they belong to, or kept until its request is sent. */
const rawHeaders = (state: State, key: string, extra: ExtraInfo) => {
  // An extra-info event carries no URL, so a request the browser answered itself is known by its id
  if (state.answeredLocally.has(key)) return
  const request = state.requests.get(key)
  if (request !== undefined) return assign(state, request, extra)
  const early = state.earlyHeaders.get(key) ?? []
  early.push(extra)
  state.earlyHeaders.set(key, early)
  if (state.earlyHeaders.size > 500) state.earlyHeaders.delete(state.earlyHeaders.keys().next().value!)
}

const webSocketFrame = (
  { state, target }: Event,
  requestId: string,
  direction: "sent" | "received",
  frame: Network.WebSocketFrame
) => {
  if (target === undefined) return
  const id = state.connections.get(requestKey(target, requestId))
  // Control frames (close, ping, pong) aren't messages
  if (id === undefined || frame.opcode >= 8) return
  const bytes = frame.opcode === 1 ? undefined : Kit.tryDecodeBase64(frame.payloadData)
  // A binary frame whose payload doesn't decode isn't reported as bytes it didn't have
  if (frame.opcode !== 1 && bytes === undefined) return
  state.buffer.emit({
    _tag: "ConnectionFrame",
    connection: id,
    frame: new NetworkConnectionFrame({
      direction,
      payload: bytes === undefined ? { _tag: "Text", text: frame.payloadData } : { _tag: "Binary", bytes },
      at: Adapter.now()
    })
  })
}

/**
 * Chunk accounting belongs only to live page-attributed sessions in an opted-in context.
 * The reader may see attachment state before the fold catches up. Launched browsers pause new targets;
 * attached browsers need not pause pages. Both send Network.enable only from the gate, after the fold registers
 * the target, so chunk events cannot precede registration. The claims path refuses requestSizes on existing
 * contexts. Keep these invariants so the early filter cannot drop bytes from an enabled request.
 */
export const eventScopes = (state: State): NonNullable<ProtocolClient.Fold["eventScopes"]> =>
  new Map([
    [Network.dataReceived.method, (session: ProtocolClient.Session) => {
      const target = state.targets.get(session)
      if (target === undefined || target.ended) return false
      const page = target.page ?? target.frame?.page
      // A service or shared worker's chunks are counted where its context streams bodies, or a reader streams one
      if (page === undefined) {
        const context = state.workerContexts.get(target)
        return context !== undefined && !context.disposed &&
          (state.bodyStreams.has(context) || state.streaming.has(session))
      }
      return !page.ended && !page.context.disposed &&
        (page.context.requestSizes !== undefined || state.bodyStreams.has(page) || state.streaming.has(session))
    }]
  ])

// ── Events ────────────────────────────────────────────────────────────────────────────────────────────────

/** A request's chain carries no header change once it ends, and its target pauses only what it declared again. */
const dropCarried = (state: State, networkId: string) => {
  const carried = state.carried.get(networkId)
  if (carried === undefined) return
  state.carried.delete(networkId)
  state.buffer.later(carryIntercepts(state, carried.target).pipe(Effect.ignore))
}

/** Ends a request as failed, as the browser's `Network.loadingFailed` reports it; a request already ended stays so. */
const fail = (state: State, target: TargetEntry, requestId: string, errorText: string, canceled: boolean) => {
  dropCarried(state, requestId)
  dropPending(state, requestKey(target, requestId))
  state.credentialsAttempted.get(credentialsScope(target))?.delete(requestId)
  state.answeredLocally.delete(requestKey(target, requestId))
  for (const [id, auth] of target.proxyAuth ?? []) {
    if (auth.networkId === requestId) target.proxyAuth!.delete(id)
  }
  const routed = state.routeFailed.delete(requestKey(target, requestId))
  const request = state.requests.get(requestKey(target, requestId))
  if (request === undefined || Deferred.isDoneUnsafe(request.finished)) return
  request.frame?.page.context.requestTiming?.delete(request.hop)
  request.frame?.page.context.requestSizes?.delete(request.hop)
  // Keep the failed hop eligible for late sent headers. Earlier redirect obligations
  // still consume their own ExtraInfo first; failure itself settles public waits.
  const phases = new Set<ExtraInfo["phase"]>(["request", ...request.ahead.map((extra) => extra.phase)])
  expectExtraInfo(
    state,
    request,
    Array.from(phases).filter((phase) =>
      !request.owed.some((entry) => entry.hop === request.hop && entry.phase === phase)
    )
  )
  release(state, request)
  state.buffer.emit({
    _tag: "RequestFailed",
    hop: request.hop,
    error: errorText,
    canceled,
    at: Adapter.now()
  })
  Deferred.doneUnsafe(request.finished, Effect.fail(errorText))
  state.retire(requestKey(target, requestId))
  const navigation = request.navigation
  if (navigation === undefined || navigation.ended || request.requestId !== navigation.loaderId) return
  navigation.failed = errorText
  if (navigation.status === 204 || navigation.status === 205) {
    endNavigation(state, navigation, {
      _tag: "NoContent",
      status: navigation.status,
      response: Option.fromUndefinedOr(navigation.documentHop)
    }, "cdp:Network.loadingFailed")
  } else if (errorText !== "net::ERR_ABORTED" || routed) {
    // An error page may still commit under this loader; it is reported as the document it created
    navigation.frame.failed.set(navigation.loaderId, navigation)
    endNavigation(
      state,
      navigation,
      { _tag: "Failed", error: errorText, errorDocument: Option.none() },
      "cdp:Network.loadingFailed"
    )
  }
  // An abort stays pending until a download, a new navigation, an error page or the frame's
  // `Page.frameStoppedLoading` says what it was
}

/**
 * Ends the request of a frame's document as the frame commits the next one, if its load hasn't ended. Chromium sends
 * neither `Network.loadingFinished` nor `Network.loadingFailed` for a document request whose load the next commit cut
 * off, even once its response ends, and no longer has its body; the request ends as aborted, as Firefox reports it.
 * The document's other requests, such as a keepalive fetch or a beacon, can outlive it and are left to end on their
 * own.
 */
export const endLeftDocument = (state: State, frame: FrameEntry, loaderId: string) => {
  for (const request of state.requests.values()) {
    if (request.frame !== frame || request.requestId !== loaderId || request.navigation?.loaderId !== loaderId) continue
    fail(state, request.target, request.requestId, "net::ERR_ABORTED", true)
    return
  }
}

/** Ends a WebSocket's handshake that got no response as failed; one that got its response has ended already. */
const handshakeFailed = (state: State, target: TargetEntry, requestId: string, error: string) => {
  const request = state.requests.get(requestKey(target, requestId))
  if (request?.resourceType === "webSocket") fail(state, target, requestId, error, false)
}

export const register = (handlers: Kit.Handlers<Event>) =>
  handlers
    .on(Network.requestWillBeSent, (params, { state, target }) => {
      if (target === undefined) return
      const key = requestKey(target, params.requestId)
      let request = state.requests.get(key)
      // A pause of this hop that came first, on this session or, for a dedicated worker, on its page's
      const pending = pendingAttributionOf(state, target, params.requestId)
      if (request === undefined && Urls.answeredLocally(params.request.url)) {
        // The browser answers it itself: no request, so the events that follow for its id find none
        dropPending(state, pending?.key ?? key)
        state.earlyHeaders.delete(key)
        state.answeredLocally.add(key)
        if (state.answeredLocally.size > 500) state.answeredLocally.delete(state.answeredLocally.values().next().value!)
        return
      }
      if (request !== undefined && params.redirectResponse !== undefined) {
        // The redirect says whether `ExtraInfo` comes for the hop it ends
        if (params.redirectHasExtraInfo === true) expectExtraInfo(state, request, ["request", "response"])
        else noExtraInfo(state, request)
        request.frame?.page.context.requestTiming?.get(request.hop)?.response(params.redirectResponse.timing)
        request.frame?.page.context.requestTiming?.get(request.hop)?.finish(params.timestamp)
        request.frame?.page.context.requestTiming?.delete(request.hop)
        request.frame?.page.context.requestSizes?.delete(request.hop)
        emitResponse(state, request, params.redirectResponse)
        state.buffer.emit({ _tag: "RequestFinished", hop: request.hop, ...Sizes.unknown, at: Adapter.now() })
        // The earlier hop's id stays, so a body read for it says it was a redirect (QUIRKS.md, Q39)
        request.attribution = pending?.attribution ?? { target, fulfilled: false }
        // A pause that came first named a first hop, which a redirect's hop isn't
        withdrawHop(state, request.attribution)
        request.servedFromCache = false
        request.received = undefined
        request.requestHeaders = params.request.headers
        request.sentReported = false
        request.redirects++
        request.hop = state.ids.hop(request.id, request.redirects)
        if (request.navigation !== undefined && request.requestId === request.navigation.loaderId) {
          request.navigation.responded = false
        }
        request.url = params.request.url
        request.sentBodies[request.redirects] = sentBody(state, target, params.request)
        state.hops.set(request.hop, request)
      } else {
        const frame = frameOf(state, params.frameId)
        const navigation = params.type === "Document" ? state.navigations.get(params.loaderId) : undefined
        const id = pending?.attribution.request ?? state.ids.request()
        request = {
          id,
          target,
          requestId: params.requestId,
          redirects: 0,
          hop: state.ids.hop(id, 0),
          url: params.request.url,
          frame,
          navigation,
          finished: Deferred.makeUnsafe(),
          servedFromCache: false,
          network: false,
          attribution: pending?.attribution ?? { target, fulfilled: false },
          resourceType: resourceTypes[params.type ?? "Other"] ?? "other",
          received: undefined,
          held: undefined,
          requestHeaders: params.request.headers,
          sentReported: false,
          ahead: [],
          owed: [],
          sentBodies: [sentBody(state, target, params.request)]
        }
        state.requests.set(key, request)
        state.hops.set(request.hop, request)
      }
      if (
        request.frame?.page.context.requestSizes !== undefined &&
        !(target.page ?? target.frame?.page ?? request.frame.page).context.disposed
      ) {
        Sizes.keep(request.frame.page.context.requestSizes, request.hop, request.frame.id)
      }
      if (request.frame?.page.context.requestTiming !== undefined) {
        const hop = request.hop
        Timing.keep(
          request.frame.page.context.requestTiming,
          hop,
          Timing.collector(
            Timing.cdp,
            { timestamp: params.timestamp, wallTime: params.wallTime },
            (timing) => state.buffer.emit({ _tag: "HopTiming", hop, timing }),
            request.frame.id
          )
        )
      }
      state.pendingAttribution.delete(key)
      if (pending !== undefined) state.pendingAttribution.delete(pending.key)
      if (request.navigation !== undefined && (params.requestId as string) === (params.loaderId as string)) {
        request.navigation.documentHop = request.hop
      }
      request.cause = Kit.requestCause(params.initiator, params.initiator.stack?.callFrames, 0)
      state.buffer.emit({
        _tag: "RequestSent",
        request: new NetworkRequest.NetworkRequest({
          hop: request.hop,
          method: Kit.methodOf(params.request.method),
          url: Urls.reported(params.request.url),
          headers: Kit.headersOf(params.request.headers),
          resourceType: resourceTypes[params.type ?? "Other"] ?? "other",
          initiator: requestInitiator(state, target, request, undefined),
          cause: request.cause,
          at: Adapter.now()
        })
      })
      const early = state.earlyHeaders.get(key)
      if (early !== undefined) {
        state.earlyHeaders.delete(key)
        for (const extra of early) assign(state, request, extra)
      }
    })
    .on(Network.requestWillBeSentExtraInfo, (params, { state, target }) => {
      if (target === undefined) return
      rawHeaders(state, requestKey(target, params.requestId), { phase: "request", headers: params.headers })
    })
    .on(Network.responseReceivedExtraInfo, (params, { state, target }) => {
      if (target === undefined) return
      rawHeaders(state, requestKey(target, params.requestId), {
        phase: "response",
        headers: params.headers,
        statusCode: params.statusCode
      })
    })
    .on(Network.requestServedFromCache, (params, { state, target }) => {
      if (target === undefined) return
      const request = state.requests.get(requestKey(target, params.requestId))
      // Its response comes next, and doesn't say it came from the cache (recorded)
      if (request !== undefined) request.servedFromCache = true
    })
    .on(Network.responseReceived, (params, { state, target }) => {
      if (target === undefined) return
      const request = state.requests.get(requestKey(target, params.requestId))
      if (request === undefined) return
      request.network = servedBy(request, params.response) === "network" && params.response.status !== 304
      if (request.navigation !== undefined && request.requestId === request.navigation.loaderId) {
        request.navigation.responded = true
      }
      request.frame?.page.context.requestTiming?.get(request.hop)?.response(
        servedBy(request, params.response) === "network" ? params.response.timing : undefined
      )
      // The network's headers, `Set-Cookie` among them, come in an `ExtraInfo` the response says will follow; it
      // is reported with them (QUIRKS.md, Q158). A response from a cache, a service worker or a route can say so
      // too and get none, so only the network's waits; one that gets none was sent with the request event's
      // headers, if it was sent at all
      if (params.hasExtraInfo === true && servedBy(request, params.response) === "network") {
        request.held = { response: params.response, after: [], place: undefined }
        state.held.add(request)
        return expectExtraInfo(state, request, ["request", "response"])
      }
      noExtraInfo(state, request)
      emitResponse(state, request, params.response)
    })
    .on(Network.dataReceived, (params, { state, target }) => {
      if (target === undefined) return
      const request = state.requests.get(requestKey(target, params.requestId))
      if (request !== undefined && params.data !== undefined) {
        for (const listener of request.chunks ?? []) listener(params.data)
      } else if (request !== undefined && bodyStreamed(state, request)) {
        request.receivedBytes = (request.receivedBytes ?? 0) + params.dataLength
      }
      if ((target.page ?? target.frame?.page)?.context.requestSizes === undefined) return
      const sizes = request?.frame?.page.context.requestSizes?.get(request.hop)
      if (sizes !== undefined && sizes.decoded !== undefined) {
        const length = Sizes.count(params.dataLength)
        sizes.decoded = Option.isSome(length)
          ? Option.getOrUndefined(Sizes.count(sizes.decoded + length.value))
          : undefined
      }
    })
    .on(Network.policyUpdated, (_params, { received, target }) => {
      if (target !== undefined) target.policyUpdated = received
    })
    .on(Network.loadingFinished, (params, { state, target }) => {
      if (target === undefined) return
      dropCarried(state, params.requestId)
      dropPending(state, requestKey(target, params.requestId))
      state.credentialsAttempted.get(credentialsScope(target))?.delete(params.requestId)
      state.answeredLocally.delete(requestKey(target, params.requestId))
      for (const [id, auth] of target.proxyAuth ?? []) {
        if (auth.networkId === params.requestId) target.proxyAuth!.delete(id)
      }
      const request = state.requests.get(requestKey(target, params.requestId))
      // A request the next commit already ended stays failed
      if (request === undefined || Deferred.isDoneUnsafe(request.finished)) return
      const sizes = request.frame?.page.context.requestSizes?.get(request.hop)
      request.frame?.page.context.requestTiming?.get(request.hop)?.finish(params.timestamp)
      request.frame?.page.context.requestTiming?.delete(request.hop)
      request.frame?.page.context.requestSizes?.delete(request.hop)
      // Counted only for a response the network sent, which a held response's `ExtraInfo` still has to say: a 304
      // is the cache's. So a load that finishes before it, as an image's or a small response's can, is reported
      // as the response is, with its bytes counted then
      const at = Adapter.now()
      const finish = () => {
        const counted = request.network
        if (sizes !== undefined && counted) {
          state.buffer.emit({
            _tag: "HopSizes",
            hop: request.hop,
            sizes: Sizes.cdp(params.encodedDataLength, sizes.decoded)
          })
        }
        state.buffer.emit({
          _tag: "RequestFinished",
          hop: request.hop,
          ...(counted ? Sizes.transferred(Sizes.cdp(params.encodedDataLength, undefined)) : Sizes.unknown),
          at
        })
      }
      if (request.held !== undefined) request.held.after.push(finish)
      else finish()
      // A document's commit waits for its response no longer than its load: an `ExtraInfo` that hasn't come by
      // then may never come, and every fact after the commit waits with it
      if (request.held?.place !== undefined) release(state, request)
      Deferred.doneUnsafe(request.finished, Effect.void)
      state.retire(requestKey(target, params.requestId))
    })
    .on(Network.loadingFailed, (params, { state, target }) => {
      if (target === undefined) return
      fail(state, target, params.requestId, params.errorText, params.canceled ?? false)
    })
    .on(Network.webSocketCreated, (params, { state, target }) => {
      if (target === undefined) return
      const id = state.ids.connection()
      state.connections.set(requestKey(target, params.requestId), id)
      // Its handshake's request event names no URL
      // and its connection names the hop its handshake will be, so each is matched to its own
      const request = state.ids.request()
      state.webSocketUrls.set(requestKey(target, params.requestId), { url: params.url, request })
      state.buffer.emit({
        _tag: "ConnectionOpened",
        connection: id,
        kind: "webSocket",
        url: Urls.reported(params.url),
        handshake: state.ids.hop(request, 0),
        navigable: Option.fromUndefinedOr(target.page?.id)
      })
    })
    .on(Network.webSocketWillSendHandshakeRequest, (params, { state, target }) => {
      if (target === undefined) return
      const key = requestKey(target, params.requestId)
      const created = state.webSocketUrls.get(key)
      if (created === undefined || state.requests.has(key)) return
      const { url } = created
      state.webSocketUrls.delete(key)
      // The handshake's events name no frame: an out-of-process frame's socket is its own, and a page's could be any
      // frame of the page's process, so its frame is unknown and the request names only its page
      const frame = target.frame
      const id = created.request
      const request: RequestEntry = {
        id,
        target,
        requestId: params.requestId,
        redirects: 0,
        hop: state.ids.hop(id, 0),
        url,
        frame,
        navigation: undefined,
        finished: Deferred.makeUnsafe(),
        servedFromCache: false,
        network: false,
        attribution: { target, fulfilled: false },
        resourceType: "webSocket",
        received: undefined,
        held: undefined,
        requestHeaders: params.request.headers,
        // The handshake's events carry its headers: no `ExtraInfo` is waited for
        sentReported: true,
        ahead: [],
        owed: [],
        sentBodies: [{ hasBody: false, carried: Option.none() }]
      }
      state.earlyHeaders.delete(key)
      state.requests.set(key, request)
      state.hops.set(request.hop, request)
      const initiator = requestInitiator(state, target, request, undefined)
      state.buffer.emit({
        _tag: "RequestSent",
        request: new NetworkRequest.NetworkRequest({
          hop: request.hop,
          method: "GET",
          url: Urls.reported(url),
          headers: Kit.headersOf(params.request.headers),
          resourceType: "webSocket",
          initiator,
          cause: Option.none(),
          at: Adapter.now()
        }),
        page: initiator._tag === "Unattributed" ? target.page?.id : undefined
      })
      state.buffer.emit({
        _tag: "HopHeaders",
        hop: request.hop,
        phase: "request",
        headers: Kit.headersOf(params.request.headers)
      })
    })
    .on(Network.webSocketHandshakeResponseReceived, (params, { state, target }) => {
      if (target === undefined) return
      const key = requestKey(target, params.requestId)
      const request = state.requests.get(key)
      if (request === undefined || request.resourceType !== "webSocket" || Deferred.isDoneUnsafe(request.finished)) {
        return
      }
      const { response } = params
      state.buffer.emit({
        _tag: "ResponseReceived",
        response: new NetworkResponse.NetworkResponse({
          hop: request.hop,
          url: Urls.reported(request.url),
          status: Math.min(599, Math.max(100, response.status || 101)) as NetworkResponse.StatusCode,
          statusText: response.statusText,
          httpVersion: Option.none(),
          serverAddress: Option.none(),
          securityDetails: Option.none(),
          headers: Kit.headersOf(response.headers),
          servedBy: "network",
          at: Adapter.now()
        })
      })
      // The handshake ends with its response: the socket's messages are the connection's
      state.buffer.emit({ _tag: "RequestFinished", hop: request.hop, ...Sizes.unknown, at: Adapter.now() })
      Deferred.doneUnsafe(request.finished, Effect.void)
      state.retire(key)
    })
    .on(Network.webSocketFrameSent, (params, event) => webSocketFrame(event, params.requestId, "sent", params.response))
    .on(
      Network.webSocketFrameReceived,
      (params, event) => webSocketFrame(event, params.requestId, "received", params.response)
    )
    .on(Network.webSocketFrameError, (params, { state, target }) => {
      if (target === undefined) return
      handshakeFailed(state, target, params.requestId, params.errorMessage)
      state.webSocketUrls.delete(requestKey(target, params.requestId))
      const id = state.connections.get(requestKey(target, params.requestId))
      if (id !== undefined) state.buffer.emit({ _tag: "ConnectionFailed", connection: id, error: params.errorMessage })
    })
    .on(Network.webSocketClosed, (params, { state, target }) => {
      if (target === undefined) return
      const key = requestKey(target, params.requestId)
      handshakeFailed(state, target, params.requestId, "WebSocket closed before its handshake's response")
      state.webSocketUrls.delete(key)
      const id = state.connections.get(key)
      if (id === undefined) return
      state.connections.delete(key)
      state.buffer.emit({ _tag: "ConnectionClosed", connection: id })
    })
    .on(Network.eventSourceMessageReceived, (params, { state, target }) => {
      if (target === undefined) return
      const key = requestKey(target, params.requestId)
      let id = state.connections.get(key)
      if (id === undefined) {
        id = state.ids.connection()
        state.connections.set(key, id)
        state.buffer.emit({
          _tag: "ConnectionOpened",
          connection: id,
          kind: "eventSource",
          url: Urls.reported(state.requests.get(key)?.url ?? ""),
          navigable: Option.fromUndefinedOr(target.page?.id)
        })
      }
      state.buffer.emit({
        _tag: "ConnectionFrame",
        connection: id,
        frame: new NetworkConnectionFrame({
          direction: "received",
          payload: { _tag: "Text", text: params.data },
          at: Adapter.now()
        })
      })
    })

// ── Bodies ────────────────────────────────────────────────────────────────────────────────────────────────

const hopOf = (state: State, hop: NetworkRequest.HopId): Effect.Effect<RequestEntry, Adapter.AdapterError> =>
  Effect.suspend(() => {
    const request = state.hops.get(hop)
    return request === undefined ? Effect.fail(notKept(state, hop)) : Effect.succeed(request)
  })

export const responseBody = Effect.fnUntraced(function*(state: State, hop: NetworkRequest.HopId) {
  const request = yield* hopOf(state, hop)
  if (request.hop !== hop) {
    return yield* Effect.fail(Kit.unsupported("body.redirect", "A redirect's body isn't kept; only the last hop's is"))
  }
  // The body is complete once the request has finished loading
  yield* Deferred.await(request.finished).pipe(
    Effect.mapError((error) => Kit.unsupported("body.failed", `The request failed (${error}), so it has no body`))
  )
  const { body, base64Encoded } = yield* Kit.protocol(
    Network.getResponseBody({ requestId: request.requestId as Network.RequestId }).pipe(
      Protocol.on(request.target.session)
    )
  )
  return yield* Kit.bodyBytes(body, base64Encoded, "Network.getResponseBody")
})

/** Whether a request's response body is streamed: its frame's page's setting, or else its target's. */
const bodyStreamed = (state: State, request: RequestEntry) => {
  const owner = request.frame?.page ?? streamOwner(state, request.target)
  return owner !== undefined && state.bodyStreams.has(owner)
}

/**
 * A hop's body as Chromium receives it: what it has buffered, then each `Network.dataReceived` chunk, until the
 * request finishes loading. A request that has already finished is read whole (`Network.getResponseBody`).
 */
export const responseBodyChunks = (
  state: State,
  hop: NetworkRequest.HopId
): Stream.Stream<Uint8Array, Adapter.AdapterError> =>
  Stream.unwrap(Effect.gen(function*() {
    const request = yield* hopOf(state, hop)
    if (request.hop !== hop) {
      return yield* Effect.fail(
        Kit.unsupported("body.redirect", "A redirect's body isn't kept; only the last hop's is")
      )
    }
    if (Deferred.isDoneUnsafe(request.finished)) return Stream.fromEffect(responseBody(state, hop))
    const session = request.target.session
    const queue = yield* Queue.unbounded<Uint8Array, Adapter.AdapterError | Cause.Done>()
    // Chunks that come before the command's reply follow what it buffered
    const early: Array<string> = []
    const decode = (data: string) => Uint8Array.from(atob(data), (char) => char.charCodeAt(0))
    // This reader's own listener: it buffers what comes before the reply, then offers to the queue
    let listener = (data: string) => {
      early.push(data)
    }
    const listen = (data: string) => listener(data)
    const listeners = request.chunks ??= new Set()
    listeners.add(listen)
    const unlisten = () => {
      listeners.delete(listen)
      if (listeners.size === 0 && request.chunks === listeners) request.chunks = undefined
    }
    state.streaming.set(session, (state.streaming.get(session) ?? 0) + 1)
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        unlisten()
        const count = (state.streaming.get(session) ?? 1) - 1
        if (count === 0) state.streaming.delete(session)
        else state.streaming.set(session, count)
      })
    )
    const { bufferedData } = yield* Kit.protocol(
      Network.streamResourceContent({ requestId: request.requestId as Network.RequestId }).pipe(Protocol.on(session))
    )
    const buffered = decode(bufferedData)
    // Chromium buffers what came before only where it keeps bodies in the renderer: where they're also kept to
    // outlast a navigation (`Network.configureDurableMessages`), it doesn't, and the body is read whole at its end
    if (buffered.length < (request.receivedBytes ?? 0)) {
      unlisten()
      return Stream.fromEffect(responseBody(state, hop))
    }
    Queue.offerUnsafe(queue, buffered)
    for (const data of early) Queue.offerUnsafe(queue, decode(data))
    listener = (data) => {
      Queue.offerUnsafe(queue, decode(data))
    }
    yield* Deferred.await(request.finished).pipe(
      Effect.matchEffect({
        onSuccess: () => Effect.sync(() => Queue.endUnsafe(queue)),
        onFailure: (error) =>
          Effect.sync(() =>
            Queue.failCauseUnsafe(
              queue,
              Cause.fail(Kit.unsupported("body.failed", `The request failed (${error}), so it has no body`))
            )
          )
      }),
      Effect.forkScoped
    )
    return Stream.fromQueue(queue).pipe(Stream.filter((chunk) => chunk.length > 0))
  }))

// Chromium keeps only a request's last body, so an earlier hop's is read from what its event carried (QUIRKS.md,
// Q182)
export const requestBody = Effect.fnUntraced(function*(state: State, hop: NetworkRequest.HopId) {
  const request = yield* hopOf(state, hop)
  const sent = request.sentBodies[state.ids.redirectsOf(hop)]
  if (sent === undefined || !sent.hasBody) return Option.none<Uint8Array>()
  if (Option.isSome(sent.carried)) return sent.carried
  if (request.hop !== hop) {
    return yield* Effect.fail(
      Kit.unsupported("body.redirect", "Chromium keeps only the last hop's request body, and the event didn't carry it")
    )
  }
  const { base64Encoded, postData } = yield* Kit.protocol(
    Network.getRequestPostData({ requestId: request.requestId as Network.RequestId }).pipe(
      Protocol.on(request.target.session)
    )
  )
  return Option.some(yield* Kit.bodyBytes(postData, base64Encoded === true, "Network.getRequestPostData"))
})

/** Exact event bytes, or a guarded current-hop native read; legacy recording reads remain unchanged. */
export const captureRequestBody = Effect.fnUntraced(
  function*(
    state: State,
    snapshot: NetworkRequest.NetworkRequest,
    limit: number
  ): Effect.fn.Return<Adapter.RequestBody, Adapter.AdapterError> {
    const request = yield* hopOf(state, snapshot.hop)
    const where = placementOf(state, request.target)
    if (where === undefined || Option.isNone(state.registry.bodyLimit(where, "request"))) {
      return { _tag: "Unavailable", why: "notCollected" }
    }
    const sent = request.sentBodies[state.ids.redirectsOf(snapshot.hop)]
    if (sent === undefined) return { _tag: "Unavailable", why: "unavailable" }
    if (!sent.hasBody) return { _tag: "Absent" }
    if (Option.isSome(sent.carried)) {
      return sent.carried.value.length > limit
        ? { _tag: "OverLimit" }
        : { _tag: "Bytes", bytes: sent.carried.value }
    }
    // A multipart fallback can silently omit files. No partial input reaches a decoder.
    if (/^multipart\//i.test(snapshot.headers["content-type"] ?? "")) return { _tag: "Incomplete" }
    if (request.hop !== snapshot.hop) return { _tag: "Unavailable", why: "redirect" }
    const result = yield* Kit.protocol(
      Network.getRequestPostData({ requestId: request.requestId as Network.RequestId }).pipe(
        Protocol.on(request.target.session)
      )
    ).pipe(Effect.result)
    if (request.hop !== snapshot.hop) return { _tag: "Unavailable", why: "redirect" }
    if (result._tag === "Failure") {
      if (result.failure.reason._tag === "Protocol" && result.failure.reason.error.reason._tag === "Rejected") {
        return { _tag: "Unavailable", why: "unavailable" }
      }
      return yield* Effect.fail(result.failure)
    }
    const bytes = yield* Kit.bodyBytes(
      result.success.postData,
      result.success.base64Encoded === true,
      "Network.getRequestPostData"
    )
    // The fallback can omit file parts. An empty string cannot establish a complete
    // empty payload; only carried event bytes can establish that representation.
    if (bytes.length === 0) return { _tag: "Unavailable", why: "unavailable" }
    return bytes.length > limit ? { _tag: "OverLimit" } : { _tag: "Bytes", bytes }
  }
)
