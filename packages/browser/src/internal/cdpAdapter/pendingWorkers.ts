/**
 * The dedicated workers a page already running had when it attached, which it has yet to list. Discovery names them
 * all before the connection attaches to a page; each attaches later, under the page's, a frame's or a worker's
 * auto-attach, which a blocked page doesn't answer. `page.workers` waits while any is left, and a read has no
 * deadline, so every way one can fail to be listed takes it off, and so does the end of the worker's own setup.
 */
import type { PageEntry, State, TargetEntry } from "./state.ts"

/** The target's parents, itself first, as far as discovery named them. */
function* lineage(state: State, targetId: string) {
  const seen = new Set<string>()
  let id: string | undefined = targetId
  while (id !== undefined && !seen.has(id)) {
    seen.add(id)
    yield id
    id = state.discovered.get(id)?.parent
  }
}

/** Marks a page with the workers discovery has named under it. */
export const mark = (state: State, page: PageEntry) => {
  const pending = new Set<string>()
  for (const [id, { type }] of state.discovered) {
    if (type !== "worker") continue
    for (const ancestor of lineage(state, id)) {
      if (ancestor !== page.targetId) continue
      pending.add(id)
      break
    }
  }
  if (pending.size === 0) return
  page.pendingWorkers = pending
  state.pendingWorkers.add(page)
  state.buffer.emit({ _tag: "WorkersPending", page: page.id, pending: true })
}

/** Takes the workers `done` names off the page, and clears its mark with the last. */
const remove = (state: State, page: PageEntry, done: (workerId: string) => boolean) => {
  const pending = page.pendingWorkers
  if (pending === undefined) return
  for (const id of pending) {
    if (done(id)) pending.delete(id)
  }
  if (pending.size > 0) return
  clear(state, page)
}

/** The page has no more workers to come, as when it navigates to a new document. */
export const clear = (state: State, page: PageEntry) => {
  if (page.pendingWorkers === undefined) return
  page.pendingWorkers = undefined
  state.pendingWorkers.delete(page)
  state.buffer.emit({ _tag: "WorkersPending", page: page.id, pending: false })
}

/**
 * The page waits for this worker no longer: it has just listed it, or the worker's setup is over without it, as where
 * each command of it went unanswered. Called after the fact that lists a worker, so the read that waited finds it.
 */
export const stopWaiting = (state: State, target: TargetEntry) => {
  if (target.page !== undefined) remove(state, target.page, (id) => id === target.targetId)
}

/** A worker or iframe that ended, or a worker found not to be listed, with every worker under it. */
export const ended = (state: State, targetId: string) => {
  for (const page of state.pendingWorkers) {
    remove(state, page, (id) => {
      for (const each of lineage(state, id)) {
        if (each === targetId) return true
      }
      return false
    })
  }
}

/**
 * `parent` has its `setAutoAttach` reply, and the attaches sent before it have folded: a worker or iframe under it
 * that didn't attach never will, as one of a document in the back/forward cache.
 */
export const answered = (state: State, parent: TargetEntry) => {
  const page = parent.page
  if (page === undefined) return
  remove(state, page, (id) => {
    let child: string | undefined
    for (const each of lineage(state, id)) {
      if (each === parent.targetId) {
        if (child === undefined) return false
        const attached = state.targetsById.get(child)
        // A cached worker reports no realm until its document is restored
        // One still being placed is waited for (`placeWorker` in `targets.ts`)
        return attached === undefined || (attached.cached === true && attached.placing !== true)
      }
      child = each
    }
    return false
  })
}
