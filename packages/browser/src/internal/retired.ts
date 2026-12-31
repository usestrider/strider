/**
 * Forgets an adapter's ended requests past a bound, oldest first (QUIRKS.md, Q177): those that finished, and those
 * whose page, frame, or worker let go of them, which a browser may report no end for. The request and hop tables
 * answer for a request after it ends, as a body read does, so they keep it while there is room, as the model keeps
 * hops (`maxHops`). A request left by a page the back/forward cache still holds counts as ended, so if the page is
 * restored after the request is forgotten, its end isn't reported.
 */

/** How many ended requests an adapter keeps answering for. */
export const finishedRequests = 1000

/** Retires an ended request by its table key; `forget` drops the oldest once more than `bound` are kept. */
export const make = <K>(forget: (key: K) => void, bound: number = finishedRequests) => {
  // A set keeps insertion order: its first value is the oldest
  const order = new Set<K>()
  return (key: K): void => {
    order.delete(key)
    order.add(key)
    if (order.size <= bound) return
    const oldest = order.values().next().value as K
    order.delete(oldest)
    forget(oldest)
  }
}
