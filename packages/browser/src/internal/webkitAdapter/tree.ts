/**
 * The WebKit adapter's tree of frames, documents and navigations, and how each ends: WebKit never reports an
 * execution context destroyed, so a document's realms end when another document commits in its frame, when the
 * frame goes, or with their target.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as PageNavigation from "../../PageNavigation.ts"
import type * as Protocol from "../../protocol/Protocol.ts"
import * as L1Target from "../../Target.ts"
import type * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as Urls from "../urls.ts"
import { forgetRealm } from "./evaluation.ts"
import {
  type AwaitedErrorPage,
  closingReason,
  type ConnectionEntry,
  type ContextEntry,
  contextKey,
  type DocumentEntry,
  type FrameEntry,
  type NavigationEntry,
  type PageEntry,
  type RealmEntry,
  type RequestEntry,
  retiredTransferKey,
  settleInitialization,
  type State,
  type TargetEntry
} from "./state.ts"

// ── Ending things ─────────────────────────────────────────────────────────────────────────────────────────

const deleteOwnedCollectors = (context: ContextEntry, owner: string) => {
  if (context.requestTiming !== undefined) {
    for (const [hop, timing] of context.requestTiming) {
      if (timing.owner === owner) context.requestTiming.delete(hop)
    }
  }
  if (context.requestSizes !== undefined) {
    for (const [hop, sizes] of context.requestSizes) {
      if (sizes.owner === owner) context.requestSizes.delete(hop)
    }
  }
}

export const removeRealm = (state: State, realm: RealmEntry, reason: L1Target.CloseReason) =>
  Kit.removeRealm(state.buffer, realm, reason, (realm) => {
    // A worker realm owns its requests' timing and size collectors, so ending it drops any still in flight
    if (realm.document === undefined) deleteOwnedCollectors(realm.target.page.context, realm.id)
    state.realms.delete(realm.id)
    if (realm.contextId !== undefined) state.realmsByContext.delete(contextKey(realm.target, realm.contextId))
    realm.document?.realms.delete(realm)
    // What the adapter made in it goes with it
    state.buffer.later(forgetRealm(state, realm.id))
  })

export const endNavigation = (
  state: State,
  navigation: NavigationEntry,
  outcome: Adapter.NavigationOutcome,
  evidence: string
) =>
  Kit.endNavigation(state.buffer, navigation, outcome, evidence, (navigation) => {
    navigation.frame.navigations.delete(navigation.loaderId)
    if (state.navigations.get(navigation.loaderId) === navigation) state.navigations.delete(navigation.loaderId)
  })

/**
 * Ends a page's dedicated workers, with those they started, as its main document is replaced. WebKit can omit
 * `Worker.workerTerminated` then, and doesn't say which frame started a worker, so all of them end with the main
 * document. The wire ends the committing target's workers before it queues the commit (`webkitWire.ts`), so their
 * ends normally fold first, and this finds none of them. It covers a commit that folds ahead of an end, as one a
 * snapshot's resource tree shows before the ends held behind it: once a worker is dropped from `state.workers`, its
 * session's end, and the events held for its gate, find no worker and do nothing.
 */
const endWorkers = (state: State, page: PageEntry, reason: L1Target.CloseReason) => {
  for (const [session, worker] of Array.from(state.workers)) {
    if (worker.target.page !== page) continue
    state.workers.delete(session)
    if (worker.realm !== undefined) removeRealm(state, worker.realm, reason)
  }
}

const dropDocument = (state: State, document: DocumentEntry, reason: L1Target.CloseReason) => {
  for (const realm of Array.from(document.realms)) removeRealm(state, realm, reason)
  state.documents.delete(document.id)
}

/** Ends a frame and everything below it, deepest first. */
export const removeFrame = (state: State, frame: FrameEntry, reason: L1Target.CloseReason, evidence: string) =>
  Kit.removeNavigable(state.buffer, frame, reason, evidence, (frame, reason) => {
    deleteOwnedCollectors(frame.page.context, frame.id)
    state.errorPageFor.delete(frame)
    if (state.frames.get(frame.frameId) === frame) state.frames.delete(frame.frameId)
    state.navigables.delete(frame.id)
    if (frame.document !== undefined) dropDocument(state, frame.document, reason)
  })

/**
 * Drops the frameless requests a context holds, a service worker's script downloads, and their timing and sizes,
 * once what they belong to ends: WebKit reports no end for one still loading as its target, page or context goes.
 */
export const releaseContextRequests = (state: State, belongs: (request: RequestEntry) => boolean) => {
  for (const [key, request] of Array.from(state.requests)) {
    if (request.frame !== undefined || request.context === undefined || !belongs(request)) continue
    request.context.requestTiming?.delete(request.hop)
    request.context.requestSizes?.delete(request.hop)
    Deferred.doneUnsafe(request.finished, Effect.fail("Target ended"))
    state.requests.delete(key)
    for (let hop = 0; hop <= request.redirects; hop++) state.hops.delete(state.ids.hop(request.id, hop))
  }
}

/**
 * Drops a parked transferred document load without emitting facts, as when the page is already closing:
 * fails `finished`, retires its hops under a unique key so `state.hops` stays bounded, and removes its navigation.
 */
export const discardTransferred = (state: State, target: TargetEntry | undefined) => {
  const transferred = target?.transferred
  if (target === undefined || transferred === undefined) return
  target.transferred = undefined
  transferred.request.context?.requestTiming?.delete(transferred.request.hop)
  transferred.request.context?.requestSizes?.delete(transferred.request.hop)
  Deferred.doneUnsafe(transferred.request.finished, Effect.fail(transferred.errorText))
  const retiredKey = retiredTransferKey(transferred.request)
  state.requests.set(retiredKey, transferred.request)
  state.retire(retiredKey)
  transferred.navigation.ended = true
  if (transferred.navigation.frame.navigations.get(transferred.navigation.loaderId) === transferred.navigation) {
    transferred.navigation.frame.navigations.delete(transferred.navigation.loaderId)
  }
  if (state.navigations.get(transferred.navigation.loaderId) === transferred.navigation) {
    state.navigations.delete(transferred.navigation.loaderId)
  }
}

/**
 * Ends the connections `left` picks, whose document or target its caller's event left: WebKit reports no
 * `Network.webSocketClosed` for a socket left this way. With `withPage`, as where a target ended, one of a closing
 * page ends for the page's reason; a commit shows the page is alive. `ended` is why the session that ended did: where
 * it lost the model, the connection ends for that, unless its page is closing. An ended page and a lost connection end
 * their own.
 */
export const endConnections = (
  state: State,
  left: (connection: ConnectionEntry) => boolean,
  options?: {
    readonly withPage?: boolean | undefined
    readonly ended?: Protocol.SessionEnded["why"] | undefined
  }
) => {
  for (const [key, connection] of state.connections) {
    if (!left(connection)) continue
    state.connections.delete(key)
    state.webSocketUrls.delete(key)
    const { page } = connection
    if (options?.ended === "connectionLost" || page?.ended === true) continue
    state.buffer.emit({
      _tag: "ConnectionClosed",
      connection: connection.id,
      reason: (options?.withPage === true && page !== undefined ? closingReason(state, page) : undefined) ??
        (options?.ended === "modelUnavailable" ? new L1Target.ModelUnavailable({}) : undefined)
    })
  }
}

export const endPage = (state: State, page: PageEntry, reason: L1Target.CloseReason, evidence: string) => {
  if (page.ended) return
  page.ended = true
  const sessions = [page.target?.session, page.provisional?.session]
  releaseContextRequests(state, (request) => sessions.includes(request.session))
  // Forgotten without a report: the page's own end is theirs
  endConnections(state, (connection) => connection.page === page)
  discardTransferred(state, page.provisional)
  if (state.targets !== undefined) {
    for (const target of state.targets.values()) {
      if (target.page === page) discardTransferred(state, target)
    }
  }
  for (const [frameId, frame] of Array.from(state.frames)) {
    if (frame === page.main) state.frames.delete(frameId)
  }
  removeFrame(state, page.main, reason, evidence)
  state.pages.delete(page.id)
  state.endedPages.set(page.id, reason)
  state.pagesByProxy.delete(page.pageProxyId)
  for (const [id, obligation] of state.obligations) {
    const owner = obligation._tag === "PausedRequest" ? obligation.target.page : obligation.page
    if (owner === page) {
      state.obligations.delete(id)
      state.buffer.emit({ _tag: "ObligationEnded", obligation: id, reason: "targetGone", evidence })
    }
  }
  Deferred.doneUnsafe(page.ready, Effect.fail(Kit.gone({ _tag: "Page", id: page.id }, reason)))
  // An operation waiting on the page's setup fails as the page has gone, whenever its setup unwinds
  settleInitialization(page, Kit.gone({ _tag: "Page", id: page.id }, reason))
  if (page.setup !== undefined) {
    Deferred.doneUnsafe(page.setup, Effect.fail(Kit.gone({ _tag: "Page", id: page.id }, reason)))
  }
}

// ── Documents ─────────────────────────────────────────────────────────────────────────────────────────────

export const commit = (
  state: State,
  frame: FrameEntry,
  snapshot: {
    readonly loaderId: string
    readonly url: string
    readonly origin: string
    /** The frame's name, as `Page.Frame` reports it: the page's main frame has none, an unnamed frame `""`. */
    readonly name?: string | undefined
  },
  createdBy: Adapter.DocumentCreatedBy,
  evidence: string
): DocumentEntry => {
  // Children of the replaced document end with it
  for (const child of Array.from(frame.children)) {
    removeFrame(state, child, new L1Target.FrameDetached({}), "webkit: the parent's document was replaced")
  }
  const old = frame.document
  if (old !== undefined && frame.parent === undefined) {
    endWorkers(state, frame.page, new L1Target.RealmDestroyed({}))
    // WebKit reports no end for a WebSocket's handshake the replaced document left. It names no frame, so only the
    // main document's replacement shows it was left
    for (const [key, request] of state.requests) {
      if (
        request.resourceType === "webSocket" && !Deferred.isDoneUnsafe(request.finished) &&
        (state.targets.get(request.session)?.page === frame.page || request.worker?.target.page === frame.page)
      ) state.retire(key)
    }
  }
  const document: DocumentEntry = {
    id: state.ids.document(),
    frame,
    loaderId: snapshot.loaderId,
    url: snapshot.url,
    realms: new Set(),
    interactive: false,
    complete: false,
    generation: 0
  }
  state.documents.set(document.id, document)
  frame.document = document
  if (frame.parent === undefined) {
    // One opened before this document was known is its own; a provisional target's waits for that target's commit
    endConnections(state, (connection) => {
      if (connection.page !== frame.page || state.targets.get(connection.session)?.provisional === true) return false
      if (connection.document !== undefined) return true
      connection.document = document
      return false
    })
  }
  state.buffer.emit({
    _tag: "DocumentCommitted",
    document: document.id,
    navigable: frame.id,
    url: Urls.reported(snapshot.url),
    origin: snapshot.origin === "" ? "null" : snapshot.origin,
    name: Option.fromUndefinedOr(snapshot.name).pipe(Option.filter((name) => name !== "")),
    createdBy,
    replaced: Option.fromUndefinedOr(old?.id),
    evidence
  })
  // WebKit never reports a context destroyed: the old document's realms end with it
  if (old !== undefined) dropDocument(state, old, new L1Target.RealmDestroyed({}))
  // After the commit, so the frame has its new document before it stops being pending
  settleErrorPage(state, frame)
  return document
}

/**
 * Keeps a frame pending past its failed navigation's end, for the error page WebKit may load next. Call it before the
 * navigation ends, so the frame is never briefly idle.
 */
export const expectErrorPage = (
  state: State,
  frame: FrameEntry,
  navigation: Pick<NavigationEntry, "id" | "url">
): AwaitedErrorPage => {
  const earlier = state.errorPageFor.get(frame)
  const awaited: AwaitedErrorPage = { navigation: navigation.id }
  state.errorPageFor.set(frame, awaited)
  state.buffer.emit({
    _tag: "ErrorPageExpected",
    navigation: navigation.id,
    navigable: frame.id,
    url: Urls.reported(navigation.url)
  })
  // A frame has one error page to wait for. After the new wait's start, so the frame stays pending
  if (earlier !== undefined) state.buffer.emit({ _tag: "ErrorPageSettled", navigation: earlier.navigation })
  return awaited
}

export const settleErrorPage = (state: State, frame: FrameEntry) => {
  const awaited = state.errorPageFor.get(frame)
  if (awaited === undefined) return
  state.errorPageFor.delete(frame)
  state.buffer.emit({ _tag: "ErrorPageSettled", navigation: awaited.navigation })
}

/**
 * Stock WebKit's error page is a load of its own, about:blank, after the failure (QUIRKS.md, Q199): the failed
 * navigation's document, never a navigation of its own. A load it refuses before any request, such as to a port
 * it blocks, shows only the error page: the goto it stands in for failed then.
 *
 * Call it only for a load's request. The error page always sends one, and an `about:blank` a command or a script
 * loads sends none, so a commit alone never makes a document an error page.
 */
export const errorPage = (
  state: State,
  frame: FrameEntry,
  loaderId: string,
  url: string
): PageNavigation.Id | undefined => {
  const known = state.errorLoaders.get(loaderId)
  if (known !== undefined || Kit.normalize(url) !== "about:blank") return known
  const awaited = state.errorPageFor.get(frame)
  if (awaited !== undefined && awaited.loaderId === undefined) {
    awaited.loaderId = loaderId
    state.errorLoaders.set(loaderId, awaited.navigation)
    return awaited.navigation
  }
  if (frame.expected.list.some((expected) => Kit.normalize(expected.url) === "about:blank")) return undefined
  const refused = frame.expected.list.shift()
  if (refused === undefined) return undefined
  const failed = startNavigationAs(
    state,
    frame,
    refused.id,
    `refused:${refused.id}`,
    refused.url,
    refused.initiatedAs,
    false
  )
  expectErrorPage(state, frame, failed).loaderId = loaderId
  endNavigation(
    state,
    failed,
    {
      _tag: "Failed",
      error: "WebKit showed its error page instead: a load it refused, such as to a port it blocks",
      errorDocument: Option.none()
    },
    "webkit:Network.requestWillBeSent"
  )
  state.errorLoaders.set(loaderId, refused.id)
  return refused.id
}

/**
 * Whether a URL's commit may be a command's though no `Network.requestWillBeSent` started it: an `about:` URL. The
 * `about:` scheme is the only one WebKit loads on its empty-document path (`DocumentLoader::maybeLoadEmpty`,
 * through `LegacySchemeRegistry::shouldLoadURLSchemeAsEmptyDocument`), which makes no resource load, as for
 * `about:blank`. WebKitGTK 2.54.1 cancels `about:` URLs other than `about:blank` and `about:srcdoc` before that
 * path (`shouldCancelLoadingAboutURL`), and loads an iframe's `srcdoc` from substitute data instead.
 */
const loadsWithoutRequest = (url: string) => /^about:/i.test(url)

export const startNavigation = (
  state: State,
  frame: FrameEntry,
  loaderId: string,
  url: string,
  type: Adapter.InitiatedAs,
  sameDocument: boolean,
  /**
   * Whether its start was seen. One first seen as it commits takes a command's expectation only for a URL WebKit
   * loads without a request, whose commit is the only evidence there is; any other load's request would have started
   * it, so its URL alone isn't evidence that it is the command's.
   */
  started = true
): NavigationEntry => {
  // A blank document takes only an expectation to about:blank: it's the error page, or a frame's first document
  const expected = (!started && !loadsWithoutRequest(url)) ||
      (Kit.normalize(url) === "about:blank" &&
        !frame.expected.list.some((expected) => Kit.normalize(expected.url) === "about:blank"))
    ? undefined
    : Kit.take(frame.expected, url)
  return startNavigationAs(
    state,
    frame,
    expected?.id ?? state.ids.navigation(),
    loaderId,
    url,
    expected?.initiatedAs ?? type,
    sameDocument,
    started
  )
}

export const startNavigationAs = (
  state: State,
  frame: FrameEntry,
  id: PageNavigation.Id,
  loaderId: string,
  url: string,
  type: Adapter.InitiatedAs,
  sameDocument: boolean,
  /** Whether its start was seen. One first seen as it commits supersedes nothing: a missing start isn't evidence. */
  started = true
): NavigationEntry => {
  const navigation: NavigationEntry = {
    id,
    frame,
    loaderId,
    url,
    sameDocument,
    documentHop: undefined,
    status: undefined,
    attachment: false,
    ended: false
  }
  if (!sameDocument && started) {
    // A frame has one cross-document navigation at a time: a new one replaces the one in flight
    for (const pending of Array.from(frame.navigations.values())) {
      if (!pending.sameDocument) {
        endNavigation(state, pending, { _tag: "Superseded", by: navigation.id }, "webkit:Network.requestWillBeSent")
      }
    }
  }
  frame.navigations.set(loaderId, navigation)
  state.navigations.set(loaderId, navigation)
  state.buffer.emit({
    _tag: "NavigationStarted",
    navigation: navigation.id,
    navigable: frame.id,
    url: Urls.reported(url),
    initiatedAs: type,
    sameDocument
  })
  // After its start, so the frame stays pending
  if (!sameDocument) settleErrorPage(state, frame)
  return navigation
}

// A load that failed: no content, or an error, by the response it got.
export const failLoad = (state: State, navigation: NavigationEntry, error: string, evidence: string) =>
  endNavigation(
    state,
    navigation,
    navigation.status === 204 || navigation.status === 205
      ? { _tag: "NoContent", status: navigation.status, response: Option.fromUndefinedOr(navigation.documentHop) }
      : { _tag: "Failed", error, errorDocument: Option.none() },
    evidence
  )

// ── Frames and contexts ───────────────────────────────────────────────────────────────────────────────────

/** A child frame, by its key (`frameKey`). */
export const addFrame = (state: State, frameId: string, parent: FrameEntry): FrameEntry => {
  const frame: FrameEntry = {
    frameId,
    id: state.ids.navigable(),
    page: parent.page,
    parent,
    children: new Set(),
    document: undefined,
    expected: Kit.makeExpectations(),
    navigations: new Map(),
    removed: false
  }
  parent.children.add(frame)
  state.frames.set(frameId, frame)
  state.navigables.set(frame.id, frame)
  state.buffer.emit({ _tag: "FrameAdded", frame: frame.id, parent: parent.id, page: parent.page.id })
  return frame
}

export const contextFor = (state: State, browserContextId: string): ContextEntry => {
  const known = state.contextsByWk.get(browserContextId)
  if (known !== undefined) return known
  const fallback = state.contexts.get(state.defaultContext)!
  if (fallback.browserContextId === undefined) {
    // Every context but the default one is created here, so a context nobody created is the default
    fallback.browserContextId = browserContextId
    state.contextsByWk.set(browserContextId, fallback)
    return fallback
  }
  const entry: ContextEntry = {
    id: state.ids.userContext(),
    browserContextId,
    isDefault: false,
    removing: false
  }
  state.contexts.set(entry.id, entry)
  state.contextsByWk.set(browserContextId, entry)
  state.buffer.emit({ _tag: "UserContextAdded", context: entry.id, isDefault: false })
  return entry
}

// ── URLs ──────────────────────────────────────────────────────────────────────────────────────────────────

export const withoutFragment = (url: string): string => {
  const hash = url.indexOf("#")
  return hash < 0 ? url : url.slice(0, hash)
}

export const originOf = (url: string): string => {
  return URL.parse(url)?.origin ?? "null"
}
