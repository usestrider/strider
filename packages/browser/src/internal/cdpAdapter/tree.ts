/**
 * The navigable tree as CDP reports it: frames, documents, realms and navigations, added and ended, with the facts
 * each change makes. CDP creates realms after commit, the initial `about:blank` realm survives into the first
 * same-origin document, and children of a replaced document end without a CDP event.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as L1Target from "../../Target.ts"
import type * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as Urls from "../urls.ts"
import * as HostBridge from "./hostBridge.ts"
import type { NavigationKind } from "./mapping.ts"
import { sync } from "./moving.ts"
import { endRemovedDocument } from "./network.ts"
import { holdForDocument, releaseHeld } from "./responses.ts"
import {
  type BeforeUnloadAttempt,
  beforeUnloadRendererGone,
  cancelPressDrag,
  canRestore,
  ContextEntry,
  contextKey,
  type DocumentEntry,
  dropOwnedCollectors,
  dropPendingWhere,
  dropUnlisted,
  endConnections,
  endObligations,
  type FrameEntry,
  leavingDocument,
  keepEndedFramesIfDeclared,
  letGoOf,
  loseButton,
  type NavigationEntry,
  type PageCloseRequest,
  pageCredentialsScope,
  type PageEntry,
  type RealmEntry,
  removeCloseRequest,
  reportKept,
  restorePending,
  retireFrame,
  retireLeft,
  settlePendingLoss,
  type State,
  type TargetEntry
} from "./state.ts"

// ── Ending things ─────────────────────────────────────────────────────────────────────────────────────────

export const removeRealm = (state: State, realm: RealmEntry, reason: L1Target.CloseReason) => {
  const awaited = !realm.ended && realm.pending
  Kit.removeRealm(state.buffer, realm, reason, (realm) => {
    state.realms.delete(realm.id)
    state.realmsByContext.delete(contextKey(realm.target, realm.contextId))
    state.realmsByUnique.delete(realm.uniqueId)
    if (realm.target.realm === realm) realm.target.realm = undefined
    HostBridge.discard(state, realm, reason)
    forgetHandles(state, realm)
  })
  // No message waits for a realm that is gone, and one at the head of the queue would hold all behind it
  if (awaited) reportKept(realm.target)
}

/** The handles a realm made go with it: a later use of one fails as `Gone`, its realm's end. */
const forgetHandles = (state: State, realm: RealmEntry) => {
  for (const [id, handle] of state.handles) {
    if (handle.realm !== realm) continue
    state.handles.delete(id)
    if (handle.group === undefined) continue
    const members = state.groups.get(handle.group)
    members?.delete(id)
    if (members?.size === 0) state.groups.delete(handle.group)
  }
}

const forgetNavigation = (state: State, navigation: NavigationEntry) => {
  const { frame, loaderId } = navigation
  if (frame.navigations.get(loaderId) === navigation) frame.navigations.delete(loaderId)
  if (state.navigations.get(loaderId) === navigation) state.navigations.delete(loaderId)
}

/** Once no restore may be under way, attaches the frames held for one and drops what waited for restored frames. */
export const releaseAfterTraversal = (state: State, page: PageEntry): void => {
  if (restorePending(state, page)) return
  dropUnlisted(page.target)
  page.endedEarly = undefined
  // A traversal that ended without a commit left the document it was to replace, which what was kept is then about
  const incoming = page.incoming
  if (incoming !== undefined) {
    page.incoming = undefined
    for (const child of state.navigables.get(page.id)?.children ?? []) child.incoming = false
    for (const event of incoming.kept) event.fold()
  }
  for (const attach of page.heldAttaches?.splice(0) ?? []) attach()
}

export const endNavigation = (
  state: State,
  navigation: NavigationEntry,
  outcome: Adapter.NavigationOutcome,
  evidence: string,
  received: number
) => {
  if (navigation.ended) return
  const frame = navigation.frame
  if (outcome._tag !== "Superseded") {
    for (const pending of frame.navigations.values()) {
      if (pending.replacement?.latest === navigation.id) {
        endNavigation(state, pending, { _tag: "Superseded", by: pending.replacement.first }, evidence, received)
      }
    }
  }
  Kit.endNavigation(
    state.buffer,
    navigation,
    outcome,
    evidence,
    (navigation) => {
      // The navigation settled with its page still open. A page that ends instead keeps its command close reason.
      if (navigation.pendingCloses !== undefined) {
        refuseCloseRequests(state, frame.page, navigation.pendingCloses, received)
        navigation.pendingCloses = undefined
      }
      holdForDocument(state, navigation)
      forgetNavigation(state, navigation)
    }
  )
  // The page stays on its document
  if (frame.parent === undefined && !leavingDocument(state, frame.page)) frame.page.swapping = false
  releaseAfterTraversal(state, frame.page)
  // Realms held for a document the traversal didn't produce belong to the one that stayed
  if (frame.document !== undefined && !Array.from(frame.navigations.values()).some((pending) => pending.traversal)) {
    adoptPending(state, frame, frame.document)
  }
}

export const endRefusedNavigation = (state: State, navigation: NavigationEntry, received: number): void => {
  navigation.beforeUnload = undefined
  // The stop has no loader id. A request that went ahead, or an older traversal retained for a possible
  // cache restore, can't be identified by the stop of the frame's current navigation.
  if (navigation.announced || navigation.failed !== undefined || navigation.replacement !== undefined) return
  endNavigation(
    state,
    navigation,
    { _tag: "Canceled", reason: "beforeunload" },
    "cdp:Page.javascriptDialogClosed+Page.frameStoppedLoading",
    received
  )
}

/** The renderer's reply bounds which starts and acknowledged closes can share a refused attempt. */
export const finishBeforeUnload = (state: State, attempt: BeforeUnloadAttempt, through: number): void => {
  const { initiator, source, renderer, confirmedAt, navigation } = attempt
  if (
    initiator === undefined || initiator.beforeUnload !== attempt || confirmedAt === undefined || through < confirmedAt
  ) return
  initiator.beforeUnload = undefined
  if (
    attempt.dismissedAt === undefined || source === undefined || renderer === undefined ||
    beforeUnloadRendererGone(source, renderer)
  ) {
    if (navigation !== undefined) navigation.beforeUnload = undefined
    return
  }
  if (navigation !== undefined && !navigation.ended) {
    if (navigation.beforeUnload === "stopped") endRefusedNavigation(state, navigation, confirmedAt)
    else navigation.beforeUnload = "dismissed"
  }
  refuseCloseRequests(state, initiator.page, attempt.closes, confirmedAt)
  attempt.settled = true
  state.buffer.onDelivered(() => Deferred.doneUnsafe(attempt.confirmation, Effect.void))
}

const refuseCloseRequests = (
  state: State,
  page: PageEntry,
  requests: ReadonlyArray<PageCloseRequest>,
  through: number
): void => {
  for (const request of requests) {
    if (
      request.acknowledged === undefined || request.acknowledged > through || !page.closeRequests?.includes(request)
    ) continue
    removeCloseRequest(page, request)
    const refusal = request.refusal
    if (refusal !== undefined) state.buffer.onDelivered(() => Deferred.doneUnsafe(refusal, Effect.void))
  }
}

/** A renderer can confirm its refusal before the frame's loss is folded, even if the reply's fiber is still waiting. */
export const beforeUnloadSourceEnded = (
  state: State,
  frame: FrameEntry,
  received: number,
  renderer?: TargetEntry
): void => {
  for (let initiator: FrameEntry | undefined = frame; initiator !== undefined; initiator = initiator.parent) {
    const attempt = initiator.beforeUnload
    if (attempt?.source !== frame || (renderer !== undefined && attempt.renderer !== renderer)) continue
    finishBeforeUnload(state, attempt, received)
    if (initiator.beforeUnload !== attempt) continue
    initiator.beforeUnload = undefined
    if (attempt.navigation !== undefined) attempt.navigation.beforeUnload = undefined
    attempt.settled = true
    Deferred.doneUnsafe(attempt.confirmation, Effect.fail(Kit.ended({ _tag: "Frame", id: frame.id })))
  }
}

export const beforeUnloadRendererEnding = (
  state: State,
  frame: FrameEntry,
  renderer: TargetEntry,
  received: number
) => {
  beforeUnloadSourceEnded(state, frame, received, renderer)
  for (const child of frame.children) beforeUnloadRendererEnding(state, child, renderer, received)
}

/** Reports the realms held for a frame's next document as the given document's, then what they logged. */
export const adoptPending = (state: State, frame: FrameEntry, document: DocumentEntry) => {
  for (const realm of frame.pendingRealms.splice(0)) {
    if (realm.ended) continue
    document.realms.add(realm)
    document.mainContextUniqueId ??= realm.uniqueId
    state.buffer.announce(realm, {
      _tag: "RealmAdded",
      realm: realm.id,
      origin: realm.origin,
      kind: { _tag: "Window", navigable: frame.id, document: document.id, world: realm.world }
    })
    state.buffer.onDelivered(() => {
      if (realm.ended) return
      realm.delivered = true
      HostBridge.flush(state, realm.target)
    })
  }
  // What they logged, and what came behind it
  reportKept(frame.page.target)
}

/** Where `frame` is an out-of-process frame's own, the button pressed in it is gone. */
const loseFrameButton = (state: State, frame: FrameEntry) => {
  const own = state.targetsById.get(frame.frameId)
  if (own?.kind === "iframe") loseButton(state, own)
}

/** Applies evidence received before removal and drops readiness before releasing any descendant responses. */
const beforeFrameRemoval = (state: State, frame: FrameEntry, received: number) => {
  beforeUnloadSourceEnded(state, frame, received)
  if (frame.document !== undefined) frame.document.pendingReadiness = undefined
  for (const child of frame.children) beforeFrameRemoval(state, child, received)
}

/** Ends a frame and everything below it, deepest first. */
export const removeFrame = (
  state: State,
  frame: FrameEntry,
  reason: L1Target.CloseReason,
  evidence: string,
  received = -Infinity
) => {
  beforeFrameRemoval(state, frame, received)
  Kit.removeNavigable(state.buffer, frame, reason, evidence, (frame, reason) => {
    dropOwnedCollectors(frame.page.context, frame.id)
    state.frames.delete(frame.frameId)
    state.navigables.delete(frame.id)
    for (const observed of frame.pendingNavigates) observed.clear()
    frame.pendingNavigates.clear()
    frame.expectedLoaders.clear()
    frame.expected.list.length = 0
    frame.expectedSameDocument.list.length = 0
    for (const navigation of frame.navigations.values()) {
      navigation.ended = true
      forgetNavigation(state, navigation)
    }
    for (const realm of frame.pendingRealms.splice(0)) removeRealm(state, realm, reason)
    // Held responses go with the headers they have when the frame ends
    // By Chromium's id: a request a restored frame sent still has the entry the frame had before
    releaseHeld(state, (_, held) => held?.frameId === frame.frameId)
    // Removed ahead of its session's end, an out-of-process frame's button is gone already
    loseFrameButton(state, frame)
    // A held mouse kept by a frame that is gone goes back to the page, and the frame starts no drag
    const pressed = state.pressedIn.get(frame.page.id)
    if (pressed?.includes(frame)) {
      const left = pressed.filter((each) => each !== frame)
      state.pressedIn.set(frame.page.id, left)
      // The session keeps the mouse while a frame the press went to is still on it
      if (
        state.pressedOn.get(frame.page.id)?.target === frame.owner && frame.owner !== frame.page.target &&
        !left.some((each) => each.owner === frame.owner)
      ) {
        state.pressedOn.delete(frame.page.id)
        state.pressedAt.delete(frame.page.id)
        cancelPressDrag(state, frame.page.id, frame.owner)
      }
    }
    retireFrame(state, frame.page.context, frame.frameId)
    // A page's document ends with its target; a subframe's can outlive its target's events
    if (frame.parent !== undefined) endRemovedDocument(state, frame, received)
    retireLeft(state, (request) => request.frame === frame || request.sentUnder?.frameId === frame.frameId)
    endConnections(state, (connection) => connection.frameId === frame.frameId)
    if (frame.document !== undefined) {
      for (const realm of frame.document.realms) removeRealm(state, realm, reason)
      state.documents.delete(frame.document.id)
      if (frame.document.loaderId !== undefined) state.documentsByLoader.delete(frame.document.loaderId)
    }
  })
}

/** Releases the ids an ended popup held for an opener that never attached; safe to run again. */
const releaseReserved = (state: State, popup: L1Target.NavigableId) => {
  for (const [targetId, reserved] of state.reservedIds) {
    reserved.popups.delete(popup)
    if (reserved.popups.size === 0) state.reservedIds.delete(targetId)
  }
}

/** Ends a page: its frames, its obligations, its input state, and a wait for it to be ready. */
export const endPage = (state: State, page: PageEntry, reason: L1Target.CloseReason, evidence: string) => {
  // Every page ends here, by detach or by either crash event, so a popup's hold on its opener's id ends with it
  releaseReserved(state, page.id)
  if (page.ended) return
  page.ended = true
  page.swapping = false
  // `crashedTargets` can keep the page for some time
  page.endedEarly = undefined
  state.endedPages.set(page.id, reason)
  if (reason._tag === "PageCrashed") {
    state.crashedTargets.set(page.targetId, page)
    // Its out-of-process frames' targets too, which can open popups; its workers' can't
    for (const [targetId, target] of state.targetsById) {
      if (target.page === page && target.kind === "iframe") state.crashedTargets.set(targetId, page)
    }
  }
  releaseHeld(state, (_, held) => held?.page === page)
  // Forgotten without a report: the page's own end is theirs
  endConnections(state, ({ target }) => (target.page ?? target.frame?.page) === page)
  const main = state.frames.get(page.targetId)
  if (main !== undefined) removeFrame(state, main, reason, evidence)
  dropPendingWhere(state, (pending) => pending.target.page === page || pending.target === page.target, true)
  for (const [key, undecided] of state.undecidedPauses) {
    if (undecided.target.page !== page && undecided.target !== page.target) continue
    state.undecidedPauses.delete(key)
    settlePendingLoss(state, key)
  }
  for (const [key, waiting] of state.awaitingInitiator) {
    if (waiting.target.page !== page && waiting.target !== page.target) continue
    state.awaitingInitiator.delete(key)
    state.earlyHeaders.delete(key)
    settlePendingLoss(state, key)
  }
  // A chain on a page that's gone carries nothing, whether or not its request reported an end
  for (const [key, carried] of state.carried) {
    if (carried.target.page === page || carried.target === page.target) state.carried.delete(key)
  }
  state.credentialsAttempted.delete(pageCredentialsScope(page))
  state.pages.delete(page.id)
  state.heldButtons.delete(page.id)
  state.touchCapture.delete(page.id)
  state.pressedIn.delete(page.id)
  state.pressedOn.delete(page.id)
  state.heldMove.delete(page.id)
  state.pressedAt.delete(page.id)
  state.heldOver.delete(page.id)
  state.pointerOn.delete(page.id)
  state.escapeCanceled.delete(page.id)
  state.drags.delete(page.id)
  state.pendingDrag.delete(page.id)
  state.interceptingDrags.delete(page.id)
  endObligations(state, (obligation) => obligation.target.page === page, evidence)
  Deferred.doneUnsafe(page.ready, Effect.fail(Kit.gone({ _tag: "Page", id: page.id }, reason)))
  Deferred.doneUnsafe(page.treeRead, Effect.void)
  // After delivery, so a connection that waits on it lists pages without this one even while facts are held
  state.buffer.afterDelivery(Effect.sync(() => Deferred.doneUnsafe(page.rendererChecked, Effect.void)))
  sync(state)
}

// ── Documents and navigations ─────────────────────────────────────────────────────────────────────────────

export const commit = (
  state: State,
  frame: FrameEntry,
  snapshot: {
    readonly loaderId: string
    readonly url: string
    readonly unreachableUrl?: string | undefined
    readonly origin: string
    /** The frame's name, as `Page.Frame` reports it: the page's main frame has none, an unnamed frame `""`. */
    readonly name?: string | undefined
    /** The session that says the frame shows it. */
    readonly reportedBy?: TargetEntry | undefined
  },
  createdBy: (navigation: NavigationEntry | undefined) => Adapter.DocumentCreatedBy,
  navigation: NavigationEntry | undefined,
  evidence: string,
  received?: number | undefined
): DocumentEntry => {
  holdForDocument(state, navigation)
  // The page shows the document it was leaving its own for
  if (frame.parent === undefined) frame.page.swapping = false
  const old = frame.document
  // Releasing descendant responses during removal must not publish readiness for the document being replaced.
  if (old !== undefined) old.pendingReadiness = undefined
  // Children of the document being replaced end with it: CDP doesn't say so (probe 8)
  for (const child of Array.from(frame.children)) {
    if (child.incoming) {
      child.incoming = false
      continue
    }
    removeFrame(state, child, new L1Target.FrameDetached({}), "cdp: the parent's document was replaced", received)
  }
  // An out-of-process frame that keeps its session as it loads another document keeps no button across it
  if (old !== undefined && old.loaderId !== snapshot.loaderId) loseFrameButton(state, frame)
  const cause = createdBy(navigation)
  const document: DocumentEntry = {
    id: state.ids.document(),
    frame,
    loaderId: snapshot.loaderId,
    url: snapshot.url,
    origin: snapshot.origin,
    name: snapshot.name,
    reportedBy: snapshot.reportedBy,
    shownAt: received,
    unreachableUrl: snapshot.unreachableUrl,
    generation: 0,
    readiness: undefined,
    initialBlank: cause._tag === "InitialBlank",
    realms: new Set(),
    mainContextUniqueId: undefined
  }
  state.documents.set(document.id, document)
  state.documentsByLoader.set(snapshot.loaderId, document)
  // A body stream of its request waits for it (`settled`)
  const committed = state.commits.get(snapshot.loaderId)
  if (committed !== undefined) {
    state.commits.delete(snapshot.loaderId)
    Deferred.doneUnsafe(committed, Effect.void)
  }
  frame.document = document
  if (old !== undefined && old.loaderId !== snapshot.loaderId) {
    retireLeft(
      state,
      ({ sentUnder }) => sentUnder?.frameId === frame.frameId && sentUnder.loaderId === old.loaderId
    )
  }
  // A connection opened before its frame's document was known is this one's
  endConnections(state, (connection) => {
    if (connection.frameId !== frame.frameId) return false
    if (connection.loaderId !== undefined) {
      return old !== undefined && old.loaderId !== snapshot.loaderId && connection.loaderId === old.loaderId
    }
    connection.loaderId = snapshot.loaderId
    return false
  })
  // A redirect waiting to learn whether a worker sent it won't, where the document that sent it has been replaced
  for (const [key, undecided] of state.undecidedPauses) {
    const request = state.requests.get(key)
    if (undecided.reason !== "worker" || request === undefined || letGoOf(state, request) === undefined) continue
    state.undecidedPauses.delete(key)
    undecided.resume()
  }
  state.buffer.emit({
    _tag: "DocumentCommitted",
    document: document.id,
    navigable: frame.id,
    url: Urls.reported(snapshot.url),
    origin: snapshot.origin,
    name: Option.fromUndefinedOr(snapshot.name).pipe(Option.filter((name) => name !== "")),
    createdBy: cause,
    replaced: Option.fromUndefinedOr(old?.id),
    evidence
  })
  if (old !== undefined) {
    state.documents.delete(old.id)
    // A realm that survived the commit hosts the new document: the initial about:blank's (probe 2)
    for (const realm of old.realms) {
      if (realm.ended) continue
      document.realms.add(realm)
      state.buffer.emit({ _tag: "RealmDocumentAdded", realm: realm.id, document: document.id })
    }
  }
  // Realms created ahead of the commit: a restored document's, which Chromium creates first
  adoptPending(state, frame, document)
  return document
}

/**
 * The traversal that a start of a history move to `url` begins again. Chromium gives up on restoring a cached page,
 * as when a renderer doesn't confirm in time that the page was frozen, by stopping the frame's loading and going to
 * the same entry again as a load, under another loader. No navigation has replaced the first one, which goes on.
 * A restored context already announced says the restore is happening, so the start is another traversal's.
 */
const restartedTraversal = (frame: FrameEntry, url: string): NavigationEntry | undefined =>
  frame.parent !== undefined ?
    undefined :
    Array.from(frame.navigations.values()).find((pending) =>
      canRestore(pending) && pending.stoppedLoading && pending.replacement === undefined &&
      pending.incomingMainContext === undefined && Kit.normalize(pending.url) === Kit.normalize(url)
    )

export const startNavigation = (
  state: State,
  frame: FrameEntry,
  loaderId: string,
  url: string,
  kind: NavigationKind,
  sameDocument: boolean,
  received: number,
  /**
   * Whether there is start evidence for URL-based matching and supersession. A commit seen
   * on its own can still match a loader from Page.navigate.
   */
  started = true
): NavigationEntry => {
  const confirmed = sameDocument ? undefined : frame.expectedLoaders.get(loaderId)
  if (confirmed !== undefined) frame.expectedLoaders.delete(loaderId)
  // CDP identifies reloads and history moves even when they share the URL of a Page.navigate.
  const initiatedAs = kind === "reloadBypassingCache" ? "reload" : kind
  const gotoCompatible = initiatedAs !== "reload" && initiatedAs !== "traversal"
  const expected = confirmed === undefined && started
    ? (sameDocument && gotoCompatible ? Kit.take(frame.expectedSameDocument, url) : undefined) ??
      Kit.take(frame.expected, url, gotoCompatible ? "crossDocument" : kind)
    : undefined
  // A start that a command expects is that command's, not the browser's own
  if (started && kind === "traversal" && !sameDocument && confirmed === undefined && expected === undefined) {
    const restarted = restartedTraversal(frame, url)
    if (restarted !== undefined) {
      forgetNavigation(state, restarted)
      restarted.loaderId = loaderId
      restarted.stoppedLoading = false
      frame.navigations.set(loaderId, restarted)
      state.navigations.set(loaderId, restarted)
      return restarted
    }
  }
  const navigation: NavigationEntry = {
    id: confirmed ?? expected?.id ?? state.ids.navigation(),
    frame,
    loaderId,
    url,
    sameDocument,
    started,
    traversal: kind === "traversal",
    replacement: undefined,
    stoppedLoading: false,
    incomingMainContext: undefined,
    documentHop: undefined,
    status: undefined,
    responded: false,
    announced: false,
    failed: undefined,
    beforeUnload: undefined,
    ended: false
  }
  if (!sameDocument && started) {
    for (const pending of frame.navigations.values()) {
      if (pending.sameDocument) continue
      // A cached document's pageshow can start another navigation before CDP reports the restore commit.
      // Keep a requestless traversal eligible for that commit until the competing navigation settles. A start
      // that restarts a traversal has already returned above, so every start here competes with those pending.
      if (canRestore(pending) && pending.loaderId !== loaderId) {
        pending.replacement = { first: pending.replacement?.first ?? navigation.id, latest: navigation.id }
      } else {
        endNavigation(
          state,
          pending,
          { _tag: "Superseded", by: pending.replacement?.first ?? navigation.id },
          "cdp:Page.frameStartedNavigating",
          received
        )
      }
    }
  }
  if (gotoCompatible && confirmed === undefined && expected === undefined) {
    for (const observed of frame.pendingNavigates) observed.add(navigation)
  }
  frame.navigations.set(loaderId, navigation)
  state.navigations.set(loaderId, navigation)
  state.buffer.emit({
    _tag: "NavigationStarted",
    navigation: navigation.id,
    navigable: frame.id,
    url: Urls.reported(url),
    initiatedAs,
    sameDocument
  })
  return navigation
}

// ── Frames and contexts ───────────────────────────────────────────────────────────────────────────────────

/** A frame entry, not yet in the tables. */
export const newFrame = (options: {
  readonly frameId: string
  readonly id: L1Target.NavigableId
  readonly page: PageEntry
  readonly parent: FrameEntry | undefined
  readonly owner: TargetEntry
}): FrameEntry => ({
  ...options,
  children: new Set(),
  document: undefined,
  expected: Kit.makeExpectations(),
  expectedSameDocument: Kit.makeExpectations(),
  pendingNavigates: new Set(),
  expectedLoaders: new Map(),
  navigations: new Map(),
  failed: new Map(),
  pendingRealms: [],
  removed: false
})

/**
 * The session an iframe has of its own for `frameId`, whose parent's session then doesn't speak for the frame. One
 * whose document is cached has none until it is restored (`adopt`).
 */
export const ownSession = (state: State, frameId: string): TargetEntry | undefined => {
  const target = state.targetsById.get(frameId)
  return target?.kind === "iframe" && target.cached !== true ? target : undefined
}

/**
 * Adds a frame under `parent`, owned by `owner`, the session that lists it. An iframe's session attached before the
 * model listed its parent, as while the page's restore was yet to commit, has no frame yet: the frame is its own. One
 * whose document is cached gets its frame back as it is restored (`adopt`).
 */
export const addFrame = (state: State, frameId: string, parent: FrameEntry, owner: TargetEntry): FrameEntry => {
  const own = ownSession(state, frameId)
  const frameless = own?.frame === undefined ? own : undefined
  const frame = newFrame({ frameId, id: state.ids.navigable(), page: parent.page, parent, owner: frameless ?? owner })
  if (frameless !== undefined) Object.assign(frameless, { frame })
  parent.children.add(frame)
  state.frames.set(frameId, frame)
  state.navigables.set(frame.id, frame)
  state.buffer.emit({ _tag: "FrameAdded", frame: frame.id, parent: parent.id, page: parent.page.id })
  return frame
}

/** Adds a frame, marking one the incoming document of a traversal added under the page, which its commit keeps. */
export const attachFrame = (state: State, frameId: string, parent: FrameEntry, target: TargetEntry): FrameEntry => {
  const frame = addFrame(state, frameId, parent, target)
  if (parent.parent === undefined && parent.page.incoming !== undefined) frame.incoming = true
  return frame
}

/** The context a target's `browserContextId` names: the default one, or one someone else created. */
export const contextFor = (state: State, browserContextId: string | undefined): ContextEntry => {
  const fallback = state.contexts.get(state.defaultContext)!
  if (browserContextId === undefined) return fallback
  const known = state.contextsByCdp.get(browserContextId)
  if (known !== undefined) return known
  if (fallback.browserContextId === undefined && state.attachedAtConnect) {
    fallback.browserContextId = browserContextId
    state.contextsByCdp.set(browserContextId, fallback)
    return fallback
  }
  // A context someone else created
  const entry = new ContextEntry(state.ids.userContext(), browserContextId, false)
  state.contexts.set(entry.id, entry)
  state.contextsByCdp.set(browserContextId, entry)
  keepEndedFramesIfDeclared(state, entry)
  state.buffer.emit({ _tag: "UserContextAdded", context: entry.id, isDefault: false })
  return entry
}

/** A realm the fold learned of, in the tables but not yet reported. */
export const addRealm = (
  state: State,
  realm: Omit<RealmEntry, "ended" | "pending" | "held" | "id" | "delivered">
): RealmEntry => {
  const entry: RealmEntry = {
    ...realm,
    id: state.ids.realm(),
    ended: false,
    pending: false,
    delivered: false,
    held: []
  }
  state.realms.set(entry.id, entry)
  state.realmsByContext.set(contextKey(entry.target, entry.contextId), entry)
  state.realmsByUnique.set(entry.uniqueId, entry)
  return entry
}
