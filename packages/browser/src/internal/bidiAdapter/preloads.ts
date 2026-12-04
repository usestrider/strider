/**
 * Firefox's hidden new-tab browsers. With new-tab preloading on, as in Firefox's stock profile, each visible window
 * loads `about:newtab` into a browser that no tab holds, for the next tab the user opens. BiDi announces it with
 * `browsingContext.contextCreated` as a top-level context like any tab's: in the default user context, with no opener,
 * at `about:newtab`, in its window. Nothing in the event tells it from a tab; only `browsingContext.getTree`, which
 * lists the tabs alone, does. So a top-level, unopened context announced at `about:newtab` is held back, with the
 * frames found in it, until a tree taken after its announcement settles it: listed, it is a tab and is folded; not
 * listed, it is a hidden preload, which never reaches the model, and whose events and end are ignored.
 *
 * When Firefox opens a tab with its own new-tab command, the tab takes the preload as it is: the same context, with no
 * event at all. So a hidden preload is folded once a later tree lists it, as the one that settles the window's next
 * preload, which Firefox makes at once, or a rebuild's; or once it navigates away from `about:newtab`, which a preload
 * never does.
 *
 * The events don't always come in that order. A preload's `navigationStarted` and `navigationCommitted` can come
 * before its `contextCreated`, with a null user context; a preload made before the session subscribed, as the first
 * window's, is never announced, though its later events are; and closing a window's last tab ends its preload just
 * before the tab. Each is the event of a context the model doesn't hold, which the fold ignores.
 */
import type * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import type { State } from "./state.ts"
import * as Windows from "./windows.ts"

/** The URL a preload is announced at. */
export const newTab = "about:newtab"

interface Candidate {
  readonly info: Windows.Held
  /** The receive sequence number of its announcement: a tree is the context's to settle once received after it. */
  readonly at: number
}

interface Preloads {
  /** Contexts announced as possible preloads, by context, until a tree settles them. */
  readonly candidates: Map<string, Candidate>
  /** The hidden preloads, by context, kept until they end or a tree lists them. */
  readonly hidden: Map<string, Windows.Held>
}

const all = new WeakMap<State, Preloads>()

const of = (state: State): Preloads => {
  let preloads = all.get(state)
  if (preloads === undefined) {
    preloads = { candidates: new Map(), hidden: new Map() }
    all.set(state, preloads)
  }
  return preloads
}

const held = (preloads: Preloads): ReadonlyArray<Windows.Held> => [
  ...Array.from(preloads.candidates.values(), (candidate) => candidate.info),
  ...preloads.hidden.values()
]

/**
 * Holds back a context the adapter learns of by its creation event when it could be a preload, or is a frame of a
 * held one, and says how: `"candidate"` for a new possible preload, which a tree must settle, `"held"` for a context
 * already held, or a frame in one. A context seen again is refreshed from the newer view.
 */
export const hold = (
  state: State,
  info: BrowsingContext.Info,
  received: number | undefined
): "candidate" | "held" | undefined => {
  if (state.navigables.has(info.context)) return undefined
  const preloads = of(state)
  const contexts = held(preloads)
  const known = Windows.find(contexts, info.context)
  if (known !== undefined) {
    Windows.refresh(known, info)
    return "held"
  }
  const parent = info.parent === null || info.parent === undefined ? undefined : Windows.find(contexts, info.parent)
  if (parent !== undefined) {
    parent.children.push(Windows.own(info))
    return "held"
  }
  if ((info.parent !== null && info.parent !== undefined) || info.originalOpener !== null || info.url !== newTab) {
    return undefined
  }
  preloads.candidates.set(info.context, { info: Windows.own(info), at: received ?? 0 })
  return "candidate"
}

/** Drops a held context or frame that ended, with its frames, and says whether it was held. */
export const ended = (state: State, context: string): boolean => {
  const preloads = all.get(state)
  if (preloads === undefined) return false
  if (preloads.candidates.delete(context) || preloads.hidden.delete(context)) return true
  return held(preloads).some((info) => Windows.remove(info.children, context))
}

/** Forgets a held context a rebuild from the tree lists, which is a tab: the rebuild folds it from its own view. */
export const listed = (state: State, context: string) => {
  const preloads = all.get(state)
  if (preloads === undefined) return
  preloads.candidates.delete(context)
  preloads.hidden.delete(context)
}

/**
 * Settles the held contexts by a tree received at `received`, returning those it lists, refreshed from it, for the
 * fold to add: a candidate announced before the tree that it doesn't list becomes a hidden preload, and one announced
 * after it waits for its own tree.
 */
export const settle = (
  state: State,
  tree: BrowsingContext.GetTreeResult,
  received: number
): ReadonlyArray<Windows.Held> => {
  const preloads = all.get(state)
  if (preloads === undefined) return []
  const tabs = new Map<string, BrowsingContext.Info>(tree.contexts.map((info) => [info.context, info]))
  const folded: Array<Windows.Held> = []
  const fold = (info: Windows.Held) => {
    Windows.refresh(info, tabs.get(info.context)!)
    folded.push(info)
  }
  for (const [context, candidate] of preloads.candidates) {
    if (tabs.has(context)) {
      preloads.candidates.delete(context)
      fold(candidate.info)
    } else if (candidate.at < received) {
      preloads.candidates.delete(context)
      preloads.hidden.set(context, candidate.info)
    }
  }
  for (const [context, info] of preloads.hidden) {
    if (!tabs.has(context)) continue
    preloads.hidden.delete(context)
    fold(info)
  }
  return folded
}

/**
 * A hidden preload a navigation starts in, to a URL other than its own: a tab holds it now, so it is returned for the
 * fold to add before the navigation.
 */
export const navigated = (state: State, context: string, url: string | undefined): Windows.Held | undefined => {
  const preloads = all.get(state)
  const info = preloads?.hidden.get(context)
  if (preloads === undefined || info === undefined || url === undefined || url === newTab || url === "about:blank") {
    return undefined
  }
  preloads.hidden.delete(context)
  return info
}
