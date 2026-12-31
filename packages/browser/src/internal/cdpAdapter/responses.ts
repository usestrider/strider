/**
 * Responses, reported with the headers the network received: a response that says `ExtraInfo` will follow is held
 * until it does, with the facts after it (QUIRKS.md, Q158), and goes with the headers it has when its frame, its
 * session or its page ends, it is evicted from the kept requests, or its load ends where its headers may never come.
 * Its load's end, finished or failed, doesn't release it otherwise.
 *
 * A document's response comes before its navigation's commit and end, which wait for it with every fact after them.
 */
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Network from "../../cdp/Network.ts"
import type * as MonotonicInstant from "../../MonotonicInstant.ts"
import * as NetworkResponse from "../../NetworkResponse.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as BrowserClock from "../browserClock.ts"
import * as HeaderFields from "../headerFields.ts"
import * as ProtocolClient from "../protocolClient.ts"
import * as Urls from "../urls.ts"
import { fetchHeaders } from "./mapping.ts"
import type { DocumentEntry, FrameEntry, NavigationEntry, RequestEntry, State } from "./state.ts"

/** What answered, from the response's flags and what came before it. */
export const servedBy = (request: RequestEntry, response: Network.Response): NetworkResponse.ServedBy =>
  request.attribution.fulfilled
    ? "route"
    : response.fromServiceWorker === true
    ? "serviceWorker"
    : request.servedFromCache || response.fromDiskCache === true || response.fromPrefetchCache === true
    ? "cache"
    : "network"

/** The server's address, where the response names one: an IPv6 address comes in brackets, which it drops. */
const serverAddress = (response: Network.Response) =>
  response.remoteIPAddress !== undefined && response.remoteIPAddress !== "" && response.remotePort !== undefined
    ? Option.some(
      new NetworkResponse.ServerAddress({
        ip: response.remoteIPAddress.replace(/^\[(.*)\]$/, "$1"),
        port: response.remotePort
      })
    )
    : Option.none()

export const emitResponse = (state: State, request: RequestEntry, response: Network.Response) => {
  // What the page got decides whether a navigation commits: a revalidated document commits the cached one
  if (request.navigation !== undefined && request.requestId === request.navigation.loaderId) {
    request.navigation.status = response.status
  }
  const answered = request.attribution.answered
  // The status the server sent, where `ExtraInfo` said it: a revalidation's 304, not the cached response's status.
  // One a route set is the response event's, as `ExtraInfo` still gives the server's
  const sent = answered?.status === undefined ? request.receivedStatus : undefined
  const status = sent?.code ?? response.status
  state.buffer.emit({
    _tag: "ResponseReceived",
    response: new NetworkResponse.NetworkResponse({
      hop: request.hop,
      url: Urls.reported(response.url),
      status: Math.min(599, Math.max(100, status || 200)) as NetworkResponse.StatusCode,
      statusText: sent === undefined || sent.code === response.status ? response.statusText : sent.text,
      httpVersion: Option.fromUndefinedOr(response.protocol || undefined),
      serverAddress: serverAddress(response),
      securityDetails: Option.map(
        Option.fromUndefinedOr(response.securityDetails),
        (details) =>
          new NetworkResponse.SecurityDetails({
            protocol: Option.fromUndefinedOr(details.protocol || undefined),
            subjectName: Option.fromUndefinedOr(details.subjectName || undefined),
            issuer: Option.fromUndefinedOr(details.issuer || undefined),
            validFrom: Option.some(details.validFrom),
            validTo: Option.some(details.validTo)
          })
      ),
      // The headers a route answered with, which the page got; else the headers as received, where `ExtraInfo`
      // said them: the main event leaves out cookies, and `ExtraInfo` gives the network's, not a route's (Q158)
      ...HeaderFields.of(
        answered?.headers !== undefined
          ? HeaderFields.fieldsOfList(fetchHeaders(answered.headers))
          : request.received ?? HeaderFields.fieldsOf(response.headers)
      ),
      servedBy: servedBy(request, response),
      at: Adapter.now()
    })
  })
}

/** `document.open()` starts the document loading again, and it reports its lifecycle anew. */
export const documentOpened = (state: State, document: DocumentEntry) => {
  document.generation++
  document.readiness = undefined
  document.pendingReadiness = undefined
  state.buffer.emit({ _tag: "DocumentOpened", document: document.id, generation: document.generation })
}

/** Whether a document that has reached `readiness` has loaded further than one at `than`. */
export const furtherThan = (readiness: DocumentEntry["readiness"], than: "loading" | "interactive"): boolean =>
  readiness === "complete" || (readiness === "interactive" && than === "loading")

/** Reports readiness after publishing the relevant subresource responses already reported by CDP. */
export const reportReadiness = (
  state: State,
  document: DocumentEntry,
  readiness: NonNullable<DocumentEntry["readiness"]>
) => {
  const responses = new Set<RequestEntry>()
  for (const request of state.held) {
    const owner = request.document
    const current = request.frame?.document
    if (
      owner === undefined || current === undefined || owner.loaderId !== current.loaderId ||
      owner.generation !== current.generation
    ) continue
    if (readiness === "interactive") {
      if (current === document) responses.add(request)
      continue
    }
    // Load includes the current documents in descendant frames.
    for (let frame = request.frame; frame !== undefined; frame = frame.parent) {
      if (frame === document.frame) {
        responses.add(request)
        break
      }
    }
  }
  if (responses.size === 0) {
    state.buffer.emit({ _tag: "DocumentReadiness", document: document.id, readiness })
  } else {
    const pending = document.pendingReadiness ??= []
    pending.push({ readiness, responses })
  }
}

/**
 * Reports a held response, and its load's end if that came first, before any readiness waiting on them. `confirmed`
 * says its promised `ExtraInfo` came; one released without it, as its frame or session ends, its headers may have
 * been lost, or it is evicted, may have been a 304's revalidation, which only that `ExtraInfo` says, so its byte
 * counts aren't taken as the network's.
 */
export const release = (state: State, request: RequestEntry, confirmed = false) => {
  const held = request.held
  if (held === undefined) return
  request.held = undefined
  state.held.delete(request)
  if (!confirmed) request.network = false
  const report = () => {
    emitResponse(state, request, held.response)
    for (const report of held.after) report()
  }
  if (held.place !== undefined) held.place.fill(report)
  else report()
  if (request.document === undefined) return
  const page = request.frame?.page
  if (page === undefined || page.ended || page.target.ended) return
  // A hold belongs to the readiness snapshot that took it, even if the request's frame has since detached.
  for (let frame = request.frame; frame !== undefined; frame = frame.parent) {
    const document = frame.document
    const pending = document?.pendingReadiness
    if (document === undefined || pending === undefined) continue
    for (const { responses } of pending) responses.delete(request)
    // A later readiness can have additional responses to wait for.
    while (pending[0]?.responses.size === 0) {
      state.buffer.emit({ _tag: "DocumentReadiness", document: document.id, readiness: pending.shift()!.readiness })
    }
    if (pending.length === 0) document.pendingReadiness = undefined
  }
}

/**
 * Reports, with the headers they have, the held responses whose wait `ends` says is over: their frame or session
 * has ended, so their `ExtraInfo` won't come.
 */
export const releaseHeld = (state: State, ends: (request: RequestEntry, frame: FrameEntry | undefined) => boolean) => {
  for (const request of state.held) {
    if (ends(request, request.held?.place?.frame ?? request.frame)) release(state, request)
  }
}

/**
 * Once a request's load finishes or fails, releases its response with the headers it has if its promised headers may
 * have been lost, whatever waits for it: a worker's fetch, which holds up no commit or readiness, too.
 */
export const releaseIfExtraInfoMayBeMissing = (state: State, request: RequestEntry) => {
  if (request.held !== undefined && request.extraInfoUnsure === true && Deferred.isDoneUnsafe(request.finished)) {
    release(state, request)
  }
}

/**
 * Marks a request whose promised `ExtraInfo` may never come. Its response goes with the headers it has when the
 * request ends, as nothing else may report it: a document's can block its commit, a subresource's its document's
 * readiness, and any response the facts after it.
 * Chromium can send other requests' headers after `Network.loadingFinished` or `Network.loadingFailed`, as they come
 * from different processes. There are three cases where the headers can be lost:
 *
 * - One that moved to another session (`handOver`, `takeOverRequests`): Chromium sends `ExtraInfo` to the session the frame has then, and
 *   drops it where that session hasn't enabled `Network` yet.
 * - One whose `ExtraInfo` session lost events before its response came (`lost`): its `ExtraInfo` may have been among
 *   them. That is the session of its scope (`requestScope`): a dedicated worker's fetch, a nested worker's too, is
 *   reported on the worker's session, but its `ExtraInfo` comes on its page's or frame's, so a loss on the worker's
 *   alone doesn't count. A request the worker announces after such a loss, whose request-phase `ExtraInfo` came
 *   before it (`State.earlyHeaders`), is marked as it is announced, as is a CORS preflight waiting for the fetch it
 *   names (`State.awaitingInitiator`) or a request whose Fetch pause came before its request event
 *   (`State.lostWhilePending`). A loss that discarded both before the worker announced it leaves nothing to tell, so
 *   that response waits for its eviction or the end of its frame or page.
 * - One whose redirect reserved `ExtraInfo`. A reused prefetch redirect can promise it and get none on the
 *   navigation's request ID. With a matching prior prefetch redirect, the adapter reserves neither phase for it.
 *   Otherwise the redirect can take the last hop's events, so the document is released at its load's end.
 */
export const mayMissExtraInfo = (state: State, request: RequestEntry) => {
  request.extraInfoUnsure = true
  releaseIfExtraInfoMayBeMissing(state, request)
}

/**
 * A navigation's response comes before its end and its document's commit, as the model expects: a response still
 * waiting for its headers takes its place here, and the facts after it, the commit's first, wait until it is
 * reported, by its `ExtraInfo`, its eviction from the kept requests (`State.retire`), or the end of its frame, its
 * session or its page (`releaseHeld`) (QUIRKS.md, Q158). Its load's end, finished or failed, doesn't end the wait, as a
 * download's navigation end doesn't, unless its `ExtraInfo` may never come (`mayMissExtraInfo`): then one whose load
 * already ended goes now with the headers it has. A document that commits in a session other than its request's, as a frame moving out of process does, has its `ExtraInfo` and its end reported in that session,
 * which doesn't hold the request: nothing would report the response, so it goes now too.
 */
export const holdForDocument = (state: State, navigation: NavigationEntry | undefined) => {
  if (navigation?.documentHop === undefined) return
  const request = state.hops.get(navigation.documentHop)
  const held = request?.held
  if (request === undefined || held === undefined || held.place !== undefined) return
  const gaveUp = request.extraInfoUnsure === true && Deferred.isDoneUnsafe(request.finished)
  if (gaveUp || request.target !== navigation.frame.owner) {
    release(state, request)
  } else held.place = { frame: navigation.frame, fill: state.buffer.hold() }
}

const waitDeliveredPending = Effect.fnUntraced(function*(
  state: State,
  method: string,
  budget?: {
    readonly at: MonotonicInstant.MonotonicInstant
    readonly timeout: Duration.Duration
  }
) {
  let at: MonotonicInstant.MonotonicInstant | undefined
  let timeout: Duration.Duration
  if (budget !== undefined) {
    timeout = budget.timeout
    if (Duration.isFinite(timeout)) at = budget.at
  } else {
    const deadline = yield* ProtocolClient.CommandDeadline
    if (Option.isSome(deadline)) {
      at = deadline.value
      timeout = Duration.millis(yield* BrowserClock.left(at))
    } else {
      timeout = yield* Protocol.CommandTimeout
      if (Duration.isFinite(timeout)) at = yield* BrowserClock.after(Duration.toMillis(timeout))
    }
  }
  if (at === undefined) return yield* state.buffer.delivered
  const settled = yield* state.buffer.delivered.pipe(BrowserClock.until(at))
  if (Option.isNone(settled)) {
    return yield* Effect.fail(Kit.protocolError(
      new Protocol.ProtocolError({
        reason: new Protocol.NoReply({ method, timeout })
      })
    ))
  }
})

/**
 * Waits until every fact emitted so far has reached the model, bounded by `budget` (when given), the active
 * operation's deadline (`ProtocolClient.CommandDeadline`), or `Protocol.CommandTimeout`. Returns at once when
 * nothing is held or in flight.
 */
export const waitDelivered = (
  state: State,
  method: string,
  budget?: {
    readonly at: MonotonicInstant.MonotonicInstant
    readonly timeout: Duration.Duration
  }
): Effect.Effect<void, Adapter.AdapterError> =>
  Effect.suspend(() => state.buffer.hasPending() ? waitDeliveredPending(state, method, budget) : Effect.void)
