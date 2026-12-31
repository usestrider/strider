/**
 * The network on stock WebKit: requests and their hops, responses, bodies, and WebSockets. A redirect is the same
 * request's next hop; a request answered from the memory cache is reported whole at once. A document's request is
 * its navigation's: stock WebKit reports neither a failed load nor a download any other way (QUIRKS.md, Q198), and
 * on a response-time process swap (such as `Cross-Origin-Opener-Policy`) cancels the old target's unresponded
 * document request and replays it in the provisional target under fresh process-local ids (QUIRKS.md, Q195).
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { Frame as NetworkConnectionFrame } from "../../NetworkConnection.ts"
import * as NetworkRequest from "../../NetworkRequest.ts"
import * as NetworkResponse from "../../NetworkResponse.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as Network from "../../webkit-stock-protocol/Network.ts"
import * as Runtime from "../../webkit-stock-protocol/Runtime.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as HeaderFields from "../headerFields.ts"
import type * as ProtocolClient from "../protocolClient.ts"
import * as Sizes from "../requestSizes.ts"
import * as Timing from "../requestTiming.ts"
import * as Urls from "../urls.ts"
import { wireFrames } from "./console.ts"
import { flushFrameDiscovery, waitFrameDiscovery } from "./frameDiscovery.ts"
import {
  type AwaitedErrorPage,
  type Event,
  type FrameEntry,
  frameKey,
  loaderKey,
  type NavigationEntry,
  type PageEntry,
  placement,
  type RequestEntry,
  requestKey,
  retiredTransferKey,
  type State,
  type TargetEntry,
  type TransferredLoad
} from "./state.ts"
import {
  discardTransferred,
  endNavigation,
  errorPage,
  expectErrorPage,
  failLoad,
  settleErrorPage,
  startNavigation,
  withoutFragment
} from "./tree.ts"

/**
 * Asks whether an error page follows a failed load. WebKit starts one at once, so its request is in by the time it
 * answers a command sent to the target whose load failed, then one sent to the page's target. A target that ends has
 * answered. Nothing else says there is none: MiniBrowser shows no error page for a TLS certificate failure, and an app
 * may handle any failure itself.
 */
const askErrorPage = Effect.fnUntraced(function*(
  state: State,
  frame: FrameEntry,
  awaited: AwaitedErrorPage,
  session: ProtocolClient.Session
) {
  const ask = Runtime.evaluate({ expression: "0", doNotPauseOnExceptionsAndMuteConsole: true })
  yield* ask.pipe(Protocol.on(session), Effect.ignore)
  const target = frame.page.target
  if (target !== undefined) {
    yield* ask.pipe(Protocol.on(target.session), Effect.ignore)
    // Its request may be among the events frame discovery holds
    yield* waitFrameDiscovery(state, target)
  }
  yield* state.buffer.run(() => {
    if (state.errorPageFor.get(frame) === awaited && awaited.loaderId === undefined) settleErrorPage(state, frame)
  })
})

// ── Mapping ───────────────────────────────────────────────────────────────────────────────────────────────

export const resourceTypes: Readonly<Record<string, NetworkRequest.ResourceType>> = {
  Document: "document",
  StyleSheet: "stylesheet",
  Image: "image",
  Font: "font",
  Script: "script",
  XHR: "xhr",
  Fetch: "fetch",
  Ping: "ping",
  Beacon: "ping",
  WebSocket: "webSocket",
  EventSource: "eventSource"
}

/**
 * What started a request: stock WebKit sends a dedicated worker's `targetId` alongside its starting frame's `frameId`
 * on `Network.requestWillBeSent`, so a known worker realm takes precedence over the frame while keeping that frame as
 * `navigable`.
 */
export const requestInitiator = (
  entry: RequestEntry | undefined,
  fallback: NetworkRequest.Initiator
): NetworkRequest.Initiator =>
  entry?.worker?.realm !== undefined
    ? { _tag: "Worker", realm: entry.worker.realm.id, navigable: Option.fromUndefinedOr(entry.frame?.id) }
    : entry?.frame !== undefined
    ? { _tag: "Document", navigable: entry.frame.id, navigation: Option.fromUndefinedOr(entry.navigation?.id) }
    : fallback

// ── Responses ─────────────────────────────────────────────────────────────────────────────────────────────

/** Whether WebKit reported headers as sent: an empty map is none. */
const reported = (headers: Network.Headers | undefined): headers is Network.Headers =>
  headers !== undefined && Object.keys(headers).length > 0

/**
 * Reports a hop's headers as sent from `headers`, WebKit's report, if it made one; else, for a hop a route paused,
 * the headers WebKit accepted the route's continue with, and otherwise the request event's.
 */
const emitSent = (state: State, request: RequestEntry, headers: Network.Headers | undefined) => {
  request.sentPending = false
  const routed = request.pausedHop === request.hop ? request.routedHeaders : undefined
  state.buffer.emit({
    _tag: "HopHeaders",
    hop: request.hop,
    phase: "request",
    fields: HeaderFields.fieldsOfJoined(reported(headers) ? headers : routed ?? request.requestHeaders)
  })
}

/** Reports the headers as sent of a hop a route paused that failed, which WebKit reports none for. */
const settleSent = (state: State, request: RequestEntry) => {
  if (request.sentPending || (request.pausedHop === request.hop && request.responded !== request.hop)) {
    emitSent(state, request, undefined)
  }
}

const emitResponse = (state: State, request: RequestEntry, response: Network.Response, redirect = false) => {
  if (request.responded === request.hop) return
  request.responded = request.hop
  // The headers sent, cookies included, come with the response: the request event's leave cookies out. A
  // redirect's response has none (QUIRKS.md, Q181), nor has one a route paused: its headers as sent, which a
  // route can have changed, come as its body finishes loading, in `Network.loadingFinished`'s metrics
  if (reported(response.requestHeaders) || redirect || request.pausedHop !== request.hop) {
    emitSent(state, request, response.requestHeaders)
  } else {
    request.sentPending = true
  }
  if (request.navigation !== undefined && request.navigation.documentHop === request.hop) {
    request.navigation.status = response.status
    request.navigation.attachment = Object.entries(response.headers).some(([name, value]) =>
      name.toLowerCase() === "content-disposition" && /^\s*attachment/i.test(String(value))
    )
  }
  state.buffer.emit({
    _tag: "ResponseReceived",
    response: new NetworkResponse.NetworkResponse({
      hop: request.hop,
      url: Urls.reportedSent(response.url),
      status: Math.min(599, Math.max(100, response.status || 200)) as NetworkResponse.StatusCode,
      statusText: response.statusText,
      httpVersion: Option.none(),
      serverAddress: Option.none(),
      securityDetails: securityDetails(response),
      // The inspector joins a repeated field's values with `, `, `Set-Cookie`'s too
      ...HeaderFields.of(HeaderFields.fieldsOfJoined(response.headers)),
      servedBy: servedBy(request, response),
      at: Adapter.now()
    })
  })
}

/**
 * The TLS details of an HTTPS response, from its certificate: WebKit sends `security` as `{}` for plain HTTP and
 * none for a redirect, and its certificate names no issuer. The TLS version comes only as the response ends, in
 * `loadingFinished`'s metrics.
 */
const securityDetails = (response: Network.Response) => {
  const certificate = response.security?.certificate
  return certificate === undefined
    ? Option.none()
    : Option.some(
      new NetworkResponse.SecurityDetails({
        protocol: Option.none(),
        subjectName: Option.fromUndefinedOr(certificate.subject || undefined),
        issuer: Option.none(),
        validFrom: Option.fromUndefinedOr(certificate.validFrom),
        validTo: Option.fromUndefinedOr(certificate.validUntil)
      })
    )
}

/** The server's address from WebKit's one string, `127.0.0.1:41865` or `[::1]:41865`. */
const serverAddress = (address: string | undefined) => {
  const parsed = address === undefined ? null : /^\[?(.+?)\]?:(\d+)$/.exec(address)
  return parsed === null ? undefined : new NetworkResponse.ServerAddress({ ip: parsed[1]!, port: Number(parsed[2]) })
}

/**
 * What answered, from the response's source; a route's response is `inspector-override`. A 304 the server answered
 * a revalidation with comes as `memory-cache` or `disk-cache`, the cached response it validated, but the network
 * answered it; a service worker's or a route's 304 keeps their source.
 */
export const servedBy = (request: RequestEntry | undefined, response: Network.Response): NetworkResponse.ServedBy => {
  if (request?.fulfilled === true) return "route"
  switch (response.source) {
    case "network":
      return "network"
    case "memory-cache":
    case "disk-cache":
      return response.status === 304 ? "network" : "cache"
    case "service-worker":
      return "serviceWorker"
    case "inspector-override":
      return "route"
    default:
      return "unknown"
  }
}

const webSocketFrame = (
  state: State,
  session: ProtocolClient.Session,
  requestId: string,
  direction: "sent" | "received",
  frame: Network.WebSocketFrame
) => {
  const id = state.connections.get(requestKey(session, requestId))?.id
  // Control frames (close, ping, pong) aren't messages; WebKit reports the close handshake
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

/** Whether a request is a service worker's script download, which alone sends `Sec-Fetch-Dest: serviceworker`. */
const serviceWorkerScript = (headers: Network.Headers | undefined) =>
  headers !== undefined &&
  Object.entries(headers).some(([name, value]) =>
    name.toLowerCase() === "sec-fetch-dest" && String(value).toLowerCase() === "serviceworker"
  )

// ── Events ────────────────────────────────────────────────────────────────────────────────────────────────

/** Registers size and timing collectors for a request's current hop, anchored to its target process's clock. */
const trackMetrics = (state: State, request: RequestEntry, timestamp: number, walltime: number) => {
  // A worker realm or frame releases its collectors on teardown. Frameless requests without a realm use the context.
  const owner = request.worker?.realm?.id ?? request.frame?.id ?? request.context?.id ?? ""
  if (request.context?.requestSizes !== undefined) {
    Sizes.keep(request.context.requestSizes, request.hop, owner)
  }
  if (request.context?.requestTiming !== undefined) {
    const hop = request.hop
    Timing.keep(
      request.context.requestTiming,
      hop,
      Timing.collector(
        Timing.webkit,
        { timestamp, wallTime: walltime },
        (timing) => state.buffer.emit({ _tag: "HopTiming", hop, timing }),
        owner
      )
    )
  }
}

/** Settles a parked transferred request as failed and retires it under a unique key so `state.hops` stays bounded. */
const failTransferredRequest = (state: State, transferred: TransferredLoad) => {
  const { request } = transferred
  if (Deferred.isDoneUnsafe(request.finished)) return
  settleSent(state, request)
  request.context?.requestTiming?.delete(request.hop)
  request.context?.requestSizes?.delete(request.hop)
  state.buffer.emit({
    _tag: "RequestFailed",
    hop: request.hop,
    error: transferred.errorText,
    ...Sizes.noHeaders,
    canceled: transferred.canceled,
    at: Adapter.now()
  })
  Deferred.doneUnsafe(request.finished, Effect.fail(transferred.errorText))
  const retiredKey = retiredTransferKey(request)
  state.requests.set(retiredKey, request)
  state.retire(retiredKey)
}

/**
 * Settles a load parked on a provisional target that ended before adopting it: emits `RequestFailed` and settles
 * the navigation while the page is live, or cleans up silently when the page has already ended.
 */
export const settleTransferred = (state: State, target: TargetEntry, evidence: string) => {
  if (target.page.ended) {
    discardTransferred(state, target)
    return
  }
  const transferred = target.transferred
  if (transferred === undefined) return
  target.transferred = undefined
  failTransferredRequest(state, transferred)
  const { navigation } = transferred
  if (navigation.ended) return
  const replacement = transferred.canceled
    ? Kit.replacement(navigation.frame.expected.list.map((expected) => expected.id), navigation.id)
    : undefined
  if (replacement !== undefined) {
    endNavigation(state, navigation, { _tag: "Superseded", by: replacement }, evidence)
  } else {
    failLoad(state, navigation, transferred.errorText, evidence)
  }
}

/** Fails an in-flight frame request whose uncommitted provisional target ended without `Network.loadingFailed`. */
export const failProvisionalRequest = (state: State, key: string, request: RequestEntry) => {
  if (Deferred.isDoneUnsafe(request.finished)) return
  settleSent(state, request)
  request.context?.requestTiming?.delete(request.hop)
  request.context?.requestSizes?.delete(request.hop)
  state.buffer.emit({
    _tag: "RequestFailed",
    hop: request.hop,
    error: "Target ended",
    ...Sizes.noHeaders,
    canceled: true,
    at: Adapter.now()
  })
  Deferred.doneUnsafe(request.finished, Effect.fail("Target ended"))
  state.retire(key)
}

/** Ends a WebSocket's handshake that got no response as failed; one that got its response has ended already. */
const handshakeFailed = (state: State, session: ProtocolClient.Session, requestId: string, error: string) => {
  const key = requestKey(session, requestId)
  const request = state.requests.get(key)
  if (request?.resourceType !== "webSocket" || Deferred.isDoneUnsafe(request.finished)) return
  state.buffer.emit({
    _tag: "RequestFailed",
    hop: request.hop,
    error,
    ...Sizes.noHeaders,
    canceled: false,
    at: Adapter.now()
  })
  Deferred.doneUnsafe(request.finished, Effect.fail(error))
  state.retire(key)
}

export const register = (handlers: Kit.Handlers<Event>) =>
  handlers
    .on(Network.requestWillBeSent, (params, { state, session, target }) => {
      if (target === undefined) return
      const key = requestKey(session, params.requestId)
      let request = state.requests.get(key)
      if (request !== undefined && params.redirectResponse !== undefined) {
        request.context?.requestTiming?.get(request.hop)?.response(params.redirectResponse.timing)
        request.context?.requestTiming?.get(request.hop)?.finish(params.timestamp)
        request.context?.requestTiming?.delete(request.hop)
        request.context?.requestSizes?.delete(request.hop)
        emitResponse(state, request, params.redirectResponse, true)
        state.buffer.emit({ _tag: "RequestFinished", hop: request.hop, ...Sizes.unknown, at: Adapter.now() })
        // The earlier hop's id stays, so a body read for it says it was a redirect (QUIRKS.md, Q39)
        request.redirects++
        request.hop = state.ids.hop(request.id, request.redirects)
        request.wallTime = Kit.wallTime(params.walltime * 1000)
        request.url = params.request.url
        request.postData[request.redirects] = params.request.postData
        request.method = params.request.method
        request.requestHeaders = params.request.headers
        state.hops.set(request.hop, request)
      } else {
        const reportedFrame = state.frames.get(frameKey(target, params.frameId))
        // A service worker's script download is reported on the registering page's main frame, but is no request
        // of the page: it is its context's alone, as a service worker's requests are
        const swScript = serviceWorkerScript(params.request.headers)
        const frame = swScript ? undefined : reportedFrame
        // Separate page targets reuse worker ids (e.g. "worker:0.4"), and a worker's own script load arrives before
        // `Worker.workerCreated` with its future `targetId`, so lookup must be scoped to this target
        const worker = swScript || params.targetId === undefined
          ? undefined
          : [...state.workers.values()].find((worker) =>
            worker.target === target && worker.workerId === params.targetId
          )
        const previous = target.page.target
        if (
          target.page.provisional === target && previous !== undefined &&
          params.type === "Document" && worker === undefined && frame === target.page.main
        ) {
          // The old target's cancellation can be queued behind child frame discovery. Fold it before the replay
          // tries to adopt the request, which happens before Target.didCommitProvisionalTarget.
          flushFrameDiscovery(state, previous)
        }
        const loader = loaderKey(target, params.loaderId)
        // A response-time process swap (as for Cross-Origin-Opener-Policy) cancels the committed target's document
        // request and replays the already-fetched load in the provisional target under fresh process-local ids:
        // adopt the parked request and navigation when the URL matches, or settle them before the new load starts
        let unadopted: TransferredLoad | undefined
        if (
          target.transferred !== undefined &&
          params.redirectResponse === undefined &&
          params.type === "Document" &&
          worker === undefined &&
          frame === target.page.main
        ) {
          const transferred = target.transferred
          target.transferred = undefined
          if (
            request === undefined &&
            !transferred.navigation.ended &&
            transferred.navigation.documentHop === transferred.request.hop &&
            !Urls.answeredLocally(params.request.url) &&
            Kit.normalize(withoutFragment(transferred.request.url)) ===
              Kit.normalize(withoutFragment(params.request.url))
          ) {
            const { navigation, request: carried } = transferred
            const previousLoader = navigation.loaderId
            if (frame.navigations.get(previousLoader) === navigation) frame.navigations.delete(previousLoader)
            if (state.navigations.get(previousLoader) === navigation) state.navigations.delete(previousLoader)
            navigation.loaderId = loader
            frame.navigations.set(loader, navigation)
            state.navigations.set(loader, navigation)
            carried.session = session
            carried.requestId = params.requestId
            carried.loaderId = loader
            if (reported(params.request.headers)) carried.requestHeaders = params.request.headers
            if (carried.postData[carried.redirects] === undefined && params.request.postData !== undefined) {
              carried.postData[carried.redirects] = params.request.postData
            }
            state.requests.set(key, carried)
            trackMetrics(state, carried, params.timestamp, params.walltime)
            return
          }
          failTransferredRequest(state, transferred)
          unadopted = transferred
        }
        let navigation: NavigationEntry | undefined
        if (params.type === "Document" && frame !== undefined && worker === undefined) {
          navigation = state.navigations.get(loader)
          if (
            navigation === undefined && frame.document?.loaderId !== loader &&
            errorPage(state, frame, loader, params.request.url) === undefined
          ) {
            navigation = startNavigation(state, frame, loader, params.request.url, "crossDocument", false)
          }
          const awaited = state.errorPageFor.get(frame)
          if (awaited?.loaderId === loader) awaited.request = key
        }
        if (unadopted !== undefined && !unadopted.navigation.ended) {
          failLoad(state, unadopted.navigation, unadopted.errorText, "webkit:Network.requestWillBeSent")
        }
        // The browser answers it itself: its navigation goes on, but it is no request, so the events that follow
        // for its id find none
        if (Urls.answeredLocally(params.request.url)) return
        const id = state.ids.request()
        request = {
          id,
          session: session,
          requestId: params.requestId,
          loaderId: loader,
          redirects: 0,
          network: false,
          hop: state.ids.hop(id, 0),
          wallTime: Kit.wallTime(params.walltime * 1000),
          responded: undefined,
          responseHeaders: undefined,
          url: params.request.url,
          frame,
          context: reportedFrame?.page.context ?? target.page.context,
          serviceWorkerScript: swScript,
          navigation: navigation !== undefined && navigation.documentHop === undefined ? navigation : undefined,
          worker,
          finished: Deferred.makeUnsafe(),
          fulfilled: false,
          resourceType: resourceTypes[params.type ?? "Other"] ?? "other",
          cause: Kit.requestCause(params.initiator, wireFrames(params.initiator.stackTrace?.callFrames), 1),
          postData: [params.request.postData],
          method: params.request.method,
          requestHeaders: params.request.headers,
          kept: undefined
        }
        state.requests.set(key, request)
        state.hops.set(request.hop, request)
      }
      trackMetrics(state, request, params.timestamp, params.walltime)
      if (request.navigation !== undefined) request.navigation.documentHop = request.hop
      const initiator = requestInitiator(request, { _tag: "Unattributed" })
      state.buffer.emit({
        _tag: "RequestSent",
        request: new NetworkRequest.NetworkRequest({
          hop: request.hop,
          method: Kit.methodOf(params.request.method),
          url: Urls.reportedSent(params.request.url),
          ...HeaderFields.of(HeaderFields.fieldsOfJoined(params.request.headers)),
          resourceType: resourceTypes[params.type ?? "Other"] ?? "other",
          initiator,
          cause: request.cause,
          wallTime: request.wallTime,
          at: Adapter.now()
        }),
        page: request.frame === undefined && request.worker === undefined && request.serviceWorkerScript !== true
          ? target.page.id
          : undefined,
        context: request.frame === undefined && request.serviceWorkerScript === true ? request.context?.id : undefined
      })
    })
    .on(Network.responseReceived, (params, { state, session }) => {
      const request = state.requests.get(requestKey(session, params.requestId))
      if (request !== undefined) {
        request.network = servedBy(request, params.response) === "network" && params.response.status !== 304
        request.responseHeaders = params.response.headers
        request.context?.requestTiming?.get(request.hop)?.response(params.response.timing)
        emitResponse(state, request, params.response)
      }
    })
    .on(Network.loadingFinished, (params, { state, session }) => {
      const request = state.requests.get(requestKey(session, params.requestId))
      if (request === undefined) return
      const sizes = request.context?.requestSizes?.get(request.hop)
      if (sizes !== undefined && request.network) {
        state.buffer.emit({
          _tag: "HopSizes",
          hop: request.hop,
          sizes: Sizes.webkit(params.metrics, request.responseHeaders)
        })
      }
      if (request.sentPending) emitSent(state, request, params.metrics?.requestHeaders)
      request.context?.requestTiming?.get(request.hop)?.finish(params.timestamp)
      request.context?.requestTiming?.delete(request.hop)
      request.context?.requestSizes?.delete(request.hop)
      state.buffer.emit({
        _tag: "RequestFinished",
        hop: request.hop,
        ...(request.network ? Sizes.transferred(Sizes.webkit(params.metrics, request.responseHeaders)) : Sizes.unknown),
        at: Adapter.now(),
        httpVersion: params.metrics?.protocol,
        serverAddress: serverAddress(params.metrics?.remoteAddress),
        securityProtocol: params.metrics?.securityConnection?.protocol
      })
      if (
        request.resourceType === "document" && request.frame !== undefined &&
        Option.isSome(state.registry.bodyLimit(placement(request.frame.page), "response"))
      ) {
        const page = request.frame.page
        const kept = Deferred.makeUnsafe<Uint8Array, Adapter.AdapterError>()
        request.kept = kept
        page.retaining.add(request)
        state.buffer.later(
          Deferred.into(readBody(request), kept).pipe(
            Effect.ensuring(state.buffer.run(() => {
              page.retaining.delete(request)
            }))
          )
        )
      }
      Deferred.doneUnsafe(request.finished, Effect.void)
      state.retire(requestKey(session, params.requestId))
    })
    .on(Network.requestServedFromMemoryCache, (params, { state, session, target }) => {
      // A request answered from the memory cache without a load: its request, response and end at once
      if (target === undefined || Urls.answeredLocally(params.resource.url)) return
      const reported = state.frames.get(frameKey(target, params.frameId))
      const resource = params.resource
      const swScript = serviceWorkerScript(resource.response?.requestHeaders)
      const frame = swScript ? undefined : reported
      const id = state.ids.request()
      const request: RequestEntry = {
        id,
        session: session,
        requestId: params.requestId,
        loaderId: undefined,
        redirects: 0,
        network: false,
        hop: state.ids.hop(id, 0),
        // The event gives only the monotonic time the browser served it at
        wallTime: Date.now(),
        responded: undefined,
        responseHeaders: undefined,
        url: resource.url,
        frame,
        context: reported?.page.context ?? target.page.context,
        serviceWorkerScript: swScript,
        navigation: undefined,
        worker: undefined,
        finished: Deferred.makeUnsafe(),
        fulfilled: false,
        resourceType: resourceTypes[resource.type] ?? "other",
        cause: Kit.requestCause(params.initiator, wireFrames(params.initiator.stackTrace?.callFrames), 1),
        postData: [],
        method: "GET",
        requestHeaders: resource.response?.requestHeaders ?? ({} as Network.Headers),
        kept: undefined
      }
      state.requests.set(requestKey(session, params.requestId), request)
      state.hops.set(request.hop, request)
      state.buffer.emit({
        _tag: "RequestSent",
        request: new NetworkRequest.NetworkRequest({
          hop: request.hop,
          method: "GET",
          url: Urls.reportedSent(resource.url),
          ...HeaderFields.of(HeaderFields.fieldsOfJoined(resource.response?.requestHeaders)),
          resourceType: resourceTypes[resource.type] ?? "other",
          initiator: frame !== undefined
            ? { _tag: "Document", navigable: frame.id, navigation: Option.none() }
            : { _tag: "Unattributed" },
          cause: request.cause,
          wallTime: request.wallTime,
          at: Adapter.now()
        }),
        page: frame === undefined && !swScript ? target.page.id : undefined,
        context: frame === undefined && swScript ? request.context?.id : undefined
      })
      state.buffer.emit({
        _tag: "HopHeaders",
        hop: request.hop,
        phase: "request",
        fields: HeaderFields.fieldsOfJoined(resource.response?.requestHeaders)
      })
      request.responded = request.hop
      state.buffer.emit({
        _tag: "ResponseReceived",
        response: new NetworkResponse.NetworkResponse({
          hop: request.hop,
          url: Urls.reportedSent(resource.url),
          status: Math.min(599, Math.max(100, resource.response?.status || 200)) as NetworkResponse.StatusCode,
          statusText: resource.response?.statusText ?? "",
          httpVersion: Option.none(),
          serverAddress: Option.none(),
          securityDetails: resource.response === undefined ? Option.none() : securityDetails(resource.response),
          ...HeaderFields.of(HeaderFields.fieldsOfJoined(resource.response?.headers)),
          servedBy: "cache",
          at: Adapter.now()
        })
      })
      state.buffer.emit({ _tag: "RequestFinished", hop: request.hop, ...Sizes.unknown, at: Adapter.now() })
      Deferred.doneUnsafe(request.finished, Effect.void)
      state.retire(requestKey(session, params.requestId))
    })
    .on(Network.loadingFailed, (params, { state, session, target }) => {
      const key = requestKey(session, params.requestId)
      const request = state.requests.get(key)
      if (request === undefined) {
        // An error page's own load has no request entry, as for any about: URL
        for (const [frame, awaited] of state.errorPageFor) {
          if (awaited.request === key) return settleErrorPage(state, frame)
        }
        return
      }
      const navigation = request.navigation
      // WebKit cancels the old load before the request that starts its replacement: a navigate command waiting
      // to start, whose expectations are in the order they were sent
      const replacement = params.canceled === true && navigation !== undefined
        ? Kit.replacement(navigation.frame.expected.list.map((expected) => expected.id), navigation.id)
        : undefined
      // On a response-time process swap (such as Cross-Origin-Opener-Policy), WebKit creates a paused provisional
      // target before cancelling the committed target's unresponded main-frame document request, then replays the
      // load in the provisional target: park the request and navigation on that provisional target instead of
      // failing them
      const provisional = request.frame?.page.provisional
      if (
        params.canceled === true &&
        request.resourceType === "document" &&
        request.frame !== undefined &&
        request.frame.parent === undefined &&
        !request.frame.page.ended &&
        request.responded !== request.hop &&
        navigation !== undefined &&
        !navigation.ended &&
        navigation.documentHop === request.hop &&
        navigation.status !== 204 &&
        navigation.status !== 205 &&
        !navigation.attachment &&
        replacement === undefined &&
        provisional !== undefined &&
        !provisional.ended &&
        provisional !== target &&
        provisional.session !== session &&
        provisional.transferred === undefined
      ) {
        state.requests.delete(key)
        request.context?.requestTiming?.delete(request.hop)
        request.context?.requestSizes?.delete(request.hop)
        provisional.transferred = { request, navigation, errorText: params.errorText, canceled: true }
        return
      }
      settleSent(state, request)
      request.context?.requestTiming?.delete(request.hop)
      request.context?.requestSizes?.delete(request.hop)
      state.buffer.emit({
        _tag: "RequestFailed",
        hop: request.hop,
        error: params.errorText,
        // WebKit's counts come only with a finished load
        ...Sizes.noHeaders,
        canceled: params.canceled ?? false,
        at: Adapter.now()
      })
      Deferred.doneUnsafe(request.finished, Effect.fail(params.errorText))
      state.retire(key)
      // A document's load that failed after a 204 or 205 kept the old document
      if (navigation !== undefined && (navigation.status === 204 || navigation.status === 205)) {
        failLoad(state, navigation, params.errorText, "webkit:Network.loadingFailed")
      } else if (navigation !== undefined && navigation.documentHop === request.hop) {
        // Stock WebKit reports neither a failed load nor a download: its document's request does (QUIRKS.md, Q198)
        if (navigation.attachment) {
          endNavigation(
            state,
            navigation,
            { _tag: "Download", download: Option.none() },
            "webkit:Network.loadingFailed"
          )
        } else if (replacement !== undefined) {
          endNavigation(
            state,
            navigation,
            { _tag: "Superseded", by: replacement },
            "webkit:Network.loadingFailed"
          )
        } else {
          // Only a main frame gets an error page, and not for a canceled load. Whether one comes is asked
          if (!params.canceled && navigation.frame.parent === undefined) {
            const awaited = expectErrorPage(state, navigation.frame, navigation)
            state.buffer.later(askErrorPage(state, navigation.frame, awaited, session))
          }
          failLoad(state, navigation, params.errorText, "webkit:Network.loadingFailed")
        }
      }
    })
    .on(Network.webSocketCreated, (params, { state, page, session, worker }) => {
      const id = state.ids.connection()
      const owner = page ?? worker?.target.page
      state.connections.set(requestKey(session, params.requestId), {
        id,
        session,
        page: owner,
        // A provisional target's is the document it goes on to commit
        document: state.targets.get(session)?.provisional === true ? undefined : owner?.main.document
      })
      // Its handshake's request event names no URL
      // and its connection names the hop its handshake will be, so each is matched to its own
      const request = state.ids.request()
      state.webSocketUrls.set(requestKey(session, params.requestId), { url: params.url, request })
      state.buffer.emit({
        _tag: "ConnectionOpened",
        connection: id,
        kind: "webSocket",
        url: Urls.reported(params.url),
        handshake: state.ids.hop(request, 0),
        navigable: Option.fromUndefinedOr(page?.id)
      })
    })
    .on(Network.webSocketWillSendHandshakeRequest, (params, { state, page, session, worker }) => {
      const key = requestKey(session, params.requestId)
      const created = state.webSocketUrls.get(key)
      if (created === undefined || state.requests.has(key)) return
      const { url } = created
      state.webSocketUrls.delete(key)
      // The handshake's events name no frame, and a page's socket could be any of its frames, so the request names
      // only its page
      const id = created.request
      const wallTime = Kit.wallTime(params.walltime * 1000)
      const request: RequestEntry = {
        id,
        session,
        requestId: params.requestId,
        loaderId: undefined,
        redirects: 0,
        network: false,
        hop: state.ids.hop(id, 0),
        wallTime,
        responded: undefined,
        url,
        frame: undefined,
        context: page?.context ?? worker?.target.page.context,
        navigation: undefined,
        worker,
        finished: Deferred.makeUnsafe(),
        fulfilled: false,
        resourceType: "webSocket",
        cause: Option.none(),
        postData: [undefined],
        method: "GET",
        requestHeaders: params.request.headers,
        responseHeaders: undefined,
        kept: undefined
      }
      state.requests.set(key, request)
      state.hops.set(request.hop, request)
      const fields = HeaderFields.fieldsOfJoined(params.request.headers)
      state.buffer.emit({
        _tag: "RequestSent",
        request: new NetworkRequest.NetworkRequest({
          hop: request.hop,
          method: "GET",
          url: Urls.reportedSent(url),
          ...HeaderFields.of(fields),
          resourceType: "webSocket",
          initiator: worker?.realm !== undefined
            ? { _tag: "Worker", realm: worker.realm.id, navigable: Option.none() }
            : { _tag: "Unattributed" },
          cause: request.cause,
          wallTime,
          at: Adapter.now()
        }),
        page: worker === undefined ? page?.id : undefined
      })
      state.buffer.emit({
        _tag: "HopHeaders",
        hop: request.hop,
        phase: "request",
        fields
      })
    })
    .on(Network.webSocketHandshakeResponseReceived, (params, { state, session }) => {
      const key = requestKey(session, params.requestId)
      const request = state.requests.get(key)
      if (request === undefined || request.resourceType !== "webSocket" || Deferred.isDoneUnsafe(request.finished)) {
        return
      }
      const { response } = params
      request.responded = request.hop
      state.buffer.emit({
        _tag: "ResponseReceived",
        response: new NetworkResponse.NetworkResponse({
          hop: request.hop,
          url: Urls.reportedSent(request.url),
          status: Math.min(599, Math.max(100, response.status || 101)) as NetworkResponse.StatusCode,
          statusText: response.statusText,
          httpVersion: Option.none(),
          serverAddress: Option.none(),
          securityDetails: Option.none(),
          ...HeaderFields.of(HeaderFields.fieldsOfJoined(response.headers)),
          servedBy: "network",
          at: Adapter.now()
        })
      })
      // The handshake ends with its response: the socket's messages are the connection's
      state.buffer.emit({ _tag: "RequestFinished", hop: request.hop, ...Sizes.unknown, at: Adapter.now() })
      Deferred.doneUnsafe(request.finished, Effect.void)
      state.retire(key)
    })
    .on(
      Network.webSocketFrameSent,
      (params, { state, session }) => webSocketFrame(state, session, params.requestId, "sent", params.response)
    )
    .on(
      Network.webSocketFrameReceived,
      (params, { state, session }) => webSocketFrame(state, session, params.requestId, "received", params.response)
    )
    .on(Network.webSocketFrameError, (params, { state, session }) => {
      handshakeFailed(state, session, params.requestId, params.errorMessage)
      state.webSocketUrls.delete(requestKey(session, params.requestId))
      const id = state.connections.get(requestKey(session, params.requestId))?.id
      if (id !== undefined) state.buffer.emit({ _tag: "ConnectionFailed", connection: id, error: params.errorMessage })
    })
    .on(Network.webSocketClosed, (params, { state, session }) => {
      const key = requestKey(session, params.requestId)
      handshakeFailed(state, session, params.requestId, "WebSocket closed before its handshake's response")
      state.webSocketUrls.delete(key)
      const id = state.connections.get(key)?.id
      if (id === undefined) return
      state.connections.delete(key)
      state.buffer.emit({ _tag: "ConnectionClosed", connection: id })
    })

// ── Bodies ────────────────────────────────────────────────────────────────────────────────────────────────

// A request's body: stock WebKit's text, which it decoded as UTF-8 or else Latin-1 (QUIRKS.md, Q221)
export const bodyOf = (postData: string): Uint8Array => new TextEncoder().encode(postData)

const hopOf = (state: State, hop: NetworkRequest.HopId) =>
  Kit.lookup(state.ids, state.hops, hop, () => Kit.ended({ _tag: "Hop", id: hop }))

export const requestBody = (state: State, hop: NetworkRequest.HopId) =>
  Effect.map(hopOf(state, hop), (request) => {
    const sent = request.postData[state.ids.redirectsOf(hop)]
    return sent === undefined ? Option.none<Uint8Array>() : Option.some(bodyOf(sent))
  })

const readBody = (request: RequestEntry) =>
  Kit.protocol(
    Network.getResponseBody({ requestId: request.requestId as Network.RequestId }).pipe(
      Protocol.on(request.session)
    )
  ).pipe(Effect.flatMap(({ base64Encoded, body }) => Kit.bodyBytes(body, base64Encoded, "Network.getResponseBody")))

export const responseBody = Effect.fnUntraced(function*(state: State, hop: NetworkRequest.HopId) {
  const request = yield* hopOf(state, hop)
  if (request.hop !== hop) {
    return yield* Effect.fail(Kit.unsupported("body.redirect", "A redirect's body isn't kept; only the last hop's is"))
  }
  // The body is complete once the request has finished loading
  yield* Deferred.await(request.finished).pipe(
    Effect.mapError((error) => Kit.unsupported("body.failed", `The request failed (${error}), so it has no body`))
  )
  return yield* request.kept === undefined ? readBody(request) : Deferred.await(request.kept)
})

/** Selects a retention wait in the running navigation; collection off selects no Effect to yield. */
export const beforeNavigation = (state: State, page: PageEntry) => {
  if (Option.isNone(state.registry.bodyLimit(placement(page), "response"))) return undefined
  return state.buffer.waitFor(() => {
    if (page.ended || Option.isNone(state.registry.bodyLimit(placement(page), "response"))) return true
    if (page.retaining.size > 0) return undefined
    const main = page.main
    const document = main.document
    if (main.removed || document === undefined) return true
    for (const request of state.requests.values()) {
      if (
        request.resourceType !== "document" || request.frame !== main ||
        request.loaderId !== document.loaderId || request.responded !== request.hop
      ) continue
      if (!Deferred.isDoneUnsafe(request.finished)) return undefined
    }
    return true
  })
}

/** Stock WebKit supplies decoded text, with no lossless way back to the original bytes (Q221). */
export const captureRequestBody = Effect.fnUntraced(
  function*(
    state: State,
    snapshot: NetworkRequest.NetworkRequest,
    limit: number
  ): Effect.fn.Return<Adapter.RequestBody, Adapter.AdapterError> {
    const request = yield* hopOf(state, snapshot.hop)
    const page = request.frame?.page ??
      request.worker?.target.page ??
      (request.serviceWorkerScript === true ? undefined : state.targets.get(request.session)?.page)
    if (page === undefined || Option.isNone(state.registry.bodyLimit(placement(page), "request"))) {
      return { _tag: "Unavailable", why: "notCollected" }
    }
    // Multipart reports may silently omit files (Q184); the protocol cannot establish completeness.
    if (/^multipart\//i.test(snapshot.headers["content-type"] ?? "")) return { _tag: "Incomplete" }
    const text = request.postData[state.ids.redirectsOf(snapshot.hop)]
    // Blob/File-backed parts can produce an empty report. A missing field supplies no
    // affirmative absence signal either; neither report establishes completeness.
    if (text === undefined || text === "") return { _tag: "Unavailable", why: "unavailable" }
    if (new TextEncoder().encode(text).length > limit) return { _tag: "OverLimit" }
    return { _tag: "ReportedText", text }
  }
)
