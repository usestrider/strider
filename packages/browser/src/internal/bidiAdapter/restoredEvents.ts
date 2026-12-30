/**
 * What Firefox reports of a restored page's document before the adapter has committed it. Firefox 158 restores a page
 * from its back/forward cache without a `browsingContext.navigationCommitted`, so the adapter commits the restored
 * document itself, once the traversal is answered. Until then, the page's history updates and everything about its
 * frames are held on the restoration: applied then, they would act on the document being left, or name frames the
 * model doesn't hold yet. They are applied once the restored document is committed, or once the restoration ends
 * another way.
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

/**
 * Holds a `browsingContext` event for each page under a traversal whose document the browser has replaced, when it is
 * the page's history update or concerns one of its frames, one the model doesn't hold included. Returns whether it
 * was held.
 */
export const hold = (state: State, method: string, params: unknown, received: number | undefined): boolean => {
  if (state.replaying || !method.startsWith("browsingContext.") || applied.test(method)) return false
  const { context, parent } = params as { readonly context: string; readonly parent?: string | null | undefined }
  const created = method === "browsingContext.contextCreated"
  if (created && (parent === null || parent === undefined)) return false
  // Blank tabs, and contexts parked as possible ones, are no page's frames, and their ends can't wait
  if (Windows.tracks(state, context) || (created && Windows.tracks(state, parent!))) return false
  const known = state.navigables.get(context) ?? (created ? state.navigables.get(parent!) : undefined)
  const event: HeldEvent = { method, params, received, applied: false }
  let held = false
  for (const page of state.navigables.values()) {
    const restoring = page.restoring
    if (restoring === undefined || page.document === undefined || !replaced(page.document)) continue
    if (known !== undefined && (known.page !== page || (known === page && !created && !historyUpdates.has(method)))) {
      continue
    }
    restoring.held.push(event)
    held = true
  }
  return held
}

/** Applies held events through their handlers, in order. One already applied for another page isn't again. */
const replay = (state: State, events: ReadonlyArray<HeldEvent>) => {
  state.replaying = true
  try {
    for (const event of events) {
      if (event.applied) continue
      const { context } = event.params as { readonly context: string }
      const known = state.navigables.has(context)
      apply(state, event.method, event.params, event.received)
      event.applied = known || state.navigables.has(context)
    }
  } finally {
    state.replaying = false
  }
}

/** Applies what ended restorations released, which goes before any later event. */
export const drain = (state: State) => {
  if (!state.replaying && state.releasedEvents.length > 0) replay(state, state.releasedEvents.splice(0))
}

/**
 * Releases what a restoration holds as it ends. It is applied once the step ending it is done, as an ordinary commit
 * must be applied first.
 */
export const release = (state: State, held: Array<HeldEvent>) => {
  if (held.length === 0) return
  state.releasedEvents.push(...held.splice(0))
  state.buffer.later(state.buffer.run(() => drain(state)))
}

/**
 * Applies what was held for a restore whose document has committed, with its frames added from a tree read at
 * `tree.received`: a frame's events received by then are already in the tree, and the page's always apply.
 */
export const applyRestored = (
  state: State,
  page: NavigableEntry,
  held: ReadonlyArray<HeldEvent>,
  tree: { readonly received: number } | undefined
) =>
  replay(
    state,
    held.filter((event) =>
      tree === undefined || event.received === undefined || event.received > tree.received ||
      (historyUpdates.has(event.method) && (event.params as { readonly context: string }).context === page.bidi)
    )
  )
