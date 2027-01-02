/**
 * The navigable tree as BiDi reports it: user contexts, navigables, documents, realms and navigations, added and
 * ended, with the facts each change makes. Firefox creates a new document's realm before `navigationCommitted`, so
 * a replacement main realm and its sandboxes are held for the next commit, which attaches only origin-eligible
 * pending realms and retains only origin-eligible old realms when no replacement is proved, unless nothing could
 * commit another document, when a pending main realm replaces the old realms in the same document (`regainWindow`)
 * or pending same-origin sandboxes are promoted back into the live document (`reclaimPendingSandboxes`) after
 * checking any buffered messages against what the page has reported.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Script from "../../bidi-protocol/Script.ts"
import * as ConsoleMessage from "../../ConsoleMessage.ts"
import type * as PageNavigation from "../../PageNavigation.ts"
import * as L1Target from "../../Target.ts"
import type * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as SetupWait from "../setupWait.ts"
import * as Urls from "../urls.ts"
import * as WorldNames from "../worldNames.ts"
import * as Carry from "./carry.ts"
import * as Cleanup from "./cleanup.ts"
import { applyCache } from "./declare.ts"
import * as HostBridge from "./hostBridge.ts"
import * as OwnerlessWorkers from "./ownerlessWorkers.ts"
import * as Preloads from "./preloads.ts"
import * as RestoredEvents from "./restoredEvents.ts"
import {
  type CacheHold,
  type ContextEntry,
  type DisplacedRealm,
  type DocumentEntry,
  doubt,
  type HeldCommand,
  type HeldEvent,
  type NavigableEntry,
  type NavigationEntry,
  type PastDocument,
  type RealmEntry,
  reportMessage,
  settleChallenge,
  stampedBefore,
  type State
} from "./state.ts"
import * as SystemAccess from "./systemAccess.ts"
import * as Windows from "./windows.ts"

// ── Ending things ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * Ends the reload past the cache holding the navigable's cache bypassed, if `owns` it: true when one ended. The
 * cache behavior it leaves is owed until a `restoreCache` started after it completes.
 */
export const endCacheHold = (
  state: State,
  navigable: NavigableEntry,
  owns: (hold: CacheHold) => boolean = () => true
): boolean => {
  const hold = state.cache.reloads.get(navigable.bidi)
  if (hold === undefined || !owns(hold)) return false
  state.cache.reloads.delete(navigable.bidi)
  state.cache.ended++
  return true
}

/**
 * Sets the cache behavior the declarations say, and once it is in force records the holds ended before it as
 * restored. One that fails or is interrupted records nothing, so the next navigation command restores it again.
 */
export const restoreCache = (state: State) =>
  Effect.suspend(() => {
    const through = state.cache.ended
    return Effect.andThen(
      applyCache(state),
      Effect.sync(() => {
        if (through > state.cache.restored) state.cache.restored = through
      })
    )
  })

/**
 * Ends the hold from the fold, and returns the page to what its declarations say once the fold is delivered. A
 * navigation command Strider sends waits for that first (`settleCache`), so it never starts under a hold that ended.
 */
export const releaseCacheHold = (state: State, navigable: NavigableEntry, owns?: (hold: CacheHold) => boolean) => {
  if (!endCacheHold(state, navigable, owns)) return
  state.buffer.later(
    restoreCache(state).pipe(
      Effect.catch((error) =>
        Cleanup.sessionEnded(error) ? Effect.void : Effect.logWarning(
          `BiDi could not restore the cache behavior of ${navigable.bidi} after a reload past the cache`,
          error
        )
      )
    )
  )
}

/**
 * Before a navigation command: ends the page's hold, which the navigation replaces, and restores the cache behavior
 * every ended hold leaves unless it is known in force.
 */
export const settleCache = (state: State, navigable: NavigableEntry) =>
  Effect.suspend(() => {
    endCacheHold(state, navigable)
    return state.cache.restored < state.cache.ended ? Kit.protocol(restoreCache(state)) : Effect.void
  })

/**
 * The id a navigable not yet known will take, so a popup listed before its opener can name it, held for as long as
 * a popup that names it is open.
 */
const reserveId = (state: State, context: string, popup: L1Target.NavigableId): L1Target.NavigableId => {
  const known = state.reservedIds.get(context)
  if (known !== undefined) {
    known.popups.add(popup)
    return known.id
  }
  const id = state.ids.navigable()
  state.reservedIds.set(context, { id, popups: new Set([popup]) })
  return id
}

/** Releases the ids a removed popup held for an opener that never came. */
const releaseReserved = (state: State, popup: L1Target.NavigableId) => {
  for (const [context, reserved] of state.reservedIds) {
    reserved.popups.delete(popup)
    if (reserved.popups.size === 0) state.reservedIds.delete(context)
  }
}

/**
 * Cancels the pending restoration: releases only the reservation it owns, and marks the navigable ambiguous, since
 * the cancelled traversal may still produce a realm that a later traversal could not tell from its own.
 */
export const cancelRestoration = (navigable: NavigableEntry) => {
  if (navigable.restoring === undefined) return
  if (navigable.restoring.byPage !== true) navigable.restorationAmbiguous = true
  finishRestoration(navigable)
}

/**
 * Releases the pending restoration's reservation without marking the navigable ambiguous: for a restoration whose
 * own navigation ended in the same document, or was refused, which has no realm left to produce. Other endings cancel
 * it, since a failed navigation's error page may still commit.
 */
const finishRestoration = (navigable: NavigableEntry) => {
  const restoring = navigable.restoring
  if (restoring === undefined) return
  // Releasing it resumes a traversal waiting on an iframe, which may give up the record itself
  restoring.release()
  restoring.keptDocument = true
  Kit.unexpect(navigable.expected, restoring.navigation)
  navigable.restoring = undefined
}

/** Ends a displaced realm's deferred workers with `reason` and forgets the displaced entry and its aliases. */
export const endDisplaced = (state: State, displaced: DisplacedRealm, reason: L1Target.CloseReason): void => {
  for (const bidi of displaced.bidis) {
    if (state.displacedRealms.get(bidi) === displaced) state.displacedRealms.delete(bidi)
  }
  displaced.document.displaced.delete(displaced)
  for (const worker of Array.from(displaced.workers)) {
    worker.displacedOwner = undefined
    removeRealm(state, worker, reason)
  }
  displaced.workers.clear()
}

const endDocumentDisplaced = (state: State, document: DocumentEntry, reason: L1Target.CloseReason): void => {
  for (const displaced of Array.from(document.displaced)) endDisplaced(state, displaced, reason)
}

/**
 * Retires an unended realm of its navigable's current document when a `NoSuchFrame` rejection arrives while a live
 * same-origin main realm is held pending for an in-flight navigation: true when it did. The realm itself leaves
 * `state.realms` and `document.realms`, but its dedicated workers stay open on the document until the navigation
 * resolves (handed to the new main realm by `regainWindow` if the document stays, or ended on commit, navigable
 * removal, explicit `script.realmDestroyed`, or when no pending same-origin main realm remains).
 */
export const displaceRealm = (state: State, realm: RealmEntry): boolean => {
  if (realm.ended) return false
  const navigable = realm.navigable
  if (navigable === undefined || navigable.removed) return false
  const document = navigable.document
  if (document === undefined || !document.realms.has(realm)) return false
  const main = realm.world._tag === "Main"
  if (!main && realm.workers.size === 0) return false
  if (
    !navigable.pendingRealms.some((pending) =>
      !pending.ended && pending.world._tag === "Main" && pending.origin === realm.origin
    )
  ) return false
  const bidis = new Set<Script.Realm>([realm.bidi, ...realm.aliases])
  for (const alias of realm.aliases) {
    if (state.realmAliases.get(alias) === realm) state.realmAliases.delete(alias)
  }
  realm.aliases.clear()
  const ids = new Set<L1Target.RealmId>([realm.id, ...realm.aliasIds])
  for (const id of realm.aliasIds) {
    if (state.regainedIds.get(id) === realm) state.regainedIds.delete(id)
  }
  realm.aliasIds.clear()
  const workers = new Set(realm.workers)
  const displaced: DisplacedRealm = {
    bidi: realm.bidi,
    bidis,
    ids,
    document,
    origin: realm.origin,
    main,
    workers,
    hadWorker: realm.hadWorker === true
  }
  for (const worker of workers) {
    worker.owner = undefined
    worker.displacedOwner = displaced
  }
  realm.workers.clear()
  document.displaced.add(displaced)
  if (main) document.displacedMain = true
  for (const bidi of bidis) state.displacedRealms.set(bidi, displaced)
  removeRealm(state, realm, new L1Target.RealmDestroyed({}))
  return true
}

/**
 * Removes a realm; one still pending, created and destroyed before its document committed, is never reported. The
 * dedicated workers it started, and theirs, end first, for its reason: they can't outlive it, and Firefox can send no
 * `script.realmDestroyed` for one, as when a cross-site frame is removed, or its page goes to another site while the
 * worker's script loads. One sent later finds no realm. A commit that replaces a window's document ends its workers
 * sooner, without removing the window's realm (`replaceDocument`).
 */
export const removeRealm = (state: State, realm: RealmEntry, reason: L1Target.CloseReason): void => {
  let removed = false
  let wasPending = false
  Kit.removeRealm(state.buffer, realm, reason, (realm) => {
    removed = true
    if (realm.navigable !== undefined) realm.navigable.page.losses++
    realm.heldMessages.clear()
    for (const worker of Array.from(realm.workers)) removeRealm(state, worker, reason)
    for (const alias of realm.aliases) {
      if (state.realmAliases.get(alias) === realm) state.realmAliases.delete(alias)
    }
    realm.aliases.clear()
    for (const id of realm.aliasIds) {
      if (state.regainedIds.get(id) === realm) state.regainedIds.delete(id)
    }
    realm.aliasIds.clear()
    realm.owner?.workers.delete(realm)
    realm.displacedOwner?.workers.delete(realm)
    realm.displacedOwner = undefined
    state.realms.delete(realm.bidi)
    state.realmsById.delete(realm.id)
    state.workerPages.delete(realm)
    realm.navigable?.document?.realms.delete(realm)
    const pending = realm.navigable?.pendingRealms.indexOf(realm) ?? -1
    if (pending >= 0) {
      wasPending = true
      const navigable = realm.navigable!
      // `navigable.restoring` observes only pending main realms; destroying an unrelated pending sandbox must not
      // cancel an independent history traversal.
      if (realm.world._tag === "Main") cancelRestoration(navigable)
      navigable.pendingRealms.splice(pending, 1)
      const document = navigable.document
      if (realm.world._tag === "Main" && document !== undefined && document.displaced.size > 0) {
        for (const displaced of Array.from(document.displaced)) {
          if (
            !navigable.pendingRealms.some((other) =>
              !other.ended && other.world._tag === "Main" && other.origin === displaced.origin
            )
          ) {
            endDisplaced(state, displaced, reason)
          }
        }
      }
    }
    for (const ended of state.realmEnds) ended(realm, reason)
  })
  if (removed && realm.navigable !== undefined) {
    // When a pending realm leaves `pendingRealms`, an unrelated realm may have been blocking `regainWindow`;
    // reconsider same-window recovery before sandbox reclamation (never when an active/displaced realm ended).
    if (wasPending) regainWindow(state, realm.navigable)
    reclaimPendingSandboxes(state, realm.navigable)
  }
}

/**
 * The navigation a command took by URL was an earlier load's: it takes an id of its own, and the command's match is
 * returned, to move elsewhere.
 */
export const giveUp = (state: State, from: NavigationEntry): Kit.Expected | undefined => {
  const guess = from.guess
  if (guess === undefined) return undefined
  from.guess = undefined
  from.id = state.ids.navigation()
  from.fromCommand = false
  state.buffer.emit({
    _tag: "NavigationStarted",
    navigation: from.id,
    navigable: from.navigable.id,
    url: Urls.reported(from.url),
    initiatedAs: "crossDocument",
    sameDocument: false
  })
  return guess.expected
}

/** Moves a command from an earlier load to `bidi`, its own, still to start. The command's id goes with it. */
export const handOver = (state: State, from: NavigationEntry, bidi: string) => {
  const expected = giveUp(state, from)
  if (expected !== undefined) from.navigable.commandNavigations.set(bidi, { ...expected, announced: true })
}

/** Ends a command on the outcome of a load that had an id of its own, which its reply then named as the command's. */
export const endAdopted = (
  state: State,
  navigable: NavigableEntry,
  expected: Kit.Expected & { readonly announced?: boolean | undefined },
  outcome: Adapter.NavigationOutcome
) => {
  const evidence = "bidi:browsingContext.navigate"
  if (expected.announced !== true) {
    state.buffer.emit({
      _tag: "NavigationStarted",
      navigation: expected.id,
      navigable: navigable.id,
      url: Urls.reported(expected.url),
      initiatedAs: expected.initiatedAs,
      sameDocument: false
    })
  }
  state.buffer.emit({ _tag: "NavigationEnded", navigation: expected.id, outcome, evidence })
  const hold = state.cache.reloads.get(navigable.bidi)
  if (hold?.navigation === expected.id) {
    if (outcome._tag === "Committed") hold.document = outcome.document
    else releaseCacheHold(state, navigable)
  }
  const commandEnd = navigable.commandEnds.get(expected.id)
  if (commandEnd !== undefined) Deferred.doneUnsafe(commandEnd, Effect.void)
}

export const endNavigation = (
  state: State,
  navigation: NavigationEntry,
  outcome: Adapter.NavigationOutcome,
  evidence: string
) => {
  let ended = false
  Kit.endNavigation(state.buffer, navigation, outcome, evidence, (navigation) => {
    ended = true
    navigation.guess = undefined
    navigation.outcome = outcome
    if (navigation.adopted !== undefined) {
      endAdopted(state, navigation.navigable, navigation.adopted, outcome)
      navigation.adopted = undefined
    }
    if (navigation.navigable.restoring?.navigation === navigation.id) {
      // A refused one traversed nothing
      if (outcome._tag === "SameDocument" || outcome._tag === "Canceled") finishRestoration(navigation.navigable)
      else cancelRestoration(navigation.navigable)
    }
    // A reload past the cache holds it until its document loads; any other outcome ends the hold
    const hold = state.cache.reloads.get(navigation.navigable.bidi)
    if (hold?.navigation === navigation.id) {
      if (outcome._tag === "Committed") hold.document = outcome.document
      else releaseCacheHold(state, navigation.navigable)
    }
    if (outcome._tag === "Failed" && Option.isNone(outcome.errorDocument)) {
      navigation.navigable.failedNavigation = {
        id: navigation.id,
        url: navigation.url,
        initiatedAs: "crossDocument",
        bidi: navigation.bidi,
        startedAt: navigation.startedAt,
        aliases: new Set(
          [...navigation.navigable.navigations].filter(([, entry]) => entry === navigation).map(([bidi]) => bidi)
        )
      }
    }
    const commandEnd = navigation.navigable.commandEnds.get(navigation.id)
    if (commandEnd !== undefined) Deferred.doneUnsafe(commandEnd, Effect.void)
    navigation.starts.clear()
    navigation.navigable.droppedStarts.delete(navigation.bidi)
    if (
      outcome._tag === "Download" || outcome._tag === "NoContent" || outcome._tag === "SameDocument" ||
      outcome._tag === "Canceled"
    ) {
      navigation.keptDocument = true
      if (navigation.start !== undefined) navigation.navigable.keptStarts.add(navigation.start)
      // The window's new realm after an earlier download can have come while this one was in flight
      regainWindow(state, navigation.navigable)
    }
    // Outstanding commands and their unresolved terminal correlations still need this identity.
    if (navigation.navigable.navigationCommands.size > 0 || navigation.navigable.pendingTerminals.length > 0) return
    for (const [bidi, entry] of navigation.navigable.navigations) {
      if (entry !== navigation) continue
      navigation.navigable.navigations.delete(bidi)
      if (state.navigations.get(bidi) === navigation) state.navigations.delete(bidi)
    }
  })
  // One interrupted by this navigation was replaced by it, however it ended, unless the interrupted one took over
  const interrupted = navigation.overlaps
  if (
    ended && interrupted?.interrupted?.by === navigation &&
    !(outcome._tag === "Superseded" && outcome.by === interrupted.id)
  ) endNavigation(state, interrupted, { _tag: "Superseded", by: navigation.id }, evidence)
  if (ended && !navigation.sameDocument) concludeHeld(state, navigation, outcome, evidence)
  if (ended) reclaimPendingSandboxes(state, navigation.navigable)
}

/** What a navigation's end means for the commands' navigations still waiting to start (`HeldCommand`). */
const concludeHeld = (
  state: State,
  navigation: NavigationEntry,
  outcome: Adapter.NavigationOutcome,
  evidence: string
) => {
  // A superseded one leaves the navigation that replaced it to decide
  if (outcome._tag === "Superseded") return
  const nothingReplaced = outcome._tag === "Failed" && navigation.interrupted !== undefined &&
    navigation.interrupted.by === undefined
  for (const held of navigation.navigable.heldCommands.values()) {
    if (!nothingReplaced) held.winner = navigation.id
    if (held.error === undefined) continue
    endHeld(
      state,
      navigation.navigable,
      held,
      nothingReplaced
        ? { _tag: "Failed", error: held.error, errorDocument: Option.none() }
        : { _tag: "Superseded", by: navigation.id },
      evidence
    )
  }
}

/**
 * The navigation ahead of a held one, which supersedes it: one that has committed or ended for a cause of its own,
 * else the newest in flight. An interrupted one may yet fail with nothing started, so it isn't ahead.
 */
export const aheadOf = (navigable: NavigableEntry, held: HeldCommand): PageNavigation.Id | undefined =>
  held.winner ??
    [...navigable.navigations.values()].findLast((entry) =>
      !entry.ended && !entry.sameDocument && entry.interrupted === undefined
    )?.id

/** A held navigation whose request a 204 or 205 ended: it had no content, however Firefox ended the request. */
export const heldNoContent = (held: HeldCommand): Adapter.NavigationOutcome | undefined =>
  (held.status === 204 || held.status === 205) && (held.dropped !== undefined || held.fetchFailed !== undefined)
    ? { _tag: "NoContent", status: held.status, response: Option.some(held.request.hop) }
    : undefined

/** Ends a held navigation, which Firefox never started. */
export const endHeld = (
  state: State,
  navigable: NavigableEntry,
  held: HeldCommand,
  outcome: Adapter.NavigationOutcome,
  evidence: string
) => {
  if (navigable.heldCommands.delete(held.expected.id)) {
    endUnstarted(state, navigable, held.expected, outcome, evidence)
  }
}

/** Ends a command's navigation that Firefox never started, reporting it started and ended. */
export const endUnstarted = (
  state: State,
  navigable: NavigableEntry,
  expected: Kit.Expected,
  outcome: Adapter.NavigationOutcome,
  evidence: string
) => {
  let waiting = Kit.unexpect(navigable.expected, expected.id)
  for (const [bidi, bound] of navigable.commandNavigations) {
    if (bound.id === expected.id) waiting = navigable.commandNavigations.delete(bidi)
  }
  if (!waiting) return
  state.buffer.emit({
    _tag: "NavigationStarted",
    navigation: expected.id,
    navigable: navigable.id,
    url: Urls.reported(expected.url),
    initiatedAs: expected.initiatedAs,
    sameDocument: false
  })
  state.buffer.emit({ _tag: "NavigationEnded", navigation: expected.id, outcome, evidence })
  if (outcome._tag === "Failed") navigable.failedNavigation = expected
  releaseCacheHold(state, navigable, (hold) => hold.navigation === expected.id)
  // No content leaves the page's document in place
  if (outcome._tag === "NoContent") regainWindow(state, navigable)
  reclaimPendingSandboxes(state, navigable)
}

/**
 * Ends a navigable and everything below it, deepest first: frames end as their page does. A page takes the
 * prompts and file choosers of its contexts with it.
 */
export const removeNavigable = (
  state: State,
  navigable: NavigableEntry,
  reason: L1Target.CloseReason,
  evidence: string
) => {
  // Updates a pending traversal holds are the page's own, applied while it is still there to report them
  navigable.restoring?.disown?.()
  return Kit.removeNavigable(state.buffer, navigable, reason, evidence, (navigable, reason) => {
    navigable.page.losses++
    cancelRestoration(navigable)
    state.cache.reloads.delete(navigable.bidi)
    if (navigable.page === navigable) Carry.dropPage(state, navigable.bidi)
    for (const [key, request] of state.requests) {
      if (request.navigable !== navigable) continue
      navigable.context.proxyAttempts?.delete(key)
      // A continue still unanswered when its page ends reports nothing: no page gets its response
      request.answering = undefined
      if (request.challenge?.pendingContinue === true) request.challenge = undefined
      // A held challenge that was already continued or never paused did arrive before the page ended
      else settleChallenge(state, request)
      // Firefox may report no end for it
      if (!Deferred.isDoneUnsafe(request.finished)) state.retire(key)
    }
    for (const [key, context] of state.siteIcons) {
      if (context === navigable.bidi) state.siteIcons.delete(key)
    }
    navigable.traversalCommands.clear()
    navigable.navigationCommands.clear()
    navigable.sentCommands.length = 0
    navigable.commandNavigations.clear()
    navigable.pendingTerminals.length = 0
    navigable.failedNavigation = undefined
    navigable.navigationAmbiguous = false
    navigable.earlyDocumentRequests.clear()
    navigable.expected.list.length = 0
    for (const [bidi, navigation] of navigable.navigations) {
      navigation.ended = true
      navigation.starts.clear()
      if (state.navigations.get(bidi) === navigation) state.navigations.delete(bidi)
    }
    navigable.navigations.clear()
    navigable.heldCommands.clear()
    state.navigables.delete(navigable.bidi)
    state.navigablesById.delete(navigable.id)
    state.mouseCapture.delete(navigable.id)
    state.touchCapture.delete(navigable.id)
    state.pointerIn.delete(navigable.id)
    state.keysIn.delete(navigable.id)
    if (navigable.document !== undefined) {
      endDocumentDisplaced(state, navigable.document, reason)
      for (const realm of Array.from(navigable.document.realms)) removeRealm(state, realm, reason)
      state.documents.delete(navigable.document.id)
      Deferred.doneUnsafe(navigable.document.left, Effect.void)
    }
    // Include pending realms and old-document realms whose destruction was delayed past replacement.
    for (const realm of Array.from(state.realms.values())) {
      if (realm.navigable === navigable) removeRealm(state, realm, reason)
    }
    if (navigable.parent !== undefined) return
    const extra = Windows.pageEnded(state, navigable.bidi)
    if (extra.length > 0) {
      state.buffer.later(Effect.forEach(extra, (tab) => Windows.close(state, tab), { discard: true }))
    }
    releaseReserved(state, navigable.id)
    state.endedPages.set(navigable.id, reason)
    for (const [id, obligation] of state.obligations) {
      if (obligation._tag !== "PausedRequest" && state.navigables.get(obligation.context) === undefined) {
        state.obligations.delete(id)
        state.buffer.emit({ _tag: "ObligationEnded", obligation: id, reason: "targetGone", evidence })
      }
    }
  })
}

// ── Documents and navigations ─────────────────────────────────────────────────────────────────────────────

/**
 * Ends what can't outlive the document a commit replaces, before the commit is reported, and returns the realms of
 * it that carry over to the next one. Firefox reports the end of an old window, its workers, and its frames after
 * the commit, or not at all. Every realm that doesn't carry over loses its dedicated workers, and theirs, but stays
 * until Firefox ends it, since its `pagehide` listeners can still log. Unless the main realm carries over, the
 * document's child frames end too. When it does, as the initial `about:blank`'s can, nothing proves the document was
 * replaced, so its frames wait for their own `browsingContext.contextDestroyed`.
 */
const replaceDocument = (
  state: State,
  navigable: NavigableEntry,
  old: DocumentEntry,
  eligible: (realm: RealmEntry) => boolean,
  kept: ReadonlySet<NavigableEntry> | undefined,
  evidence: string
): ReadonlyArray<RealmEntry> => {
  const displacedMain = old.displacedMain || Array.from(old.displaced).some((displaced) => displaced.main)
  // Pending realms eligible for this commit or a displaced main realm prove replacement: old realms may remain
  // live until after commit. Without replacement evidence Firefox can reuse the initial about:blank's realms
  // (probe 2).
  const replacement = navigable.pendingRealms.some(eligible) || displacedMain
  const carried: Array<RealmEntry> = []
  for (const realm of old.realms) {
    for (const id of realm.aliasIds) {
      if (state.regainedIds.get(id) === realm) state.regainedIds.delete(id)
    }
    realm.aliasIds.clear()
    if (!replacement && eligible(realm)) carried.push(realm)
    else {
      realm.replaced = true
      for (const worker of Array.from(realm.workers)) removeRealm(state, worker, new L1Target.RealmDestroyed({}))
    }
  }
  endDocumentDisplaced(state, old, new L1Target.RealmDestroyed({}))
  if (!carried.some((realm) => realm.world._tag === "Main")) {
    for (const child of Array.from(navigable.children)) {
      if (kept?.has(child) === true) continue
      removeNavigable(state, child, new L1Target.FrameDetached({}), evidence)
    }
  }
  return carried
}

/**
 * Commits a navigable's new document. The waiting realms of its origin join it (all of them where either origin is
 * opaque), whether or not Firefox has reported an end for an earlier one, except those in `stale`.
 */
export const commit = (
  state: State,
  navigable: NavigableEntry,
  url: string,
  origin: string,
  createdBy: Adapter.DocumentCreatedBy,
  navigation: string | undefined,
  evidence: string,
  /** Whether the document is one restored from the back/forward cache (`DocumentEntry.restored`). */
  restored?: boolean,
  /**
   * Waiting realms the window no longer lists: ids it had before, whose ends Firefox didn't report. One of the
   * document's origin doesn't join it: what it had goes to the main realm that does.
   */
  stale?: ReadonlySet<RealmEntry>
): DocumentEntry => {
  // Frames a restored page has created already are the committing document's
  const kept = navigable.restoring?.created
  cancelRestoration(navigable)
  // The page's new document may be in a browsing context of its own, which holds no key. A frame's context keeps its
  // keys across its documents
  if (navigable.parent === undefined) doubt(state.keysIn.get(navigable.id)?.get(navigable.bidi))
  navigable.restorationAmbiguous = false
  navigable.navigationAmbiguous = false
  const old = navigable.document
  const eligible = (realm: RealmEntry) =>
    !realm.ended && (origin === "null" || realm.origin === "null" || realm.origin === origin)
  const carried = old === undefined ? [] : replaceDocument(state, navigable, old, eligible, kept, evidence)
  const document: DocumentEntry = {
    createdById: "navigation" in createdBy ? createdBy.navigation : undefined,
    id: state.ids.document(),
    navigable,
    url,
    urls: new Set([url]),
    startUrl: (navigation === undefined ? undefined : state.navigations.get(navigation)?.url) ?? url,
    generation: 0,
    navigation,
    restored,
    realms: new Set(),
    displaced: new Set(),
    displacedMain: false,
    hadMainRealm: false,
    interactive: false,
    complete: false,
    left: Deferred.makeUnsafe<void>()
  }
  state.documents.set(document.id, document)
  navigable.document = document
  if (old !== undefined) navigable.page.losses++
  state.buffer.emit({
    _tag: "DocumentCommitted",
    document: document.id,
    navigable: navigable.id,
    url: Urls.reported(url),
    origin,
    // BiDi reports no frame's name
    name: Option.none(),
    createdBy,
    replaced: Option.fromUndefinedOr(old?.id),
    evidence
  })
  if (old !== undefined) {
    state.documents.delete(old.id)
    Deferred.doneUnsafe(old.left, Effect.void)
    const left: PastDocument = { id: old.id, urls: old.urls }
    navigable.past.set(old.url, left)
    navigable.started.set(old.startUrl, left)
    for (const realm of carried) {
      document.realms.add(realm)
      if (realm.world._tag === "Main") document.hadMainRealm = true
      state.buffer.emit({ _tag: "RealmDocumentAdded", realm: realm.id, document: document.id })
    }
  }
  // Realms created ahead of the commit, for this document, whether or not their ends have been reported, except the
  // `stale` ones; keep mismatched-origin realms pending until their own commit or `script.realmDestroyed`.
  const attach: Array<RealmEntry> = []
  const earlier: Array<RealmEntry> = []
  let write = 0
  for (const realm of navigable.pendingRealms) {
    if (realm.ended) continue
    if (!eligible(realm)) navigable.pendingRealms[write++] = realm
    else if (stale?.has(realm)) earlier.push(realm)
    else attach.push(realm)
  }
  navigable.pendingRealms.length = write
  const main = attach.find((realm) => realm.world._tag === "Main")
  // Before the main realm is announced, which reports what it holds
  if (main !== undefined) holdFor(main, earlier, document)
  for (const realm of attach) addWindowRealm(state, realm, document)
  if (main !== undefined) { for (const old of earlier) retireFor(state, old, main) }
  return document
}

/**
 * Moves what waiting realms logged to `main`, their window's realm now, ahead of what it holds. Each is checked under
 * its own id, so a copy Firefox sends again to `main` is reported once.
 */
const holdFor = (main: RealmEntry, earlier: ReadonlyArray<RealmEntry>, document: DocumentEntry) => {
  const held = earlier.flatMap((old) => {
    if (document.restored) old.takenOver ??= "restored"
    reportHeld(old, document.navigable.page)
    return old.held.splice(0).map((fact) =>
      fact._tag === "ConsoleMessage" || fact._tag === "UncaughtException"
        ? { ...fact, realm: Option.some(main.id) }
        : fact
    )
  })
  main.held.unshift(...held)
}

/**
 * Ends a realm whose window is now `main`'s. Its BiDi id (and any earlier aliases) stays aliased onto `main` for what
 * Firefox still attributes to it, and the dedicated workers it started, which still run, become `main`'s.
 */
const retireFor = (state: State, old: RealmEntry, main: RealmEntry) => {
  const bidis = [old.bidi, ...old.aliases]
  for (const alias of old.aliases) {
    if (state.realmAliases.get(alias) === old) state.realmAliases.delete(alias)
  }
  old.aliases.clear()
  const ids = [old.id, ...old.aliasIds]
  for (const id of old.aliasIds) {
    if (state.regainedIds.get(id) === old) state.regainedIds.delete(id)
  }
  old.aliasIds.clear()
  for (const worker of old.workers) {
    worker.owner = main
    main.workers.add(worker)
  }
  old.workers.clear()
  if (old.hadWorker) main.hadWorker = true
  if (old !== main) old.regainedBy = main
  removeRealm(state, old, new L1Target.RealmDestroyed({}))
  for (const bidi of bidis) recordAlias(state, main, bidi)
  for (const id of ids) recordRegainedId(state, main, id)
}

const recordAlias = (state: State, main: RealmEntry, bidi: Script.Realm) => {
  if (bidi === main.bidi) return
  main.aliases.add(bidi)
  state.realmAliases.set(bidi, main)
}

const recordRegainedId = (state: State, main: RealmEntry, id: L1Target.RealmId) => {
  if (id === main.id) return
  main.aliasIds.add(id)
  state.regainedIds.set(id, main)
}

/**
 * Checks or records what a realm held while pending, as it joins a document: a realm that took a window over drops
 * what the page has reported. A realm given the same window anew also names no frame for a main-world console message
 * a dedicated worker may have logged.
 */
const reportHeld = (realm: RealmEntry, page: NavigableEntry): void => {
  if (realm.heldMessages.size === 0) return
  let write = 0
  for (const fact of realm.held) {
    const meta = realm.heldMessages.get(fact)
    if (
      meta !== undefined &&
      !reportMessage(page, meta.kind, meta.key, realm.takenOver === undefined ? undefined : realm.bidi)
    ) continue
    realm.held[write++] = realm.takenOver === "regained" && meta?.suppressFrame && fact._tag === "ConsoleMessage" &&
        Option.isSome(fact.message.frame)
      ? { ...fact, message: new ConsoleMessage.ConsoleMessage({ ...fact.message, frame: Option.none() }) }
      : fact
  }
  realm.held.length = write
  realm.heldMessages.clear()
}

/** Reports a window's realm as its document's, then what it logged while it was pending. */
export const addWindowRealm = (state: State, realm: RealmEntry, document: DocumentEntry) => {
  if (document.restored) realm.takenOver ??= "restored"
  reportHeld(realm, document.navigable.page)
  document.realms.add(realm)
  const { navigable } = document
  if (navigable.page !== navigable) navigable.page.restoring?.frames?.attached(realm.bidi, document.id)
  if (realm.world._tag === "Main") document.hadMainRealm = true
  state.buffer.announce(realm, {
    _tag: "RealmAdded",
    realm: realm.id,
    origin: realm.origin,
    kind: { _tag: "Window", navigable: document.navigable.id, document: document.id, world: realm.world }
  })
  state.buffer.onDelivered(() => {
    realm.delivered = true
    HostBridge.flush(state, realm)
  })
}

/**
 * Takes a navigable's pending realms as its current document's, where its pending main realm is that document's window
 * under a new id rather than the next document's: true when it did. After a page still in its initial about:blank, such
 * as one written there, starts a download, Firefox reports a new main realm for the same document and window, with no
 * navigation committed and the old realms, which no longer answer, not reported destroyed until the window goes. The
 * old realms end here, their BiDi ids (and any earlier aliases) stay aliased onto the new main realm for workers
 * Firefox still attributes to them, and the dedicated workers they started (live or displaced), which still run, become
 * the new realm's.
 *
 * A realm is taken as that only while nothing could commit another document: no navigation in flight, expected,
 * reply-bound, or failed with no error page yet, no unfinished early document request, no pending terminal correlation,
 * no traversal or restoration pending or ambiguous, a single live pending main realm (with any sandboxes of the same
 * origin), and the same origin as the document's live or displaced main realm. A command still unanswered whose
 * navigation became a download, had no content, or stayed in the same document commits none: Firefox can send the realm
 * before its reply.
 */
export const regainWindow = (state: State, navigable: NavigableEntry): boolean => {
  if (navigable.removed) return false
  const document = navigable.document
  if (document === undefined) return false
  const current = Array.from(document.realms).find((realm) => realm.world._tag === "Main" && !realm.ended)
  const displacedMain = current === undefined
    ? Array.from(document.displaced).find((displaced) => displaced.main)
    : undefined
  const origin = current?.origin ?? displacedMain?.origin
  const mains = navigable.pendingRealms.filter((realm) => realm.world._tag === "Main" && !realm.ended)
  const main = mains[0]
  const navigations = [...navigable.navigations.values()]
  if (
    origin === undefined || main === undefined || mains.length > 1 ||
    navigable.pendingRealms.some((realm) => realm.origin !== origin) ||
    navigable.restoring !== undefined || navigable.restorationAmbiguous ||
    navigable.traversalCommands.size > 0 || navigable.expected.list.length > 0 ||
    navigable.commandNavigations.size > 0 ||
    navigable.pendingTerminals.length > 0 || navigable.failedNavigation !== undefined ||
    [...navigable.earlyDocumentRequests.values()].some((entry) => !Deferred.isDoneUnsafe(entry.request.finished)) ||
    navigations.some((navigation) => !navigation.ended) ||
    [...navigable.navigationCommands].some((id) =>
      !navigations.some((navigation) => navigation.id === id && navigation.keptDocument === true)
    )
  ) return false
  const realms = navigable.pendingRealms.splice(0)
  for (const old of Array.from(document.realms)) retireFor(state, old, main)
  for (const displaced of Array.from(document.displaced)) {
    for (const bidi of displaced.bidis) {
      if (state.displacedRealms.get(bidi) === displaced) state.displacedRealms.delete(bidi)
    }
    document.displaced.delete(displaced)
    for (const worker of displaced.workers) {
      worker.displacedOwner = undefined
      worker.owner = main
      main.workers.add(worker)
    }
    displaced.workers.clear()
    if (displaced.hadWorker) main.hadWorker = true
    for (const bidi of displaced.bidis) recordAlias(state, main, bidi)
    for (const id of displaced.ids) recordRegainedId(state, main, id)
  }
  document.displacedMain = false
  for (const realm of realms) {
    realm.takenOver = "regained"
    addWindowRealm(state, realm, document)
  }
  return true
}

/**
 * Promotes any unended `Isolated` sandbox realm held in `pendingRealms` into the current document once nothing can
 * commit another document and no live `Main` realm is pending: true when any sandbox was promoted.
 *
 * A same-origin duplicate sandbox or an aborted same-origin navigation's prospective main realm can temporarily
 * hold a current-document sandbox in `pendingRealms`; once that conflicting realm ends and no navigation, traversal,
 * restoration (or restoration/navigation command ambiguity), command, or early document request remains active,
 * Firefox keeps reusing the live sandbox without sending another `script.realmCreated`, so reclaiming it here
 * prevents `Evaluation.realm` from looping on `DocumentReplaced`. A promoted realm's held messages are checked
 * against what the page has reported, as a regained window's are. `navigationAmbiguous` persists
 * after an interrupted or generic-error `navigate`/`reload` command whose navigation is held by neither `navigations`
 * nor `commandNavigations` (a reply-bound command already blocks reclamation via `commandNavigations` until its bound
 * navigation resolves) and clears only on an observed `commit` or `removeNavigable`. A failed or aborted navigation's
 * `failedNavigation` does not block reclaiming a same-origin sandbox against a non-opaque `liveMain` (error pages have
 * `"null"` origin), only against `"null"` `liveMain`.
 */
export const reclaimPendingSandboxes = (state: State, navigable: NavigableEntry): boolean => {
  if (navigable.removed) return false
  const document = navigable.document
  if (document === undefined || navigable.pendingRealms.length === 0) return false
  const liveMain = Array.from(document.realms).find((realm) => !realm.ended && realm.world._tag === "Main")
  if (liveMain === undefined) return false
  if (navigable.pendingRealms.some((realm) => !realm.ended && realm.world._tag === "Main")) return false
  if (liveMain.origin === "null" && navigable.failedNavigation !== undefined) return false
  const navigations = [...navigable.navigations.values()]
  if (
    navigable.restoring !== undefined ||
    navigable.restorationAmbiguous ||
    navigable.navigationAmbiguous ||
    navigable.traversalCommands.size > 0 ||
    navigable.expected.list.length > 0 ||
    navigable.commandNavigations.size > 0 ||
    navigable.pendingTerminals.length > 0 ||
    [...navigable.earlyDocumentRequests.values()].some((entry) => !Deferred.isDoneUnsafe(entry.request.finished)) ||
    navigations.some((navigation) => !navigation.ended && !navigation.sameDocument) ||
    [...navigable.navigationCommands].some((id) =>
      !navigations.some((navigation) => navigation.id === id && navigation.keptDocument === true)
    )
  ) return false
  const hasLiveSandbox = (name: string) =>
    Array.from(document.realms).some((current) =>
      !current.ended && current.world._tag === "Isolated" && current.world.name === name
    )
  const promoted: Array<RealmEntry> = []
  const promotedNames = new Set<string>()
  let write = 0
  for (const realm of navigable.pendingRealms) {
    if (
      !realm.ended && realm.world._tag === "Isolated" &&
      (liveMain.origin === "null" || realm.origin === liveMain.origin) &&
      !promotedNames.has(realm.world.name) &&
      !hasLiveSandbox(realm.world.name)
    ) {
      promoted.push(realm)
      promotedNames.add(realm.world.name)
    } else {
      navigable.pendingRealms[write++] = realm
    }
  }
  navigable.pendingRealms.length = write
  for (const realm of promoted) {
    realm.takenOver = "regained"
    addWindowRealm(state, realm, document)
  }
  return promoted.length > 0
}

/** `Kit.take` for a start stamped `stamp`, which passes over the commands written after it. */
const takeSent = (state: State, navigable: NavigableEntry, url: string, stamp: number | undefined) => {
  if (stamp === undefined) return Kit.take(navigable.expected, url)
  const sent = Kit.makeExpectations()
  sent.list.push(...navigable.expected.list.filter((expected) => !stampedBefore(state, navigable, expected.id, stamp)))
  const taken = Kit.take(sent, url)
  if (taken !== undefined) navigable.expected.list.splice(navigable.expected.list.indexOf(taken), 1)
  return taken
}

export const startNavigation = (
  state: State,
  navigable: NavigableEntry,
  bidi: string,
  url: string,
  type: Adapter.InitiatedAs,
  sameDocument: boolean,
  /** A command's expectation, already taken; null means no match, undefined takes one here. */
  taken?: { readonly id: PageNavigation.Id; readonly initiatedAs: Adapter.InitiatedAs } | null,
  /**
   * Leaves a pending traversal in place: a close's own start, which takes no command's place and ends nothing a
   * command waits for, or an update known to be the page's own.
   */
  keeps?: boolean,
  /** What Firefox stamped the start with: a command written after it is not taken. */
  stamp?: number
): NavigationEntry => {
  const bound = navigable.commandNavigations.get(bidi)
  navigable.commandNavigations.delete(bidi)
  const claimed = bound === undefined && taken === undefined ? takeSent(state, navigable, url, stamp) : undefined
  const expected = bound ?? (taken === undefined ? claimed : taken)
  if (!keeps && navigable.restoring?.navigation !== expected?.id) cancelRestoration(navigable)
  const initiatedAs = expected?.initiatedAs ?? type
  const navigation: NavigationEntry = {
    id: expected?.id ?? state.ids.navigation(),
    starts: new Map(),
    bidi,
    navigable,
    url,
    sameDocument,
    traversal: initiatedAs === "traversal",
    documentHop: undefined,
    fromCommand: expected !== undefined && expected !== null,
    destinations: new Set([Kit.normalize(url)]),
    status: undefined,
    ended: false
  }
  // Taken by URL alone, while the reply that says which navigation is the command's is still to come
  if (
    !sameDocument && claimed !== undefined && navigable.navigationCommands.has(claimed.id)
  ) navigation.guess = { expected: claimed }
  if (!sameDocument && navigable.page !== navigable) navigable.page.restoring?.frames?.started(navigation)
  // It takes the document request Firefox sent before starting it, under another navigation's identity
  const held = expected === null || expected === undefined ? undefined : navigable.heldCommands.get(expected.id)
  if (held !== undefined) {
    navigable.heldCommands.delete(held.expected.id)
    held.request.navigation = navigation
    navigation.documentHop = held.request.hop
    for (const destination of held.urls) navigation.destinations.add(destination)
    navigation.status = held.status
    navigation.fetchFailed = held.fetchFailed
    navigation.documentDropped = held.dropped
    navigation.commandError = held.error
  }
  // An unannounced terminal event can be older than a navigation already in flight,
  // even when its command reply supplied an identity. Only a start supersedes that navigation.
  if (!sameDocument && taken !== null) {
    // Another navigation of the page ends a reload's hold on the cache, which the reload's own keeps
    releaseCacheHold(state, navigable, (hold) => hold.navigation !== navigation.id)
    // A navigable has one cross-document navigation at a time: a new one replaces the one in flight
    for (const pending of new Set(navigable.navigations.values())) {
      if (pending.sameDocument || pending.ended) continue
      const held = pending.interrupted
      if (held !== undefined) {
        pending.overlaps = navigation
        navigation.overlaps = pending
        // It hasn't been answered, so its document can still commit
        navigation.tookOver = pending
        // Firefox may still restart an interrupted one whose document request it sent, unless a command replaced it
        if (
          held.by === undefined && (expected === null || expected === undefined) &&
          pending.documentHop !== undefined && pending.documentDropped === undefined
        ) {
          held.by = navigation
          continue
        }
      }
      endNavigation(
        state,
        pending,
        { _tag: "Superseded", by: held?.by?.id ?? navigation.id },
        "bidi:browsingContext.navigationStarted"
      )
    }
  }
  if (held !== undefined) {
    // The two overlapped, though the other may have ended: Firefox can label its requests as this one's too
    navigation.overlaps = held.from
    held.from.overlaps = navigation
    // The load whose identity the request carried can have ended with its document still to come
    if (held.from.ended) navigation.tookOver ??= held.from
  }
  if (!sameDocument && taken !== null && navigable.replaced !== undefined) {
    navigation.tookOver = navigable.replaced
    // Firefox can label the replaced load's document request as this one's too
    if (navigation.overlaps === undefined) {
      navigation.overlaps = navigable.replaced
      navigable.replaced.overlaps = navigation
    }
    navigable.replaced = undefined
  }
  if (!sameDocument) navigation.start = ++navigable.crossDocumentStarts
  navigable.navigations.set(bidi, navigation)
  state.navigations.set(bidi, navigation)
  if (bound?.announced !== true) {
    state.buffer.emit({
      _tag: "NavigationStarted",
      navigation: navigation.id,
      navigable: navigable.id,
      url: Urls.reported(url),
      initiatedAs,
      sameDocument
    })
  }
  // Its request answered and ended before it started, it ends as one already started would have
  const noContent = held === undefined ? undefined : heldNoContent(held)
  if (noContent !== undefined) endNavigation(state, navigation, noContent, "bidi:network.fetchError")
  return navigation
}

// ── Contexts and navigables ───────────────────────────────────────────────────────────────────────────────

/** The user context BiDi names; one someone else created is added. */
export const contextFor = (state: State, bidi: string | null | undefined): ContextEntry => {
  const key = bidi ?? "default"
  const known = state.contextsByBidi.get(key)
  if (known !== undefined) return known
  // A user context someone else created
  const entry: ContextEntry = { id: state.ids.userContext(), bidi: key as ContextEntry["bidi"], removing: false }
  state.contexts.set(entry.id, entry)
  state.contextsByBidi.set(key, entry)
  state.buffer.emit({ _tag: "UserContextAdded", context: entry.id, isDefault: false })
  return entry
}

export const addNavigable = (state: State, info: {
  readonly context: BrowsingContext.BrowsingContext
  readonly parent?: string | null | undefined
  readonly userContext: string | null
  readonly originalOpener: string | null
  readonly url: string
}, adopted: boolean): NavigableEntry | undefined => {
  const known = state.navigables.get(info.context)
  if (known !== undefined) return known
  // The adapter's own blank tabs, which keep idle windows for reuse, are never pages
  if (Windows.hidden(state, info.context)) return undefined
  // Firefox names no user context for a window's context as it goes (QUIRKS.md, Q178): one that never came
  // can't be placed, and isn't adopted
  if (info.userContext === null) return undefined
  const parent = info.parent === null || info.parent === undefined ? undefined : state.navigables.get(info.parent)
  if (info.parent !== null && info.parent !== undefined && parent === undefined) return undefined
  const context = contextFor(state, info.userContext)
  context.proxyUsed = true
  const reserved = state.reservedIds.get(info.context)
  state.reservedIds.delete(info.context)
  const navigable: NavigableEntry = {
    bidi: info.context,
    id: reserved?.id ?? state.ids.navigable(),
    parent,
    children: new Set(),
    context,
    // A frame's page is its parent's; a page is its own
    get page() {
      return parent?.page ?? navigable
    },
    closing: undefined,
    closeRequested: undefined,
    document: undefined,
    pendingRealms: [],
    restoring: undefined,
    restorationAmbiguous: false,
    navigationAmbiguous: false,
    traversalCommands: new Set(),
    expected: Kit.makeExpectations(),
    errorReplies: new Map(),
    sentAt: new Map(),
    navigationCommands: new Set(),
    sentCommands: [],
    commandEnds: new Map(),
    commandNavigations: new Map(),
    pendingTerminals: [],
    failedNavigation: undefined,
    replaced: undefined,
    stale: undefined,
    droppedStarts: new Set(),
    past: new Map(),
    started: new Map(),
    navigations: new Map(),
    heldCommands: new Map(),
    earlyDocumentRequests: new Map(),
    crossDocumentStarts: 0,
    keptStarts: new Set(),
    losses: 0,
    removed: false
  }
  state.navigables.set(info.context, navigable)
  state.navigablesById.set(navigable.id, navigable)
  const confirming = parent === undefined && SystemAccess.scriptsOff(state, navigable)
  if (parent === undefined) {
    const openerId = info.originalOpener === null
      ? Option.none<L1Target.NavigableId>()
      : Option.some(
        state.navigables.get(info.originalOpener)?.page.id ?? reserveId(state, info.originalOpener, navigable.id)
      )
    state.buffer.emit({
      _tag: "PageAdded",
      page: navigable.id,
      context: context.id,
      kind: info.originalOpener === null ? "tab" : "popup",
      origin: adopted
        ? { _tag: "Adopted", opener: openerId }
        : info.originalOpener === null
        ? { _tag: "Created" }
        : { _tag: "Opened", opener: openerId },
      url: Urls.reported(info.url),
      held: confirming
    })
  } else {
    parent.children.add(navigable)
    state.buffer.emit({ _tag: "FrameAdded", frame: navigable.id, parent: parent.id, page: navigable.page.id })
  }
  const document = commit(
    state,
    navigable,
    info.url,
    "null",
    adopted && info.url !== "about:blank" ? { _tag: "Adopted" } : { _tag: "InitialBlank" },
    undefined,
    "bidi:browsingContext.contextCreated"
  )
  // A document already there as Strider attached may belong to a page that is blocked and answers only later
  const readinessUntil = adopted
    ? Option.orElse(state.setupWait.running(), () => state.setupWait.asked(document.navigable.context.id))
    : setupUntil(state, document.navigable)
  state.buffer.later(askReadiness(state, document).pipe(SetupWait.waitingUntil(readinessUntil)))
  // BiDi scopes declarations natively, so a new page is ready as it appears, but for Firefox's scripts-off
  // switch, which an observer sets outside BiDi: it is held, published and returned once the switch is confirmed off
  if (parent === undefined) {
    if (confirming) {
      navigable.confirmation = Deferred.makeUnsafe<void>()
      state.buffer.later(
        SystemAccess.confirmNewPage(state, navigable).pipe(SetupWait.waitingUntil(setupUntil(state, navigable)))
      )
    } else state.buffer.emit({ _tag: "PageReady", page: navigable.id })
  }
  return navigable
}

/** Until when the setup of a new page, or of one the launched browser had, waits for its replies. */
const setupUntil = (state: State, navigable: NavigableEntry) =>
  Option.orElse(state.setupWait.atLaunch(), () => state.setupWait.asked(navigable.context.id))

/**
 * Asks a context's first document how far it has loaded. Firefox sends no navigation or load events for a
 * top-level context's initial about:blank, as a popup's or a new tab's, and an adopted document that had loaded
 * before we came sent its events then, so for those no event will say it is parsed or complete. A frame's initial
 * about:blank, and an adopted document still loading, are asked too, and their own events may also report it. The
 * answer applies only while that document is still current, opened no
 * second time, and no cross-document navigation has started since it was asked: one that started may have
 * replaced the document the answer read, and the next document's own events report its readiness. It is read in
 * Strider's sandbox, which runs with the page's scripts off; a failure, such as a context that closed, reports
 * nothing. A page that is blocked may never reply, and a BiDi session's commands don't end with their context, so
 * the wait ends when the document is replaced or its context removed.
 */
const askReadiness = (state: State, document: DocumentEntry) => {
  const navigable = document.navigable
  const starts = navigable.crossDocumentStarts
  const generation = document.generation
  return state.send(Script.evaluate({
    expression: "document.readyState",
    target: { context: navigable.bidi, sandbox: WorldNames.wire(state.worlds, "__strider_utility__") },
    awaitPromise: false,
    resultOwnership: "none"
  })).pipe(
    Effect.flatMap((reply) =>
      state.buffer.run(() => {
        if (
          navigable.removed || navigable.document !== document || document.generation !== generation ||
          navigable.crossDocumentStarts !== starts
        ) return
        const readyState = reply.type === "success" && reply.result.type === "string" ? reply.result.value : undefined
        if (readyState !== "interactive" && readyState !== "complete") return
        if (!document.interactive && !document.complete) {
          document.interactive = true
          state.buffer.emit({ _tag: "DocumentReadiness", document: document.id, readiness: "interactive" })
        }
        if (readyState === "complete" && !document.complete) {
          document.complete = true
          state.buffer.emit({ _tag: "DocumentReadiness", document: document.id, readiness: "complete" })
        }
      })
    ),
    Effect.raceFirst(Deferred.await(document.left))
  )
}

/** Adds a context and the frames in it, as a rebuild from the tree finds them, returning the context's navigable. */
export const addTree = (
  state: State,
  info: BrowsingContext.Info,
  adopted: boolean,
  parent: BrowsingContext.BrowsingContext | null = null,
  ended?: ReadonlySet<string>
): NavigableEntry | undefined => {
  if (ended?.has(info.context) === true) return undefined
  const withParent: BrowsingContext.Info = { ...info, parent: info.parent ?? parent ?? null }
  const navigable = addNavigable(state, withParent, adopted)
  for (const child of withParent.children ?? []) addTree(state, child, adopted, withParent.context, ended)
  return navigable
}

/**
 * Reads the frames of a page restored from the back/forward cache, then runs `commit` in the fold, which commits the
 * restored document and calls `addFrames` to add them and apply what was held for it (`restoredEvents.ts`). Firefox
 * 158 brings a restored page's frames back without a `browsingContext.contextCreated`, so only its tree lists them. A
 * tree that can't be read adds only the frames announced meanwhile. A worker waiting for its owner is reported with
 * them (`ownerlessWorkers.ts`).
 */
export const restoreWithFrames = (
  state: State,
  navigable: NavigableEntry,
  commit: (addFrames: (held: ReadonlyArray<HeldEvent>, ended: ReadonlySet<string>) => void) => void
): Effect.Effect<void> =>
  Effect.suspend(() => {
    const session = state.root()
    const read = typeof session.sendSequenced !== "function"
      ? Effect.succeed(undefined)
      : session.sendSequenced(
        BrowsingContext.getTree({ root: navigable.bidi as BrowsingContext.BrowsingContext })
      ).pipe(Effect.orElseSucceed(() => undefined))
    return Effect.all([read, OwnerlessWorkers.read(state, navigable)], { concurrency: "unbounded" }).pipe(
      Effect.flatMap(([tree, realms]) =>
        state.buffer.run(() => {
          // A restored page brings back the browsing contexts it was cached with, its frames' too, holding the keys
          // they had then
          for (const held of state.keysIn.get(navigable.id)?.values() ?? []) doubt(held, true)
          commit((held, ended) => {
            addFrames(state, navigable, tree, held, ended)
            OwnerlessWorkers.name(state, realms)
          })
        })
      )
    )
  })

/** Adds a restored page's frames: those its tree lists, then what was held while the restore was under way. */
const addFrames = (
  state: State,
  navigable: NavigableEntry,
  tree: { readonly received: number; readonly result: BrowsingContext.GetTreeResult } | undefined,
  held: ReadonlyArray<HeldEvent>,
  ended: ReadonlySet<string>
) => {
  // A frame not held yet counts as restored with the page. One a restored frame has just added can be among them, which
  // does no harm: its context id is new, so the page has reported nothing of it
  const known = new Set(state.navigables.keys())
  for (const child of tree?.result.contexts[0]?.children ?? []) addTree(state, child, true, navigable.bidi, ended)
  for (const [context, frame] of state.navigables) {
    if (!known.has(context) && frame.document) {
      frame.document.restored = true
    }
  }
  RestoredEvents.applyRestored(state, navigable, held, tree)
  const frames: Array<string> = []
  const visit = (parent: NavigableEntry) => {
    for (const child of parent.children) {
      frames.push(child.bidi)
      visit(child)
    }
  }
  visit(navigable)
  // Each is asked for its realms too, for any whose announcement was not held for it
  if (frames.length > 0) state.buffer.later(Preloads.realmsOf(state, frames))
}

/**
 * Rebuilds from a fresh tree: contexts that are gone end, new ones are adopted. Of `blanks`, the blank tabs whose
 * creation had answered when the tree was asked for, those it doesn't list have closed, and their windows are no
 * longer reused; a blank tab whose creation answered later may be missing from it, and stays.
 */
export const reconcile = (
  state: State,
  tree: BrowsingContext.GetTreeResult,
  blanks: ReadonlySet<string> = Windows.of(state).blanks
) => {
  const seen = new Set<string>()
  const added: Array<string> = []
  const fallback = new Map<string, Array<Script.RealmInfo>>()
  const visit = (
    info: BrowsingContext.Info,
    parent: BrowsingContext.BrowsingContext | null = null
  ) => {
    const withParent: BrowsingContext.Info = { ...info, parent: info.parent ?? parent ?? null }
    seen.add(withParent.context)
    // The adapter's own blank tabs are neither held nor added, as their creation events aren't
    if (Windows.hidden(state, withParent.context)) return
    // A possible blank tab whose creation hasn't answered is held back, with its frames, as its creation event would be
    if (Windows.hold(state, withParent, true, true)) {
      Preloads.holdParked(state, withParent, 0, true)
      return
    }
    // A context held as a possible new-tab preload that the tree lists is a tab, added from this tree, keeping its
    // live window realms as Unsupported fallback if Firefox refuses script.getRealms for privileged scope
    const taken = Preloads.take(state, withParent.context)
    if (taken !== undefined) {
      for (const [ctx, realms] of taken) {
        const existing = fallback.get(ctx)
        if (existing === undefined) fallback.set(ctx, [...realms])
        else existing.push(...realms)
      }
    }
    if (!state.navigables.has(withParent.context)) added.push(withParent.context)
    addNavigable(state, withParent, true)
    for (const child of withParent.children ?? []) visit(child, withParent.context)
  }
  // The tree each context is in, so a popup listed before the page or frame that opened it is added after that
  // page's tree, and names its page
  const trees = new Map<string, BrowsingContext.Info>()
  const index = (info: BrowsingContext.Info, top: BrowsingContext.Info) => {
    trees.set(info.context, top)
    for (const child of info.children ?? []) index(child, top)
  }
  for (const info of tree.contexts) index(info, info)
  const ordered = new Set<BrowsingContext.Info>()
  const visitTree = (top: BrowsingContext.Info) => {
    if (ordered.has(top)) return
    ordered.add(top)
    const opener = top.originalOpener === null ? undefined : trees.get(top.originalOpener)
    if (opener !== undefined) visitTree(opener)
    visit(top)
  }
  for (const info of tree.contexts) visitTree(info)
  // No event announces the realms of a context the tree adds: each is asked for its own
  if (added.length > 0) state.buffer.later(Preloads.realmsOf(state, added, fallback))
  // Before the pages that are gone end, so none of their windows is kept idle by a blank tab that closed with it
  for (const blank of Array.from(blanks)) {
    if (!seen.has(blank)) Windows.ended(state, blank)
  }
  for (const navigable of Array.from(state.navigables.values())) {
    if (navigable.parent === undefined && !seen.has(navigable.bidi)) {
      removeNavigable(state, navigable, new L1Target.ModelUnavailable({}), "bidi:browsingContext.getTree")
    }
  }
}
