/**
 * The dedicated workers of a page restored from the back/forward cache. Firefox 158 announces one still running just
 * before its page's window, naming no owner. It is held, unreported, until `script.getRealms` names the owner: with
 * the restored page's tree, its iframes' with the frames' realms, and, for a restore that ends any other way, once it
 * has ended.
 */
import * as Effect from "effect/Effect"
import type * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Script from "../../bidi-protocol/Script.ts"
import * as Preloads from "./preloads.ts"
import type { NavigableEntry, State } from "./state.ts"

const restoring = (state: State) => Array.from(state.navigables.values()).some((each) => each.restoring !== undefined)

/** Whether a worker announced with no owner is to be held, as a page being restored may turn out to own it. */
export const hold = (state: State, info: Script.RealmInfo, received: number | undefined): boolean => {
  if (info.type !== "dedicated-worker" || info.owners.length > 0 || !restoring(state)) return false
  state.ownerlessWorkers.set(info.realm, { info, received })
  return true
}

/**
 * Reads the restored page's realms, if a worker is waiting for its owner. Only for a page whose window has been
 * announced: Firefox gives a window it has no handler for yet one without the session's subscriptions.
 */
export const read = (state: State, navigable: NavigableEntry) =>
  Effect.suspend(() => {
    const session = state.root()
    return state.ownerlessWorkers.size === 0 || typeof session.sendSequenced !== "function"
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
 * Once a restoration has ended, reports the workers still held: with the owner the page's realms name, or, where none
 * does and no other page is being restored, as announced, with no owner.
 */
export const settle = Effect.fnUntraced(function*(state: State, navigable: NavigableEntry) {
  // The restored frames' realms are being read, which name their workers
  yield* Preloads.awaitRealms(state, { _tag: "Browser" })
  if (state.ownerlessWorkers.size === 0) return
  const announced = Array.from(state.realms.values()).some((realm) =>
    realm.navigable === navigable && !realm.ended && realm.world._tag === "Main"
  )
  if (!navigable.removed && announced) yield* Preloads.realmsOf(state, [navigable.bidi])
  yield* state.buffer.run(() => {
    if (restoring(state)) return
    for (const { info, received } of Array.from(state.ownerlessWorkers.values())) {
      Preloads.announce(state, info, received)
    }
  })
})
