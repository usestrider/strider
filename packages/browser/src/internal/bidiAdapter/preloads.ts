/**
 * Firefox's hidden new-tab browsers. With new-tab preloading on, as in Firefox's stock profile, each visible window
 * loads `about:newtab` into a browser that no tab holds, for the next tab the user opens. BiDi announces it with
 * `browsingContext.contextCreated` as a top-level context like any tab's: in the default user context, with no opener,
 * in its window, at `about:newtab`, or at `about:blank` when its navigation to `about:newtab` started first. Nothing in
 * the event tells it from a tab; only `browsingContext.getTree`, which lists the tabs alone, does.
 *
 * So a top-level, unopened, default-context context announced at `about:blank` or `about:newtab` is held back, and
 * until its first tree, one round trip, every event of it, its frames and its realms is recorded, in order, instead of
 * folded, with a host bridge's messages from its realms and the dedicated workers they own. A tree received after its
 * announcement settles it: listed, it is a tab, and its recording, complete from its announcement, is folded then, so
 * it reaches the model as it would have with its events folded live; not listed, it is a hidden preload, which never
 * reaches the model: its recording is dropped, and only its ids, and its frames' and realms', are kept, so their later
 * events are dropped too, with the announcements of its window realms while they live. One that ends while held or hidden is forgotten. A real blank tab is a page one round trip
 * later; one Strider creates is the reply's, at once.
 *
 * When Firefox opens a tab with its own new-tab command, the tab takes the preload as it is: the same context, with no
 * event at all. So a hidden preload is adopted once a later tree lists it: the one that settles the window's next
 * preload, which Firefox makes at once, or one a navigation of it away from `about:newtab` asks for, as a preload never
 * makes one. It is built from a snapshot of its own: a sequenced tree rooted at it, and a sequenced `script.getRealms`
 * for each of its frames, or, for a frame whose realms Firefox won't report, as `about:newtab`'s in privileged scope,
 * the window realms kept alive. What it receives while that is in flight is recorded, and what came after the tree is folded
 * after it, but a realm the snapshot reported. A snapshot has its current state only: a dedicated worker started while
 * it was hidden is missing, as `getRealms` by context reports window realms. A rebuild from the tree adds a held
 * context from that tree, as any other, with the realms `getRealms` reports for each context it adds (`realmsOf`). A
 * tab that took a preload when Firefox made no next one, and that hasn't navigated, is a page only at the next rebuild.
 *
 * The events don't always come in order. A preload's `navigationStarted` and `navigationCommitted` can come before
 * its `contextCreated`, with a null user context; a preload made before the session subscribed, as the first
 * window's, is never announced, though its later events are; and closing a window's last tab ends its preload just
 * before the tab. Each is an event of a context the model doesn't hold, which the fold ignores.
 */
import * as Effect from "effect/Effect"
import * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Script from "../../bidi-protocol/Script.ts"
import type { State } from "./state.ts"

/** An event recorded for a held context, folded as it was received if a tab holds the context. */
interface Recorded {
  readonly method: string
  readonly params: unknown
  readonly received: number | undefined
}

/** Work another subscriber than the fold left for a held context, as a host bridge's message, run where it was left. */
interface Deferred {
  readonly run: () => void
}

interface Held {
  /** The receive sequence number of its announcement: a tree is the context's to settle once received after it. */
  readonly at: number
  /**
   * `settling` until a tree settles it, recording from its announcement; `hidden` once a tree found no tab holding it,
   * recording nothing; `adopting` while a snapshot of it is in flight, recording what comes meanwhile.
   */
  phase: "settling" | "hidden" | "adopting"
  /** The context, its frames, and their realms, by BiDi id, so their events are known as its own. */
  readonly contexts: Set<string>
  readonly realms: Set<string>
  /**
   * The window realms alive while it is hidden, as announced, by realm: what its snapshot takes for a frame whose
   * realms Firefox won't report, as a privileged `about:newtab`'s.
   */
  readonly live: Map<string, unknown>
  events: Array<Recorded | Deferred>
}

interface Preloads {
  /** The held contexts, by top-level context. */
  readonly held: Map<string, Held>
  /** Set while recorded or snapshot events are folded, which the guard passes to the handlers. */
  folding: boolean
}

/** Folds an event through the fold's handlers, as `register` was last given them. */
let apply: (state: State, method: string, params: unknown, received: number | undefined) => void = () => {}

/** Gives the fold's handlers, through which held contexts' events and snapshots are folded. */
export const register = (fold: typeof apply) => {
  apply = fold
}

const all = new WeakMap<State, Preloads>()

const of = (state: State): Preloads => {
  let preloads = all.get(state)
  if (preloads === undefined) {
    preloads = { held: new Map(), folding: false }
    all.set(state, preloads)
  }
  return preloads
}

/** The URLs a preload is announced at. */
const announced = new Set(["about:blank", "about:newtab"])

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined

/**
 * The held context an event is of, by its context, its source's, or its realm; a worker's realm, announced with no
 * context, by the realms that own it.
 */
const owner = (preloads: Preloads, params: unknown): Held | undefined => {
  const context = field(params, "context") ?? field(field(params, "source"), "context")
  const realm = field(params, "realm") ?? field(field(params, "source"), "realm")
  const owners = field(params, "owners")
  for (const held of preloads.held.values()) {
    if (typeof context === "string") {
      if (held.contexts.has(context)) return held
      continue
    }
    if (typeof realm === "string" && held.realms.has(realm)) return held
    if (Array.isArray(owners) && owners.some((each) => typeof each === "string" && held.realms.has(each))) return held
  }
  return undefined
}

/** Folds events as the guard's own, which it passes to the handlers. */
const folded = (preloads: Preloads, fold: () => void) => {
  preloads.folding = true
  try {
    fold()
  } finally {
    preloads.folding = false
  }
}

/**
 * Takes an event before the fold's handlers, and says whether it did: a held context's is recorded while it is
 * settling or adopted, and dropped while it is hidden, and a context that may be a preload, announced by it, is held,
 * with `settle` asked for a tree.
 */
export const claim = (
  state: State,
  method: string,
  params: unknown,
  received: number | undefined,
  settle: () => void
): boolean => {
  const preloads = of(state)
  if (preloads.folding) return false
  const event: Recorded = { method, params, received }
  if (method === "browsingContext.contextCreated") {
    const info = params as BrowsingContext.Info
    const parent = info.parent === null || info.parent === undefined ? undefined : info.parent
    if (parent !== undefined) {
      const held = owner(preloads, { context: parent })
      if (held === undefined) return false
      held.contexts.add(info.context)
      if (held.phase !== "hidden") held.events.push(event)
      return true
    }
    if (
      state.navigables.has(info.context) || preloads.held.has(info.context) || info.originalOpener !== null ||
      info.userContext !== "default" || !announced.has(info.url)
    ) return false
    preloads.held.set(info.context, {
      at: received ?? 0,
      phase: "settling",
      contexts: new Set([info.context]),
      realms: new Set(),
      live: new Map(),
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
  if (held.phase !== "hidden") held.events.push(event)
  else alive(held, event)
  // A navigation away from its own page, which a preload never makes: a tab may hold it now
  const url = field(params, "url")
  if (
    held.phase === "hidden" && method === "browsingContext.navigationStarted" && typeof url === "string" &&
    !announced.has(url)
  ) settle()
  return true
}

/** Keeps a hidden context's window realms alive as an event announces or ends them. */
const alive = (held: Held, event: Recorded) => {
  if (event.method === "script.realmCreated" && field(event.params, "type") === "window") {
    held.live.set(field(event.params, "realm") as string, event.params)
  } else if (event.method === "script.realmDestroyed") held.live.delete(field(event.params, "realm") as string)
}

/** Hides a settling context: its recording is dropped, but for the window realms it leaves alive. */
const hide = (held: Held) => {
  held.phase = "hidden"
  for (const event of held.events) if (!("run" in event)) alive(held, event)
  held.events = []
}

/**
 * Leaves `run` for the held context that holds `realm`, to run where it was left among its recorded events once a tab
 * holds it, and says whether it did: for a subscriber that isn't the fold's, as a host bridge's, of a realm the fold
 * hasn't folded yet. A hidden context's is dropped, as its events are.
 */
export const defer = (state: State, realm: string, run: () => void): boolean => {
  const preloads = all.get(state)
  const held = preloads === undefined ? undefined : owner(preloads, { realm })
  if (held === undefined) return false
  if (held.phase !== "hidden") held.events.push({ run })
  return true
}

/**
 * Holds a context the adapter held back while one of its blank tabs was being created, once that creation answered
 * and the context wasn't the blank tab, when it may be a preload; `add` adds it, with its frames, if a tree lists it.
 * Says whether it did.
 */
export const park = (state: State, info: BrowsingContext.Info, add: () => void, settle: () => void): boolean => {
  const preloads = of(state)
  if (
    (info.parent !== null && info.parent !== undefined) || preloads.held.has(info.context) ||
    info.originalOpener !== null || info.userContext !== "default" || !announced.has(info.url)
  ) return false
  const contexts = new Set<string>()
  const visit = (each: BrowsingContext.Info) => {
    contexts.add(each.context)
    for (const child of each.children ?? []) visit(child)
  }
  visit(info)
  // Announced before any tree still to come
  preloads.held.set(info.context, {
    at: 0,
    phase: "settling",
    contexts,
    realms: new Set(),
    live: new Map(),
    events: [{ run: add }]
  })
  settle()
  return true
}

/** Folds a settling context's recording, in order, as a tab holds it: complete from its announcement. */
const replay = (state: State, preloads: Preloads, context: string, held: Held) => {
  preloads.held.delete(context)
  folded(preloads, () => {
    for (const event of held.events) {
      "run" in event
        ? event.run()
        : apply(state, event.method, event.params, event.received)
    }
  })
}

/** The context and its frames, parents first. */
const flatten = (info: BrowsingContext.Info): Array<BrowsingContext.Info> => [
  info,
  ...(info.children ?? []).flatMap(flatten)
]

/** Folds realms a snapshot reported, but for those the model holds already, as announced too. */
const addRealms = (
  state: State,
  realms: ReadonlyArray<{ readonly realms: ReadonlyArray<Script.RealmInfo> }>,
  received: number
) => {
  for (const { realms: each } of realms) {
    for (const realm of each) {
      if (!state.realms.has(realm.realm)) apply(state, "script.realmCreated", realm, received)
    }
  }
}

/**
 * Adopts a hidden context from a snapshot of its own, never a recording: a sequenced tree rooted at it gives its URL
 * and frames, and a sequenced `script.getRealms` for each frame their realms. Its events received meanwhile are
 * recorded, and those received after the tree are folded after the snapshot, but a realm it reported.
 */
const snapshot = (state: State, preloads: Preloads, context: string, held: Held) => {
  held.phase = "adopting"
  held.events = []
  const session = state.root()
  state.buffer.later(
    Effect.gen(function*() {
      const tree = yield* session.sendSequenced(
        BrowsingContext.getTree({ root: context as BrowsingContext.BrowsingContext })
      )
      const top = tree.result.contexts[0]
      const frames = top === undefined ? [] : flatten(top)
      // Firefox refuses a privileged context's, as `about:newtab`'s: the realms announced while it was hidden stand in
      const realms = yield* Effect.forEach(
        frames,
        (frame) =>
          session.sendSequenced(Script.getRealms({ context: frame.context })).pipe(
            Effect.map(({ result }) => result),
            Effect.catch(() =>
              Effect.succeed({
                realms: Array.from(held.live.values()).filter((realm) =>
                  field(realm, "context") === frame.context
                ) as Array<
                  Script.RealmInfo
                >
              })
            )
          ),
        { concurrency: "unbounded" }
      )
      yield* state.buffer.run(() => {
        if (preloads.held.get(context) !== held) return
        preloads.held.delete(context)
        if (top === undefined) return
        folded(preloads, () => {
          for (const frame of frames) {
            apply(state, "browsingContext.contextCreated", { ...frame, children: null }, tree.received)
          }
          addRealms(state, realms, tree.received)
          for (const event of held.events) {
            if ("run" in event) event.run()
            else if (event.received === undefined || event.received > tree.received) {
              if (event.method === "script.realmCreated" && state.realms.has(field(event.params, "realm") as string)) {
                continue
              }
              apply(state, event.method, event.params, event.received)
            }
          }
        })
      })
    }).pipe(
      // A snapshot that fails leaves it hidden, for the next tree that lists it
      Effect.catch(() =>
        Effect.sync(() => {
          if (preloads.held.get(context) !== held) return
          held.phase = "hidden"
          held.events = []
        })
      )
    )
  )
}

/** Takes a held context a tree lists as a tab: a settling one from its recording, a hidden one from a snapshot. */
const adopt = (state: State, preloads: Preloads, context: string) => {
  const held = preloads.held.get(context)
  if (held === undefined) return
  if (held.phase === "settling") replay(state, preloads, context, held)
  else if (held.phase === "hidden") snapshot(state, preloads, context, held)
}

/**
 * Settles the held contexts by a tree received at `received`, after every event received before it was folded or
 * recorded: one it lists is a tab, and is adopted; one announced before it that it doesn't list is a hidden preload,
 * whose recording is dropped; one announced after it waits for its own tree.
 */
export const settle = (state: State, tree: BrowsingContext.GetTreeResult, received: number) => {
  const preloads = all.get(state)
  if (preloads === undefined) return
  const tabs = new Set(tree.contexts.map((info) => info.context as string))
  for (const [context, held] of Array.from(preloads.held)) {
    if (tabs.has(context)) adopt(state, preloads, context)
    else if (held.phase === "settling" && held.at < received) hide(held)
  }
}

/** Whether any context is held, so a tree is worth asking for. */
export const holding = (state: State): boolean => (all.get(state)?.held.size ?? 0) > 0

/** Adopts a held context Strider's own creation reply names, which is a tab. */
export const listed = (state: State, context: string) => {
  const preloads = all.get(state)
  if (preloads !== undefined) adopt(state, preloads, context)
}

/**
 * Forgets a held context a rebuild from the tree lists, which adds it from that tree instead, with its realms
 * (`realmsOf`).
 */
export const forget = (state: State, context: string) => {
  all.get(state)?.held.delete(context)
}

/**
 * Folds the realms of contexts a rebuild from the tree added, by a sequenced `script.getRealms` for each, but for
 * those the model holds already, as announced since. One that fails adds none.
 */
export const realmsOf = (state: State, contexts: ReadonlyArray<string>) =>
  Effect.forEach(
    contexts,
    (context) =>
      state.root().sendSequenced(Script.getRealms({ context: context as BrowsingContext.BrowsingContext })).pipe(
        Effect.flatMap(({ received, result }) =>
          state.buffer.run(() => {
            if (state.navigables.has(context)) addRealms(state, [result], received)
          })
        ),
        Effect.ignore
      ),
    { discard: true }
  )
