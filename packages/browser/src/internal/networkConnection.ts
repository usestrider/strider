/**
 * The WebSocket and event-source connections of a page or a context (`NetworkConnection`): which entries a filter
 * takes.
 */
import * as Effect from "effect/Effect"
import type * as NetworkConnection from "../NetworkConnection.ts"
import type * as Page from "../Page.ts"
import type * as Subscription from "../Subscription.ts"
import type * as UserContext from "../UserContext.ts"
import * as BaseUrl from "./baseUrl.ts"
import * as EventModule from "./eventModule.ts"
import * as Filters from "./filters.ts"
import * as Handles from "./handles.ts"
import type * as Model from "./model.ts"
import * as WebSocketObservations from "./webSocketObservations.ts"

export const { history, next, stream } = EventModule.make<
  Page.ObservedPage | UserContext.ObservedUserContext,
  NetworkConnection.Filter,
  Model.ConnectionEntry,
  NetworkConnection.NetworkConnection,
  never,
  Subscription.EventOverflow
>({
  name: "NetworkConnection",
  noun: "a connection",
  // A page script past its bound stops reporting, so a wait may have missed its connection
  sourceLost: (error) => error,
  describe: (filter, preset) =>
    Filters.described([
      Filters.describeUrl(filter?.url, preset),
      Filters.describeAmong("of kind", filter?.kind),
      Filters.describeAmong("observed by", filter?.observedBy)
    ]),
  prepare: (target, filter, operation) => {
    const found = Handles.target(target)
    const runtime = found.behind.runtime
    const wanted = filter?.kind
    const observedBy = filter?.observedBy
    // A page script watching the target's sockets reports them where the browser can't; a subscription to the
    // browser's own reports still needs the browser to make them
    const watched = wanted !== "eventSource" && observedBy !== "browser" &&
      WebSocketObservations.watched(found.behind.entry)
    return (watched ? Effect.void : Filters.requires(runtime, operation, "networkConnections")).pipe(
      Effect.andThen(
        wanted === "eventSource" ? Filters.requires(runtime, operation, "networkConnections.eventSource") : Effect.void
      ),
      Effect.andThen(Filters.url(operation, filter?.url, BaseUrl.of(found.behind.entry))),
      Effect.map((matches) => ({
        channel: found.behind.entry.events.connection,
        accepts: (entry) =>
          (WebSocketObservations.isLost(entry.value) || Filters.urlMatches(matches, entry.value.url)) &&
          (wanted === undefined || entry.value.kind === wanted) &&
          (observedBy === undefined || entry.value.observedBy === observedBy),
        deliver: (entry) => runtime.connection(entry)
      }))
    )
  }
})
