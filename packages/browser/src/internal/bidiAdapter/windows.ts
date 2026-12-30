/**
 * Windows kept for reuse. A page Strider opened has a window of its own; when it closes, the window is kept with a
 * blank tab in the default user context, and the next page, in any user context, opens as a tab in front of it.
 * Building a window costs Firefox's main process far more than a tab, and BiDi's commands wait on that process. The
 * blank tabs are the adapter's own: they never reach the model, its events, or a rebuild from the tree. In the default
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

/** A context held back as a possible blank tab, with the frames found in it, which are folded with it. */
export interface Parked {
  readonly info: Held
  adopted: boolean
  /** Whether a tree has listed it, so it is a tab, not a preload a tree has yet to tell from one. */
  listed: boolean
  /** The receive sequence number of its announcement, so a later preload settle only trusts trees received after it. */
  readonly at: number
}

/** A held context and its frames, which grow as frames are created in it and shrink as they end. */
export interface Held extends BrowsingContext.Info {
  readonly children: Array<Held>
}

const own = (info: BrowsingContext.Info, parent: BrowsingContext.BrowsingContext | null = null): Held => ({
  ...info,
  parent: info.parent ?? parent ?? null,
  children: (info.children ?? []).map((child) => own(child, info.context))
})

/** The held context or frame of that id, if any. */
const find = (contexts: ReadonlyArray<Held>, context: string): Held | undefined => {
  for (const info of contexts) {
    if (info.context === context) return info
    const found = find(info.children, context)
    if (found !== undefined) return found
  }
  return undefined
}

/**
 * Refreshes a held context from a later view of it, as a rebuild from the tree: its fields are the view's, a frame the
 * view adds is held, and a frame held since that the view doesn't list stays, for its end event removes it.
 */
const refresh = (held: Held, info: BrowsingContext.Info) => {
  const { children, ...fields } = info
  Object.assign(held, { ...fields, parent: fields.parent ?? held.parent ?? null })
  for (const child of children ?? []) {
    const known = held.children.find((frame) => frame.context === child.context)
    if (known === undefined) held.children.push(own(child, held.context))
    else refresh(known, child)
  }
}

/** Removes the held context or frame of that id, with its frames. */
const remove = (contexts: Array<Held>, context: string): boolean => {
  const at = contexts.findIndex((info) => info.context === context)
  if (at !== -1) {
    contexts.splice(at, 1)
    return true
  }
  return contexts.some((info) => remove(info.children, context))
}

export interface Windows {
  /** Blank tab creations not yet answered: a default-context blank top-level context seen meanwhile is held back. */
  pending: number
  /**
   * Contexts held back while a blank tab's creation was unanswered, folded once it answers if they aren't it, with
   * whether a rebuild from the tree found them, and whether a tree listed them.
   */
  readonly parked: Array<Parked>
  /** The blank tabs, by BiDi context. */
  readonly blanks: Set<string>
  /** Idle windows, by their blank tab, oldest first. */
  readonly idle: Array<string>
  /**
   * Each page alone in a window Strider opened, by BiDi context, with the window's blank tab once it has one; and each
   * other page given a blank tab as the browser's last tab, as a launched browser's first tab, with that tab.
   */
  readonly pages: Map<string, string | undefined>
  /** The pages whose close is adding their window's blank tab, which a refused close takes away again. */
  readonly added: Set<string>
  /**
   * Of those, the pages in a window Strider didn't open, given a blank tab as the browser's last tab: a refused close
   * forgets them, since their window isn't Strider's.
   */
  readonly last: Set<string>
  /** Each blank tab creation not yet answered, done once it is. */
  readonly creating: Set<Deferred.Deferred<void>>
  /**
   * The pages whose close is adding a blank tab, each done once the tab is in `pages` or its creation failed. A close
   * decides that its page needs one and enters it here in one synchronous step, so no close waits for another page's,
   * and two closes of one page add one tab between them.
   */
  readonly adding: Map<string, Deferred.Deferred<void>>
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
      last: new Set(),
      creating: new Set(),
      adding: new Map(),
      ending: false
    }
    all.set(state, windows)
  }
  return windows
}

/** Whether a context is one of the adapter's blank tabs, which the model never holds. */
export const hidden = (state: State, context: string): boolean => all.get(state)?.blanks.has(context) ?? false

/**
 * Whether a context is a blank tab, or a context or frame held back as a possible one, whose events are the adapter's
 * to follow and the model doesn't hold.
 */
export const tracks = (state: State, context: string): boolean =>
  hidden(state, context) ||
  find(of(state).parked.map((parked) => parked.info), context) !== undefined

/**
 * Whether a page's window keeps a tab when the page closes: the page has a blank tab, or its close is adding one, or,
 * alone in a window Strider opened, its close will.
 */
export const leavesTab = (state: State, page: string): boolean => {
  const { adding, blanks, pages } = of(state)
  const blank = pages.get(page)
  return adding.has(page) || owes(state, page) || (blank !== undefined && blanks.has(blank))
}

/** Whether a page is alone in a window Strider opened that has no blank tab yet, which the page's close adds. */
export const owes = (state: State, page: string): boolean => {
  const { pages } = of(state)
  return pages.has(page) && pages.get(page) === undefined
}

/** Whether a new context could be a blank tab still being created: top-level, blank, unopened, in the default context. */
const mayBeBlank = (state: State, info: BrowsingContext.Info): boolean =>
  of(state).pending > 0 && (info.parent === null || info.parent === undefined) && info.originalOpener === null &&
  info.userContext === blankUserContext && info.url === "about:blank"

/** Whether `hold` would hold back a context: one held already, a frame of one, or one that may be a blank tab. */
export const holds = (state: State, info: BrowsingContext.Info): boolean => {
  if (state.navigables.has(info.context)) return false
  const held = of(state).parked.map((parked) => parked.info)
  return find(held, info.context) !== undefined ||
    (info.parent !== null && info.parent !== undefined && find(held, info.parent) !== undefined) ||
    mayBeBlank(state, info)
}

/**
 * Holds back a context the adapter learns of, by its creation event or a rebuild from the tree, when it could be a
 * blank tab whose creation hasn't answered, and says whether it did. It is held with the frames it was found with,
 * and a frame created in a held context is held in it. A context seen again while held, as by a rebuild after its
 * creation event, is refreshed from the newer view, keeping the frames held since. Each blank tab is dropped as its
 * own creation answers. The others are folded once no creation is unanswered: tree-listed or non-candidate contexts
 * with their frames, and unlisted top-level blank candidates handed to preload settling.
 */
export const hold = (
  state: State,
  info: BrowsingContext.Info,
  adopted: boolean,
  listed = false,
  at = 0
): boolean => {
  if (!holds(state, info)) return false
  const windows = of(state)
  const held = windows.parked.map((parked) => parked.info)
  const known = find(held, info.context)
  if (known !== undefined) {
    refresh(known, info)
    const parked = windows.parked.find((each) => each.info === known)
    if (parked !== undefined) {
      if (adopted) parked.adopted = true
      if (listed) parked.listed = true
    }
    return true
  }
  const parent = info.parent === null || info.parent === undefined ? undefined : find(held, info.parent)
  if (parent !== undefined) {
    parent.children.push(own(info, parent.context))
    return true
  }
  if (!mayBeBlank(state, info)) return false
  windows.parked.push({ info: own(info), adopted, listed, at })
  return true
}

/** Drops a held-back context or frame that ended before a blank tab's creation answered, with its frames. */
export const unpark = (state: State, context: string) => {
  const windows = of(state)
  const at = windows.parked.findIndex((parked) => parked.info.context === context)
  if (at !== -1) windows.parked.splice(at, 1)
  else windows.parked.some((parked) => remove(parked.info.children, context))
}

/**
 * Forgets a page that ended, by whichever path ended it first: its own end event, or the removal of its user context,
 * which Firefox answers before the end event of a page that takes its window with it. A window kept by its blank tab
 * is idle; the browser keeps at most `maxIdle`, and the blank tabs of the windows beyond them are returned to close.
 */
export const pageEnded = (state: State, page: string): ReadonlyArray<string> => {
  const windows = of(state)
  if (!windows.pages.has(page)) return []
  const blank = windows.pages.get(page)
  windows.pages.delete(page)
  windows.added.delete(page)
  windows.last.delete(page)
  return blank !== undefined && windows.blanks.has(blank) ? idle(state, blank) : []
}

/** Closes a blank tab, and with it its window, when nothing else is in it. A failure leaves it for the browser's end. */
export const close = (state: State, blank: string) =>
  Effect.ignore(state.send(BrowsingContext.close({ context: blank as BrowsingContext.BrowsingContext })))

/**
 * Closes every blank tab the adapter made, as Strider disconnects from a browser it didn't launch: idle windows close,
 * and a window whose page is open or closing keeps only that page. Blank tab creations in flight are waited for first,
 * so the tabs they make close too, and none is created or reused after. A blank tab that is the browser's last, as
 * one added when its last page closed, stays: Firefox keeps its last tab, answering the close with success.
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
 * The blank tab a page's close added, when a beforeunload prompt or a refused/interrupted close keeps the page open:
 * the page stays, alone in its window again once the tab closes. A reused window's blank tab, there before the close,
 * stays. A page given the tab as the browser's last is forgotten, its window not being Strider's.
 */
export const refused = (state: State, page: string): string | undefined => {
  const windows = of(state)
  if (!windows.added.delete(page)) return undefined
  const blank = windows.pages.get(page)
  if (windows.last.delete(page)) windows.pages.delete(page)
  else windows.pages.set(page, undefined)
  return blank !== undefined && windows.blanks.has(blank) ? blank : undefined
}
