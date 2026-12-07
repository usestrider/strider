/**
 * Firefox's hidden new-tab browsers. With new-tab preloading on, as in Firefox's stock profile, each visible window
 * loads `about:newtab` into a browser that no tab holds, for the next tab the user opens. BiDi announces it with
 * `browsingContext.contextCreated` as a top-level context like any tab's: in the default user context, with no opener,
 * in its window, at `about:newtab`, or at `about:blank` when its navigation to `about:newtab` started first. Nothing in
 * the event tells it from a tab; only `browsingContext.getTree`, which lists the tabs alone, does.
 *
 * So a top-level, unopened, default-context context announced at `about:blank` or `about:newtab` is held back, and
 * every event of it, its frames and its realms is recorded, in order, instead of folded. A tree received after its
 * announcement settles it: listed, it is a tab, and its recorded events are folded then, so it reaches the model as
 * it would have with them folded live, its navigations, frames and realms included; not listed, it is a hidden
 * preload, which never reaches the model and keeps recording. One that ends while held or hidden is dropped with what
 * it recorded. A real blank tab is a page one round trip later; one Strider creates is the reply's, at once.
 *
 * When Firefox opens a tab with its own new-tab command, the tab takes the preload as it is: the same context, with no
 * event at all. So a hidden preload is folded once a later tree lists it: the one that settles the window's next
 * preload, which Firefox makes at once, one a navigation of it away from `about:newtab` asks for, as a preload never
 * makes one, or a rebuild's. A tab that took a preload when Firefox made no next one, and that hasn't navigated, is a
 * page only at the next rebuild.
 *
 * The events don't always come in order. A preload's `navigationStarted` and `navigationCommitted` can come before
 * its `contextCreated`, with a null user context; a preload made before the session subscribed, as the first
 * window's, is never announced, though its later events are; and closing a window's last tab ends its preload just
 * before the tab. Each is an event of a context the model doesn't hold, which the fold ignores.
 */
import type * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import type { State } from "./state.ts"

/** An event recorded for a held context, folded as it was received if a tab holds the context. */
interface Recorded {
  readonly method: string
  readonly params: unknown
  readonly received: number | undefined
}

interface Held {
  /** The receive sequence number of its announcement: a tree is the context's to settle once received after it. */
  readonly at: number
  /** Whether a tree has found no tab holding it. */
  hidden: boolean
  /** The context, its frames, and their realms, by BiDi id. */
  readonly contexts: Set<string>
  readonly realms: Set<string>
  readonly events: Array<Recorded>
}

interface Preloads {
  /** The held contexts, by top-level context. */
  readonly held: Map<string, Held>
  /** Folds an event through the fold's handlers, as the guard was last given. */
  fold: (event: Recorded) => void
  /** Set while recorded events are folded, which the guard passes to the handlers. */
  folding: boolean
}

const all = new WeakMap<State, Preloads>()

const of = (state: State): Preloads => {
  let preloads = all.get(state)
  if (preloads === undefined) {
    preloads = { held: new Map(), fold: () => {}, folding: false }
    all.set(state, preloads)
  }
  return preloads
}

/** The URLs a preload is announced at. */
const announced = new Set(["about:blank", "about:newtab"])

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined

/** The held context an event is of, by its context, its source's, or its realm. */
const owner = (preloads: Preloads, params: unknown): Held | undefined => {
  const context = field(params, "context") ?? field(field(params, "source"), "context")
  const realm = field(params, "realm") ?? field(field(params, "source"), "realm")
  for (const held of preloads.held.values()) {
    if (typeof context === "string" && held.contexts.has(context)) return held
    if (typeof context !== "string" && typeof realm === "string" && held.realms.has(realm)) return held
  }
  return undefined
}

/**
 * Takes an event before the fold's handlers, and says whether it did: a held context's is recorded, and a context
 * that may be a preload, announced by it, is held, with `settle` asked for a tree. `fold` folds a recorded event
 * through the handlers.
 */
export const claim = (
  state: State,
  method: string,
  params: unknown,
  received: number | undefined,
  fold: (event: Recorded) => void,
  settle: () => void
): boolean => {
  const preloads = of(state)
  if (preloads.folding) return false
  preloads.fold = fold
  const event: Recorded = { method, params, received }
  if (method === "browsingContext.contextCreated") {
    const info = params as BrowsingContext.Info
    const parent = info.parent === null || info.parent === undefined ? undefined : info.parent
    if (parent !== undefined) {
      const held = owner(preloads, { context: parent })
      if (held === undefined) return false
      held.contexts.add(info.context)
      held.events.push(event)
      return true
    }
    if (
      state.navigables.has(info.context) || preloads.held.has(info.context) || info.originalOpener !== null ||
      info.userContext !== "default" || !announced.has(info.url)
    ) return false
    preloads.held.set(info.context, {
      at: received ?? 0,
      hidden: false,
      contexts: new Set([info.context]),
      realms: new Set(),
      events: [event]
    })
    settle()
    return true
  }
  const held = owner(preloads, params)
  if (held === undefined) return false
  if (method === "browsingContext.contextDestroyed" && preloads.held.get(field(params, "context") as string) === held) {
    preloads.held.delete(field(params, "context") as string)
    return true
  }
  if (method === "script.realmCreated") held.realms.add(field(params, "realm") as string)
  held.events.push(event)
  // A navigation away from its own page, which a preload never makes: a tab may hold it now
  const url = field(params, "url")
  if (
    held.hidden && method === "browsingContext.navigationStarted" && typeof url === "string" && !announced.has(url)
  ) settle()
  return true
}

/** Folds a held context's recorded events, in order, as a tab holds it. */
const adopt = (preloads: Preloads, context: string) => {
  const held = preloads.held.get(context)
  if (held === undefined) return
  preloads.held.delete(context)
  preloads.folding = true
  try {
    for (const event of held.events) preloads.fold(event)
  } finally {
    preloads.folding = false
  }
}

/**
 * Settles the held contexts by a tree received at `received`, after every event received before it was folded or
 * recorded: one it lists is a tab, and is folded; one announced before it that it doesn't list is a hidden preload;
 * one announced after it waits for its own tree.
 */
export const settle = (state: State, tree: BrowsingContext.GetTreeResult, received: number) => {
  const preloads = all.get(state)
  if (preloads === undefined) return
  const tabs = new Set(tree.contexts.map((info) => info.context as string))
  for (const [context, held] of Array.from(preloads.held)) {
    if (tabs.has(context)) adopt(preloads, context)
    else if (held.at < received) held.hidden = true
  }
}

/** Whether any context is held, so a tree is worth asking for. */
export const holding = (state: State): boolean => (all.get(state)?.held.size ?? 0) > 0

/** Folds a held context a rebuild from the tree lists, or one Strider's own creation reply names, which are tabs. */
export const listed = (state: State, context: string) => {
  const preloads = all.get(state)
  if (preloads !== undefined) adopt(preloads, context)
}
