/** A hop's request headers as sent, from what the browser reported and what a route changed. */
import * as Option from "effect/Option"
import type * as Model from "./model.ts"

/**
 * A hop's request headers as sent: the ones the network reported, or the request event's. Where a route set the
 * headers, they are the ones it set, with those the browser adds as it sends, such as `Cookie`, which the request
 * event didn't have: a backend that reports the headers sent from before the route's change would otherwise undo it.
 */
export const of = (hop: Model.HopEntry, state: Model.HopState): Readonly<Record<string, string>> => {
  const reported = Option.getOrElse(state.sent, () => hop.request.headers) as Readonly<Record<string, string>>
  const given = Option.flatMap(state.continued, (continued) => continued.headers)
  if (Option.isNone(given)) return reported
  const named = (headers: Readonly<Record<string, unknown>>) =>
    new Set(Object.keys(headers).map((name) => name.toLowerCase()))
  const paused = named(hop.request.headers)
  const set = named(given.value)
  const added = Object.entries(reported).filter(([name]) =>
    !paused.has(name.toLowerCase()) && !set.has(name.toLowerCase())
  )
  return { ...given.value, ...Object.fromEntries(added) }
}
