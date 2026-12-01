/**
 * Header changes a route's continue made, carried to each later hop of the request's redirect chain. While a page
 * has a request carrying one, one intercept pauses every request of the page, since a redirect can go anywhere; it
 * goes once none does. A record ends at the first of its request's terminal evidence, its page's removal, or the
 * request history retiring the request: a redirect a fetch doesn't follow completes like one it follows, so for that
 * one the page pays a pause per request until the history lets it go. The browser's intercept, for requests of no
 * page, also pauses while a context has a permission set for every origin (`everyOrigin.ts`), which shares it.
 */
import * as Effect from "effect/Effect"
import type * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Network from "../../bidi-protocol/Network.ts"
import type * as Protocol from "../../protocol/Protocol.ts"
import type * as Kit from "../adapterKit.ts"
import type { State } from "./state.ts"

/** A request's carried change, with the top-level context whose intercept pauses its hops (none: the browser's). */
export interface Entry {
  change: Kit.HeaderChange
  readonly page: BrowsingContext.BrowsingContext | undefined
}

/**
 * Installs the page's intercept while a record needs it, or for the browser's, a permission for every origin, and
 * removes it once nothing does.
 */
export const reconcile = (
  state: State,
  page: BrowsingContext.BrowsingContext | undefined
): Effect.Effect<void, Protocol.ProtocolError> =>
  state.carryLock.withPermits(1)(Effect.gen(function*() {
    const key = page ?? ""
    const wanted = [...state.carried.values()].some((entry) => entry.page === page) ||
      (page === undefined && [...state.everyOrigin.values()].some((entry) => entry.settings.size > 0))
    const installed = state.carryIntercepts.get(key)
    if (wanted && installed === undefined) {
      const { intercept } = yield* state.send(Network.addIntercept({
        phases: ["beforeRequestSent"],
        ...(page === undefined ? {} : { contexts: [page] })
      }))
      state.carryIntercepts.set(key, intercept)
    } else if (!wanted && installed !== undefined) {
      state.carryIntercepts.delete(key)
      yield* state.send(Network.removeIntercept({ intercept: installed })).pipe(Effect.ignore)
    }
  }))

/**
 * Records `change` on `request`'s chain, and has its page pause every request before the hop goes on; the record is
 * rolled back if the intercept can't be added.
 */
export const carry = (
  state: State,
  request: Network.Request,
  change: Kit.HeaderChange,
  page: BrowsingContext.BrowsingContext | undefined
): Effect.Effect<void, Protocol.ProtocolError> => {
  const existing = state.carried.get(request)
  if (existing !== undefined) {
    existing.change = change
    return Effect.void
  }
  const entry: Entry = { change, page }
  state.carried.set(request, entry)
  return reconcile(state, page).pipe(Effect.onError(() =>
    Effect.sync(() => {
      if (state.carried.get(request) === entry) state.carried.delete(request)
    })
  ))
}

/** Ends `request`'s record, and its page's intercept with the page's last one. */
export const drop = (state: State, request: string) => {
  const entry = state.carried.get(request as Network.Request)
  if (entry === undefined) return
  state.carried.delete(request as Network.Request)
  state.buffer.later(reconcile(state, entry.page).pipe(Effect.ignore))
}

/** Ends the records of a page that is gone, and its intercept. */
export const dropPage = (state: State, page: BrowsingContext.BrowsingContext) => {
  let dropped = false
  for (const [request, entry] of state.carried) {
    if (entry.page !== page) continue
    state.carried.delete(request)
    dropped = true
  }
  if (dropped || state.carryIntercepts.has(page)) state.buffer.later(reconcile(state, page).pipe(Effect.ignore))
}
