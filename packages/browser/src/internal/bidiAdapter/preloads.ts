/**
 * Firefox's hidden new-tab browsers. With new-tab preloading on, as in Firefox's stock profile, each visible window
 * loads `about:newtab` into a browser that no tab holds, for the next tab the user opens. BiDi announces it with
 * `browsingContext.contextCreated` as a top-level context like any tab's: in the default user context, with no opener,
 * in its window, at `about:newtab`, or at `about:blank` when its navigation to `about:newtab` started first. Nothing in
 * the event tells it from a tab; only `browsingContext.getTree`, which lists the tabs alone, does.
 *
 * So a top-level, unopened, default-context context announced at `about:blank` or `about:newtab` is held back, and
 * until its first tree, one round trip, every event of it, its frames and its realms is recorded, in order, instead of
 * folded, with a host bridge's messages from its realms and the dedicated workers they own. Contexts parked while an
 * internal spare blank tab is being created are held in the `"parked"` phase with their announcement sequence number
 * until the creation answers, so their events and realms aren't lost and no earlier tree can hide them. A tree received
 * after a settling context's announcement settles it: listed, it is a tab, and its recording, complete from its
 * announcement, is folded then, so it reaches the model as it would have with its events folded live; not listed (or if
 * its settle query fails with no newer settle in flight), it is a hidden preload, which never reaches the model: its
 * recording is dropped, and only its live ids (its live frames, live realms, and the announcements of its live window
 * realms) are kept, releasing destroyed frames, realms, and their owned workers in every phase so retention stays
 * bounded. One whose top-level context ends while held or hidden is forgotten. A real blank tab is a page one round
 * trip later; one Strider creates is the reply's, at once (waiting for an adopting snapshot if needed).
 *
 * When Firefox opens a tab with its own new-tab command, the tab takes the preload as it is: the same context, with no
 * event at all. So a hidden preload is adopted once a later tree lists it: the one that settles the window's next
 * preload, which Firefox makes at once, or one a navigation of it away from `about:blank` and `about:newtab` asks for, as a preload never
 * makes one. It is built from a snapshot of its own: a sequenced tree rooted at it (propagating parent ids down nested
 * children, which Firefox omits), added as adopted documents, and a sequenced `script.getRealms` for each of its frames
 * — or, only on `Protocol.Unsupported` (as for privileged `about:newtab` scope), the window realms alive at the rooted
 * tree's receive sequence. What it receives while the snapshot is in flight is recorded, and each frame's `getRealms`
 * batch is merged chronologically at its own receive sequence with post-tree events so replacement realms land on the
 * document they belong to; window realms alive at the rooted tree's receive sequence that are already absent from
 * `getRealms` (or whose frame's lookup failed) and whose destruction is recorded in post-tree events
 * (`script.realmDestroyed` or `browsingContext.contextDestroyed` of their frame or an ancestor) are seeded at the
 * rooted tree's receive sequence so their post-tree events replay through their recorded lifetime before destruction
 * removes them. A snapshot has its current state only: a dedicated worker started while it was hidden and still
 * running is among the realms `getRealms` lists for its frame, but is missing where that is refused. A rebuild from the tree takes any held context's live
 * window realms as `Unsupported` fallback, adds it from that tree, and queries `script.getRealms` concurrently for each
 * added context (`realmsOf`), tracking pending realm queries so `HostBridge.prepare` waits for covered queries and
 * any realm destroyed while the lookup is pending isn't revived. A tab that took a preload when Firefox made no next
 * one, and that hasn't navigated away from `about:blank` and `about:newtab`, is a page only at a later tab-list check
 * or the next rebuild.
 *
 * The events don't always come in order. A preload's `navigationStarted` and `navigationCommitted` can come before
 * its `contextCreated`, with a null user context; a preload made before the session subscribed, as the first
 * window's, is never announced, though its later events are; and closing a window's last tab ends its preload just
 * before the tab. Each is an event of a context the model doesn't hold, which the fold ignores.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Script from "../../bidi-protocol/Script.ts"
import type * as Protocol from "../../protocol/Protocol.ts"
import type * as Adapter from "../adapter.ts"
import * as Declarations from "../declarations.ts"
import * as SetupWait from "../setupWait.ts"
import { type NavigableEntry, placement, type State } from "./state.ts"
import * as Windows from "./windows.ts"

/** An event recorded for a held context, folded as it was received if a tab holds the context. */
interface Recorded {
  readonly method: string
  readonly params: unknown
  readonly received: number | undefined
}

/** Work another subscriber than the fold left for a held context, as a host bridge's message, run where it was left. */
interface DeferredWork {
  readonly run: () => void
}

interface Held {
  /** The receive sequence number of its announcement: a tree is the context's to settle once received after it. */
  readonly at: number
  /**
   * `parked` while a spare blank tab's creation is in flight (ignored by `settle`); `settling` until a tree settles
   * it, recording from its announcement; `hidden` once a tree found no tab holding it (or its settle failed),
   * recording nothing; `adopting` while a snapshot of it is in flight, recording what comes meanwhile.
   */
  phase: "parked" | "settling" | "hidden" | "adopting"
  /** Set when a parked entry was populated or refreshed by `Tree.reconcile`, so its pre-reconcile realms need `realmsOf`. */
  fromReconcile: boolean
  /** The context and its live frames, by BiDi id, so their events are known as its own. */
  readonly contexts: Set<string>
  /** Direct child frames of each held context, for recursive cleanup on child destruction. */
  readonly children: Map<string, Set<string>>
  /** Direct parent of each held child frame. */
  readonly parentOf: Map<string, string>
  /** Live realms (window and owned dedicated-worker realms) belonging to this held context. */
  readonly realms: Set<string>
  /** Window realm id -> browsing context id. */
  readonly realmContext: Map<string, string>
  /** Browsing context id -> live window realm ids in that context. */
  readonly contextRealms: Map<string, Set<string>>
  /** Owner realm id -> dedicated-worker realm ids it owns. */
  readonly ownedWorkers: Map<string, Set<string>>
  /** Dedicated-worker realm id -> owner realm ids in `held.realms`. */
  readonly workerOwners: Map<string, ReadonlyArray<string>>
  /**
   * The window realms currently alive across all phases, as announced, by realm: what a snapshot or resync takes for a
   * frame whose realms Firefox refuses with `Protocol.Unsupported`, as a privileged `about:newtab`'s.
   */
  readonly live: Map<string, unknown>
  events: Array<Recorded | DeferredWork>
  /** Completed once an in-flight `snapshot` finishes (adopted, failed, or destroyed). */
  adopted: Deferred.Deferred<void> | undefined
}

interface PendingRealms {
  readonly contexts: ReadonlySet<string>
  readonly done: Deferred.Deferred<void>
  /** Realms destroyed while this `realmsOf` batch is pending. */
  readonly destroyed: Set<string>
}

interface Preloads {
  /** The held contexts, by top-level context. */
  readonly held: Map<string, Held>
  /** Set while recorded, snapshot, or `realmsOf` events are folded, which the guard passes to the handlers. */
  folding: boolean
  /** Monotonic token for in-flight `settlePreloads` queries. */
  nextSettle: number
  /** In-flight `settlePreloads` queries mapped to the `settling` candidates they cover. */
  readonly inFlightSettles: Map<number, ReadonlySet<Held>>
  /** Active `realmsOf` batches registered synchronously by `Tree.reconcile` (or parked release). */
  readonly pendingRealms: Set<PendingRealms>
}

/** Folds an event through the fold's handlers, as `register` was last given them. */
let apply: (state: State, method: string, params: unknown, received: number | undefined) => void = () => {}

/** Adds a snapshot frame as an adopted navigable (and schedules cache reconciliation for top-level frames). */
let addAdopted: (state: State, info: BrowsingContext.Info) => NavigableEntry | undefined = () => undefined

/** Gives the fold's handlers and adopted-frame helper, through which held contexts' events and snapshots are folded. */
export const register = (fold: typeof apply, adoptFrame: typeof addAdopted) => {
  apply = fold
  addAdopted = adoptFrame
}

const all = new WeakMap<State, Preloads>()

const of = (state: State): Preloads => {
  let preloads = all.get(state)
  if (preloads === undefined) {
    preloads = {
      held: new Map(),
      folding: false,
      nextSettle: 0,
      inFlightSettles: new Map(),
      pendingRealms: new Set()
    }
    all.set(state, preloads)
  }
  return preloads
}

/** The URLs a preload is announced at. */
const announced = new Set(["about:blank", "about:newtab"])

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined

const makeHeld = (at: number, phase: Held["phase"], rootContext: string, fromReconcile = false): Held => ({
  at,
  phase,
  fromReconcile,
  contexts: new Set([rootContext]),
  children: new Map(),
  parentOf: new Map(),
  realms: new Set(),
  realmContext: new Map(),
  contextRealms: new Map(),
  ownedWorkers: new Map(),
  workerOwners: new Map(),
  live: new Map(),
  events: [],
  adopted: undefined
})

const addHeldContext = (held: Held, child: string, parent: string) => {
  held.contexts.add(child)
  held.parentOf.set(child, parent)
  let kids = held.children.get(parent)
  if (kids === undefined) {
    kids = new Set()
    held.children.set(parent, kids)
  }
  kids.add(child)
}

const addHeldTree = (held: Held, info: BrowsingContext.Info) => {
  for (const child of info.children ?? []) {
    const parent = child.parent ?? info.context
    addHeldContext(held, child.context, parent)
    addHeldTree(held, child)
  }
}

const addHeldRealm = (held: Held, params: unknown) => {
  const realm = field(params, "realm")
  if (typeof realm !== "string") return
  held.realms.add(realm)
  if (field(params, "type") === "window") {
    const ctx = field(params, "context")
    if (typeof ctx === "string") {
      held.realmContext.set(realm, ctx)
      let set = held.contextRealms.get(ctx)
      if (set === undefined) {
        set = new Set()
        held.contextRealms.set(ctx, set)
      }
      set.add(realm)
    }
    held.live.set(realm, params)
    return
  }
  const owners = field(params, "owners")
  if (Array.isArray(owners)) {
    const linked: Array<string> = []
    for (const ownerId of owners) {
      if (typeof ownerId === "string" && held.realms.has(ownerId)) {
        linked.push(ownerId)
        let owned = held.ownedWorkers.get(ownerId)
        if (owned === undefined) {
          owned = new Set()
          held.ownedWorkers.set(ownerId, owned)
        }
        owned.add(realm)
      }
    }
    if (linked.length > 0) held.workerOwners.set(realm, linked)
  }
}

const removeHeldRealm = (held: Held, realm: string) => {
  if (!held.realms.delete(realm)) return
  held.live.delete(realm)
  const ctx = held.realmContext.get(realm)
  if (ctx !== undefined) {
    held.realmContext.delete(realm)
    const set = held.contextRealms.get(ctx)
    if (set !== undefined) {
      set.delete(realm)
      if (set.size === 0) held.contextRealms.delete(ctx)
    }
  }
  const workers = held.ownedWorkers.get(realm)
  if (workers !== undefined) {
    held.ownedWorkers.delete(realm)
    for (const worker of Array.from(workers)) removeHeldRealm(held, worker)
  }
  const owners = held.workerOwners.get(realm)
  if (owners !== undefined) {
    held.workerOwners.delete(realm)
    for (const ownerId of owners) {
      const owned = held.ownedWorkers.get(ownerId)
      if (owned !== undefined) {
        owned.delete(realm)
        if (owned.size === 0) held.ownedWorkers.delete(ownerId)
      }
    }
  }
}

const removeHeldContext = (held: Held, ctx: string) => {
  const parent = held.parentOf.get(ctx)
  if (parent !== undefined) {
    held.parentOf.delete(ctx)
    const siblings = held.children.get(parent)
    if (siblings !== undefined) {
      siblings.delete(ctx)
      if (siblings.size === 0) held.children.delete(parent)
    }
  }
  const kids = held.children.get(ctx)
  if (kids !== undefined) {
    held.children.delete(ctx)
    for (const kid of Array.from(kids)) removeHeldContext(held, kid)
  }
  held.contexts.delete(ctx)
  const realms = held.contextRealms.get(ctx)
  if (realms !== undefined) {
    held.contextRealms.delete(ctx)
    for (const realm of Array.from(realms)) removeHeldRealm(held, realm)
  }
}

const cloneChildren = (children: ReadonlyMap<string, ReadonlySet<string>>): Map<string, Set<string>> => {
  const copy = new Map<string, Set<string>>()
  for (const [parent, kids] of children) copy.set(parent, new Set(kids))
  return copy
}

const collectSubtree = (children: Map<string, Set<string>>, root: string, out = new Set<string>()): Set<string> => {
  out.add(root)
  const kids = children.get(root)
  if (kids !== undefined) {
    children.delete(root)
    for (const kid of kids) collectSubtree(children, kid, out)
  }
  return out
}

const resolveAdopted = (held: Held) => {
  if (held.adopted !== undefined) {
    const done = held.adopted
    held.adopted = undefined
    Deferred.doneUnsafe(done, Effect.void)
  }
}

const realmsByContext = (live: ReadonlyMap<string, unknown>): Map<string, Array<Script.RealmInfo>> => {
  const grouped = new Map<string, Array<Script.RealmInfo>>()
  for (const params of live.values()) {
    const ctx = field(params, "context")
    if (typeof ctx !== "string") continue
    let list = grouped.get(ctx)
    if (list === undefined) {
      list = []
      grouped.set(ctx, list)
    }
    list.push(params as Script.RealmInfo)
  }
  return grouped
}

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

/** Folds a realm's announcement past the guard, as one read for a page the model holds. */
export const announce = (state: State, realm: Script.RealmInfo, received: number | undefined) =>
  folded(of(state), () => apply(state, "script.realmCreated", realm, received))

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
 * parked, settling, or adopting, and dropped while it is hidden, releasing destroyed child frames and realms in every
 * phase; a context that may be a preload, announced by it, is held, with `settle` asked for a tree.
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
  if (method === "script.realmDestroyed" && preloads.pendingRealms.size > 0) {
    const destroyedRealm = field(params, "realm")
    if (typeof destroyedRealm === "string") {
      for (const pending of preloads.pendingRealms) pending.destroyed.add(destroyedRealm)
    }
  }
  const event: Recorded = { method, params, received }
  if (method === "browsingContext.contextCreated") {
    const info = params as BrowsingContext.Info
    const parent = info.parent === null || info.parent === undefined ? undefined : info.parent
    if (parent !== undefined) {
      const held = owner(preloads, { context: parent })
      if (held === undefined) return false
      addHeldContext(held, info.context, parent)
      if (held.phase !== "hidden") held.events.push(event)
      return true
    }
    if (
      state.navigables.has(info.context) || preloads.held.has(info.context) || Windows.hidden(state, info.context) ||
      info.originalOpener !== null || info.userContext !== "default" || !announced.has(info.url)
    ) return false
    const held = makeHeld(received ?? 0, "settling", info.context)
    held.events.push(event)
    preloads.held.set(info.context, held)
    settle()
    return true
  }
  const held = owner(preloads, params)
  if (held === undefined) return false
  if (method === "browsingContext.contextDestroyed") {
    const ctx = field(params, "context") as string
    if (preloads.held.get(ctx) === held) {
      preloads.held.delete(ctx)
      resolveAdopted(held)
      if (held.phase === "parked") Windows.unpark(state, ctx)
      return true
    }
    if (held.phase !== "hidden") held.events.push(event)
    removeHeldContext(held, ctx)
    if (held.phase === "parked") Windows.unpark(state, ctx)
    return true
  }
  if (method === "script.realmCreated") {
    addHeldRealm(held, params)
    if (held.phase !== "hidden") held.events.push(event)
    const realm = field(params, "realm")
    if (typeof realm === "string") {
      for (const claimed of state.realmClaims) claimed(realm as Script.Realm)
    }
    return true
  }
  if (method === "script.realmDestroyed") {
    if (held.phase !== "hidden") held.events.push(event)
    const realm = field(params, "realm")
    if (typeof realm === "string") removeHeldRealm(held, realm)
    return true
  }
  if (held.phase !== "hidden") held.events.push(event)
  // A navigation away from about:blank and about:newtab, which a preload never makes: a tab may hold it now
  const url = field(params, "url")
  if (
    held.phase === "hidden" && method === "browsingContext.navigationStarted" && typeof url === "string" &&
    !announced.has(url)
  ) settle()
  return true
}

/** Hides a settling context: its recording is dropped while keeping its live window realms. */
const hide = (held: Held) => {
  held.phase = "hidden"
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
 * Holds a context (or child frame) parked in `Windows.parked` while a spare blank tab is being created, so its realms,
 * navigations, frames, and host-bridge messages are recorded while `settle` ignores it until the spare creation replies.
 */
export const holdParked = (state: State, info: BrowsingContext.Info, at: number, fromReconcile = false) => {
  const preloads = of(state)
  const parent = info.parent === null || info.parent === undefined ? undefined : info.parent
  if (parent !== undefined) {
    const held = owner(preloads, { context: parent })
    if (held === undefined) return
    addHeldContext(held, info.context, parent)
    addHeldTree(held, info)
    return
  }
  const existing = preloads.held.get(info.context)
  if (existing !== undefined) {
    addHeldTree(existing, info)
    if (fromReconcile) {
      existing.phase = "parked"
      existing.fromReconcile = true
      existing.events = []
      resolveAdopted(existing)
    }
    return
  }
  const held = makeHeld(at, "parked", info.context, fromReconcile)
  addHeldTree(held, info)
  preloads.held.set(info.context, held)
}

/**
 * Releases a parked context that a tree or `createPage` confirmed as a tab: adds it via `add`, replays any recorded
 * non-`contextCreated` events, and queries `realmsOf` if a resync superseded its pre-reconcile events.
 */
export const releaseParked = (state: State, context: string, add: () => void) => {
  const preloads = all.get(state)
  const held = preloads?.held.get(context)
  if (held === undefined) {
    add()
    return
  }
  preloads!.held.delete(context)
  resolveAdopted(held)
  const fallback = held.fromReconcile ? realmsByContext(held.live) : undefined
  const contexts = held.fromReconcile ? Array.from(held.contexts) : []
  folded(preloads!, () => {
    add()
    for (const event of held.events) {
      if ("run" in event) event.run()
      else apply(state, event.method, event.params, event.received)
    }
  })
  if (held.fromReconcile) {
    const added = contexts.filter((ctx) => state.navigables.has(ctx))
    if (added.length > 0) state.buffer.later(realmsOf(state, added, fallback))
  }
}

/**
 * Holds a context the adapter held back while one of its blank tabs was being created, once that creation answered
 * and the context wasn't the blank tab, when it may be a preload; `add` adds it, with its frames, if a tree lists it.
 * Transitions any `"parked"` entry to `"settling"`, preserving its recorded events, realms, live map, and original `at`.
 * Says whether it did.
 */
export const park = (
  state: State,
  info: BrowsingContext.Info,
  at: number,
  add: () => void,
  settle: () => void
): boolean => {
  const preloads = of(state)
  if (
    (info.parent !== null && info.parent !== undefined) ||
    info.originalOpener !== null || info.userContext !== "default" || !announced.has(info.url)
  ) return false
  const existing = preloads.held.get(info.context)
  if (existing !== undefined) {
    if (existing.phase !== "parked") return false
    existing.phase = "settling"
    existing.fromReconcile = false
    addHeldTree(existing, info)
    existing.events.unshift({ run: add })
    settle()
    return true
  }
  const held = makeHeld(at, "settling", info.context)
  addHeldTree(held, info)
  held.events.push({ run: add })
  preloads.held.set(info.context, held)
  settle()
  return true
}

/** Records an in-flight `settlePreloads` query covering all currently `settling` candidates. */
export const trackSettle = (state: State): number => {
  const preloads = of(state)
  const token = ++preloads.nextSettle
  const covered = new Set<Held>()
  for (const held of preloads.held.values()) {
    if (held.phase === "settling") covered.add(held)
  }
  preloads.inFlightSettles.set(token, covered)
  return token
}

/** Clears tracking for a completed or interrupted `settlePreloads` query. */
export const finishSettle = (state: State, token: number) => {
  all.get(state)?.inFlightSettles.delete(token)
}

/**
 * Handles a rejected `settlePreloads` query: any `settling` candidate it covered that has no newer settle query still
 * in flight transitions to `hidden` (dropping its recording while keeping its live window realms).
 */
export const settleFailed = (state: State, token: number) => {
  const preloads = all.get(state)
  if (preloads === undefined) return
  const covered = preloads.inFlightSettles.get(token)
  preloads.inFlightSettles.delete(token)
  if (covered === undefined) return
  for (const held of covered) {
    if (held.phase !== "settling") continue
    let coveredByLater = false
    for (const [otherToken, otherSet] of preloads.inFlightSettles) {
      if (otherToken > token && otherSet.has(held)) {
        coveredByLater = true
        break
      }
    }
    if (!coveredByLater) hide(held)
  }
}

/** Folds a settling context's recording, in order, as a tab holds it: complete from its announcement. */
const replay = (state: State, preloads: Preloads, context: string, held: Held) => {
  preloads.held.delete(context)
  resolveAdopted(held)
  folded(preloads, () => {
    for (const event of held.events) {
      if ("run" in event) event.run()
      else apply(state, event.method, event.params, event.received)
    }
  })
}

/** The context and its frames, parents first, propagating parent ids down nested children (which Firefox omits). */
const flatten = (
  info: BrowsingContext.Info,
  parent: BrowsingContext.BrowsingContext | null = null
): Array<BrowsingContext.Info> => {
  const normalized: BrowsingContext.Info = { ...info, parent: info.parent ?? parent ?? null }
  return [normalized, ...(info.children ?? []).flatMap((child) => flatten(child, info.context))]
}

/**
 * Adopts a hidden context from a snapshot of its own, never a recording: a sequenced tree rooted at it gives its URL
 * and frames (added as adopted), and a sequenced `script.getRealms` for each frame their realms (falling back to live
 * window realms at `tree.received` only on `Protocol.Unsupported`). Its events received meanwhile are recorded, and
 * each frame's `getRealms` batch is merged chronologically at its own receive sequence with post-tree events; window
 * realms alive at `tree.received` (`liveAtTree`) that are absent from `getRealms` (including on a failed frame lookup)
 * and whose destruction is recorded in post-tree events (`script.realmDestroyed` or `browsingContext.contextDestroyed`)
 * are seeded at `tree.received` so their post-tree events replay through their recorded lifetime before destruction
 * removes them.
 */
const snapshot = (state: State, preloads: Preloads, context: string, held: Held): Deferred.Deferred<void> => {
  held.phase = "adopting"
  held.events = []
  const liveBeforeAdopting = new Map(held.live)
  const childrenBeforeAdopting = cloneChildren(held.children)
  const done = Deferred.makeUnsafe<void>()
  held.adopted = done
  const session = state.root()
  // A held context may be the page a `newPage` waits for, or one the launched browser had
  const until = Option.orElse(state.setupWait.atLaunch(), () => state.setupWait.asked())
  state.buffer.later(
    Effect.gen(function*() {
      const tree = yield* session.sendSequenced(
        BrowsingContext.getTree({ root: context as BrowsingContext.BrowsingContext })
      )
      const top = tree.result.contexts[0]
      const frames = top === undefined ? [] : flatten(top)
      // Firefox refuses a privileged context's realms with Unsupported, as `about:newtab`'s
      const results = yield* Effect.forEach(
        frames,
        (frame) =>
          session.sendSequenced(Script.getRealms({ context: frame.context })).pipe(
            Effect.map(({ received, result }) => ({
              context: frame.context as string,
              at: received,
              realms: result.realms as ReadonlyArray<Script.RealmInfo>,
              status: "ok" as const
            })),
            Effect.catch((error) =>
              Effect.succeed({
                context: frame.context as string,
                at: tree.received,
                realms: [] as ReadonlyArray<Script.RealmInfo>,
                status: error.reason._tag === "Unsupported" ? ("unsupported" as const) : ("failed" as const)
              })
            )
          ),
        { concurrency: "unbounded" }
      )
      yield* state.buffer.run(() => {
        if (preloads.held.get(context) !== held || held.phase !== "adopting") return
        preloads.held.delete(context)
        if (top === undefined) return
        // Reconstruct window realms alive at `tree.received` from `liveBeforeAdopting` + events `<= tree.received`
        const liveAtTree = new Map(liveBeforeAdopting)
        const childrenAtTree = cloneChildren(childrenBeforeAdopting)
        const addChild = (parent: string, child: string) => {
          let kids = childrenAtTree.get(parent)
          if (kids === undefined) {
            kids = new Set()
            childrenAtTree.set(parent, kids)
          }
          kids.add(child)
        }
        for (const event of held.events) {
          if ("run" in event || event.received === undefined || event.received > tree.received) continue
          if (event.method === "browsingContext.contextCreated") {
            const info = event.params as BrowsingContext.Info
            if (info.parent !== null && info.parent !== undefined) addChild(info.parent, info.context)
          } else if (event.method === "script.realmCreated" && field(event.params, "type") === "window") {
            liveAtTree.set(field(event.params, "realm") as string, event.params)
          } else if (event.method === "script.realmDestroyed") {
            liveAtTree.delete(field(event.params, "realm") as string)
          } else if (event.method === "browsingContext.contextDestroyed") {
            const destroyedCtx = field(event.params, "context")
            if (typeof destroyedCtx === "string") {
              const subtree = collectSubtree(childrenAtTree, destroyedCtx)
              for (const [realmId, realmParams] of Array.from(liveAtTree)) {
                const realmCtx = field(realmParams, "context")
                if (typeof realmCtx === "string" && subtree.has(realmCtx)) liveAtTree.delete(realmId)
              }
            }
          }
        }
        for (const frame of frames) {
          if (frame.parent !== null && frame.parent !== undefined) addChild(frame.parent, frame.context)
        }
        const postTreeDestroyedRealms = new Set<string>()
        const postTreeDestroyedContexts = new Set<string>()
        for (const event of held.events) {
          if ("run" in event || (event.received !== undefined && event.received <= tree.received)) continue
          if (event.method === "script.realmDestroyed") {
            const realmId = field(event.params, "realm")
            if (typeof realmId === "string") postTreeDestroyedRealms.add(realmId)
          } else if (event.method === "browsingContext.contextDestroyed") {
            const destroyedCtx = field(event.params, "context")
            if (typeof destroyedCtx === "string") {
              collectSubtree(childrenAtTree, destroyedCtx, postTreeDestroyedContexts)
            }
          }
        }
        folded(preloads, () => {
          for (const frame of frames) addAdopted(state, frame)
          const batches: Array<{ readonly at: number; readonly realms: ReadonlyArray<Script.RealmInfo> }> = []
          for (const entry of results) {
            if (entry.status === "unsupported") {
              const fallbackRealms = Array.from(liveAtTree.values()).filter((realm) =>
                field(realm, "context") === entry.context
              ) as Array<Script.RealmInfo>
              if (fallbackRealms.length > 0) batches.push({ at: tree.received, realms: fallbackRealms })
              continue
            }
            if (entry.status === "failed") {
              const destroyedAtTree: Array<Script.RealmInfo> = []
              for (const [realmId, realm] of liveAtTree) {
                if (
                  field(realm, "context") === entry.context &&
                  (postTreeDestroyedRealms.has(realmId) || postTreeDestroyedContexts.has(entry.context))
                ) {
                  destroyedAtTree.push(realm as Script.RealmInfo)
                }
              }
              if (destroyedAtTree.length > 0) batches.push({ at: tree.received, realms: destroyedAtTree })
              continue
            }
            const reportedIds = new Set(entry.realms.map((realm) => realm.realm as string))
            const existingAtTree: Array<Script.RealmInfo> = []
            const atReply: Array<Script.RealmInfo> = []
            for (const realm of entry.realms) {
              if (liveAtTree.has(realm.realm)) existingAtTree.push(realm)
              else atReply.push(realm)
            }
            for (const [realmId, realm] of liveAtTree) {
              if (field(realm, "context") !== entry.context || reportedIds.has(realmId)) continue
              if (postTreeDestroyedRealms.has(realmId) || postTreeDestroyedContexts.has(entry.context)) {
                existingAtTree.push(realm as Script.RealmInfo)
              } else if (field(realm, "sandbox") === undefined) {
                // If `liveAtTree` had a main realm not present in `getRealms` and without a post-tree destruction
                // event, the initial document already had a main realm that was replaced before `getRealms`: mark
                // `hadMainRealm` without seeding the realm so pre-commit replacements stay pending.
                const navigable = state.navigables.get(entry.context)
                if (navigable?.document !== undefined) navigable.document.hadMainRealm = true
              }
            }
            if (existingAtTree.length > 0) batches.push({ at: tree.received, realms: existingAtTree })
            if (atReply.length > 0) batches.push({ at: entry.at, realms: atReply })
          }
          batches.sort((a, b) => a.at - b.at)
          const destroyedInReplay = new Set<string>()
          let batchIndex = 0
          const applyBatch = (batch: { readonly at: number; readonly realms: ReadonlyArray<Script.RealmInfo> }) => {
            for (const realm of batch.realms) {
              if (!state.realms.has(realm.realm) && !destroyedInReplay.has(realm.realm)) {
                apply(state, "script.realmCreated", realm, batch.at)
              }
            }
          }
          while (batchIndex < batches.length && batches[batchIndex]!.at <= tree.received) {
            applyBatch(batches[batchIndex++]!)
          }
          for (const event of held.events) {
            if ("run" in event) {
              event.run()
              continue
            }
            if (event.received !== undefined && event.received <= tree.received) continue
            if (event.received !== undefined) {
              while (batchIndex < batches.length && batches[batchIndex]!.at < event.received) {
                applyBatch(batches[batchIndex++]!)
              }
            }
            if (event.method === "script.realmDestroyed") {
              const realmId = field(event.params, "realm")
              if (typeof realmId === "string") destroyedInReplay.add(realmId)
            }
            if (event.method === "script.realmCreated" && state.realms.has(field(event.params, "realm") as string)) {
              continue
            }
            apply(state, event.method, event.params, event.received)
          }
          while (batchIndex < batches.length) applyBatch(batches[batchIndex++]!)
        })
      })
    }).pipe(
      // A snapshot that fails leaves it hidden, keeping `held.live` (which `claim` updated during `adopting`),
      // for the next tree that lists it
      Effect.catch(() =>
        state.buffer.run(() => {
          if (preloads.held.get(context) !== held || held.phase !== "adopting") return
          held.phase = "hidden"
          held.events = []
        })
      ),
      SetupWait.waitingUntil(until),
      Effect.ensuring(Effect.sync(() => {
        if (held.adopted === done) held.adopted = undefined
        Deferred.doneUnsafe(done, Effect.void)
      }))
    )
  )
  return done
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
 * recorded: parked contexts are ignored until spare creation finishes; one listed is a tab, and is adopted; one
 * announced before it that it doesn't list is a hidden preload, whose recording is dropped; one announced after it
 * waits for its own tree.
 */
export const settle = (state: State, tree: BrowsingContext.GetTreeResult, received: number) => {
  const preloads = all.get(state)
  if (preloads === undefined) return
  const tabs = new Set(tree.contexts.map((info) => info.context as string))
  for (const [context, held] of Array.from(preloads.held)) {
    if (held.phase === "parked") continue
    if (tabs.has(context)) adopt(state, preloads, context)
    else if (held.phase === "settling" && held.at < received) hide(held)
  }
}

/** Whether a top-level context is held back: Firefox announced it, or a rebuild from the tree found it. */
export const isHeld = (state: State, context: string): boolean => all.get(state)?.held.has(context) ?? false

/**
 * Whether a held context records nothing and no snapshot of it is in flight, as after adding it failed: nothing adds
 * it until another tree lists it.
 */
export const isHidden = (state: State, context: string): boolean =>
  all.get(state)?.held.get(context)?.phase === "hidden"

/** Whether any context is held, so a tree is worth asking for. */
export const holding = (state: State): boolean => (all.get(state)?.held.size ?? 0) > 0

/**
 * Adopts a held context Strider's own creation reply names, which is a tab: replays a settling one synchronously, or
 * starts/awaits an adopting snapshot so the navigable exists when this effect returns.
 */
export const listed = (state: State, context: string): Effect.Effect<void> =>
  Effect.suspend(() => {
    let wait: Deferred.Deferred<void> | undefined
    return state.buffer.run(() => {
      const preloads = all.get(state)
      if (preloads === undefined) return
      const held = preloads.held.get(context)
      if (held === undefined) return
      if (held.phase === "settling") replay(state, preloads, context, held)
      else if (held.phase === "hidden") wait = snapshot(state, preloads, context, held)
      else if (held.phase === "adopting") wait = held.adopted
    }).pipe(
      Effect.andThen(Effect.suspend(() => wait === undefined ? Effect.void : Deferred.await(wait)))
    )
  })

/**
 * Forgets a held context (for example, an internal blank tab whose creation answered).
 */
export const forget = (state: State, context: string) => {
  const preloads = all.get(state)
  const held = preloads?.held.get(context)
  if (held === undefined) return
  preloads!.held.delete(context)
  resolveAdopted(held)
}

/**
 * Removes a held context a rebuild from the tree lists and returns its live window realms grouped by browsing context,
 * as `Protocol.Unsupported` fallback for `realmsOf`.
 */
export const take = (state: State, context: string): Map<string, Array<Script.RealmInfo>> | undefined => {
  const preloads = all.get(state)
  const held = preloads?.held.get(context)
  if (held === undefined) return undefined
  preloads!.held.delete(context)
  resolveAdopted(held)
  return held.live.size === 0 ? undefined : realmsByContext(held.live)
}

/**
 * Folds the realms of contexts a rebuild from the tree added, by concurrent sequenced `script.getRealms` for each,
 * falling back to `fallback` only on `Protocol.Unsupported`, skipping realms already present or destroyed while the
 * lookup is pending. Registers pending realm-query tracking synchronously so callers like `HostBridge.prepare` can
 * wait via `awaitRealms`. Fails only where the session ends: any other failure of a context's lookup leaves out that
 * context's realms alone.
 */
export const readRealms = (
  state: State,
  contexts: ReadonlyArray<string>,
  fallback?: ReadonlyMap<string, ReadonlyArray<Script.RealmInfo>>
): Effect.Effect<void, Protocol.ProtocolError> => {
  const preloads = of(state)
  const pending: PendingRealms = {
    contexts: new Set(contexts),
    done: Deferred.makeUnsafe<void>(),
    destroyed: new Set()
  }
  preloads.pendingRealms.add(pending)
  return Effect.suspend(() => {
    const session = state.root()
    if (typeof session.sendSequenced !== "function") return Effect.void
    return Effect.forEach(
      contexts,
      (context) =>
        session.sendSequenced(Script.getRealms({ context: context as BrowsingContext.BrowsingContext })).pipe(
          Effect.flatMap(({ received, result }) =>
            state.buffer.run(() => {
              if (!state.navigables.has(context)) return
              folded(preloads, () => {
                for (const realm of result.realms) {
                  if (!state.realms.has(realm.realm) && !pending.destroyed.has(realm.realm)) {
                    apply(state, "script.realmCreated", realm, received)
                  }
                }
              })
            })
          ),
          Effect.catch((error) => {
            if (error.reason._tag === "SessionEnded") return Effect.fail(error)
            if (error.reason._tag !== "Unsupported") return Effect.void
            const realms = fallback?.get(context)
            if (realms === undefined || realms.length === 0) return Effect.void
            return state.buffer.run(() => {
              if (!state.navigables.has(context)) return
              folded(preloads, () => {
                for (const realm of realms) {
                  if (!state.realms.has(realm.realm) && !pending.destroyed.has(realm.realm)) {
                    apply(state, "script.realmCreated", realm, undefined)
                  }
                }
              })
            })
          })
        ),
      { concurrency: "unbounded", discard: true }
    )
  }).pipe(
    Effect.ensuring(Effect.sync(() => {
      preloads.pendingRealms.delete(pending)
      Deferred.doneUnsafe(pending.done, Effect.void)
    }))
  )
}

/** `readRealms` for a caller that runs it in the background, where the session's end is reported elsewhere. */
export const realmsOf = (
  state: State,
  contexts: ReadonlyArray<string>,
  fallback?: ReadonlyMap<string, ReadonlyArray<Script.RealmInfo>>
): Effect.Effect<void> => Effect.ignore(readRealms(state, contexts, fallback))

/**
 * Waits for any pending `realmsOf` queries covering `scope` (or all pending queries for browser scope) so host-bridge
 * installation sees existing main realms discovered by a concurrent rebuild.
 */
export const awaitRealms = (state: State, scope: Adapter.DeclarationScope): Effect.Effect<void> =>
  Effect.suspend(() => {
    const preloads = all.get(state)
    if (preloads === undefined || preloads.pendingRealms.size === 0) return Effect.void
    const waiters: Array<Deferred.Deferred<void>> = []
    for (const pending of preloads.pendingRealms) {
      if (scope._tag === "Browser") {
        waiters.push(pending.done)
        continue
      }
      for (const context of pending.contexts) {
        const navigable = state.navigables.get(context)
        if (navigable !== undefined && Declarations.covers(scope, placement(navigable))) {
          waiters.push(pending.done)
          break
        }
      }
    }
    return waiters.length === 0
      ? Effect.void
      : Effect.forEach(waiters, Deferred.await, { concurrency: "unbounded", discard: true })
  })

/** Clears all preload state and resolves pending waiters when the session ends. */
export const clear = (state: State) => {
  const preloads = all.get(state)
  if (preloads === undefined) return
  for (const held of preloads.held.values()) resolveAdopted(held)
  preloads.held.clear()
  preloads.inFlightSettles.clear()
  for (const pending of preloads.pendingRealms) Deferred.doneUnsafe(pending.done, Effect.void)
  preloads.pendingRealms.clear()
}
