/**
 * Responses, reported with the headers the network received: a response that says `ExtraInfo` will follow is held
 * until it does, with the facts after it (QUIRKS.md, Q158), and goes with the headers it has when its request or
 * its navigation ends first.
 */
import * as Option from "effect/Option"
import type * as Network from "../../cdp/Network.ts"
import * as NetworkResponse from "../../NetworkResponse.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as Urls from "../urls.ts"
import type { NavigationEntry, RequestEntry, State } from "./state.ts"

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
  if (request.navigation !== undefined && request.requestId === request.navigation.loaderId) {
    request.navigation.status = response.status
  }
  state.buffer.emit({
    _tag: "ResponseReceived",
    response: new NetworkResponse.NetworkResponse({
      hop: request.hop,
      url: Urls.reported(response.url),
      status: Math.min(599, Math.max(100, response.status || 200)) as NetworkResponse.StatusCode,
      statusText: response.statusText,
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
      headers: Kit.headersOf(request.attribution.answered ?? request.received ?? response.headers),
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
  emitResponse(state, request, held.response)
  for (const report of held.after) report()
}

/**
 * A navigation's response comes before its end and its document's commit, as the model expects: a response
 * still waiting for its headers then goes with the ones it has (QUIRKS.md, Q158).
 */
export const releaseDocument = (state: State, navigation: NavigationEntry | undefined) => {
  const hop = navigation?.documentHop
  const request = hop === undefined ? undefined : state.hops.get(hop)
  if (request !== undefined) release(state, request)
}
