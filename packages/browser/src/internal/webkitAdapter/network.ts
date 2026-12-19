/**
 * The network on stock WebKit: requests and their hops, responses, bodies, and WebSockets. A redirect is the same
 * request's next hop; a request answered from the memory cache is reported whole at once. A document's request is
 * its navigation's: stock WebKit reports neither a failed load nor a download any other way (QUIRKS.md, Q198).
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { Frame as NetworkConnectionFrame } from "../../NetworkConnection.ts"
import * as NetworkRequest from "../../NetworkRequest.ts"
import * as NetworkResponse from "../../NetworkResponse.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as Network from "../../webkit-stock-protocol/Network.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as HeaderFields from "../headerFields.ts"
import type * as ProtocolClient from "../protocolClient.ts"
import * as Sizes from "../requestSizes.ts"
import * as Timing from "../requestTiming.ts"
import * as Urls from "../urls.ts"
import { wireFrames } from "./console.ts"
import {
  type Event,
  frameKey,
  loaderKey,
  type NavigationEntry,
  type PageEntry,
  placement,
  type RequestEntry,
  requestKey,
  type State
} from "./state.ts"
import { endNavigation, errorPage, failLoad, startNavigation } from "./tree.ts"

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
  const id = state.connections.get(requestKey(session, requestId))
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
        const reported = state.frames.get(frameKey(target, params.frameId))
        // A service worker's script download is reported on the registering page's main frame, but is no request
        // of the page: it is its context's alone, as a service worker's requests are
        const swScript = serviceWorkerScript(params.request.headers)
        const frame = swScript ? undefined : reported
        const loader = loaderKey(target, params.loaderId)
        let navigation: NavigationEntry | undefined
        if (params.type === "Document" && frame !== undefined) {
          navigation = state.navigations.get(loader)
          if (
            navigation === undefined && frame.document?.loaderId !== loader &&
            errorPage(state, frame, loader, params.request.url) === undefined
          ) {
            navigation = startNavigation(state, frame, loader, params.request.url, "crossDocument", false)
          }
        }
        // The browser answers it itself: its navigation goes on, but it is no request, so the events that follow
        // for its id find none
        if (Urls.answeredLocally(params.request.url)) return
        const worker = params.targetId === undefined
          ? undefined
          : [...state.workers.values()].find((worker) => worker.workerId === params.targetId)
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
          context: reported?.page.context ?? target.page.context,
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
      // Kept by its frame, so a removed frame drops them; a script download's by its context
      const owner = request.frame?.id ?? request.context?.id ?? ""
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
            { timestamp: params.timestamp, wallTime: params.walltime },
            (timing) => state.buffer.emit({ _tag: "HopTiming", hop, timing }),
            owner
          )
        )
      }
      if (request.navigation !== undefined) request.navigation.documentHop = request.hop
      state.buffer.emit({
        _tag: "RequestSent",
        request: new NetworkRequest.NetworkRequest({
          hop: request.hop,
          method: Kit.methodOf(params.request.method),
          url: Urls.reportedSent(params.request.url),
          ...HeaderFields.of(HeaderFields.fieldsOfJoined(params.request.headers)),
          resourceType: resourceTypes[params.type ?? "Other"] ?? "other",
          initiator: request.frame !== undefined
            ? {
              _tag: "Document",
              navigable: request.frame.id,
              navigation: Option.fromUndefinedOr(request.navigation?.id)
            }
            : request.worker?.realm !== undefined
            // `Worker.workerCreated` names no frame, and the request named none
            ? { _tag: "Worker", realm: request.worker.realm.id, navigable: Option.none() }
            : { _tag: "Unattributed" },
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
    .on(Network.loadingFailed, (params, { state, session }) => {
      const request = state.requests.get(requestKey(session, params.requestId))
      if (request === undefined) return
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
      state.retire(requestKey(session, params.requestId))
      // A document's load that failed after a 204 or 205 kept the old document
      const navigation = request.navigation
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
        } else {
          // WebKit cancels the old load before the request that starts its replacement: a navigate command waiting
          // to start, whose expectations are in the order they were sent
          const replacement = params.canceled
            ? Kit.replacement(navigation.frame.expected.list.map((expected) => expected.id), navigation.id)
            : undefined
          if (replacement !== undefined) {
            endNavigation(
              state,
              navigation,
              { _tag: "Superseded", by: replacement },
              "webkit:Network.loadingFailed"
            )
          } else {
            failLoad(state, navigation, params.errorText, "webkit:Network.loadingFailed")
            // Failed initial child loads emit no about:blank error page on WebKit; only a main frame or a child frame
            // with an existing document can receive one
            if (
              !params.canceled && (navigation.frame.parent === undefined || navigation.frame.document !== undefined)
            ) {
              state.errorPageFor.set(navigation.frame, navigation.id)
            }
          }
        }
      }
    })
    .on(Network.webSocketCreated, (params, { state, page, session }) => {
      const id = state.ids.connection()
      state.connections.set(requestKey(session, params.requestId), id)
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
      const id = state.connections.get(requestKey(session, params.requestId))
      if (id !== undefined) state.buffer.emit({ _tag: "ConnectionFailed", connection: id, error: params.errorMessage })
    })
    .on(Network.webSocketClosed, (params, { state, session }) => {
      const key = requestKey(session, params.requestId)
      handshakeFailed(state, session, params.requestId, "WebSocket closed before its handshake's response")
      state.webSocketUrls.delete(key)
      const id = state.connections.get(key)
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
