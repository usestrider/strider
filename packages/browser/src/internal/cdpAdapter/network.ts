/**
 * The network on CDP: the `Network` domain's requests, one hop per redirect, keyed by session and request id;
 * their headers as the network sent and received them (`ExtraInfo`, QUIRKS.md, Q158); WebSocket and EventSource
 * connections; and the bodies kept for them.
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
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
import * as Declarations from "../declarations.ts"
import * as HeaderFields from "../headerFields.ts"
import type * as ProtocolClient from "../protocolClient.ts"
import * as Sizes from "../requestSizes.ts"
import * as Timing from "../requestTiming.ts"
import * as Urls from "../urls.ts"
import * as Carried from "./carried.ts"
import { carryIntercepts } from "./declare.ts"
import * as InFlight from "./inFlight.ts"
import { postData, resourceTypes } from "./mapping.ts"
import * as Moving from "./moving.ts"
import { emitResponse, mayMissExtraInfo, release, releaseIfExtraInfoMayBeMissing, servedBy } from "./responses.ts"
import {
  collecting,
  credentialsScope,
  dispatchContext,
  dropCollectors,
  dropPending,
  dropProxyAuthOn,
  dropUnroutedAuthPauses,
  endConnections,
  type Event,
  type ExtraInfo,
  type FrameEntry,
  frameOf,
  letGoOf,
  type NavigationEntry,
  type PageEntry,
  placement,
  placementOf,
  type RequestEntry,
  requestHolders,
  requestInitiator,
  requestKey,
  requestOfPause,
  requestScope,
  resumeUndecided,
  senderOf,
  settlePendingLoss,
  sizesOf,
  type State,
  streamOwner,
  takePendingAttribution,
  type TargetEntry,
  timingOf,
  unattributedIn,
  type WorkerBody
} from "./state.ts"
import { endNavigation } from "./tree.ts"

/** A hop this connection no longer keeps: it keeps the last finished requests while there is room (Q177). */
const notKept = (state: State, hop: NetworkRequest.HopId) =>
  Kit.missing(
    state.ids,
    hop,
    () => Kit.unsupported("body.forgotten", "Strider no longer keeps this request: it keeps the last ones finished")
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

/** The reason phrase of a raw HTTP/1 status line, as `HTTP/1.1 304 Not Modified`. */
const reasonPhrase = (headersText: string | undefined) =>
  headersText === undefined ? undefined : /^HTTP\/\S+ \d{3} ?([^\r\n]*)/.exec(headersText)?.[1]

/** Reports headers the network sent or received for a hop; the current hop's received ones go with its response. */
const deliver = (
  state: State,
  request: RequestEntry,
  hop: NetworkRequest.HopId,
  { headers, headersText, phase, statusCode, statusText }: ExtraInfo
) => {
  // The record has a key per case a name was sent in, its repeats joined with a newline, and the keys sorted: over
  // HTTP/1 the text, which has the same fields, gives their order
  const fields = HeaderFields.ordered(HeaderFields.fieldsOf(headers), headersText)
  // A 304 says only here that the response is the cache's, revalidated
  if (statusCode === 304 && hop === request.hop) request.network = false
  state.buffer.emit({ _tag: "HopHeaders", hop, phase, fields })
  if (hop !== request.hop) return
  if (phase === "response") {
    request.received = fields
    // A reloaded document's response event gives the cached 200 its revalidation answered; this, the server's 304
    if (statusCode !== undefined) request.receivedStatus = { code: statusCode, text: statusText ?? "" }
    release(state, request, true)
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
    fields: HeaderFields.fieldsOf(request.requestHeaders)
  })
}

/** The headers as sent and received: to the hop they belong to, or kept until its request is sent. */
const rawHeaders = (state: State, key: string, extra: ExtraInfo) => {
  // An extra-info event carries no URL, so a request the model doesn't report is known by its id
  if (state.unreported.has(key)) return
  const request = state.requests.get(key)
  if (request !== undefined) return assign(state, request, extra)
  const early = state.earlyHeaders.get(key) ?? { extras: [], unsure: false }
  early.extras.push(extra)
  state.earlyHeaders.set(key, early)
  if (state.earlyHeaders.size > 500) state.earlyHeaders.delete(state.earlyHeaders.keys().next().value!)
}

/** What a connection's request on `target` is opened under: its frame, and that frame's document. */
const openedUnder = (state: State, target: TargetEntry) => {
  // A request on a page's session names no frame here, so it is the page's main frame's
  const frame = target.frame ?? (target.kind === "page" ? state.frames.get(target.page?.targetId ?? "") : undefined)
  return {
    frameId: frame?.frameId ?? (target.kind === "page" ? target.page?.targetId : undefined),
    loaderId: frame?.document?.loaderId
  }
}

/** Ends the EventSource connection whose request ended, on `error` where it did. */
const eventSourceEnded = (state: State, target: TargetEntry, requestId: string, error?: string) => {
  const connection = state.connections.get(requestKey(target, requestId))
  if (connection?.kind !== "eventSource") return
  endConnections(state, (each) => each === connection, { error, withPage: true })
}

const webSocketFrame = (
  { state, target }: Event,
  requestId: string,
  direction: "sent" | "received",
  frame: Network.WebSocketFrame
) => {
  if (target === undefined) return
  const id = state.connections.get(requestKey(target, requestId))?.id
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

/** Whether a page's chunks are counted or streamed, for the session of one of its targets. */
const chunksWanted = (state: State, page: PageEntry | undefined, session: ProtocolClient.Session | undefined) =>
  page !== undefined && !page.ended && !page.context.disposed &&
  (page.context.requestSizes !== undefined || state.bodyStreams.has(page) ||
    (session !== undefined && state.streaming.has(session)))

/**
 * Chunk accounting belongs only to live sessions of an opted-in context: a page's, or a service or shared worker's.
 * The reader may see attachment state before the fold catches up. Launched browsers pause new targets;
 * attached browsers need not pause pages. Both send Network.enable only from the gate, after the fold registers
 * the target, so chunk events cannot precede registration. The claims path refuses requestSizes on existing
 * contexts. Keep these invariants so the early filter cannot drop bytes from an enabled request.
 */
export const eventScopes = (state: State): NonNullable<ProtocolClient.Fold["eventScopes"]> =>
  new Map([
    [Network.dataReceived.method, (session: ProtocolClient.Session) => {
      // A worker's listening session's chunks are counted as its own session's are, though that session has ended
      const listened = state.listenerSessions.get(session)
      if (listened !== undefined) {
        const own = state.targetsById.get(listened.targetId)?.session
        return chunksWanted(state, listened.page, own)
      }
      const target = state.targets.get(session)
      if (target === undefined || target.ended) return false
      // A request that starts as durable messages turn on is kept only as its event folds
      if (target.switchingBodies !== undefined) return true
      // A service worker's response is counted against the limit its body mirror reads it to
      if (target.bodyMirror !== undefined) return true
      const page = target.page ?? target.frame?.page
      // A service or shared worker's chunks are counted where its context collects sizes or streams bodies, or a
      // reader streams one
      if (page === undefined) {
        const context = state.workerContexts.get(target)
        return context !== undefined && !context.disposed &&
          (context.requestSizes !== undefined || state.bodyStreams.has(context) || state.streaming.has(session))
      }
      return chunksWanted(state, page, session)
    }]
  ])

// ── Listening sessions ────────────────────────────────────────────────────────────────────────────────────

/** What tells a request's two reports apart, where its worker has a listening session. */
const besideOf = (state: State, request: RequestEntry) => {
  // Most connections have none: every chunk of data passes here
  if (
    request.beside === undefined && state.listenedWorkers.size > 0 && request.target.kind === "worker" &&
    state.listenedWorkers.has(request.target.targetId)
  ) {
    request.beside = { redirects: new Set(), bytes: undefined, own: 0, listener: 0, counted: 0 }
  }
  return request.beside
}

const listenedMethods = new Set<string>([
  Network.requestWillBeSent.method,
  Network.responseReceived.method,
  Network.dataReceived.method,
  Network.loadingFinished.method,
  Network.loadingFailed.method
])

/**
 * Folds what a worker's listening session says of a request already in flight, as its own session would have: a
 * redirect, the response, its data and its end. Whichever session reports a message first has it folded, and the other
 * report is dropped (`RequestEntry.beside`), so nothing depends on whether the worker's own session is still heard.
 */
export const listenerReported = (
  state: State,
  targetId: string,
  method: string,
  params: unknown,
  received: number
) => {
  if (!listenedMethods.has(method)) return
  const message = params as { readonly requestId: string; readonly redirectResponse?: unknown }
  // Only a redirect's says anything of a request in flight
  if (method === Network.requestWillBeSent.method && message.redirectResponse === undefined) return
  let request: RequestEntry | undefined
  for (const each of state.requests.values()) {
    if (each.requestId !== message.requestId || each.target.kind !== "worker") continue
    if (each.target.targetId === targetId && !Deferred.isDoneUnsafe(each.finished)) request = each
  }
  if (request === undefined || besideOf(state, request) === undefined) return
  const target = request.target
  state.handlers.apply(method, params, { ...dispatchContext(state, target), received, listener: true })
  // `ExtraInfo` comes on the scope's session, which may have ended with the response still to be released by it
  if (target.ended || requestScope(target).ended) mayMissExtraInfo(state, request)
}

/**
 * Marks that a worker's listening session reported a request's end first: the request ends now, but the session a
 * stream asked for its bytes may still have some to report.
 */
const endedFirst = (request: RequestEntry | undefined) => {
  if (request?.beside !== undefined) request.beside.bytes = Deferred.makeUnsafe<void, string>()
}

/**
 * Whether a loading end is the worker's own session's report of one its listening session reported first. The request
 * has ended already; the bytes of its body end with this report, or fail with `error`.
 */
const endHeard = (state: State, target: TargetEntry, requestId: string, error?: string) => {
  const bytes = state.requests.get(requestKey(target, requestId))?.beside?.bytes
  if (bytes === undefined) return false
  Deferred.doneUnsafe(bytes, error === undefined ? Effect.void : Effect.fail(error))
  return true
}

// ── Events ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The credential-attempt maps a request's `Network` id can sit in: every scope when a shared worker's main script
 * reports on the worker after pausing on its creating page or frame, otherwise the target's own credentials scope.
 */
const attemptedScopes = (state: State, target: TargetEntry, networkId: string) => {
  if (target.kind === "shared_worker" && networkId === target.targetId) {
    return [...state.credentialsAttempted.values()]
  }
  const attempted = state.credentialsAttempted.get(credentialsScope(target))
  return attempted === undefined ? [] : [attempted]
}

/**
 * Releases a chain's temporary interception hold once its final response headers arrive, keeping the attempt record
 * until the request ends.
 */
const releaseAttemptHold = (state: State, target: TargetEntry, networkId: string) => {
  const heldTargets = new Set<TargetEntry>()
  for (const attempted of attemptedScopes(state, target, networkId)) {
    const held = attempted.get(networkId)
    if (held === undefined) continue
    attempted.set(networkId, undefined)
    if (!held.ended) heldTargets.add(held)
  }
  for (const held of heldTargets) state.buffer.later(carryIntercepts(state, held).pipe(Effect.ignore))
}

/** A request's chain needs no attempt record or interception hold once it ends. */
const dropAttempted = (state: State, target: TargetEntry, networkId: string) => {
  const heldTargets = new Set<TargetEntry>()
  for (const attempted of attemptedScopes(state, target, networkId)) {
    if (!attempted.has(networkId)) continue
    const held = attempted.get(networkId)
    attempted.delete(networkId)
    if (held !== undefined && !held.ended) heldTargets.add(held)
  }
  for (const held of heldTargets) state.buffer.later(carryIntercepts(state, held).pipe(Effect.ignore))
}

/**
 * A request's proxy-authentication records end with it: those of the target it ends on, and of the targets its
 * current hop was sent and paused on, which a handover to another session leaves behind.
 */
const dropProxyAuth = (target: TargetEntry, request: RequestEntry | undefined, networkId: string) =>
  dropProxyAuthOn(
    new Set(
      [target, request?.attribution.target, request?.attribution.pausedOn].filter((holder) => holder !== undefined)
    ),
    networkId
  )

/**
 * Ends open auth obligations for a request that has failed or finished, or preserves the terminal evidence on an
 * in-flight resolving obligation so it ends if its answer fails or is interrupted. A pause at the request or response
 * phase stays: Chromium reports a `keepalive` request failed as its frame goes while still holding it, so only the
 * answer's reply says whether it's held.
 */
const endAuthObligations = (
  state: State,
  target: TargetEntry,
  request: RequestEntry | undefined,
  networkId: string,
  evidence: string
) => {
  const holders = requestHolders(state, target, request, networkId)
  for (const [id, obligation] of state.obligations) {
    if (
      obligation._tag !== "PausedRequest" ||
      obligation.phase !== "auth" ||
      obligation.networkId !== networkId ||
      !holders.has(obligation.target)
    ) continue
    if (obligation.resolving === true) {
      obligation.endedEvidence ??= evidence
      continue
    }
    state.obligations.delete(id)
    Moving.sync(state)
    state.buffer.emit({ _tag: "ObligationEnded", obligation: id, reason: "targetGone", evidence })
  }
}

/** A finished request's document no longer waits to commit: its body streams read it whole (`settled`). */
const endCommitWait = (state: State, request: RequestEntry) => {
  if (request.resourceType === "document") state.commits.delete(request.requestId)
}

/**
 * Drops what a request's end would have, as the request is forgotten. One Chromium reported no end for can still have
 * its attempt record, which keeps interception on, and the rest of what waits for that end; a finished one has none.
 */
export const forgetting = (state: State, request: RequestEntry) => {
  const key = requestKey(request.target, request.requestId)
  dropAttempted(state, request.target, request.requestId)
  state.routeFailed.delete(key)
  state.unreported.delete(key)
  state.earlyHeaders.delete(key)
  endCommitWait(state, request)
  InFlight.forget(request)
}

/**
 * Whether a navigation's document request failed after the site answered it with an error status and an empty body,
 * which Chromium fails `net::ERR_HTTP_RESPONSE_CODE_FAILURE` and shows as an error page that is that response's
 * document. A proxy that refuses the request's credentials answers 407 and fails it with the same error, but its
 * answer is the proxy's, not the site's, so that navigation fails.
 */
export const emptyErrorStatus = (navigation: NavigationEntry) =>
  navigation.failed === "net::ERR_HTTP_RESPONSE_CODE_FAILURE" && navigation.responded && navigation.status !== 407
/**
 * Ends a request as failed, as the browser's `Network.loadingFailed` reports it; a request already ended stays so. A
 * response still waiting for its headers keeps waiting, and the failure is reported after it.
 */
const fail = (
  state: State,
  target: TargetEntry,
  requestId: string,
  errorText: string,
  canceled: boolean,
  received: number
) => {
  const key = requestKey(target, requestId)
  // A pause still waiting for this request's event won't get it
  resumeUndecided(state, target, requestId)
  // A page's abort isn't the request's end, as a route's failing it is
  if (canceled && !state.routeFailed.has(key)) Carried.aborted(state, requestId)
  else Carried.drop(state, requestId)
  const request = state.requests.get(key)
  if (request !== undefined && !Deferred.isDoneUnsafe(request.finished) && request.workerScript) {
    unannouncedRedirects(state, request, undefined)
  }
  dropPending(state, key)
  dropAttempted(state, target, requestId)
  state.unreported.delete(key)
  const routed = state.routeFailed.delete(key)
  dropProxyAuth(target, request, requestId)
  dropUnroutedAuthPauses(state, target, request, requestId)
  if (!routed) endAuthObligations(state, target, request, requestId, "cdp:Network.loadingFailed")
  if (request === undefined) {
    // Chromium sends no `Network.requestWillBeSent` for a navigation it blocks before sending its request, as one the
    // page's content security policy refuses; its `Network.loadingFailed` carries the navigation's loader id, on the
    // session of the navigation's frame. A request that was announced and has since been retired isn't one of these.
    const navigation = state.navigations.get(requestId)
    if (navigation !== undefined && !navigation.announced && navigation.frame.owner === target) {
      failNavigation(state, navigation, errorText, routed, received)
    }
    return
  }
  if (Deferred.isDoneUnsafe(request.finished)) return
  const collected = sizesOf(state, request) !== undefined
  dropCollectors(state, request)
  // Keep the failed hop eligible for late sent headers. Earlier redirect obligations
  // still consume their own ExtraInfo first. A held response goes before the failure, which waits behind it.
  const phases = new Set<ExtraInfo["phase"]>(["request", ...request.ahead.map((extra) => extra.phase)])
  expectExtraInfo(
    state,
    request,
    Array.from(phases).filter((phase) =>
      !request.owed.some((entry) => entry.hop === request.hop && entry.phase === phase)
    )
  )
  const at = Adapter.now()
  const failed = () => {
    // A response's header bytes are counted as it arrives (over HTTP/1.x), so a load that fails after it keeps
    // them, for a response the network sent. A held response's `ExtraInfo` says whether it was a 304's
    // revalidation; one released without it isn't counted (`release`). Chromium never counts a request's, and a
    // failure leaves the transfer and body unknown
    const headers = Sizes.cdpFailed(request.network ? request.framing : undefined)
    if (collected && Option.isSome(headers.responseHeadersSize)) {
      state.buffer.emit({ _tag: "HopSizes", hop: request.hop, sizes: headers })
    }
    state.buffer.emit({
      _tag: "RequestFailed",
      hop: request.hop,
      error: errorText,
      ...Sizes.headerBytes(headers),
      canceled,
      at
    })
  }
  // Chromium can send a response's ExtraInfo after its load fails, as it does for a 204, a download or an empty error
  // page, so a held response still waits for it, and the failure is reported after it
  if (request.held !== undefined) request.held.after.push(failed)
  else failed()
  Deferred.doneUnsafe(request.finished, Effect.fail(errorText))
  releaseIfExtraInfoMayBeMissing(state, request)
  endCommitWait(state, request)
  state.retire(requestKey(request.target, requestId))
  const navigation = request.navigation
  if (navigation === undefined || request.requestId !== navigation.loaderId) return
  failNavigation(state, navigation, errorText, routed, received)
}

/** Ends a navigation whose document request failed, unless it has already ended. */
const failNavigation = (
  state: State,
  navigation: NavigationEntry,
  errorText: string,
  routed: boolean,
  received: number
) => {
  if (navigation.ended) return
  navigation.failed = errorText
  if (navigation.status === 204 || navigation.status === 205) {
    endNavigation(
      state,
      navigation,
      {
        _tag: "NoContent",
        status: navigation.status,
        response: Option.fromUndefinedOr(navigation.documentHop)
      },
      "cdp:Network.loadingFailed",
      received
    )
  } else if (errorText === "net::ERR_ABORTED" && !routed && navigation.replacement !== undefined) {
    endNavigation(
      state,
      navigation,
      { _tag: "Superseded", by: navigation.replacement.first },
      "cdp:Network.loadingFailed",
      received
    )
  } else if (
    (errorText !== "net::ERR_ABORTED" || routed) && !emptyErrorStatus(navigation)
  ) {
    // An error page may still commit under this loader; it is reported as the document it created
    navigation.frame.failed.set(navigation.loaderId, navigation)
    endNavigation(
      state,
      navigation,
      { _tag: "Failed", error: errorText, errorDocument: Option.none() },
      "cdp:Network.loadingFailed",
      received
    )
  }
  // An abort stays pending until a download, a new navigation, an error page or the frame's
  // `Page.frameStoppedLoading` says what it was. So does the site's error status with no body, whose response
  // was received: Chromium commits an error page for it under this loader, and the navigation commits that page as
  // the response's document, as it would have committed the body
}

/**
 * Ends the unfinished document request of a frame that is removed, as aborted. Chromium may report the aborted
 * load only on a session the request moved from, or not at all once the frame's target has detached.
 */
export const endRemovedDocument = (state: State, frame: FrameEntry, received: number) => {
  for (const request of Array.from(state.requests.values())) {
    if (request.frame !== frame || request.resourceType !== "document" || Deferred.isDoneUnsafe(request.finished)) {
      continue
    }
    fail(state, request.target, request.requestId, "net::ERR_ABORTED", true, received)
  }
}

/**
 * Ends the request of a frame's document as the frame commits the next one, if its load hasn't ended. Chromium sends
 * neither `Network.loadingFinished` nor `Network.loadingFailed` for a document request whose load the next commit cut
 * off, even once its response ends, and no longer has its body; the request ends as aborted, as Firefox reports it.
 * The document's other requests, such as a keepalive fetch or a beacon, can outlive it and are left to end on their
 * own.
 */
export const endLeftDocument = (state: State, frame: FrameEntry, loaderId: string, received: number) => {
  for (const request of state.requests.values()) {
    if (request.frame !== frame || request.requestId !== loaderId || request.navigation?.loaderId !== loaderId) continue
    fail(state, request.target, request.requestId, "net::ERR_ABORTED", true, received)
    return
  }
}

/** Ends a WebSocket's handshake that got no response as failed; one that got its response has ended already. */
const handshakeFailed = (state: State, target: TargetEntry, requestId: string, error: string, received: number) => {
  const request = state.requests.get(requestKey(target, requestId))
  if (request?.resourceType === "webSocket") fail(state, target, requestId, error, false, received)
}

/**
 * A navigation can reuse a prefetch redirect whose ExtraInfo was reported under the prefetch's request ID.
 * Chromium repeats its network response, including both timestamps, even when `fromPrefetchCache` is false.
 */
const redirectExpectsExtraInfo = (
  target: TargetEntry,
  request: RequestEntry,
  response: Network.Response,
  announced: boolean | undefined
): boolean => {
  if (announced !== true) return false
  const requestTime = response.timing?.requestTime
  const responseTime = response.responseTime
  if (
    request.target !== target || requestTime === undefined || requestTime <= 0 || !Number.isFinite(requestTime) ||
    responseTime === undefined || responseTime <= 0 || !Number.isFinite(responseTime)
  ) return true
  if (request.prefetch === true && servedBy(request, response) === "network") {
    const redirects = target.prefetchRedirects ??= new Map()
    redirects.set(requestTime, { url: response.url, status: response.status, responseTime })
    if (redirects.size > 500) redirects.delete(redirects.keys().next().value!)
  }
  const startedAt = request.documentStartedAt
  if (startedAt === undefined || !(requestTime < startedAt)) return true
  const prefetch = target.prefetchRedirects?.get(requestTime)
  return prefetch?.url !== response.url || prefetch.status !== response.status || prefetch.responseTime !== responseTime
}

/**
 * Ends a request's current hop as a redirect, with the response it got, and makes `next` its current hop. The
 * hop expects `ExtraInfo` if Chromium announced it and it wasn't already reported under a prefetch's request ID.
 */
const redirect = (
  state: State,
  request: RequestEntry,
  ended: {
    readonly response: Network.Response
    readonly hasExtraInfo: boolean
    readonly timestamp: number | undefined
  },
  next: {
    readonly url: string
    readonly headers: Network.Headers
    readonly body: RequestEntry["sentBodies"][number]
    readonly attribution: RequestEntry["attribution"]
    readonly wallTime: number
  }
) => {
  if (ended.hasExtraInfo) {
    expectExtraInfo(state, request, ["request", "response"])
    // An unrecognized prefetch reuse can still take a later hop's ExtraInfo.
    if (request.resourceType === "document") mayMissExtraInfo(state, request)
  } else noExtraInfo(state, request)
  const timing = timingOf(state, request)
  timing?.response(ended.response.timing)
  if (ended.timestamp !== undefined) timing?.finish(ended.timestamp)
  dropCollectors(state, request)
  emitResponse(state, request, ended.response)
  state.buffer.emit({ _tag: "RequestFinished", hop: request.hop, ...Sizes.unknown, at: Adapter.now() })
  // The earlier hop's id stays, so a body read for it says it was a redirect (QUIRKS.md, Q39)
  request.attribution = next.attribution
  // A pause that came first named a provisional hop, which this hop adopts onto its real id
  const issued = request.attribution.hop
  request.attribution.hop = undefined
  request.attribution.request = undefined
  request.servedFromCache = false
  request.received = undefined
  request.receivedStatus = undefined
  request.unbuffered = request.target.unbuffering
  request.responseStatus = undefined
  request.requestHeaders = next.headers
  request.sentReported = false
  request.redirects++
  request.hop = state.ids.hop(request.id, request.redirects)
  request.wallTime = next.wallTime
  if (request.navigation !== undefined && request.requestId === request.navigation.loaderId) {
    request.navigation.responded = false
  }
  request.url = next.url
  request.sentBodies[request.redirects] = next.body
  state.hops.set(request.hop, request)
  return issued !== undefined && issued !== request.hop ? issued : undefined
}

/**
 * Reports a request's current hop as sent, keeping its sizes and timing where its context collects them; its timing
 * needs the browser's clock as the hop was sent, which a hop no request event announced doesn't have.
 */
const sent = (
  state: State,
  target: TargetEntry,
  request: RequestEntry,
  hop: {
    readonly method: string
    readonly url: string
    readonly headers: Network.Headers
    readonly clock: { readonly timestamp: number; readonly wallTime: number } | undefined
    readonly adopted?: NetworkRequest.HopId | undefined
  }
) => {
  const found = collecting(state, request)
  // A request queued past its context's disposal keeps nothing
  const collects = found === undefined || found.context.disposed ||
      (target.page ?? target.frame?.page)?.context.disposed === true
    ? undefined
    : found
  if (collects?.context.requestSizes !== undefined) {
    Sizes.keep(collects.context.requestSizes, request.hop, collects.owner)
  }
  if (collects?.context.requestTiming !== undefined && hop.clock !== undefined) {
    const id = request.hop
    Timing.keep(
      collects.context.requestTiming,
      id,
      Timing.collector(
        Timing.cdp,
        hop.clock,
        (timing) => state.buffer.emit({ _tag: "HopTiming", hop: id, timing }),
        collects.owner
      )
    )
  }
  const initiator = requestInitiator(state, target, request, undefined)
  // A worker with no page names its context for a request no realm sent, as a new service worker's script, which
  // its session reports before the worker has one, so the context's events report it
  const { context, page } = unattributedIn(state, initiator, target)
  const sender = senderOf(state, request)
  state.buffer.emit({
    _tag: "RequestSent",
    ...(hop.adopted === undefined ? {} : { adopted: hop.adopted }),
    ...(context === undefined ? {} : { context }),
    // One whose frame or worker is listed no longer, or whose worker has no realm yet, is its page's
    ...(page !== undefined && (sender.gone || (sender.worker !== undefined && sender.worker.realm === undefined))
      ? { page }
      : {}),
    request: new NetworkRequest.NetworkRequest({
      hop: request.hop,
      method: Kit.methodOf(hop.method),
      url: Urls.reported(hop.url),
      ...HeaderFields.of(HeaderFields.fieldsOf(hop.headers)),
      resourceType: request.resourceType,
      initiator,
      cause: request.cause ?? Option.none(),
      wallTime: request.wallTime,
      at: Adapter.now()
    })
  })
}

const redirectStatuses = new Set([301, 302, 303, 307, 308])

/**
 * Ends the hops a dedicated worker's script request was redirected through, before its response on the worker's
 * session, or before it fails. Chromium announces none of them: no `Network.requestWillBeSent` with a
 * `redirectResponse` comes on either session. The session that sent the request gets each hop's `ExtraInfo` pair,
 * the redirect's a redirect status (`301, 302, 303, 307, 308`) naming its `location`; then the worker's session gets
 * the response of the URL it landed on, under the request's first id, or the request fails there, as when its redirect
 * leaves the page's origin (recorded, Chromium 155). So each waiting response `ExtraInfo` with one of those redirect
 * statuses and a parsable `location` ends the current hop as its redirect, with the headers and status it carries,
 * whatever the URLs are: a script can redirect back to its own URL, as when the redirect sets a cookie. The first
 * response `ExtraInfo` that isn't one — including a terminal `300`, which Chromium doesn't follow — is the landed
 * response's own, and the hop it belongs to is the one that lands or fails.
 */
const unannouncedRedirects = (state: State, request: RequestEntry, landed: Network.Response | undefined) => {
  while (true) {
    const extra = request.ahead.find((each) => each.phase === "response")
    if (extra?.statusCode === undefined || !redirectStatuses.has(extra.statusCode)) return
    const location = Object.entries(extra.headers).find(([name]) => name.toLowerCase() === "location")?.[1]
    if (typeof location !== "string" || !URL.canParse(location, request.url)) return
    const headers = request.requestHeaders
    const nextUrl = new URL(location, request.url).href
    const pending = takePendingAttribution(state, request.target, request.requestId, {
      url: nextUrl,
      redirect: true,
      previousFetchId: request.attribution.fetchId
    })
    const adopted = redirect(state, request, {
      response: {
        url: request.url,
        status: extra.statusCode,
        statusText: extra.statusText ?? "",
        headers: extra.headers,
        mimeType: "",
        charset: "",
        connectionReused: false,
        connectionId: 0,
        encodedDataLength: 0,
        securityState: landed?.securityState ?? "unknown"
      },
      hasExtraInfo: true,
      timestamp: undefined
    }, {
      url: nextUrl,
      headers,
      body: { hasBody: false, carried: Option.none() },
      attribution: pending ?? { target: request.target, fulfilled: false },
      // Chromium emits no request event or browser wall time for dedicated-worker script redirect hops
      wallTime: Date.now()
    })
    // A worker's script is fetched with GET, which every redirect keeps
    sent(state, request.target, request, { method: "GET", url: request.url, headers, clock: undefined, adopted })
  }
}

/**
 * Applies, in the order they came, the events of each CORS preflight that was waiting for the request `target` just
 * sent as `networkId`: one on the same target, or, for a dedicated worker's request, one on its page's session.
 */
const precededBy = (state: State, target: TargetEntry, networkId: string) => {
  for (const [key, waiting] of state.awaitingInitiator) {
    if (waiting.initiator !== networkId) continue
    const named = waiting.target === target ||
      (target.kind === "worker" && waiting.target.kind !== "worker" && waiting.target.page !== undefined &&
        waiting.target.page === target.page)
    if (!named) continue
    state.awaitingInitiator.delete(key)
    for (const apply of waiting.events) apply()
    settlePendingLoss(state, key)
  }
}

/**
 * Chromium can commit a page's next document before it names a worker the one before started as it was left, which
 * then passes for the next one's. A dedicated worker's script has the origin of the frame that started it, so where
 * that is the page's main frame, a script of another origin than the document the worker was taken to be of says it is
 * the earlier one's. An opaque origin says nothing, and on one origin nothing tells the two apart. An iframe's origin
 * can differ from the page's, so its worker's script says nothing either.
 */
const disownLateWorker = (state: State, { requestId, request }: Network.RequestWillBeSentParams): void => {
  // A worker's script has the worker's target id as its request id
  const worker = state.discovered.get(requestId)
  if (worker?.startedIn === undefined) return
  const frame = state.frames.get(worker.startedIn.frameId)
  if (frame === undefined || frame.parent !== undefined) return
  const document = state.documentsByLoader.get(worker.startedIn.loaderId)?.origin
  const script = URL.canParse(request.url) ? new URL(request.url).origin : "null"
  // Chromium writes an opaque document's origin as `://`
  if (script !== "null" && document !== undefined && document !== "://" && document !== "null" && script !== document) {
    worker.startedIn = undefined
  }
}

export const register = (handlers: Kit.Handlers<Event>) => {
  /**
   * Keeps an event of a CORS preflight still waiting for the request it precedes, to apply once that request comes
   * (`precededBy`): true when it was kept. Its `ExtraInfo` waits in `earlyHeaders`, as any that comes early does.
   */
  const awaited = (method: string, requestId: string, params: unknown, event: Event) => {
    if (event.target === undefined) return false
    const waiting = event.state.awaitingInitiator.get(requestKey(event.target, requestId))
    if (waiting === undefined) return false
    waiting.events.push(() => handlers.apply(method, params, event))
    return true
  }
  return handlers
    .on(Network.requestWillBeSent, (params, event) => {
      const { state, target } = event
      if (target === undefined) return
      disownLateWorker(state, params)
      Moving.reported(state, params)
      if (awaited(Network.requestWillBeSent.method, params.requestId, params, event)) return
      const key = requestKey(target, params.requestId)
      let request = state.requests.get(key)
      if (
        request === undefined &&
        (state.unreported.has(key) || Urls.answeredLocally(params.request.url) ||
          (params.type === "Other" && params.initiator.type === "other" &&
            Urls.siteIcon(params.request.url, params.documentURL)))
      ) {
        // The browser answers it itself, or asks for the site's icon on its own, or redirects either: no request, so
        // the events that follow for its id find none
        dropPending(state, key)
        state.earlyHeaders.delete(key)
        state.lostWhilePending.delete(key)
        if (!state.unreported.has(key)) state.unreported.set(key, new Set())
        if (state.unreported.size > 500) state.unreported.delete(state.unreported.keys().next().value!)
        // A pause that waited for this event goes on as it says
        resumeUndecided(state, target, params.requestId)
        return
      }
      let adopted: NetworkRequest.HopId | undefined
      if (request !== undefined && params.redirectResponse !== undefined) {
        const heard = besideOf(state, request)?.redirects
        const redirected = `${params.redirectResponse.responseTime} ${params.redirectResponse.url}`
        if (heard?.has(redirected) === true) return
        heard?.add(redirected)
        const pending = takePendingAttribution(state, target, params.requestId, {
          url: params.request.url,
          redirect: true,
          previousFetchId: request.attribution.fetchId
        })
        adopted = redirect(state, request, {
          response: params.redirectResponse,
          hasExtraInfo: redirectExpectsExtraInfo(target, request, params.redirectResponse, params.redirectHasExtraInfo),
          timestamp: params.timestamp
        }, {
          url: params.request.url,
          headers: params.request.headers,
          body: sentBody(state, target, params.request),
          attribution: pending ?? { target, fulfilled: false },
          wallTime: Kit.wallTime(params.wallTime * 1000)
        })
        InFlight.redirected(state, request)
      } else {
        // A CORS preflight names no frame, only the request it precedes, whose frame or worker it takes: on this
        // target, or, for a preflight on a page's session, one of its dedicated workers
        const precedes = params.frameId === undefined && params.initiator.requestId !== undefined
          ? requestOfPause(state, target, params.initiator.requestId)
          : undefined
        if (
          precedes === undefined && params.frameId === undefined && params.initiator.type === "preflight" &&
          params.initiator.requestId !== undefined
        ) {
          // Chromium's network service can report a preflight before the renderer reports the request it precedes:
          // it waits for that request, until it comes or this target ends
          state.awaitingInitiator.set(key, {
            target,
            initiator: params.initiator.requestId,
            events: [() => handlers.apply(Network.requestWillBeSent.method, params, event)]
          })
          return
        }
        const pending = takePendingAttribution(state, target, params.requestId, {
          url: params.request.url,
          redirect: false
        })
        const frame = params.frameId !== undefined ? frameOf(state, params.frameId) : precedes?.frame
        const current = frame?.document
        const worker = precedes === undefined
          ? undefined
          : precedes.worker ??
            (precedes.target !== target && precedes.target.kind === "worker" ? precedes.target : undefined)
        const navigation = params.type === "Document" ? state.navigations.get(params.loaderId) : undefined
        if (navigation !== undefined && params.requestId === navigation.loaderId) navigation.announced = true
        const id = pending?.request ?? state.ids.request()
        const hop = state.ids.hop(id, 0)
        const attribution = pending ?? { target, fulfilled: false }
        if (attribution.hop !== undefined) {
          if (attribution.hop !== hop) adopted = attribution.hop
          attribution.hop = undefined
          attribution.request = undefined
        }
        // A request with no loader, as a dedicated worker's script, is its frame's current document's
        const loaderId = params.loaderId !== "" ? params.loaderId : current?.loaderId
        const sentUnder = precedes !== undefined
          ? precedes.sentUnder
          : params.type === "Document" || frame === undefined || loaderId === undefined
          ? undefined
          : { frameId: frame.frameId, loaderId }
        request = {
          id,
          target,
          requestId: params.requestId,
          redirects: 0,
          hop,
          wallTime: Kit.wallTime(params.wallTime * 1000),
          url: params.request.url,
          frame,
          document: params.type !== "Document" && params.loaderId !== "" && frame !== undefined
            ? {
              loaderId: params.loaderId,
              generation: current?.loaderId === params.loaderId ? current.generation : 0
            }
            : undefined,
          sentUnder,
          navigation,
          worker,
          finished: Deferred.makeUnsafe(),
          servedFromCache: false,
          network: false,
          attribution,
          resourceType: resourceTypes[params.type ?? "Other"] ?? "other",
          prefetch: params.type === "Prefetch" ? true : undefined,
          documentStartedAt: params.type === "Document" && (params.requestId as string) === (params.loaderId as string)
            ? params.timestamp
            : undefined,
          // A dedicated worker's script is its own document, and no loader's
          workerScript: params.type === "Script" && params.loaderId === "" &&
            params.documentURL === params.request.url,
          received: undefined,
          receivedStatus: undefined,
          held: undefined,
          requestHeaders: params.request.headers,
          sentReported: false,
          ahead: [],
          owed: [],
          sentBodies: [sentBody(state, target, params.request)]
        }
        state.requests.set(key, request)
        state.hops.set(request.hop, request)
        // It may have started before the renderer got the command that stops its buffer
        if (target.switchingBodies !== undefined) {
          // Started now, not after the flush: the sooner it is written, the less the renderer's buffer misses
          state.buffer.start(InFlight.keep(state, request, target.switchingBodies.limit, false))
        }
        if (target.unbuffering === true) request.unbuffered = true
      }
      if (request.navigation !== undefined && (params.requestId as string) === (params.loaderId as string)) {
        request.navigation.documentHop = request.hop
      }
      request.cause = Kit.requestCause(params.initiator, params.initiator.stack?.callFrames, 0)
      sent(state, target, request, {
        method: params.request.method,
        url: params.request.url,
        headers: params.request.headers,
        clock: { timestamp: params.timestamp, wallTime: params.wallTime },
        adopted
      })
      const early = state.earlyHeaders.get(key)
      if (early !== undefined) {
        state.earlyHeaders.delete(key)
        for (const extra of early.extras) assign(state, request, extra)
        // Its scope's session lost events after the first came: the rest may have been among them
        if (early.unsure) mayMissExtraInfo(state, request)
      }
      // Its scope's session lost events while it waited to be registered: its `ExtraInfo` may have been among them
      if (state.lostWhilePending.delete(key)) mayMissExtraInfo(state, request)
      precededBy(state, target, params.requestId)
      // A pause that waited for this event goes on as it says
      resumeUndecided(state, target, params.requestId)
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
        headersText: params.headersText,
        statusCode: params.statusCode,
        statusText: reasonPhrase(params.headersText)
      })
    })
    .on(Network.requestServedFromCache, (params, event) => {
      const { state, target } = event
      if (target === undefined) return
      if (awaited(Network.requestServedFromCache.method, params.requestId, params, event)) return
      const request = state.requests.get(requestKey(target, params.requestId))
      // Its response comes next, and doesn't say it came from the cache (recorded)
      if (request !== undefined) request.servedFromCache = true
    })
    .on(Network.responseReceived, (params, event) => {
      const { state, target } = event
      if (target === undefined) return
      Moving.answered(state, params.requestId)
      if (awaited(Network.responseReceived.method, params.requestId, params, event)) return
      releaseAttemptHold(state, target, params.requestId)
      const request = state.requests.get(requestKey(target, params.requestId))
      dropUnroutedAuthPauses(state, target, request, params.requestId)
      if (request === undefined) return
      if (target.kind === "worker" && request.target !== target) request.responder = target
      // The other session of a listened worker reported it
      if (besideOf(state, request) !== undefined && request.responseStatus !== undefined) return
      if (request.workerScript) unannouncedRedirects(state, request, params.response)
      request.network = servedBy(request, params.response) === "network" && params.response.status !== 304
      request.framing = Sizes.cdpFraming(params.response)
      request.responseStatus = params.response.status
      // An event stream has no end to read its body at
      if (request.kept !== undefined && params.response.mimeType === "text/event-stream") request.kept = undefined
      request.workerBody = params.response.fromServiceWorker === true && target.bodyMirror !== undefined
        ? { bytes: 0, read: undefined }
        : undefined
      if (request.navigation !== undefined && request.requestId === request.navigation.loaderId) {
        request.navigation.responded = true
        const { frame } = request.navigation
        // Comes before Chromium begins to switch documents, which the clear of the page's contexts may not
        if (frame.parent === undefined && !request.navigation.ended) frame.page.swapping = true
        // A held response is reported later, and its load can fail first: a 204's failure ends its navigation by it
        request.navigation.status = params.response.status
      }
      timingOf(state, request)?.response(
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
    .on(Network.dataReceived, (params, event) => {
      const { state, target } = event
      if (target === undefined) return
      if (awaited(Network.dataReceived.method, params.requestId, params, event)) return
      const request = state.requests.get(requestKey(target, params.requestId))
      // A listened worker's chunk is counted as the first of its two reports comes; only its own session has its bytes
      const beside = request === undefined ? undefined : besideOf(state, request)
      let counted = true
      if (beside !== undefined) {
        const nth = event.listener === true ? ++beside.listener : ++beside.own
        counted = nth > beside.counted
        if (counted) beside.counted = nth
      }
      if (counted && request?.workerBody !== undefined) request.workerBody.bytes += params.dataLength
      if (request?.kept !== undefined && event.listener !== true) {
        InFlight.received(request.kept, event.received, params)
      }
      if (request !== undefined && params.data !== undefined) {
        for (const listener of request.chunks ?? []) listener(params.data)
      } else if (counted && request !== undefined && bodyStreamed(state, request)) {
        request.receivedBytes = (request.receivedBytes ?? 0) + params.dataLength
      }
      const sizes = request === undefined || !counted ? undefined : sizesOf(state, request)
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
    .on(Network.loadingFinished, (params, event) => {
      const { state, target } = event
      if (target === undefined || endHeard(state, target, params.requestId)) return
      Moving.answered(state, params.requestId)
      eventSourceEnded(state, target, params.requestId)
      if (awaited(Network.loadingFinished.method, params.requestId, params, event)) return
      const key = requestKey(target, params.requestId)
      resumeUndecided(state, target, params.requestId)
      Carried.drop(state, params.requestId)
      dropPending(state, key)
      dropAttempted(state, target, params.requestId)
      state.unreported.delete(key)
      const request = state.requests.get(key)
      dropProxyAuth(target, request, params.requestId)
      dropUnroutedAuthPauses(state, target, request, params.requestId)
      endAuthObligations(state, target, request, params.requestId, "cdp:Network.loadingFinished")
      // A request the next commit already ended stays failed
      if (request === undefined || Deferred.isDoneUnsafe(request.finished)) return
      if (event.listener === true) endedFirst(request)
      const sizes = sizesOf(state, request)
      timingOf(state, request)?.finish(params.timestamp)
      dropCollectors(state, request)
      // Counted only for a response the network sent. For a held response, only its `ExtraInfo` says that, as a
      // 304 is the cache's: a load that finishes before it, as an image's or a small response's can, is reported
      // as the response is released, and counted only if that `ExtraInfo` came (`release`)
      const at = Adapter.now()
      const finish = () => {
        const counted = request.network
        if (sizes !== undefined && counted) {
          state.buffer.emit({
            _tag: "HopSizes",
            hop: request.hop,
            sizes: Sizes.cdp(params.encodedDataLength, request.framing, sizes.decoded)
          })
        }
        state.buffer.emit({
          _tag: "RequestFinished",
          hop: request.hop,
          ...(counted
            ? Sizes.transferred(Sizes.cdp(params.encodedDataLength, request.framing, sizes?.decoded))
            : Sizes.unknown),
          at
        })
      }
      if (request.held !== undefined) request.held.after.push(finish)
      else finish()
      if (request.workerBody !== undefined) readWorkerBody(state, target, request, request.workerBody)
      InFlight.finished(state, request)
      Deferred.doneUnsafe(request.finished, Effect.void)
      // ExtraInfo can still come after this, except where we already have evidence it may have been lost.
      releaseIfExtraInfoMayBeMissing(state, request)
      endCommitWait(state, request)
      state.retire(requestKey(request.target, params.requestId))
    })
    .on(Network.loadingFailed, (params, event) => {
      const { received, state, target } = event
      if (target === undefined) return
      // A request the browser blocks itself, as by a content security policy or as mixed content, has an empty
      // `errorText` and its cause in `blockedReason` (`csp`, `mixed-content`, …)
      const errorText = params.errorText === "" ? params.blockedReason ?? "" : params.errorText
      if (endHeard(state, target, params.requestId, errorText)) return
      eventSourceEnded(state, target, params.requestId, params.canceled === true ? undefined : errorText)
      // A request with a carried change that the page aborted can go on, so a moving iframe's parent waits for its
      // redirects until the change ends
      if (!(params.canceled === true && state.carried.has(params.requestId))) Moving.failed(state, params.requestId)
      if (awaited(Network.loadingFailed.method, params.requestId, params, event)) return
      if (event.listener === true) endedFirst(state.requests.get(requestKey(target, params.requestId)))
      fail(state, target, params.requestId, errorText, params.canceled ?? false, received)
    })
    .on(Network.webSocketCreated, (params, { state, target }) => {
      if (target === undefined) return
      const id = state.ids.connection()
      state.connections.set(requestKey(target, params.requestId), {
        id,
        kind: "webSocket",
        target,
        ...openedUnder(state, target)
      })
      // Its handshake's request event names no URL
      // and its connection names the hop its handshake will be, so each is matched to its own
      const request = state.ids.request()
      state.webSocketUrls.set(requestKey(target, params.requestId), { url: params.url, request, target })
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
      // A page's handshake names no frame, so only its main document's replacement shows it was left
      const main = frame ?? (target.kind === "page" ? state.frames.get(target.page?.targetId ?? "") : undefined)
      const loaderId = main?.document?.loaderId
      const id = created.request
      const wallTime = Kit.wallTime(params.wallTime * 1000)
      const request: RequestEntry = {
        id,
        target,
        requestId: params.requestId,
        redirects: 0,
        hop: state.ids.hop(id, 0),
        wallTime,
        url,
        frame,
        sentUnder: main === undefined || loaderId === undefined ? undefined : { frameId: main.frameId, loaderId },
        navigation: undefined,
        finished: Deferred.makeUnsafe(),
        servedFromCache: false,
        network: false,
        attribution: { target, fulfilled: false },
        resourceType: "webSocket",
        workerScript: false,
        received: undefined,
        receivedStatus: undefined,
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
      const fields = HeaderFields.fieldsOf(params.request.headers)
      state.buffer.emit({
        _tag: "RequestSent",
        request: new NetworkRequest.NetworkRequest({
          hop: request.hop,
          method: "GET",
          url: Urls.reported(url),
          ...HeaderFields.of(fields),
          resourceType: "webSocket",
          initiator,
          cause: Option.none(),
          wallTime,
          at: Adapter.now()
        }),
        page: initiator._tag === "Unattributed" ? target.page?.id : undefined
      })
      state.buffer.emit({
        _tag: "HopHeaders",
        hop: request.hop,
        phase: "request",
        fields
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
          ...HeaderFields.of(HeaderFields.ordered(HeaderFields.fieldsOf(response.headers), response.headersText)),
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
    .on(Network.webSocketFrameError, (params, { received, state, target }) => {
      if (target === undefined) return
      handshakeFailed(state, target, params.requestId, params.errorMessage, received)
      state.webSocketUrls.delete(requestKey(target, params.requestId))
      const id = state.connections.get(requestKey(target, params.requestId))?.id
      if (id !== undefined) state.buffer.emit({ _tag: "ConnectionFailed", connection: id, error: params.errorMessage })
    })
    .on(Network.webSocketClosed, (params, { received, state, target }) => {
      if (target === undefined) return
      const key = requestKey(target, params.requestId)
      handshakeFailed(state, target, params.requestId, "WebSocket closed before its handshake's response", received)
      state.webSocketUrls.delete(key)
      const id = state.connections.get(key)?.id
      if (id === undefined) return
      state.connections.delete(key)
      state.buffer.emit({ _tag: "ConnectionClosed", connection: id })
    })
    .on(Network.eventSourceMessageReceived, (params, { state, target }) => {
      if (target === undefined) return
      const key = requestKey(target, params.requestId)
      let id = state.connections.get(key)?.id
      if (id === undefined) {
        const request = state.requests.get(key)
        // A message that arrives after its request ended, or its page left it, opens nothing
        if (request !== undefined && letGoOf(state, request) !== undefined) return
        id = state.ids.connection()
        state.connections.set(key, {
          id,
          kind: "eventSource",
          target,
          ...request?.sentUnder ?? openedUnder(state, target)
        })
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
}

// ── Bodies ────────────────────────────────────────────────────────────────────────────────────────────────

const hopOf = (state: State, hop: NetworkRequest.HopId): Effect.Effect<RequestEntry, Adapter.AdapterError> =>
  Effect.suspend(() => {
    const request = state.hops.get(hop)
    return request === undefined ? Effect.fail(notKept(state, hop)) : Effect.succeed(request)
  })

const overLimit = ({ bytes, limit }: { readonly bytes: number; readonly limit: number }) =>
  Kit.unsupported("body.overLimit", `The body is ${bytes} bytes, over the collection's ${limit}`)

export const responseBody = Effect.fnUntraced(function*(state: State, hop: NetworkRequest.HopId) {
  const request = yield* hopOf(state, hop)
  if (request.hop !== hop) {
    return yield* Effect.fail(Kit.unsupported("body.redirect", "A redirect's body isn't kept; only the last hop's is"))
  }
  // The body is complete once the request has finished loading
  yield* Deferred.await(request.finished).pipe(
    Effect.mapError((error) => Kit.unsupported("body.failed", `The request failed (${error}), so it has no body`))
  )
  const kept = request.workerBody?.read === undefined ? undefined : yield* Deferred.await(request.workerBody.read)
  if (request.kept?.read !== undefined) {
    const body = yield* Deferred.await(request.kept.read)
    if (body._tag === "Read") return body.bytes.slice()
    return yield* Effect.fail(
      body._tag === "OverLimit" ? overLimit(body) : Kit.unsupported(
        "body.notCollected",
        "The request started before the subscription, so the browser doesn't have its whole body"
      )
    )
  }
  // Each reader gets its own copy: a stream's consumer may write to its chunk
  if (kept?._tag === "Read") return kept.bytes.slice()
  if (kept?._tag === "OverLimit") return yield* Effect.fail(overLimit(kept))
  const { body, base64Encoded } = yield* Kit.protocol(
    Network.getResponseBody({ requestId: request.requestId as Network.RequestId }).pipe(
      Protocol.on((request.responder ?? request.target).session)
    )
  )
  return yield* Kit.bodyBytes(body, base64Encoded, "Network.getResponseBody")
})

/**
 * Reads a service worker's response body from its target's body mirror as its request finishes, before the frame's
 * next commit drops it there, and keeps it on the request for `responseBody` (`writeBodyMirror` in `declare.ts`). A
 * body over the collection's limit isn't read. Where the mirror has gone, or its read fails, the body is read from
 * the target's own session, as any other. A popup's initial document finds no body in either: its renderer applies the
 * mirror's `Network.enable` only after that document has loaded.
 */
const readWorkerBody = (
  state: State,
  target: TargetEntry,
  request: RequestEntry,
  body: NonNullable<RequestEntry["workerBody"]>
) => {
  const owner = request.frame?.page ?? target.page
  // Only a body some collection wants, as a trace's doesn't want scripts'
  if (owner === undefined || !collected(state, owner, request.resourceType)) {
    request.workerBody = undefined
    return
  }
  const read = Deferred.makeUnsafe<WorkerBody>()
  body.read = read
  const mirror = target.bodyMirror
  const limit = target.durableMessages
  if (mirror === undefined || typeof limit !== "number") return Deferred.doneUnsafe(read, Effect.succeed(lost))
  if (body.bytes > limit) {
    return Deferred.doneUnsafe(read, Effect.succeed({ _tag: "OverLimit", bytes: body.bytes, limit }))
  }
  // Sent now, not after the request's facts are delivered: the frame's next commit drops the body from the mirror
  state.buffer.start(
    Network.getResponseBody({ requestId: request.requestId as Network.RequestId }).pipe(
      Protocol.on(mirror),
      Effect.flatMap(({ base64Encoded, body }) => Kit.bodyBytes(body, base64Encoded, "Network.getResponseBody")),
      Effect.map((bytes): WorkerBody => ({ _tag: "Read", bytes })),
      Effect.orElseSucceed(() => lost),
      Effect.onExit((exit) => Deferred.done(read, Exit.isSuccess(exit) ? exit : Exit.succeed(lost)))
    )
  )
}

const lost: WorkerBody = { _tag: "Lost" }

/** Whether a collection kept past navigations covers a page's responses of a resource type. */
const collected = (state: State, page: PageEntry, resourceType: NetworkRequest.ResourceType) => {
  const where = placement(page)
  return state.registry.all().some(({ declaration, scope }) =>
    declaration._tag === "BodyCollection" && declaration.bodies.includes("response") &&
    declaration.streamed !== true && declaration.skipResponses?.includes(resourceType) !== true &&
    Declarations.covers(scope, where)
  )
}

/** Whether a request's response body is streamed: its frame's page's setting, or else its target's. */
const bodyStreamed = (state: State, request: RequestEntry) => {
  const owner = request.frame?.page ?? streamOwner(state, request.target)
  return owner !== undefined && state.bodyStreams.has(owner)
}

/**
 * Moves a frame's unfinished document request to the session that owns the frame now, as the frame moves between
 * processes. Chromium starts an out-of-process frame's document request, and reports its response, on its parent's
 * session; once the frame's target attaches, the rest of its events (`Network.dataReceived`,
 * `Network.loadingFinished`, `Network.loadingFailed`) come on the frame's session, which alone has its body. A frame
 * that rejoins its parent's process does the reverse: its target detaches, and the parent's session ends the
 * request. Reads go to the session it moved to; the one it left still finds it by its old key until it ends
 * (`RequestTable`), since Chromium can report its end there, as a load the frame's removal aborted. The frame's
 * other requests stay where they are: they are its parent's, or an earlier document's. `ExtraInfo` still to come for
 * its document requests, finished or not, may be lost between the two sessions (`mayMissExtraInfo`).
 */
export const handOver = (state: State, frame: FrameEntry) => {
  const to = frame.owner
  for (const request of Array.from(state.requests.values())) {
    if (request.frame !== frame || request.target === to || request.resourceType !== "document") continue
    mayMissExtraInfo(state, request)
    // The session it goes to wasn't asked for its bytes
    if (request.kept !== undefined) request.kept.moved = true
    if (!Deferred.isDoneUnsafe(request.finished)) state.requests.move(request, to)
  }
}

/**
 * Waits until a frame's document request can't move to another session (`handOver`): once its document commits,
 * on the session that owns the frame then, or once it ends. Until then, the session it is on stops answering for
 * it as Chromium hands it over, and the one it goes to answers only once it has committed the document. Every
 * subframe's document waits, in its parent's process or not: whether it moves is known only once it commits, and
 * nothing is lost by waiting, since `Network.streamResourceContent` returns what was buffered before it. A page's
 * own document doesn't move. The wait ends at the commit (`commit`), or as the request ends, whatever its readers do.
 */
const settled = (state: State, request: RequestEntry) =>
  Effect.suspend(() => {
    if (
      request.resourceType !== "document" || request.frame?.parent === undefined ||
      state.documentsByLoader.has(request.requestId) || Deferred.isDoneUnsafe(request.finished)
    ) return Effect.void
    let committed = state.commits.get(request.requestId)
    if (committed === undefined) {
      committed = Deferred.makeUnsafe<void>()
      state.commits.set(request.requestId, committed)
    }
    // The commit or the request's end removes the wait, whichever comes first, so it never outlives the request
    // whatever its readers do, and readers of the same request share it
    return Deferred.await(committed).pipe(
      Effect.raceFirst(Effect.exit(Deferred.await(request.finished))),
      Effect.asVoid
    )
  })

/**
 * A hop's body as Chromium receives it: what it has buffered, then each `Network.dataReceived` chunk, until the
 * session asked for the bytes says the request has finished loading. A request that has already finished is read whole (`Network.getResponseBody`).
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
    yield* settled(state, request)
    // A service worker's body is read whole from its mirror as it finishes: streaming it on the target's session,
    // under durable messages, returns only what comes after the command. One kept since before durable messages is
    // whole only as kept
    if (Deferred.isDoneUnsafe(request.finished) || request.workerBody !== undefined || request.kept !== undefined) {
      return Stream.fromEffect(responseBody(state, hop))
    }
    const session = (request.responder ?? request.target).session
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
    // Only this session was asked for the bytes: once it ends, an end another reports says nothing of the rest
    const cut = () => {
      // The request's end says the bytes have ended too, unless a listening session reported it first
      const bytes = request.beside?.bytes
      if (bytes === undefined ? Deferred.isDoneUnsafe(request.finished) : Deferred.isDoneUnsafe(bytes)) return
      Queue.failCauseUnsafe(
        queue,
        Cause.fail(Kit.unsupported(
          "body.evicted",
          "The browser's session streaming the body ended before it sent all of it, as where the page was left, so the " +
            "body can't be read to its end"
        ))
      )
    }
    const cuts = state.streamsCut.get(session) ?? new Set()
    state.streamsCut.set(session, cuts.add(cut))
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        unlisten()
        cuts.delete(cut)
        if (cuts.size === 0 && state.streamsCut.get(session) === cuts) state.streamsCut.delete(session)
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
    // A failure fails the stream whichever session says it first. Where a listening session said the request
    // finished, the stream goes on until this one says so too, or ends (`cut`)
    yield* Deferred.await(request.finished).pipe(
      Effect.andThen(Effect.suspend(() => {
        const bytes = request.beside?.bytes
        return bytes === undefined ? Effect.void : Deferred.await(bytes)
      })),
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
