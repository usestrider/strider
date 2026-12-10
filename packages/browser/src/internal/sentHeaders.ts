/** A hop's request headers as sent, from what the browser reported and what a route changed. */
import * as Option from "effect/Option"
import type * as NetworkRequest from "../NetworkRequest.ts"
import * as HeaderFields from "./headerFields.ts"
import type * as Model from "./model.ts"

/**
 * A hop's request header fields as sent: the ones the network reported, or the request event's. Where a route set
 * the headers, they are the ones it set, with those the browser adds as it sends, such as `Cookie`, which the request
 * event didn't have: a backend that reports the headers sent from before the route's change would otherwise undo it.
 */
export const of = (
  hop: Model.HopEntry,
  state: Model.HopState
): ReadonlyArray<NetworkRequest.HeaderField> => {
  const reported = Option.getOrElse(state.sent, () => hop.request.headerFields)
  const given = Option.flatMap(state.continued, (continued) => continued.headers)
  if (Option.isNone(given)) return reported
  const paused = new Set(hop.request.headerFields.map(({ name }) => name.toLowerCase()))
  const set = new Set(Object.keys(given.value).map((name) => name.toLowerCase()))
  const added = reported.filter(({ name }) => !paused.has(name.toLowerCase()) && !set.has(name.toLowerCase()))
  return [...HeaderFields.fieldsOf(given.value), ...added]
}
