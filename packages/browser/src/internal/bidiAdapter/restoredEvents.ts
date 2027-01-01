/**
 * What Firefox reports of a restored page's documents before the adapter has them. Firefox 158 restores a page from
 * its back/forward cache without a `browsingContext.navigationCommitted`, so the adapter commits the restored document
 * itself, once the traversal is answered, and adds its frames from the page's tree. Until then these are held:
 *
 * - The page's own history updates, on its restoration, since applied then they would act on the document being left.
 * - `browsingContext` events about contexts the model doesn't hold, as the cached frames only the tree lists, once the
 *   browser has replaced the page's document.
 * - What those frames' documents announce and say: their realms, what is logged and thrown in them, the end of one of
 *   those realms, and the workers that name them as owner, with the frames' commits. Firefox sends these once, some
 *   before it has ended the departing document's realm, so they are held from the time the traversal is sent. A worker
 *   still running as the page was left is announced with no owner, and held by `ownerlessWorkers.ts` instead.
 *
 * All but the first share one queue on the state, in the order received, since any page under traversal may turn out
 * to own them. It holds a bounded number of logged and thrown messages, as a page can send them without end and a
 * traversal can stay pending for long; the other events aren't limited, since a frame may never answer without its
 * realm or commit. A frame the model learns of meanwhile is added at once.
 */
import type * as Script from "../../bidi-protocol/Script.ts"
import type { DocumentEntry, HeldEvent, NavigableEntry, State } from "./state.ts"
import * as Tree from "./tree.ts"
import * as Windows from "./windows.ts"

/** Folds an event through the fold's handlers, as `register` was last given them. */
let apply: (state: State, method: string, params: unknown, received: number | undefined) => void = () => {}

/** Gives the fold's handlers, through which held events are applied. */
export const register = (fold: typeof apply) => {
  apply = fold
}

/**
 * Whether the browser has replaced a navigable's current document: a main realm has come for the navigable since the
 * document took its own (Firefox creates it before the commit), or the document's main realm was destroyed.
 */
export const replaced = (document: DocumentEntry) =>
  document.navigable.pendingRealms.some((realm) => !realm.ended && realm.world._tag === "Main") ||
  (document.hadMainRealm &&
    !Array.from(document.realms).some((realm) => !realm.ended && realm.world._tag === "Main"))

const historyUpdates = new Set(["browsingContext.fragmentNavigated", "browsingContext.historyUpdated"])

// A prompt blocks the page until it is answered, and a download belongs to its context, committed or not
const applied = /^browsingContext\.(userPrompt|download)/

/** Whether a page is under a traversal whose document the browser has replaced, so events for it are held. */
const holding = (page: NavigableEntry) =>
  page.restoring !== undefined && page.document !== undefined && replaced(page.document)

const holdingAny = (state: State) => Array.from(state.navigables.values()).some(holding)

/** Whether any page has a traversal that may restore it, so what unknown frames' documents send is held. */
const restoringAny = (state: State) =>
  Array.from(state.navigables.values()).some((navigable) => navigable.restoring !== undefined)

/**
 * The most messages (`log.entryAdded`) held at once, past which the oldest is dropped. Other events don't count.
 * Firefox keeps 1,000 console calls a window.
 */
export const heldLimit = 10_000

/** What a held event is read for. */
interface Params {
  readonly context?: string | undefined
  readonly parent?: string | null | undefined
  readonly realm?: string | undefined
  readonly type?: string | undefined
  readonly owners?: ReadonlyArray<string> | undefined
  readonly source?: { readonly realm: string; readonly context?: string | undefined } | undefined
}

/** Whether an event is one the documents of frames not yet held send, or their commit. */
const fromDocuments = (method: string) =>
  method.startsWith("script.realm") || method === "log.entryAdded" ||
  method === "browsingContext.navigationCommitted"

const unknownContext = (state: State, context: string | undefined) =>
  context !== undefined && !state.navigables.has(context) && !Windows.tracks(state, context)

const heldRealm = (state: State, realm: string | undefined) =>
  state.unknownEvents.some((event) =>
    event.method === "script.realmCreated" && (event.params as Params).realm === realm
  )

/** Whether a `script` or `log` event is about a frame not held, or names a realm that is itself held. */
const aboutUnknown = (state: State, method: string, params: Params) => {
  switch (method) {
    case "script.realmCreated":
      return params.type === "window"
        ? unknownContext(state, params.context)
        : params.type === "dedicated-worker" && heldRealm(state, params.owners?.[0])
    case "script.realmDestroyed":
      return heldRealm(state, params.realm)
    case "log.entryAdded":
      return unknownContext(state, params.source?.context) || heldRealm(state, params.source?.realm)
    default:
      return false
  }
}

/** Makes room for one more message, dropping the oldest once as many as the limit are held. */
const dropOldestMessage = (events: Array<HeldEvent>) => {
  let oldest = -1
  let messages = 0
  for (let index = 0; index < events.length; index++) {
    if (events[index]!.method !== "log.entryAdded") continue
    if (oldest < 0) oldest = index
    messages++
  }
  if (messages >= heldLimit) events.splice(oldest, 1)
}

/** Queues an event. */
const queue = (state: State, event: HeldEvent) => {
  // A shorter queue can't hold the limit, so nothing is counted
  if (event.method === "log.entryAdded" && state.unknownEvents.length >= heldLimit) {
    dropOldestMessage(state.unknownEvents)
  }
  state.unknownEvents.push(event)
}

/**
 * The navigable an event concerns: for a `contextCreated` of a frame not yet held, its parent, and for a worker or
 * what one logs, its owner's.
 */
const concerned = (state: State, method: string, params: unknown) => {
  const { context, owners, parent, realm, source, type } = params as Params
  const ofRealm = (id: string | undefined) => {
    const entry = state.realms.get(id as Script.Realm)
    return entry === undefined ? undefined : entry.navigable ?? state.workerPages.get(entry)
  }
  switch (method) {
    case "script.realmCreated":
      return type === "window" ? state.navigables.get(context!) : ofRealm(owners?.[0])
    case "script.realmDestroyed":
      return ofRealm(realm)
    case "log.entryAdded":
      return state.navigables.get(source!.context!) ?? ofRealm(source!.realm)
    default:
      return state.navigables.get(context!) ??
        (method === "browsingContext.contextCreated" ? state.navigables.get(parent!) : undefined)
  }
}

/**
 * Holds an event that can't be applied before a restored document is committed and its frames added. Returns whether
 * it was held.
 */
export const hold = (state: State, method: string, params: unknown, received: number | undefined): boolean => {
  if (state.replaying) return false
  const event: HeldEvent = { method, params, received }
  if (method.startsWith("script.") || method === "log.entryAdded") {
    if (!restoringAny(state) || !aboutUnknown(state, method, params as Params)) return false
    queue(state, event)
    return true
  }
  if (!method.startsWith("browsingContext.") || applied.test(method)) return false
  const { context, parent } = params as { readonly context: string; readonly parent?: string | null | undefined }
  const created = method === "browsingContext.contextCreated"
  if (created && (parent === null || parent === undefined)) return false
  // Blank tabs, and contexts parked as possible ones, are no page's frames, and their ends can't wait
  if (Windows.tracks(state, context) || (created && Windows.tracks(state, parent!))) return false
  const known = concerned(state, method, params)
  if (known === undefined) {
    if (!(fromDocuments(method) ? restoringAny(state) : holdingAny(state))) return false
    queue(state, event)
    return true
  }
  if (known.page !== known || !historyUpdates.has(method) || !holding(known)) return false
  known.restoring!.held.push(event)
  return true
}

/** Marks a frame added while its page's restored document is still to be committed as that document's. */
export const frameAdded = (frame: NavigableEntry) => {
  if (frame.parent !== undefined && frame.parent === frame.page && holding(frame.page)) {
    frame.page.restoring!.created.add(frame)
  }
}

/** Keeps a frame that ended during a restore from being added back by a tree read before it ended. */
export const frameEnded = (frame: NavigableEntry) => {
  frame.page.restoring?.destroyed.add(frame.bidi)
}

/** Applies held events through their handlers, in order, without holding them again. */
const replay = (state: State, events: ReadonlyArray<HeldEvent>) => {
  state.replaying = true
  try {
    for (const event of events) apply(state, event.method, event.params, event.received)
  } finally {
    state.replaying = false
  }
}

/**
 * Applies what ended restorations released, which goes before any later event, and what is queued that no traversal
 * holds any longer.
 */
export const drain = (state: State) => {
  if (state.replaying) return
  if (state.releasedEvents.length > 0) replay(state, state.releasedEvents.splice(0))
  if (state.unknownEvents.length === 0 || holdingAny(state)) return
  if (!restoringAny(state)) return replay(state, state.unknownEvents.splice(0))
  // A traversal not yet seen to restore holds what documents send, and no other event about a context
  const free: Array<HeldEvent> = []
  let write = 0
  for (const event of state.unknownEvents) {
    if (fromDocuments(event.method)) state.unknownEvents[write++] = event
    else free.push(event)
  }
  state.unknownEvents.length = write
  replay(state, free)
}

/**
 * Releases what a restoration holds as it ends. It is applied once the step ending it is done, as an ordinary commit
 * must be applied first, and a restored page's frames added.
 */
export const release = (state: State, held: Array<HeldEvent>) => {
  if (held.length === 0 && state.unknownEvents.length === 0) return
  state.releasedEvents.push(...held.splice(0))
  state.buffer.later(state.buffer.run(() => drain(state)))
}

/**
 * Gives a frame's listed document the realms waiting for a commit the page's tree already covers: the frame changed
 * document before the tree was read. The listed document is not the restored one then.
 */
const committedBeforeTree = (state: State, params: unknown) => {
  const frame = concerned(state, "browsingContext.navigationCommitted", params)
  const document = frame?.document
  if (frame === undefined || document === undefined) return
  document.restored = false
  for (const realm of frame.pendingRealms.splice(0)) {
    if (!realm.ended) Tree.addWindowRealm(state, realm, document)
  }
}

/**
 * Applies what was held for a restore whose document has committed: the page's history updates, then, once its frames
 * are added from a tree read at `tree.received`, the queued events that turn out to be about them. The tree covers
 * the `browsingContext` events received by then, but holds no realm or message. Events about other contexts stay
 * queued.
 */
export const applyRestored = (
  state: State,
  page: NavigableEntry,
  held: ReadonlyArray<HeldEvent>,
  tree: { readonly received: number } | undefined
) => {
  replay(state, held)
  // One at a time, as each may make the events that follow it the page's too
  for (const event of state.unknownEvents.splice(0)) {
    if (concerned(state, event.method, event.params)?.page !== page) state.unknownEvents.push(event)
    else if (
      !event.method.startsWith("browsingContext.") || tree === undefined || event.received === undefined ||
      event.received > tree.received
    ) {
      replay(state, [event])
    } else if (event.method === "browsingContext.navigationCommitted") {
      committedBeforeTree(state, event.params)
    }
  }
}
