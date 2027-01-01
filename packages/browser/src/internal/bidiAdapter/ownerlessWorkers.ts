/**
 * The dedicated workers Firefox 158 announces naming no owner: one still running as a session subscribes, before every
 * window realm, and one still running in a page restored from the back/forward cache, just before that page's window.
 * Such a worker is held, unreported, until `script.getRealms` names the owner.
 *
 * One announced while connecting is named from every page's and iframe's realms, once the tree is known and before the
 * connect ends (`adopt`). One announced during a restore is named with the restored page's tree, its iframes' with the
 * frames' realms, and, for a restore that ends any other way, once it has ended. Each records the pages that may own
 * it: those being restored as it was announced. A page is one until its restore has ended and its realms, and its
 * iframes', have been read, or it is gone.
 *
 * A worker none of them names is forgotten, unreported, as no page or context would list it; realms read later that
 * name its owner report it.
 */
import * as Effect from "effect/Effect"
import type * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Script from "../../bidi-protocol/Script.ts"
import * as Preloads from "./preloads.ts"
import type { NavigableEntry, OwnerlessWorker, State } from "./state.ts"

/** Whether a held worker may be `page`'s. */
export const mayOwn = (state: State, page: NavigableEntry): boolean =>
  Array.from(state.ownerlessWorkers.values()).some((worker) => worker.candidates.has(page))

/** The held workers that may be `page`'s. */
export const heldFor = (state: State, page: NavigableEntry): ReadonlyArray<OwnerlessWorker> =>
  Array.from(state.ownerlessWorkers.values()).filter((worker) => worker.candidates.has(page))

/**
 * Whether a worker announced with no owner is to be held, as a page the connection is finding, or one being restored,
 * may turn out to own it.
 */
export const hold = (state: State, info: Script.RealmInfo): boolean => {
  if (info.type !== "dedicated-worker" || info.owners.length > 0) return false
  // One announced again keeps its pages
  if (state.ownerlessWorkers.has(info.realm)) return true
  const candidates = new Set(Array.from(state.navigables.values()).filter((each) => each.restoring !== undefined))
  if (candidates.size === 0 && !state.adopting) return false
  state.ownerlessWorkers.set(info.realm, { realm: info.realm, candidates })
  return true
}

/**
 * Reads the restored page's realms, if a worker that may be the page's is waiting for its owner. Only for a page
 * whose window has been announced: Firefox gives a window it has no handler for yet one without the session's
 * subscriptions.
 */
export const read = (state: State, navigable: NavigableEntry) =>
  Effect.suspend(() => {
    const session = state.root()
    return !mayOwn(state, navigable) || typeof session.sendSequenced !== "function"
      ? Effect.succeed(undefined)
      : session.sendSequenced(
        Script.getRealms({ context: navigable.bidi as BrowsingContext.BrowsingContext })
      ).pipe(Effect.orElseSucceed(() => undefined))
  })

/** Reports the held workers whose owner the model has, from the page's realms as `read` returned them. */
export const name = (
  state: State,
  realms: { readonly received: number; readonly result: Script.GetRealmsResult } | undefined
) => {
  for (const info of realms?.result.realms ?? []) {
    if (info.type !== "dedicated-worker" || !state.ownerlessWorkers.has(info.realm)) continue
    // An iframe's worker waits for its frame's realm
    const owner = info.owners[0]
    if (
      owner !== undefined &&
      (state.realms.has(owner) || state.realmAliases.has(owner) || state.displacedRealms.has(owner))
    ) Preloads.announce(state, info, realms!.received)
  }
}

/**
 * Once a restoration has ended, reads what may still name the owners of the workers it held, then rules the page out
 * for those. One left with no page that may own it is forgotten. Workers held since are a later traversal's.
 */
export const settle = Effect.fnUntraced(function*(
  state: State,
  navigable: NavigableEntry,
  workers: ReadonlyArray<OwnerlessWorker>
) {
  // The restored frames' realms are being read, which name their workers
  yield* Preloads.awaitRealms(state, { _tag: "Browser" })
  const held = () => workers.filter((worker) => state.ownerlessWorkers.get(worker.realm) === worker)
  if (held().length === 0) return
  const announced = Array.from(state.realms.values()).some((realm) =>
    realm.navigable === navigable && !realm.ended && realm.world._tag === "Main"
  )
  if (!navigable.removed && announced) yield* Preloads.realmsOf(state, [navigable.bidi])
  yield* state.buffer.run(() => {
    // Under a later traversal, whose end rules it out
    if (navigable.restoring !== undefined && !navigable.removed) return
    for (const { candidates, realm } of held()) {
      candidates.delete(navigable)
      if (candidates.size === 0) state.ownerlessWorkers.delete(realm)
    }
  })
})

/**
 * Names the owners of the workers held while connecting, from the realms of every page and iframe, then forgets those
 * none of them names. A read that fails names none of its context's.
 */
export const adopt = Effect.fnUntraced(function*(state: State) {
  const held = Array.from(state.ownerlessWorkers.values())
  if (held.length === 0) return
  yield* Preloads.realmsOf(state, Array.from(state.navigables.keys()))
  yield* state.buffer.run(() => {
    // One a restore under way may own is left for it to settle
    for (const worker of held) {
      if (state.ownerlessWorkers.get(worker.realm) === worker && worker.candidates.size === 0) {
        state.ownerlessWorkers.delete(worker.realm)
      }
    }
  })
})
