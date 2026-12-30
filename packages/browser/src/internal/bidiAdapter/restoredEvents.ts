/**
 * What Firefox reports of a restored page's document before the adapter has committed it. Firefox 158 restores a page
 * from its back/forward cache without a `browsingContext.navigationCommitted`, so the adapter commits the restored
 * document itself, once the traversal is answered. Until then two kinds of event are held: the page's own history
 * updates, on its restoration, since applied then they would act on the document being left; and events about contexts
 * the model doesn't hold, as the cached frames only the page's tree lists, in one queue on the state, since any page
 * under traversal may turn out to own them. A frame the model learns of meanwhile is added at once.
 */
import type { DocumentEntry, HeldEvent, NavigableEntry, State } from "./state.ts"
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

/** The navigable an event concerns: for a `contextCreated` of a frame not yet held, its parent. */
const concerned = (state: State, method: string, params: unknown) => {
  const { context, parent } = params as { readonly context: string; readonly parent?: string | null | undefined }
  return state.navigables.get(context) ??
    (method === "browsingContext.contextCreated" ? state.navigables.get(parent!) : undefined)
}

/**
 * Holds a `browsingContext` event that can't be applied before a restored document is committed: a history update of
 * a page under such a traversal, or, while any page is under one, an event about a context the model doesn't hold.
 * Returns whether it was held.
 */
export const hold = (state: State, method: string, params: unknown, received: number | undefined): boolean => {
  if (state.replaying || !method.startsWith("browsingContext.") || applied.test(method)) return false
  const { context, parent } = params as { readonly context: string; readonly parent?: string | null | undefined }
  const created = method === "browsingContext.contextCreated"
  if (created && (parent === null || parent === undefined)) return false
  // Blank tabs, and contexts parked as possible ones, are no page's frames, and their ends can't wait
  if (Windows.tracks(state, context) || (created && Windows.tracks(state, parent!))) return false
  const known = concerned(state, method, params)
  const event: HeldEvent = { method, params, received }
  if (known === undefined) {
    if (!holdingAny(state)) return false
    state.unknownEvents.push(event)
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
 * Applies what ended restorations released, which goes before any later event, and the queue of events about contexts
 * not held, once no page is under a traversal that holds them.
 */
export const drain = (state: State) => {
  if (state.replaying) return
  if (state.releasedEvents.length > 0) replay(state, state.releasedEvents.splice(0))
  if (state.unknownEvents.length > 0 && !holdingAny(state)) replay(state, state.unknownEvents.splice(0))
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
 * Applies what was held for a restore whose document has committed: the page's history updates, then, once its frames
 * are added from a tree read at `tree.received`, the queued events that turn out to be about them. Those received by
 * then are already in the tree. Events about other contexts stay queued.
 */
export const applyRestored = (
  state: State,
  page: NavigableEntry,
  held: ReadonlyArray<HeldEvent>,
  tree: { readonly received: number } | undefined
) => {
  replay(state, held)
  // One at a time, as a frame's creation makes the events that follow it the page's too
  for (const event of state.unknownEvents.splice(0)) {
    if (concerned(state, event.method, event.params)?.page !== page) state.unknownEvents.push(event)
    else if (tree === undefined || event.received === undefined || event.received > tree.received) {
      replay(state, [event])
    }
  }
}
