/**
 * Obligations on CDP: requests `Fetch` paused, prompts and file choosers, each awaiting one decision, and the
 * commands that carry the decision out.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Fetch from "../../cdp/Fetch.ts"
import * as Network from "../../cdp/Network.ts"
import * as Page from "../../cdp/Page.ts"
import * as Runtime from "../../cdp/Runtime.ts"
import * as NetworkRequest from "../../NetworkRequest.ts"
import * as NetworkResponse from "../../NetworkResponse.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as ContentCoding from "../contentCoding.ts"
import * as Declarations from "../declarations.ts"
import * as HeaderFields from "../headerFields.ts"
import * as ProtocolClient from "../protocolClient.ts"
import * as Proxy from "../proxy.ts"
import * as StatusPhrases from "../statusPhrases.ts"
import * as Urls from "../urls.ts"
import * as Carried from "./carried.ts"
import { carryIntercepts } from "./declare.ts"
import * as Input from "./input.ts"
import { failReasons, fetchHeaders, postData, resourceTypes } from "./mapping.ts"
import * as Moving from "./moving.ts"
import {
  type Answer,
  type Attribution,
  type BeforeUnloadAttempt,
  beforeUnloadRendererGone,
  type CarriedChange,
  credentialsScope,
  dropPendingEntry,
  endObligations,
  type Event,
  type FrameEntry,
  frameOf,
  hasDedicatedWorkers,
  letGoOf,
  type NavigationEntry,
  type ObligationEntry,
  pendingHop,
  placementOf,
  type RequestEntry,
  requestInitiator,
  requestKey,
  requestOfPause,
  requestPausedAs,
  type State,
  type TargetEntry,
  unattributedIn
} from "./state.ts"
import { finishBeforeUnload } from "./tree.ts"

/** The prompt names the renderer's frame. Its beforeunload can hold a navigation of that frame or an ancestor. */
const navigationAtPrompt = (frame: FrameEntry | undefined): NavigationEntry | undefined => {
  for (let ancestor = frame; ancestor !== undefined; ancestor = ancestor.parent) {
    for (const navigation of ancestor.navigations.values()) {
      if (
        navigation.started && !navigation.sameDocument && !navigation.announced &&
        navigation.failed === undefined && navigation.replacement === undefined &&
        navigation.beforeUnload !== "stopped"
      ) return navigation
    }
  }
}

/** Chromium opens only one prompt per attempt. The next one can arrive ahead of the renderer's reply. */
const finishBeforeNextPrompt = (
  state: State,
  attempt: BeforeUnloadAttempt,
  received: number,
  next: BeforeUnloadAttempt
) => {
  const dismissedAt = attempt.dismissedAt
  if (dismissedAt !== undefined) {
    attempt.confirmedAt = Math.min(attempt.confirmedAt ?? received, received)
    if (next.initiator !== undefined && next.initiator.parent === undefined) {
      // A close acknowledged after dismissal may have opened the new prompt, even if a navigation has started.
      // Keep it pending until the new answer and its outcome distinguish the two attempts.
      const earlier = []
      const pending = []
      for (const request of attempt.closes) {
        if (request.acknowledged !== undefined && request.acknowledged <= dismissedAt) earlier.push(request)
        else pending.push(request)
      }
      attempt.closes = earlier
      next.closes = [...next.closes, ...pending]
    }
  }
  finishBeforeUnload(state, attempt, received)
}

/**
 * The dialog closes before the renderer's beforeunload answer reaches Chromium. A command on that renderer's
 * ordered channel answers after the refusal. The page's session answers the dialog even when a child opened it.
 */
const confirmBeforeUnload = Effect.fnUntraced(function*(
  state: State,
  attempt: BeforeUnloadAttempt,
  prompt: string
) {
  if (!attempt.confirming && !attempt.settled) {
    attempt.confirming = true
    state.buffer.start(
      Effect.gen(function*() {
        const { source, renderer } = attempt
        if (source === undefined || renderer === undefined) return yield* Effect.fail(Kit.foreign(prompt))
        const lost = () => beforeUnloadRendererGone(source, renderer)
        const gone = Kit.ended({ _tag: "Frame", id: source.id })
        if (lost()) return yield* Effect.fail(gone)
        let received: number | undefined
        const reply = yield* renderer.session.sendSequenced(Runtime.getIsolateId()).pipe(
          Effect.provideService(ProtocolClient.ReplyReceived, (sequence) => {
            received = sequence
          }),
          Effect.provideService(ProtocolClient.ReplyOutcome, (outcome) => {
            if (outcome === "success") attempt.confirmedAt = received
          }),
          Effect.mapError((error) => lost() || error.reason._tag === "SessionEnded" ? gone : Kit.protocolError(error))
        )
        if (lost()) return yield* Effect.fail(gone)
        const confirmedAt = attempt.confirmedAt ??= reply.received
        yield* state.buffer.run(() => finishBeforeUnload(state, attempt, confirmedAt))
      }).pipe(Effect.onExit((exit) => {
        if (attempt.settled) return Effect.void
        const initiator = attempt.initiator
        if (Exit.isFailure(exit) && initiator !== undefined && initiator.beforeUnload === attempt) {
          initiator.beforeUnload = undefined
          if (attempt.navigation !== undefined) attempt.navigation.beforeUnload = undefined
        }
        return Deferred.done(attempt.confirmation, exit)
      }))
    )
  }
  yield* Deferred.await(attempt.confirmation)
})

const pausedRequest = (
  state: State,
  hop: NetworkRequest.HopId,
  request: Network.Request,
  resourceType: string,
  frameId: string | undefined,
  entry: RequestEntry | undefined,
  target: TargetEntry,
  carried?: Kit.HeaderChange
) =>
  new NetworkRequest.NetworkRequest({
    hop,
    method: Kit.methodOf(request.method),
    url: Urls.reported(request.url),
    ...HeaderFields.of(HeaderFields.fieldsOf(
      carried === undefined ? request.headers : Kit.applyHeaderChange(carried, Kit.headersOf(request.headers))
    )),
    resourceType: entry?.resourceType ?? resourceTypes[resourceType] ?? "other",
    // A pause can come before the Network event that names the frame, so the frame the pause names stands in for
    // it. One Strider doesn't know, such as a frame already removed whose keepalive request's redirect pauses after
    // its `Page.frameDetached`, names no frame, as the request's own event would; `pausedIn` names its page instead
    initiator: requestInitiator(state, target, entry, frameOf(state, frameId)),
    // `Fetch.requestPaused` carries no initiator: a hop paused before its `Network.requestWillBeSent` has none yet
    cause: entry?.cause ?? Option.none(),
    // A hop paused before its `Network.requestWillBeSent` has no browser time yet
    wallTime: entry !== undefined && entry.hop === hop ? entry.wallTime : Date.now(),
    at: Adapter.now()
  })

/** Where a paused request whose initiator names no frame paused, so its routes decide it (`unattributedIn`). */
const pausedIn = (state: State, request: NetworkRequest.NetworkRequest, target: TargetEntry) =>
  unattributedIn(state, request.initiator, target)

/** A hop's headers with the change it carries, as `Fetch.continueRequest` takes them. */
const carriedHeaders = (change: Kit.HeaderChange, headers: Network.Headers) =>
  Object.entries(Kit.applyHeaderChange(change, Kit.headersOf(headers))).map(([name, value]) => ({ name, value }))

/**
 * The hold on a shared worker's main script, paused as it starts on the session of the frame that created the
 * worker: done once the worker's gate has had the reply to its `Fetch.enable`, or the worker has ended.
 *
 * Chromium builds a shared worker's loader once, when its main script has been fetched, with interception only
 * if the worker's `Fetch.enable` was in place by then. A later one is answered as if applied but never is, so the
 * worker's requests would go past every route for its whole life (crbug.com/40154954, Chromium 155). The pause's
 * network id is the worker's target id, and the worker attaches before its script is fetched. The worker's
 * `Fetch.enable` is answered without waiting on the script, so the hold ends without a deadline; its other
 * commands, such as `Runtime.enable`, are answered only once it runs, and the hold waits on none of them.
 */
const heldFor = (state: State, target: TargetEntry, params: Fetch.RequestPausedParams) => {
  if (target.kind !== "page" && target.kind !== "iframe") return undefined
  if (params.networkId === undefined || params.responseStatusCode !== undefined) return undefined
  if (params.responseErrorReason !== undefined) return undefined
  const worker = state.targetsById.get(params.networkId)
  return worker?.kind === "shared_worker" && worker.interceptsWritten !== undefined
    ? { worker, written: worker.interceptsWritten }
    : undefined
}

/**
 * The `Network` id of a challenged hop, from its request record or, if its `Network.requestWillBeSent` hasn't
 * arrived yet (as for a dedicated worker paused on its parent page), from its pending pause attribution.
 */
const authNetworkId = (
  state: State,
  target: TargetEntry,
  requestId: string,
  direct: RequestEntry | undefined = requestPausedAs(state, target, requestId)
) => {
  if (direct !== undefined) return direct.requestId
  const pending = [...state.pendingAttribution].find(([, queue]) =>
    queue.some((entry) => entry.pausedOn === target && entry.fetchId === requestId)
  )
  return pending?.[0].slice(requestKey(target, "").length) ?? target.unroutedAuthPauses?.get(requestId)
}

/**
 * Whether a server authentication challenge is covered by an already-attempted credential chain, the `Document`
 * challenge policy, or a currently declared `request` or `auth` intercept pattern.
 */
const websiteChallengeCovered = (
  state: State,
  target: TargetEntry,
  url: string,
  resourceType: string,
  networkId: string | undefined
) => {
  const attempted = state.credentialsAttempted.get(credentialsScope(target))
  if (networkId !== undefined && attempted?.has(networkId) === true) return true
  const where = placementOf(state, target)
  if (where === undefined) return false
  if (resourceType === "Document" && state.registry.challenges(where)) return true
  const intercepts = state.registry.intercepts(where)
  return [...intercepts.request, ...intercepts.auth].some((pattern) => Declarations.glob(pattern).test(url))
}

/**
 * Whether `target` currently has a catch-all request pattern active or in flight (proxy credentials, catch-all
 * `Fetch.enable` acknowledged or awaiting narrowing, an active credential hold, or carried header changes).
 */
const hasCatchAll = (state: State, target: TargetEntry) => {
  if (target.catchesAllRequests === true) return true
  const proxy = target.page?.context.proxy ?? state.workerContexts.get(target)?.proxy
  if (proxy?.credentials !== undefined) return true
  const attempted = state.credentialsAttempted.get(credentialsScope(target))
  if (attempted !== undefined && [...attempted.values()].some((held) => held === target)) return true
  return [...state.carried.values()].some((entry) => entry.target === target)
}

/**
 * Whether a pause was caught only by the pattern a frame's session has to hold a shared worker's main script
 * (`writeIntercepts`): a request of type `Other` as it starts that no route or authentication pattern wants. A
 * later write's catch-all can be in effect while an earlier write that added the pattern awaits its reply, so a
 * pause that catch-all wants is excluded too: a hop of a redirect chain on this target carrying a header change or
 * awaiting its credentialed response, and any pause in a context with proxy credentials.
 */
const onlyForWorkerScripts = (state: State, target: TargetEntry, params: Fetch.RequestPausedParams) => {
  if (target.holdsWorkerScripts !== true || params.resourceType !== "Other") return false
  if (params.responseStatusCode !== undefined || params.responseErrorReason !== undefined) return false
  if (params.networkId !== undefined && state.carried.get(params.networkId)?.target === target) return false
  if (
    params.networkId !== undefined &&
    state.credentialsAttempted.get(credentialsScope(target))?.get(params.networkId) === target
  ) return false
  const proxy = target.page?.context.proxy ?? state.workerContexts.get(target)?.proxy
  if (proxy?.credentials !== undefined) return false
  const where = placementOf(state, target)
  if (where === undefined) return false
  const intercepts = state.registry.intercepts(where)
  return ![...intercepts.request, ...intercepts.auth].some((pattern) =>
    Declarations.glob(pattern).test(params.request.url)
  )
}

/**
 * Handles a pause. Whether a request is the browser's own ask for the site's icon (`Urls.siteIcon`) only its `Network`
 * event says, with its type and initiator: a pause names no initiator, and its resource type differs from the
 * event's, as a page's `<embed>` of an image is `Other` here and `Image` there. A pause of a request that event left
 * unreported goes on unseen. An icon-path pause without its Network event waits for it, and a routed page or frame
 * pause also waits when a dedicated worker could report the matching hop on its own session. Neither waits for a
 * request the page has let go of (`letGoOf`), whose later hops no session reports. Both waits require intact
 * observation of request events. A pause resumed from a wait (`decided`) uses the attribution available then.
 */
const paused = (
  state: State,
  target: TargetEntry,
  params: Fetch.RequestPausedParams,
  decided = false,
  widened = false,
  through?: ProtocolClient.Session
): void => {
  const session = through ?? target.session
  if (onlyForWorkerScripts(state, target, params)) {
    if (!Urls.answeredLocally(params.request.url)) {
      ;(target.unroutedAuthPauses ??= new Map()).set(params.requestId, params.networkId)
    }
    // Not a request a route wants, so no route, event or attribution sees it
    state.buffer.later(Fetch.continueRequest({ requestId: params.requestId }).pipe(Protocol.on(session)))
    return
  }
  const unreported = params.networkId === undefined
    ? undefined
    : state.unreported.get(requestKey(target, params.networkId))
  if (Urls.answeredLocally(params.request.url) || unreported !== undefined) {
    // Not a request of the page's, so no route sees it, nor its authentication challenge
    unreported?.add(requestKey(target, params.requestId))
    const on = Protocol.on(session)
    state.buffer.later(
      params.responseStatusCode !== undefined || params.responseErrorReason !== undefined
        ? Fetch.continueResponse({ requestId: params.requestId }).pipe(on)
        : Fetch.continueRequest({ requestId: params.requestId }).pipe(on)
    )
    return
  }
  const fromCatchAll = widened || hasCatchAll(state, target) ||
    (params.redirectedRequestId !== undefined && target.unroutedAuthPauses?.has(params.redirectedRequestId) === true)
  const networkId = params.networkId
  const known = networkId === undefined ? undefined : requestOfPause(state, target, networkId)
  const key = networkId === undefined ? undefined : requestKey(target, networkId)
  const canWait = !decided && target.requestEventGap !== true
  // A redirect of a request the page has let go gets no Network event, so its chain's record, `known`, says whose it
  // is. Where the request history has dropped that too, a carried change marked as let go says as much
  const released = known !== undefined
    ? letGoOf(state, known) !== undefined
    : networkId !== undefined && state.carried.get(networkId)?.letGo !== undefined
  if (canWait && !released && key !== undefined && known === undefined && Urls.iconPath(params.request.url)) {
    state.undecidedPauses.set(key, {
      target,
      reason: "icon",
      through,
      resume: () => paused(state, target, params, true, fromCatchAll, through)
    })
    return
  }
  const proxy = target.page?.context.proxy ?? state.workerContexts.get(target)?.proxy
  if (proxy?.credentials !== undefined && params.responseStatusCode === undefined) {
    target.proxyAuth ??= new Map()
    if (!target.proxyAuth.has(params.requestId)) {
      target.proxyAuth.set(params.requestId, { networkId: params.networkId, attempted: false })
    }
  }
  let queue = key === undefined ? undefined : state.pendingAttribution.get(key)
  const queuedPredecessor = params.redirectedRequestId !== undefined &&
    queue?.some((entry) => entry.fetchId === params.redirectedRequestId) === true
  const queuedSelf = queue?.some((entry) => entry.fetchId === params.requestId) === true
  // Fetch ids identify requests, while a Network id spans a redirect chain. A matching Fetch id
  // survives a URL override and both pause phases. Otherwise a different observed id, a URL
  // mismatch, an already-queued pause id, or a predecessor still queued in `pendingAttribution`
  // belongs to a later hop whose Network event can still be waiting. An initial Network hop cannot
  // own a pause naming a predecessor. Beyond that hop, an unobserved Fetch identity on a repeated
  // URL with no queued predecessor still cannot distinguish an early pause from a late one.
  const request = known !== undefined &&
      (known.attribution.fetchId === params.requestId ||
        (known.attribution.fetchId === undefined && known.url === params.request.url &&
          !queuedPredecessor && !queuedSelf &&
          (known.redirects > 0 || params.redirectedRequestId === undefined)))
    ? known
    : undefined
  const phase = params.responseStatusCode !== undefined || params.responseErrorReason !== undefined
    ? "response"
    : "request"
  // Authentication intercepts every request so the browser asks about its challenges; a request no intercept
  // of this phase wants goes on at once.
  const where = placementOf(state, target)
  const intercepts = where === undefined ? undefined : state.registry.intercepts(where)
  const wanted = intercepts === undefined ||
    (phase === "request" ? intercepts.request : intercepts.response).some((pattern) =>
      Declarations.glob(pattern).test(params.request.url)
    )
  // A page or frame's Fetch pause can name its own frame even for a worker's request. Only a matching Network
  // event in the shared request scope can establish the worker. The two sessions can deliver it in either order.
  if (
    canWait && wanted && !released && request === undefined && key !== undefined &&
    (target.kind === "page" || target.kind === "iframe") &&
    hasDedicatedWorkers(state, target)
  ) {
    state.undecidedPauses.set(key, {
      target,
      reason: "worker",
      through,
      resume: () => paused(state, target, params, true, fromCatchAll, through)
    })
    return
  }
  if (phase === "response") target.unroutedAuthPauses?.delete(params.requestId)
  else if (
    fromCatchAll &&
    !websiteChallengeCovered(state, target, params.request.url, params.resourceType, params.networkId)
  ) {
    ;(target.unroutedAuthPauses ??= new Map()).set(params.requestId, params.networkId)
  }
  let attribution: Attribution | undefined = request?.attribution
  if (attribution === undefined && key !== undefined) {
    attribution = queue?.find((entry) => entry.fetchId === params.requestId)
    if (attribution === undefined) {
      attribution = {
        target,
        fulfilled: false,
        redirectedFrom: params.redirectedRequestId,
        url: params.request.url
      }
      if (queue === undefined) {
        queue = [attribution]
        state.pendingAttribution.set(key, queue)
      } else {
        queue.push(attribution)
      }
    }
    // No event will adopt a released request's hop. It stays queued while it can pause again, for its response or a
    // challenge, until Chromium lets go of a changed request (`carried.ts`) or the request history drops the key
    if (released) state.retire(key)
  }
  if (attribution !== undefined) {
    attribution.fetchId = params.requestId
    attribution.pausedOn = target
  }
  // A later hop of a chain whose headers a continue changed carries the change, applied to the headers the
  // browser gives this hop
  const carriedEntry = phase === "request" && params.networkId !== undefined
    ? state.carried.get(params.networkId)
    : undefined
  const carried = carriedEntry?.target === target ? carriedEntry.change : undefined
  if (!wanted) {
    const on = Protocol.on(session)
    state.buffer.later(
      phase === "request"
        ? Fetch.continueRequest({
          requestId: params.requestId,
          ...(carried === undefined ? {} : {
            headers: carriedHeaders(carried, params.request.headers)
          })
        }).pipe(on)
        : Fetch.continueResponse({ requestId: params.requestId }).pipe(on)
    )
    return
  }
  const obligation = state.ids.obligation()
  state.obligations.set(obligation, {
    _tag: "PausedRequest",
    id: obligation,
    target,
    through,
    requestId: params.requestId,
    phase,
    method: params.request.method,
    attribution,
    body: postData(params.request),
    networkId: params.networkId,
    hasBody: params.request.hasPostData === true,
    headers: Kit.headersOf(params.request.headers),
    carried,
    response: params.responseStatusCode === undefined
      ? undefined
      : {
        status: params.responseStatusCode,
        statusText: params.responseStatusText ?? "",
        headers: params.responseHeaders ?? []
      }
  })
  // A pause can come before its request's Network event: an unredirected initial hop reserves its request id, while
  // an early-paused redirect hop takes a provisional hop id that `RequestSent` adopts onto the real hop
  const hop = request?.hop ??
    (attribution === undefined
      ? state.ids.hop(state.ids.request(), 0)
      : pendingHop(state, attribution, known !== undefined || attribution.redirectedFrom !== undefined))
  const snapshot = pausedRequest(
    state,
    hop,
    params.request,
    params.resourceType,
    params.frameId,
    // A worker's request names no frame, so its record is what says it isn't the frame the pause names. A frame's own
    // goes on being named by the pause, which no longer knows one that has been removed
    request ?? (released && known?.frame === undefined ? known : undefined),
    target,
    carried
  )
  state.buffer.emit({
    _tag: "ObligationOpened",
    obligation,
    subject: {
      _tag: "PausedRequest",
      request: snapshot,
      ...pausedIn(state, snapshot, target),
      phase,
      response: params.responseStatusCode === undefined
        ? Option.none()
        : Option.some(
          new NetworkResponse.NetworkResponse({
            hop,
            url: Urls.reported(params.request.url),
            status: params.responseStatusCode as NetworkResponse.StatusCode,
            statusText: params.responseStatusText ?? "",
            httpVersion: Option.none(),
            serverAddress: Option.none(),
            securityDetails: Option.none(),
            ...HeaderFields.of(HeaderFields.fieldsOfList(params.responseHeaders ?? [])),
            servedBy: request?.servedFromCache === true ? "cache" : "network",
            at: Adapter.now()
          })
        ),
      challenge: Option.none()
    }
  })
}

// ── Events ────────────────────────────────────────────────────────────────────────────────────────────────

export const register = (handlers: Kit.Handlers<Event>) =>
  handlers
    .on(Fetch.requestPaused, (params, { received, state, target }) => {
      if (target === undefined) {
        const owner = Moving.movedTo(state, params)
        if (owner !== undefined) {
          Carried.paused(state, owner, state.root(), params)
          paused(state, owner, params, false, false, state.root())
        } else {
          Carried.passed(state, state.root(), params)
          state.buffer.later(
            Fetch.continueRequest({ requestId: params.requestId }).pipe(Protocol.on(state.root()))
          )
        }
        Moving.sync(state)
        return
      }
      Moving.ownPause(state, target, params, received)
      Carried.paused(state, target, target.session, params)
      const held = heldFor(state, target, params)
      if (held === undefined) return paused(state, target, params)
      const fromCatchAll = hasCatchAll(state, target) ||
        (target.holdsWorkerScripts === true && params.resourceType === "Other") ||
        (params.redirectedRequestId !== undefined &&
          target.unroutedAuthPauses?.has(params.redirectedRequestId) === true)
      state.buffer.later(
        Deferred.await(held.written).pipe(Effect.andThen(state.buffer.run(() => {
          if (target.ended) return
          if (held.worker.ended) {
            state.buffer.later(Fetch.continueRequest({ requestId: params.requestId }).pipe(Protocol.on(target.session)))
            return
          }
          paused(state, target, params, false, fromCatchAll)
        })))
      )
    })
    .on(Fetch.authRequired, (params, { state, target }) => {
      if (target === undefined) return
      if (
        Urls.answeredLocally(params.request.url) ||
        [...state.unreported.values()].some((pauses) => pauses.has(requestKey(target, params.requestId)))
      ) {
        // Not a request of the page's, so no route sees it
        state.buffer.later(
          Fetch.continueWithAuth({ requestId: params.requestId, authChallengeResponse: { response: "Default" } })
            .pipe(Protocol.on(target.session))
        )
        return
      }
      const proxy = target.page?.context.proxy ?? state.workerContexts.get(target)?.proxy
      if (params.authChallenge.source === "Proxy" && proxy?.credentials !== undefined) {
        target.proxyAuth ??= new Map()
        const previous = target.proxyAuth.get(params.requestId)
        // Only an HTTP or HTTPS proxy challenges; a SOCKS endpoint's URL has the opaque origin "null"
        const provide = previous?.attempted !== true && (proxy.scheme === "http" || proxy.scheme === "https") &&
          URL.parse(params.authChallenge.origin)?.origin === URL.parse(Proxy.endpoint(proxy))?.origin
        target.proxyAuth.set(params.requestId, { networkId: previous?.networkId, attempted: true })
        state.buffer.later(
          Fetch.continueWithAuth({
            requestId: params.requestId,
            authChallengeResponse: provide
              ? { response: "ProvideCredentials", ...proxy.credentials }
              : { response: "CancelAuth" }
          }).pipe(Protocol.on(target.session))
        )
        return
      }
      // The challenge names the Fetch id an earlier pause of the same hop had, which its request kept
      const request = requestPausedAs(state, target, params.requestId)
      const networkId = authNetworkId(state, target, params.requestId, request)
      if (params.authChallenge.source === "Server") {
        if (hasCatchAll(state, target) || target.unroutedAuthPauses?.has(params.requestId) === true) {
          // Catch-all Fetch patterns (proxy authentication, carried header changes, credential holds, or worker-script
          // holds) can attach unrelated requests that challenge during or after interception narrows. Preserve the
          // browser's previous website-auth behavior outside the request/auth patterns, document challenge policy
          // and attempted chains that cover the challenge.
          if (!websiteChallengeCovered(state, target, params.request.url, params.resourceType, networkId)) {
            state.buffer.later(
              Fetch.continueWithAuth({ requestId: params.requestId, authChallengeResponse: { response: "Default" } })
                .pipe(Protocol.on(target.session))
            )
            return
          }
        }
      }
      const obligation = state.ids.obligation()
      state.obligations.set(obligation, {
        _tag: "PausedRequest",
        id: obligation,
        target,
        requestId: params.requestId,
        phase: "auth",
        method: params.request.method,
        attribution: undefined,
        body: postData(params.request),
        networkId,
        hasBody: params.request.hasPostData === true,
        headers: Kit.headersOf(params.request.headers),
        carried: undefined,
        response: undefined
      })
      const hop = request?.hop ?? state.ids.hop(state.ids.request(), 0)
      const snapshot = pausedRequest(state, hop, params.request, params.resourceType, params.frameId, request, target)
      state.buffer.emit({
        _tag: "ObligationOpened",
        obligation,
        subject: {
          _tag: "PausedRequest",
          request: snapshot,
          ...pausedIn(state, snapshot, target),
          phase: "auth",
          response: Option.none(),
          authSource: params.authChallenge.source === "Server" ? "server" : "proxy",
          challenge: Option.some({
            origin: params.authChallenge.origin,
            scheme: params.authChallenge.scheme,
            realm: params.authChallenge.realm
          })
        }
      })
    })
    .on(Page.javascriptDialogOpening, (params, { state, target, received }) => {
      const page = target?.page
      if (target === undefined || page === undefined) return
      const prompt = state.ids.prompt()
      const obligation = state.ids.obligation()
      const observed = frameOf(state, params.frameId)
      const frame = observed?.page === page ? observed : undefined
      let beforeUnload: BeforeUnloadAttempt | undefined
      if (params.type === "beforeunload") {
        const navigation = navigationAtPrompt(frame)
        const initiator = navigation?.frame ??
          (page.closeRequested === undefined ? undefined : state.navigables.get(page.id))
        beforeUnload = {
          initiator,
          source: frame,
          renderer: frame?.owner,
          closes: [],
          navigation,
          dismissedAt: undefined,
          confirming: false,
          settled: false,
          confirmation: Deferred.makeUnsafe()
        }
        for (let ancestor = frame; ancestor !== undefined; ancestor = ancestor.parent) {
          const prior = ancestor.beforeUnload
          if (prior !== undefined && prior.source === frame && ancestor !== initiator) {
            finishBeforeNextPrompt(state, prior, received, beforeUnload)
          }
        }
        if (initiator !== undefined) {
          if (initiator.beforeUnload !== undefined) {
            finishBeforeNextPrompt(state, initiator.beforeUnload, received, beforeUnload)
          }
          initiator.beforeUnload = beforeUnload
        }
        // A pending start tentatively assigned to an earlier refusal can own the new prompt if it has not stopped.
        if (navigation !== undefined) navigation.beforeUnload = "open"
      }
      state.obligations.set(obligation, {
        _tag: "Prompt",
        id: obligation,
        prompt,
        target,
        beforeUnload,
        frame
      })
      state.buffer.emit({
        _tag: "ObligationOpened",
        obligation,
        subject: {
          _tag: "Prompt",
          prompt,
          page: page.id,
          kind: params.type === "beforeunload"
            ? "beforeunload"
            : params.type === "alert"
            ? "alert"
            : params.type === "confirm"
            ? "confirm"
            : "prompt",
          message: params.message,
          defaultValue: params.defaultPrompt ?? ""
        }
      })
    })
    .on(Page.javascriptDialogClosed, (params, { state, target, received }) => {
      for (const [id, obligation] of state.obligations) {
        if (obligation._tag !== "Prompt" || obligation.target !== target) continue
        if (
          obligation.frame !== undefined && params.frameId !== undefined && obligation.frame.frameId !== params.frameId
        ) continue
        state.obligations.delete(id)
        state.buffer.emit({
          _tag: "PromptClosed",
          prompt: obligation.prompt,
          outcome: params.result
            ? { _tag: "Accepted", text: params.userInput === "" ? Option.none() : Option.some(params.userInput) }
            : { _tag: "Dismissed" }
        })
        state.buffer.emit({
          _tag: "ObligationEnded",
          obligation: id,
          reason: "resolved",
          evidence: "cdp:Page.javascriptDialogClosed"
        })
        const attempt = obligation.beforeUnload
        if (attempt !== undefined) {
          if (params.result) {
            if (attempt.initiator?.beforeUnload === attempt) attempt.initiator.beforeUnload = undefined
            if (attempt.navigation !== undefined) {
              attempt.navigation.beforeUnload = undefined
              if (attempt.closes.length > 0) attempt.navigation.pendingCloses = attempt.closes
            }
          } else {
            attempt.dismissedAt = received
            if (attempt.initiator !== undefined) {
              if (attempt.initiator.parent === undefined) {
                attempt.closes = attempt.initiator.page.closeRequests?.slice() ?? []
              }
              state.buffer.later(confirmBeforeUnload(state, attempt, obligation.prompt))
            }
          }
        }
        return
      }
    })
    .on(Page.fileChooserOpened, (params, { state, target }) => {
      const frame = frameOf(state, params.frameId)
      // A picker no input element backs, such as showOpenFilePicker()'s, has no backendNodeId: nothing can
      // set its files, and Chromium has already rejected the page's call with an AbortError, so it's no chooser
      if (target === undefined || frame === undefined || params.backendNodeId === undefined) return
      const obligation = state.ids.obligation()
      const backendNodeId = params.backendNodeId as number
      state.obligations.set(obligation, {
        _tag: "FileChooser",
        id: obligation,
        target,
        document: frame.document,
        backendNodeId
      })
      state.buffer.emit({
        _tag: "ObligationOpened",
        obligation,
        subject: {
          _tag: "FileChooser",
          navigable: frame.id,
          multiple: params.mode === "selectMultiple",
          element: frame.document === undefined
            ? Option.none()
            : Option.some({ document: frame.document.id, binding: String(backendNodeId) })
        }
      })
    })

// ── Operations ────────────────────────────────────────────────────────────────────────────────────────────

const obligationOf = (state: State, id: Adapter.ObligationId) =>
  Kit.lookup(state.ids, state.obligations, id, () => Kit.ended({ _tag: "Obligation", id }))

const pausedOf = (state: State, id: Adapter.ObligationId) =>
  Effect.flatMap(
    obligationOf(state, id),
    (obligation): Effect.Effect<Extract<ObligationEntry, { _tag: "PausedRequest" }>, Adapter.AdapterError> =>
      obligation._tag === "PausedRequest"
        ? Effect.succeed(obligation)
        // Only a paused request has a body: L1 never asks another obligation for one
        : Effect.fail(Kit.foreign(id))
  )

/**
 * Sends a route's answer, recording the status and headers it gave, and whether it made the response, for the
 * response event. They are recorded before the command, since Chromium can report the response before its reply, and taken back
 * if the browser refuses it: the response is then still paused, and goes as the default sends it.
 */
const answering = <A, E>(
  attribution: Attribution | undefined,
  answer: Answer,
  fulfilled: boolean,
  send: Effect.Effect<A, E>
): Effect.Effect<A, E> => {
  if (attribution === undefined) return send
  const before = { answered: attribution.answered, fulfilled: attribution.fulfilled }
  attribution.answered = answer
  if (fulfilled) attribution.fulfilled = true
  return Effect.onError(send, () =>
    Effect.sync(() => {
      attribution.answered = before.answered
      attribution.fulfilled = before.fulfilled
    }))
}

/** The statuses Chromium follows as a redirect when the response carries a Location. */
const redirectStatuses: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])

const locationOf = (headers: Readonly<Record<string, string>>): string | undefined => {
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === "location") return value
  }
  return undefined
}

const pausedLocation = (headers: ReadonlyArray<Fetch.HeaderEntry>): string | undefined =>
  headers.find((header) => header.name.toLowerCase() === "location")?.value

/** The statuses whose response has no body (1xx, 204, 205 and 304), which Chromium reads as empty. */
const bodylessStatus = (status: number): boolean => status < 200 || status === 204 || status === 205 || status === 304

/** Each cookie a `set-cookie` value sets: several are one value, a line each. */
const cookieLines = (entries: Iterable<readonly [string, string]>): Set<string> => {
  const lines = new Set<string>()
  for (const [name, value] of entries) {
    if (name.toLowerCase() !== "set-cookie") continue
    for (const line of value.split("\n")) if (line.trim() !== "") lines.add(line.trim())
  }
  return lines
}

/** Whether the route's headers set a cookie the paused response's didn't. */
const addsCookie = (
  headers: Readonly<Record<string, string>>,
  paused: ReadonlyArray<Fetch.HeaderEntry>
): boolean => {
  const before = cookieLines(paused.map((header) => [header.name, header.value] as const))
  for (const line of cookieLines(Object.entries(headers))) if (!before.has(line)) return true
  return false
}

/**
 * Whether Chromium gets a response change as a fulfill, which makes its network stack act on the headers it's given,
 * and whether that fulfill carries the server's body. A fulfill answers a change that sets a cookie the paused
 * headers didn't, one that changes a redirect's `Location` (Chromium would follow the server's), one that changes a
 * redirect's status to another redirect status (Chromium would keep the method and body the server's status called
 * for, where the new status may call for others), one that turns a response into a redirect (Chromium wouldn't follow
 * it), and one that turns a redirect into something else (Chromium would still follow it). A redirect, paused or
 * sent, is a redirect status with a `Location`; a 3xx without one Chromium delivers as a final response, body and
 * all. The fulfill's body is empty where there is none to show or none to read: for a redirect, paused or sent, whose
 * body Chromium refuses to read at the pause, a response to a `HEAD`, or a status without a body. `undefined` where
 * the change goes as a continue.
 */
const fulfillPlan = (
  obligation: Extract<ObligationEntry, { _tag: "PausedRequest" }>,
  decision: Extract<Adapter.Decision, { _tag: "ContinueResponse" }>
): { readonly readsBody: boolean } | undefined => {
  const paused = obligation.response
  const status = Option.getOrUndefined(decision.status)
  const headers = Option.getOrUndefined(decision.headers)
  if (paused === undefined || (status === undefined && headers === undefined)) return undefined
  const outgoing = status ?? paused.status
  const pausedTarget = pausedLocation(paused.headers)
  const location = headers === undefined ? pausedTarget : locationOf(headers)
  const redirects = redirectStatuses.has(outgoing) && location !== undefined
  const pausedRedirect = redirectStatuses.has(paused.status) && pausedTarget !== undefined
  const fulfills = (redirects && (!pausedRedirect || location !== pausedTarget || outgoing !== paused.status)) ||
    (pausedRedirect && !redirects) ||
    (headers !== undefined && addsCookie(headers, paused.headers))
  if (!fulfills) return undefined
  return { readsBody: !redirects && !pausedRedirect && obligation.method !== "HEAD" && !bodylessStatus(outgoing) }
}

const decide = (
  state: State,
  obligation: Extract<ObligationEntry, { _tag: "PausedRequest" }>,
  given: Adapter.Decision
): Effect.Effect<void, Protocol.ProtocolError> => {
  const on = Protocol.on(obligation.through ?? obligation.target.session)
  const requestId = obligation.requestId as Fetch.RequestId
  // Chromium delivers a fulfilled body to the page as content, whatever its headers' Content-Encoding says
  const decision = ContentCoding.forPage(given, true)
  switch (decision._tag) {
    case "Continue": {
      const overrides = Option.getOrUndefined(decision.overrides)
      if (obligation.phase === "response" && overrides === undefined) {
        return Fetch.continueResponse({ requestId }).pipe(on)
      }
      // The route saw the hop with the change it carries, so new headers include it; without them, it still goes
      const headers = overrides?.headers ??
        (obligation.carried === undefined ? undefined : Kit.applyHeaderChange(obligation.carried, obligation.headers))
      const send = Fetch.continueRequest({
        requestId,
        ...(overrides?.url === undefined ? {} : { url: overrides.url }),
        ...(overrides?.method === undefined ? {} : { method: overrides.method }),
        ...(headers === undefined
          ? {}
          : { headers: Object.entries(headers).map(([name, value]) => ({ name, value })) }),
        ...(overrides?.body === undefined ? {} : { postData: Kit.encodeBase64(overrides.body) })
      }).pipe(on)
      const withContinuedUrl = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> => {
        if (overrides?.url === undefined || obligation.attribution === undefined) return effect
        const attribution = obligation.attribution
        const before = attribution.continuedUrl
        attribution.continuedUrl = overrides.url
        return Effect.onError(effect, () =>
          Effect.sync(() => {
            if (attribution.continuedUrl === overrides.url) attribution.continuedUrl = before
          }))
      }
      // A route's change is measured against the headers it saw, the carried change already applied
      const seen = obligation.carried === undefined
        ? obligation.headers
        : Kit.applyHeaderChange(obligation.carried, obligation.headers)
      const change = obligation.phase === "request" && headers !== undefined
        ? Kit.composeHeaderChanges(obligation.carried, Kit.headerChange(headers, seen))
        : undefined
      if (change === undefined || obligation.networkId === undefined) return withContinuedUrl(send)
      // Each later hop of the chain carries the change, so every request pauses until the chain ends, whatever
      // its URL: a pattern can't say which URL a redirect goes to
      const networkId = obligation.networkId
      // The page can have let go of it while the route was deciding, which a change this one replaces may be all that
      // knows. A later hop of a request with no record left is one too, and nothing would mark it after
      const reported = state.requests.get(requestKey(obligation.target, networkId))
      const entry: CarriedChange = {
        target: obligation.target,
        change,
        pause: { session: obligation.through ?? obligation.target.session, requestId: obligation.requestId },
        letGo: state.carried.get(networkId)?.letGo ??
          (reported !== undefined
            ? letGoOf(state, reported)
            : obligation.attribution?.redirectedFrom !== undefined
            ? "committed"
            : undefined)
      }
      state.carried.set(networkId, entry)
      // Before the request is continued, so the browser's session pauses its redirect too
      if (obligation.through !== undefined) Moving.sync(state)
      // A record whose patterns couldn't be installed is rolled back
      return withContinuedUrl(
        carryIntercepts(state, obligation.target).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              if (state.carried.get(networkId) === entry) state.carried.delete(networkId)
            })
          ),
          Effect.andThen(send)
        )
      )
    }
    case "ContinueResponse": {
      // Chromium takes a status and headers together or not at all, and refuses a status it has no phrase for
      const paused = obligation.response
      const status = Option.getOrUndefined(decision.status)
      const changed = status !== undefined || Option.isSome(decision.headers)
      // A pause for a network error has no response to change, nor its status or headers to send beside a change
      if (changed && paused === undefined) {
        return Effect.fail(
          new Protocol.ProtocolError({
            reason: new Protocol.Unsupported({
              method: "Fetch.continueResponse",
              description: "The response failed with a network error, so it has no status or headers to change"
            })
          })
        )
      }
      const headers = Option.getOrUndefined(decision.headers)
      // Chromium's continue only replaces the headers the page sees: the network stack has already stored the
      // response's cookies and worked out its redirect, if any, from the server's headers, and goes on loading the
      // server's body. Only a fulfill makes it act on the headers it's given, so a change that needs that is
      // answered with one, and the network's response it stays (`fulfillPlan`). Its body is the server's, read
      // whole by the caller within its deadline (`continuedResponseBody`) and passed in the decision, unless it has
      // none to show. A decision that needs the body and comes without it is refused: reading it here would wait
      // on the server outside any deadline
      const plan = fulfillPlan(obligation, decision)
      if (paused !== undefined && plan !== undefined) {
        if (plan.readsBody && decision.body === undefined) {
          return Effect.fail(
            new Protocol.ProtocolError({
              reason: new Protocol.Unsupported({
                method: "Fetch.fulfillRequest",
                description: "The response change is sent with the server's body, which wasn't read"
              })
            })
          )
        }
        return answering(
          obligation.attribution,
          { status, headers },
          false,
          Fetch.fulfillRequest({
            requestId,
            responseCode: status ?? paused.status,
            responsePhrase: status === undefined
              ? StatusPhrases.orStandard(paused.status, paused.statusText)
              : StatusPhrases.of(status),
            responseHeaders: headers === undefined ? paused.headers : fetchHeaders(headers),
            body: decision.body === undefined || !plan.readsBody ? "" : Kit.encodeBase64(decision.body)
          }).pipe(on)
        )
      }
      const send = Fetch.continueResponse({
        requestId,
        ...(paused === undefined || !changed
          ? {}
          : {
            responseCode: status ?? paused.status,
            responsePhrase: status === undefined
              ? StatusPhrases.orStandard(paused.status, paused.statusText)
              : StatusPhrases.of(status),
            responseHeaders: Option.isSome(decision.headers) ? fetchHeaders(decision.headers.value) : paused.headers
          })
      }).pipe(on)
      return changed
        ? answering(
          obligation.attribution,
          { status, headers: Option.getOrUndefined(decision.headers) },
          false,
          send
        )
        : send
    }
    case "Fulfill":
      // The browser reports what a route made as an ordinary response, with the headers the route gave
      return answering(
        obligation.attribution,
        { status: decision.status, headers: decision.headers },
        true,
        Fetch.fulfillRequest({
          requestId,
          responseCode: decision.status,
          responsePhrase: StatusPhrases.orStandard(decision.status, decision.statusText),
          responseHeaders: fetchHeaders(decision.headers),
          body: Kit.encodeBase64(decision.body)
        }).pipe(on)
      )
    case "Fail":
      // An abort is ended by what follows it, which a route's abort lacks
      if (obligation.networkId !== undefined) {
        state.routeFailed.add(requestKey(obligation.target, obligation.networkId))
      }
      return Fetch.failRequest({ requestId, errorReason: failReasons[decision.error] }).pipe(on)
    case "ProvideCredentials": {
      const send = Fetch.continueWithAuth({
        requestId,
        authChallengeResponse: {
          response: "ProvideCredentials",
          username: decision.username,
          password: Redacted.make(decision.password)
        }
      }).pipe(on)
      if (decision.once !== true) return send
      const networkId = obligation.networkId ?? authNetworkId(state, obligation.target, requestId)
      // The attempt is counted by the request's chain from its first pause, since Chromium can challenge a
      // request before its Network event comes, on the page's session or its worker's
      const scope = credentialsScope(obligation.target)
      let attempted = state.credentialsAttempted.get(scope)
      if (networkId === undefined || attempted?.has(networkId) === true) {
        return Fetch.continueWithAuth({ requestId, authChallengeResponse: { response: "CancelAuth" } }).pipe(on)
      }
      if (attempted === undefined) {
        attempted = new Map()
        state.credentialsAttempted.set(scope, attempted)
      }
      attempted.set(networkId, obligation.target)
      const map = attempted
      const rollback = () => {
        if (map.get(networkId) === obligation.target) map.delete(networkId)
        if (!obligation.target.ended && obligation.target.page?.ended !== true) {
          state.buffer.start(carryIntercepts(state, obligation.target).pipe(Effect.ignore))
        }
      }
      return carryIntercepts(state, obligation.target).pipe(
        Effect.andThen(Effect.suspend(() => {
          if (!state.obligations.has(obligation.id)) {
            rollback()
            return Effect.void
          }
          if (map.get(networkId) !== obligation.target) {
            return state.buffer.run(() => {
              endObligations(
                state,
                (entry) => entry.id === obligation.id,
                obligation.endedEvidence ?? "cdp:Network.ended"
              )
              rollback()
            })
          }
          if (obligation.target.ended || obligation.target.page?.ended === true) {
            return Effect.fail(
              new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "targetDestroyed" }) })
            )
          }
          return send
        })),
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (!Exit.isSuccess(exit)) rollback()
          })
        )
      )
    }
    case "DefaultAuth":
    case "CancelAuth":
      return Fetch.continueWithAuth({
        requestId,
        authChallengeResponse: { response: decision._tag === "DefaultAuth" ? "Default" : "CancelAuth" }
      }).pipe(on)
    default:
      return Effect.fail(
        new Protocol.ProtocolError({ reason: new Protocol.Unsupported({ method: `resolve ${decision._tag}` }) })
      )
  }
}

/** Chromium's reply to an answer for an id it holds no request under. */
const notHeld = (error: Protocol.ProtocolError) =>
  error.reason._tag === "Rejected" && error.reason.code === -32602 &&
    error.reason.description === "Invalid InterceptionId."
    ? "cdp:Fetch:Invalid InterceptionId"
    : undefined

export const resolve = Effect.fnUntraced(
  function*(state: State, id: Adapter.ObligationId, decision: Adapter.Decision) {
    const obligation = yield* obligationOf(state, id)
    const through = obligation._tag === "PausedRequest" ? obligation.through : undefined
    const on = Protocol.on(through ?? obligation.target.session)
    switch (obligation._tag) {
      case "PausedRequest": {
        obligation.resolving = true
        const end = (evidence: string) =>
          state.buffer.run(() => {
            if (state.obligations.delete(id)) {
              state.buffer.emit({ _tag: "ObligationEnded", obligation: id, reason: "targetGone", evidence })
              Moving.sync(state)
            }
          })
        // After the failure of a challenge's request, any refusal means the challenge ended
        yield* Kit.answerPause(
          id,
          decide(state, obligation, decision),
          (error) => obligation.endedEvidence ?? notHeld(error),
          end
        ).pipe(
          Effect.onExit((exit) => {
            if (Exit.isSuccess(exit)) return Effect.void
            // An interrupted answer has no reply to say so
            if (obligation.endedEvidence !== undefined) return end(obligation.endedEvidence)
            obligation.resolving = false
            return Effect.void
          })
        )
        if (decision._tag === "Fail" && obligation.networkId !== undefined) {
          dropPendingEntry(state, requestKey(obligation.target, obligation.networkId), obligation.attribution)
        }
        const deleted = state.obligations.delete(id)
        if (obligation.through !== undefined) Moving.sync(state)
        if (!deleted) return yield* Effect.fail(Kit.ended({ _tag: "Obligation", id }))
        yield* state.buffer.run(() =>
          state.buffer.emit({ _tag: "ObligationEnded", obligation: id, reason: "resolved", evidence: "cdp:Fetch" })
        )
        return
      }
      case "Prompt": {
        if (decision._tag !== "Accept" && decision._tag !== "Dismiss") {
          return yield* Effect.fail(Kit.unsupported(decision._tag, "A prompt is accepted or dismissed"))
        }
        yield* Kit.protocol(
          Page.handleJavaScriptDialog({
            accept: decision._tag === "Accept",
            ...(decision._tag === "Accept" && Option.isSome(decision.promptText)
              ? { promptText: decision.promptText.value }
              : {})
          }).pipe(on)
        )
        if (obligation.beforeUnload !== undefined && decision._tag === "Dismiss") {
          yield* confirmBeforeUnload(state, obligation.beforeUnload, obligation.prompt)
          return "CloseRequestsResolved" as const
        }
        return
      }
      case "FileChooser": {
        // A refused decision leaves the obligation for the cancel fallback that follows
        if (decision._tag === "SetFiles" && obligation.document !== undefined) {
          yield* Input.setFileInputFiles(state, obligation.document, obligation.backendNodeId, decision.files)
        }
        state.obligations.delete(id)
        yield* state.buffer.run(() =>
          state.buffer.emit({
            _tag: "ObligationEnded",
            obligation: id,
            reason: "resolved",
            evidence: "cdp:DOM.setFileInputFiles"
          })
        )
        return
      }
    }
  }
)

export const pausedRequestBody = Effect.fnUntraced(function*(state: State, id: Adapter.ObligationId) {
  const obligation = yield* pausedOf(state, id)
  if (Option.isSome(obligation.body) || !obligation.hasBody || obligation.networkId === undefined) {
    return obligation.body
  }
  // A body too large for the pause's event is read by the request's network id
  const { base64Encoded, postData } = yield* Kit.protocol(
    Network.getRequestPostData({ requestId: obligation.networkId as Network.RequestId }).pipe(
      Protocol.on(obligation.target.session)
    )
  )
  return Option.some(yield* Kit.bodyBytes(postData, base64Encoded === true, "Network.getRequestPostData"))
})

/**
 * The server's body a response change is sent with, read whole, where Chromium gets the change as a fulfill that
 * carries it; `None` where it doesn't.
 */
export const continuedResponseBody = Effect.fnUntraced(function*(
  state: State,
  id: Adapter.ObligationId,
  decision: Extract<Adapter.Decision, { _tag: "ContinueResponse" }>
) {
  const obligation = yield* pausedOf(state, id)
  if (fulfillPlan(obligation, decision)?.readsBody !== true) return Option.none<Uint8Array>()
  const { body, base64Encoded } = yield* Kit.protocol(
    Fetch.getResponseBody({ requestId: obligation.requestId as Fetch.RequestId }).pipe(
      Protocol.on(obligation.target.session)
    )
  )
  return Option.some(yield* Kit.bodyBytes(body, base64Encoded, "Fetch.getResponseBody"))
})

export const pausedResponseBody = Effect.fnUntraced(function*(state: State, id: Adapter.ObligationId) {
  const obligation = yield* pausedOf(state, id)
  if (obligation.phase !== "response") {
    return yield* Effect.fail(
      Kit.unsupported("interception.responseBody", "A request has a response only at the response phase")
    )
  }
  const { body, base64Encoded } = yield* Kit.protocol(
    Fetch.getResponseBody({ requestId: obligation.requestId as Fetch.RequestId }).pipe(
      Protocol.on(obligation.target.session)
    )
  )
  return yield* Kit.bodyBytes(body, base64Encoded, "Fetch.getResponseBody")
})
