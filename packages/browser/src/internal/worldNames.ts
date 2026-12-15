/**
 * The names a connection gives Strider's isolated worlds on the wire. Chromium's isolated worlds and Firefox's
 * sandboxes are keyed by name in each frame, not by the client that asked for them, so two connections to one
 * browser that used the same name would share one world, and each would see the other's globals and adopt its
 * realms. Each connection draws a suffix as it connects and adds it to every world name it sends, and takes back
 * only the worlds that carry it: another connection's Strider world is not this one's, and a world Strider didn't
 * create, such as an extension's, keeps its name.
 *
 * The rest of Strider names worlds logically (`__strider_isolated__`, `__strider_utility__`); only the adapters,
 * where names cross the wire, read this module.
 */

/** The prefix every world Strider creates carries, whichever connection created it. */
const prefix = "__strider_"

/** A connection's world names. */
export interface WorldNames {
  readonly suffix: string
}

/** A connection's world names, with a suffix of its own. */
export const make = (): WorldNames => ({ suffix: `_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}` })

/** The name this connection sends for a logical world. */
export const wire = (names: WorldNames, name: string): string =>
  name.startsWith(prefix) ? `${name}${names.suffix}` : name

/**
 * The logical name of a world the browser reports, or `undefined` for a Strider world of another connection's,
 * which this connection ignores.
 */
export const logical = (names: WorldNames, name: string): string | undefined =>
  !name.startsWith(prefix)
    ? name
    : name.endsWith(names.suffix)
    ? name.slice(0, -names.suffix.length)
    : undefined
