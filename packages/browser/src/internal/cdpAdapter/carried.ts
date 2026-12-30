/**
 * The header changes a route made that each later hop of a request's redirects carries (`State.carried`), and when one
 * ends. The page's `Network.loadingFailed` isn't the end of a request it aborted: Chromium's browser process goes on
 * with a `keepalive` fetch whose document is replaced, removed, or aborts it, and pauses its redirects. A page that
 * navigates reports nothing at all. So no event says in every case that a request is over, and Chromium is asked
 * whether it still has one: as the page reports it aborted, and as later requests pause.
 */
import * as Effect from "effect/Effect"
import * as Fetch from "../../cdp/Fetch.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import type * as ProtocolClient from "../protocolClient.ts"
import { carryIntercepts } from "./declare.ts"
import * as Moving from "./moving.ts"
import { type CarriedChange, requestKey, type State, type TargetEntry } from "./state.ts"

/** A request's chain carries no header change once it ends, and its target pauses only what it declared again. */
export const drop = (state: State, networkId: string) => {
  const entry = state.carried.get(networkId)
  if (entry === undefined) return
  state.carried.delete(networkId)
  // A moving iframe's parent no longer waits for a request that is over
  Moving.failed(state, networkId)
  state.buffer.later(carryIntercepts(state, entry.target).pipe(Effect.ignore))
}

/** Whether Chromium still has the interception job of this id: it refuses an id it has none for. */
const registered = (session: ProtocolClient.Session, requestId: string) =>
  // Asks for a body the job can't have yet, which changes nothing. A job paused at its response would answer with the
  // body, so a request Strider holds a pause of is never asked about
  Fetch.getResponseBody({ requestId: requestId as Fetch.RequestId }).pipe(
    Protocol.on(session),
    Effect.as(true),
    Effect.catch((error) =>
      Effect.succeed(!(error.reason._tag === "Rejected" && error.reason.description === "Invalid InterceptionId."))
    )
  )

/**
 * Whether Chromium still has the request last paused as `requestId`. A redirect retires that id and registers the next
 * hop's, whose number is one higher, at once, but reports its pause only after reading its cookies. A hop waits for
 * Strider to continue it, so a request whose next pause isn't here yet is at that id and no further.
 */
const alive = (session: ProtocolClient.Session, requestId: string) => {
  const [, job, hop] = /^(.*\.)(\d+)$/.exec(requestId) ?? []
  return Effect.flatMap(registered(session, requestId), (current) =>
    current || job === undefined
      ? Effect.succeed(current)
      : registered(session, `${job}${Number(hop) + 1}`))
}

/** Drops a change once Chromium no longer has its request. */
const ask = (state: State, networkId: string, entry: CarriedChange) => {
  const pause = entry.pause
  if (entry.asking === true || pause === undefined) return
  // A request Strider holds a pause of is alive
  if (
    state.undecidedPauses.has(requestKey(entry.target, networkId)) ||
    [...state.obligations.values()].some((held) => held._tag === "PausedRequest" && held.networkId === networkId)
  ) return
  entry.asking = true
  state.buffer.later(
    alive(pause.session, pause.requestId).pipe(
      // After every event received before the answer, so a hop paused meanwhile is known
      Effect.flatMap((has) =>
        state.buffer.run(() => {
          entry.asking = false
          if (!has && state.carried.get(networkId) === entry && entry.pause === pause) drop(state, networkId)
        })
      )
    )
  )
}

/**
 * The page reports a request aborted, which Chromium can go on with: its change is kept while Chromium has it.
 * One never paused has no job to ask about, so it ends.
 */
export const aborted = (state: State, networkId: string) => {
  const entry = state.carried.get(networkId)
  if (entry === undefined) return
  if (entry.pause === undefined) return drop(state, networkId)
  entry.aborted = true
  ask(state, networkId, entry)
}

/**
 * A request paused: notes the hop a carried change is at, and asks about each other change this pause is still
 * intercepted for.
 */
export const paused = (
  state: State,
  target: TargetEntry,
  session: ProtocolClient.Session,
  params: Fetch.RequestPausedParams
) => {
  for (const [networkId, entry] of state.carried) {
    if (networkId === params.networkId) entry.pause = { session, requestId: params.requestId }
    else if (entry.target === target || entry.pause?.session === session) ask(state, networkId, entry)
  }
}
