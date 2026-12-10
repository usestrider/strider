/**
 * Responses, reported with the headers the network received: a response that says `ExtraInfo` will follow is held
 * until it does, with the facts after it (QUIRKS.md, Q158), and goes with the headers it has when its request, its
 * frame or its session ends first. A document's response comes before its navigation's commit and end, which wait
 * for it with every fact after them.
 */
import * as Deferred from "effect/Deferred"
import * as Option from "effect/Option"
import type * as Network from "../../cdp/Network.ts"
import * as NetworkResponse from "../../NetworkResponse.ts"
import * as Adapter from "../adapter.ts"
import * as HeaderFields from "../headerFields.ts"
import * as Urls from "../urls.ts"
import type { FrameEntry, NavigationEntry, RequestEntry, State } from "./state.ts"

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
  // The status the server sent, where `ExtraInfo` said it: a revalidation's 304, not the cached response's status
  const sent = request.receivedStatus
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
      // The headers as received, where `ExtraInfo` said them: the main event leaves out cookies (Q158)
      ...HeaderFields.of(request.received ?? HeaderFields.fieldsOf(response.headers)),
      servedBy: servedBy(request, response),
      at: Adapter.now()
    })
  })
}

/** Reports a held response, then what came after it. */
export const release = (state: State, request: RequestEntry) => {
  const held = request.held
  if (held === undefined) return
  request.held = undefined
  state.held.delete(request)
  const report = () => {
    emitResponse(state, request, held.response)
    for (const report of held.after) report()
  }
  if (held.place !== undefined) held.place.fill(report)
  else report()
}

/**
 * Reports, with the headers they have, the held responses whose wait `ends` says is over: their frame or session
 * has ended, so neither their `ExtraInfo` nor their request's end will come, and a document's would otherwise hold
 * every later fact.
 */
export const releaseHeld = (state: State, ends: (request: RequestEntry, frame: FrameEntry | undefined) => boolean) => {
  for (const request of state.held) {
    if (ends(request, request.held?.place?.frame)) release(state, request)
  }
}

/**
 * A navigation's response comes before its end and its document's commit, as the model expects: a response still
 * waiting for its headers takes its place here, and the facts after it, the commit's first, wait until it is
 * reported, by its `ExtraInfo`, its request's failure or its load finishing, or the end of its frame, its session or
 * its page (`releaseHeld`) (QUIRKS.md, Q158). A request that already finished goes now with the headers it has, as
 * its load finishing would have sent it, and so does one whose navigation became a download (`now`), which the
 * frame no longer loads. A document that commits in a session other than its request's, as a frame moving out of
 * process does, has its `ExtraInfo` and its end reported in that session, which doesn't hold the request: nothing
 * would report the response, so it goes now too.
 */
export const holdForDocument = (state: State, navigation: NavigationEntry | undefined, now = false) => {
  if (navigation?.documentHop === undefined) return
  const request = state.hops.get(navigation.documentHop)
  const held = request?.held
  if (request === undefined || held === undefined || held.place !== undefined) return
  if (now || Deferred.isDoneUnsafe(request.finished) || request.target !== navigation.frame.owner) {
    release(state, request)
  } else held.place = { frame: navigation.frame, fill: state.buffer.hold() }
}
