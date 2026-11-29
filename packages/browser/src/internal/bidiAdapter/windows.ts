/**
 * Windows kept for reuse. A page Strider opened has a window of its own; when it closes, the window is kept with a
 * blank tab in the default user context, and the next page, in any user context, opens as a tab in front of it.
 * Building a window costs Firefox's main process far more than a tab, and BiDi's commands wait on that process. The
 * blank tabs are the adapter's own: they never reach the model, its events or a rebuild from the tree. In the default
 * user context, they outlive the context whose page closed, so its idle window serves the next context's pages.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import type { State } from "./state.ts"

/** The idle windows the browser keeps at most; a window beyond them is closed. */
export const maxIdle = 2

/** The user context the blank tabs open in, which no page's removal closes. */
export const blankUserContext = "default"

export interface Windows {
  /** Blank tab creations not yet answered: a default-context blank top-level context seen meanwhile is held back. */
  pending: number
  /** Contexts held back while a blank tab's creation was unanswered, folded once it answers if they aren't it. */
  readonly parked: Array<BrowsingContext.Info>
  /** The blank tabs, by BiDi context. */
  readonly blanks: Set<string>
  /** Idle windows, by their blank tab, oldest first. */
  readonly idle: Array<string>
  /** Each page alone in a window Strider opened, by BiDi context, with the window's blank tab once it has one. */
  readonly pages: Map<string, string | undefined>
  /** The pages whose close is adding their window's blank tab, which a refused close takes away again. */
  readonly added: Set<string>
  /** Each blank tab creation not yet answered, done once it is. */
  readonly creating: Set<Deferred.Deferred<void>>
  /** Set as Strider disconnects from a browser it didn't launch: no blank tab is created or reused after. */
  ending: boolean
}

const all = new WeakMap<State, Windows>()

export const of = (state: State): Windows => {
  let windows = all.get(state)
  if (windows === undefined) {
    windows = {
      pending: 0,
      parked: [],
      blanks: new Set(),
      idle: [],
      pages: new Map(),
      added: new Set(),
      creating: new Set(),
      ending: false
    }
    all.set(state, windows)
  }
  return windows
}

/** Whether a context is one of the adapter's blank tabs, which the model never holds. */
export const hidden = (state: State, context: string): boolean => all.get(state)?.blanks.has(context) ?? false

/** Whether a new context could be a blank tab still being created: top-level, blank, unopened, in the default context. */
export const mayBeBlank = (state: State, info: BrowsingContext.Info): boolean =>
  of(state).pending > 0 && (info.parent === null || info.parent === undefined) && info.originalOpener === null &&
  info.userContext === blankUserContext && info.url === "about:blank"

/** Closes a blank tab, and with it its window, when nothing else is in it. A failure leaves it for the browser's end. */
export const close = (state: State, blank: string) =>
  Effect.ignore(state.send(BrowsingContext.close({ context: blank as BrowsingContext.BrowsingContext })))

/**
 * Closes every blank tab the adapter made, as Strider disconnects from a browser it didn't launch: idle windows close,
 * and a window whose page is open or closing keeps only that page. Blank tab creations in flight are waited for first,
 * so the tabs they make close too, and none is created or reused after.
 */
export const closeAll = (state: State) =>
  Effect.suspend(() => {
    const windows = of(state)
    windows.ending = true
    windows.idle.splice(0)
    return Effect.forEach([...windows.creating], Deferred.await, { discard: true }).pipe(
      Effect.andThen(Effect.suspend(() =>
        Effect.forEach([...windows.blanks], (blank) => close(state, blank), {
          concurrency: "unbounded",
          discard: true
        })
      ))
    )
  })

/** Forgets a blank tab that ended, idle or not. */
export const ended = (state: State, blank: string) => {
  const windows = of(state)
  windows.blanks.delete(blank)
  const at = windows.idle.indexOf(blank)
  if (at !== -1) windows.idle.splice(at, 1)
}

/** Puts a window on the idle list, by its blank tab: the windows beyond `maxIdle`, oldest first, to close. */
export const idle = (state: State, blank: string): ReadonlyArray<string> => {
  const windows = of(state)
  if (!windows.blanks.has(blank)) return []
  windows.idle.push(blank)
  return windows.idle.splice(0, Math.max(0, windows.idle.length - maxIdle))
}

/** Takes the newest idle window, by its blank tab. */
export const take = (state: State): string | undefined => {
  const windows = of(state)
  return windows.ending ? undefined : windows.idle.pop()
}

/**
 * The blank tab a page's close added, when a beforeunload prompt refused the close: the page stays, alone in its
 * window again once the tab closes. A reused window's blank tab, there before the close, stays.
 */
export const refused = (state: State, page: string): string | undefined => {
  const windows = of(state)
  if (!windows.added.delete(page)) return undefined
  const blank = windows.pages.get(page)
  windows.pages.set(page, undefined)
  return blank !== undefined && windows.blanks.has(blank) ? blank : undefined
}
