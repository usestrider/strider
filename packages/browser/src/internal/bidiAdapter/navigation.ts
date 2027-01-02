/**
 * Navigations on BiDi: the `browsingContext` domain's navigation events as L1's navigations and documents, and
 * the commands that start them. A navigation command whose reply is an error may still have started a
 * navigation, whose outcome the events report; one that never started ends at once, unless its document request
 * is already out under another navigation's identity (`HeldCommand`).
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import type * as Network from "../../bidi-protocol/Network.ts"
import * as Script from "../../bidi-protocol/Script.ts"
import type * as PageNavigation from "../../PageNavigation.ts"
import type * as Protocol from "../../protocol/Protocol.ts"
import type * as L1Target from "../../Target.ts"
import type * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as ProtocolClient from "../protocolClient.ts"
import * as Urls from "../urls.ts"
import * as WorldNames from "../worldNames.ts"
import * as Cleanup from "./cleanup.ts"
import { applyCache } from "./declare.ts"
import { errorPage, errorText, handedOffScheme, intended, opensDataType, originOf } from "./mapping.ts"
import * as OwnerlessWorkers from "./ownerlessWorkers.ts"
import * as RestoredEvents from "./restoredEvents.ts"
import {
  type CacheHold,
  type DocumentEntry,
  type Event,
  type Guess,
  type HeldCommand,
  type HeldEvent,
  type HistoryUpdate,
  navigableById,
  type NavigableEntry,
  navigableOf,
  type NavigationEntry,
  type RealmEntry,
  sendInRealm,
  type State
} from "./state.ts"
import * as SubframeTraversal from "./subframeTraversal.ts"
import {
  aheadOf,
  cancelRestoration,
  commit,
  confirmGuess,
  endCacheHold,
  endHeld,
  endNavigation,
  endUnstarted,
  handOver,
  heldNoContent,
  reclaimPendingSandboxes,
  regainWindow,
  releaseCacheHold,
  restoreCache,
  restoreWithFrames,
  settleCache,
  startNavigation
} from "./tree.ts"

// ── Events ────────────────────────────────────────────────────────────────────────────────────────────────

/** Reports an update of the current document's URL, as `expected`'s navigation or, with null, the page's own. */
const updateDocument = (
  state: State,
  navigable: NavigableEntry,
  { bidi, url, via }: HistoryUpdate,
  expected: Kit.Expected | null,
  /** Whether a traversal still to be heard from stays in place, as for an update known to be the page's own. */
  keeps = false
) => {
  const document = navigable.document!
  const navigation = (bidi === null ? undefined : state.navigations.get(bidi)) ??
    startNavigation(
      state,
      navigable,
      bidi ?? `same:${navigable.bidi}:${url}:${Math.random()}`,
      url,
      via,
      true,
      expected,
      keeps
    )
  if (navigable.page !== navigable) navigable.page.restoring?.frames?.updated(navigation, url)
  document.url = url
  document.urls.add(url)
  state.buffer.emit({
    _tag: "DocumentUrlChanged",
    document: document.id,
    url: Urls.reported(url),
    navigation: navigation.id,
    via
  })
  endNavigation(
    state,
    navigation,
    { _tag: "SameDocument", document: document.id, via },
    `bidi:browsingContext.${via === "fragment" ? "fragmentNavigated" : "historyUpdated"}`
  )
}

/**
 * Asks a committed iframe document how it was navigated to, in Strider's own world. The command names the context, so
 * whichever document is there by then answers: the answer counts only if its realm is the committed document's.
 */
const readNavigationType = (
  state: State,
  navigable: NavigableEntry,
  frames: SubframeTraversal.Watch,
  navigation: NavigationEntry,
  document: L1Target.DocumentId
) =>
  state.send(Script.evaluate({
    expression: "performance.getEntriesByType('navigation')[0]?.type",
    target: { context: navigable.bidi, sandbox: WorldNames.wire(state.worlds, "__strider_utility__") },
    awaitPromise: false,
    resultOwnership: "none"
  })).pipe(
    // The realm that answered is announced before the reply
    Effect.tap(() => state.root().drainObserved),
    Effect.map((result) =>
      result.type === "success" && result.result.type === "string"
        ? { realm: result.realm, type: result.result.value }
        : undefined
    ),
    Effect.orElseSucceed(() => undefined),
    Effect.flatMap((answer) => state.buffer.run(() => frames.read(navigation, document, answer)))
  )

const sameDocument = (
  state: State,
  context: string,
  bidi: string | null,
  url: string,
  via: "fragment" | "historyApi",
  received?: number
) => {
  const navigable = navigableOf(state, context)
  if (navigable === undefined || navigable.document === undefined) return
  const update: HistoryUpdate = { bidi, url, via, received }
  const known = bidi === null ? undefined : state.navigations.get(bidi)
  const bound = bidi === null ? undefined : navigable.commandNavigations.get(bidi)
  let expected: Kit.Expected | null = null
  // startNavigation consumes an exact reply binding itself. Only claim by URL when neither
  // live nor reply identity owns this event, so one observation cannot take two reservations.
  if (known === undefined && bound === undefined) {
    const index = navigable.expected.list.findIndex((expected) => Kit.normalize(expected.url) === Kit.normalize(url))
    if (index >= 0) expected = navigable.expected.list.splice(index, 1)[0]!
    else {
      // Traversal reservations have no destination URL, and the event doesn't say whether the traversal or the page
      // made it. The surviving, unambiguous traversal that hasn't been announced settles that
      const restoring = navigable.restorationAmbiguous ? undefined : navigable.restoring
      if (
        restoring !== undefined && (!restoring.answered || restoring.timedOut) &&
        navigable.expected.list.some((expected) =>
          expected.id === restoring.navigation && expected.initiatedAs === "traversal"
        )
      ) {
        restoring.offer?.(update)
        return
      }
    }
  }
  updateDocument(state, navigable, update, expected)
}

const readiness = (
  state: State,
  context: string,
  bidi: string | null,
  readiness: "interactive" | "complete",
  params: BrowsingContext.NavigationInfo
) => {
  const navigable = navigableOf(state, context)
  const document = navigable?.document
  if (document === undefined) return
  const navigation = bidi === null ? undefined : state.navigations.get(bidi)
  const startedAt = bidi === null ? undefined : navigation?.starts.get(bidi)
  const documentStart = bidi === null ? undefined : document.navigationStarts?.get(bidi)
  if (documentStart !== undefined) {
    if (params.timestamp < documentStart) return
  } else {
    if (
      navigation !== undefined && !navigation.ended && startedAt !== undefined && params.timestamp <= startedAt
    ) {
      // Firefox stamps a delayed old-document load with the current navigation's identity.
      // Its timestamp, not its arrival or a matching destination URL, proves it predates that start. Firefox's
      // timestamps are whole milliseconds, so a load stamped in the same millisecond as the start counts as before it.
      return
    }
    if (bidi !== null && document.navigation !== undefined && document.navigation !== bidi) return
  }
  const reopened = readiness === "interactive" && document.complete
  if (reopened) {
    // Loaded again after it was complete: `document.open()` replaced its tree (probe 17)
    document.generation++
    document.complete = false
    document.interactive = false
  }
  if (readiness === "interactive") document.interactive = true
  if (readiness === "complete") document.complete = true
  const generation = document.generation
  const report = () => {
    if (reopened) state.buffer.emit({ _tag: "DocumentOpened", document: document.id, generation })
    // A reload past the cache holds it until its document has loaded, with every frame the page created as it did
    if (readiness === "complete") releaseCacheHold(state, document.navigable, (hold) => hold.document === document.id)
    state.buffer.emit({ _tag: "DocumentReadiness", document: document.id, readiness })
  }
  // The document's commit is reported, but the navigation that committed it hasn't ended while its command's match
  // is a guess
  const guessed = [...new Set(navigable!.navigations.values())].find((entry) =>
    entry.guess?.outcome?._tag === "Committed" && entry.guess.outcome.document === document.id
  )
  if (readiness === "complete") {
    const stale = navigable!.stale
    if (stale?.document === document.id) state.buffer.later(askDropped(state, navigable!, stale))
    if (guessed !== undefined) state.buffer.later(askGuessed(state, guessed, guessed.guess!))
  }
  if (guessed === undefined) report()
  else guessed.guess!.readiness.push(report)
}

/**
 * For the commit of an earlier load's document under a navigation still in flight: puts back the watch for a restore
 * that overtakes that navigation, which a commit ends.
 */
const keptWatch = (state: State, navigable: NavigableEntry, { id }: NavigationEntry) => {
  const watched = navigable.restoring?.byPage === true && navigable.restoring.navigation === id
  return () => {
    if (watched) watchForRestore(state, navigable, id)
  }
}

/**
 * The nearest of `load` and the loads it took over from that has ended without a document and was going to `url`,
 * normalized. Nothing older than one that has committed its document can still come.
 */
const replacedAt = (load: NavigationEntry | undefined, url: string) => {
  for (let entry = load; entry !== undefined && entry.documentCommitted !== true; entry = entry.tookOver) {
    if (entry.ended && entry.destinations.has(url)) return entry
  }
  return undefined
}

/** Bounds an earlier load's document, committed under `bidi`, by that load's own start, where it had one. */
const boundByStart = (document: DocumentEntry, bidi: string, startedAt: number | undefined) => {
  if (startedAt !== undefined) document.navigationStarts = new Map([[bidi, startedAt]])
}

/**
 * Whether a navigation can't have a document at `url` yet: no response to the current hop of its document request,
 * or, for an `http(s)` URL, which takes a request, no request at all.
 */
const unanswered = (state: State, { documentHop }: NavigationEntry, url: string) => {
  if (documentHop === undefined) return /^https?:/i.test(url)
  const request = state.hops.get(documentHop)
  return request !== undefined && (request.respondedHop !== documentHop || request.challenge?.asked === true)
}

const committed = (state: State, navigable: NavigableEntry, params: BrowsingContext.NavigationInfo) => {
  const url = params.url ?? ""
  const bidi = params.navigation ?? `committed:${navigable.bidi}:${url}`
  // A duplicate commit for the current document is not another document or outcome; the same identity committing
  // another URL is (see the earlier error page below). Firefox 158 commits each of a page's own same-URL
  // navigations (`location.href = location.href`) under the identity of the navigation before it, with no start,
  // and stamps commits with the clock, so only a replacement main realm tells such a commit from a repeat.
  if (
    navigable.document?.navigation === bidi && navigable.document.url === url &&
    !RestoredEvents.replaced(navigable.document)
  ) return
  const known = state.navigations.get(bidi)
  const isError = errorPage(url)
  const bound = navigable.commandNavigations.has(bidi)
  const rejected = navigable.failedNavigation
  const target = Kit.normalize(intended(url))
  const failedHere = isError && rejected?.bidi !== undefined && rejected.bidi !== bidi &&
    Kit.normalize(rejected.url) === target
  const dropped = navigable.droppedStarts.delete(bidi)
  // Each replaced load commits one document
  const loading = navigable.replaced?.documentCommitted === true ? undefined : navigable.replaced
  const replacedLoad = replacedAt(navigable.replaced, target)
  // Firefox 158 registers a command's identity before its load starts, so a commit under an identity with no start
  // received can be an earlier load's. With such a load to account for, it takes neither the identity nor the command
  // waiting for it
  const unstarted = params.navigation !== null && known === undefined && !dropped &&
    (loading !== undefined || failedHere)
  const identifiedFailure = rejected !== undefined &&
    (rejected.bidi === bidi || (bidi !== null && rejected.aliases?.has(bidi)) ||
      (rejected.bidi === undefined && navigable.navigationCommands.size === 0 &&
        Kit.normalize(rejected.url) === Kit.normalize(intended(url))))
  if (
    isError && known !== undefined && !known.ended && rejected !== undefined && rejected.id !== known.id &&
    !known.destinations.has(Kit.normalize(intended(url))) &&
    Kit.normalize(intended(url)) === Kit.normalize(rejected.url)
  ) {
    // Firefox can commit the error page of an earlier navigation it was still loading under the identity of the
    // one that overlaps it, then commit that one's own document under the same identity. An error page for the
    // earlier failure's destination, and for none of this navigation's own (its URL or a redirect hop), is the
    // earlier one's document.
    const watchOn = keptWatch(state, navigable, known)
    const document = commit(
      state,
      navigable,
      url,
      originOf(url),
      { _tag: "ErrorPage", navigation: rejected.id },
      bidi,
      "bidi:browsingContext.navigationCommitted"
    )
    boundByStart(document, bidi, rejected.startedAt)
    watchOn()
    navigable.failedNavigation = undefined
    known.committedOthersErrorPage = true
    return
  }
  // Firefox can commit the replaced load's document under the command's identity once the command's request is out.
  // It has dropped the command's load for that document if it aborted the request first. Otherwise a commit at a URL
  // the command never went to, or before the response to its request, shows that its own document is still to come:
  // a document can't commit before its response starts
  const replaced = replacedAt(known?.tookOver, target)
  if (
    !isError && known?.fromCommand === true && !known.ended && replaced !== undefined &&
    (known.documentDropped !== undefined || !known.destinations.has(target) || unanswered(state, known, url))
  ) {
    replaced.documentCommitted = true
    const watchOn = keptWatch(state, navigable, known)
    const document = commit(
      state,
      navigable,
      url,
      originOf(url),
      { _tag: "Navigation", navigation: replaced.id },
      bidi,
      "bidi:browsingContext.navigationCommitted"
    )
    boundByStart(document, bidi, replaced.startedAt)
    document.startUrl = url
    document.committedAt = params.timestamp
    if (known.documentDropped === undefined) {
      known.displacedBy = replaced.id
      watchOn()
      return
    }
    endNavigation(
      state,
      known,
      { _tag: "Superseded", by: replaced.id },
      "bidi:browsingContext.navigationCommitted"
    )
    return
  }
  // The load a waiting command replaced, or for an error page the one that failed, has had its one outcome
  const earlier = !unstarted
    ? undefined
    : replacedLoad !== undefined
    ? replacedLoad.id
    : failedHere
    ? rejected.id
    : undefined
  if (earlier !== undefined) {
    if (replacedLoad?.id === earlier) replacedLoad.documentCommitted = true
    const document = commit(
      state,
      navigable,
      url,
      originOf(url),
      { _tag: isError ? "ErrorPage" : "Navigation", navigation: earlier },
      bidi,
      "bidi:browsingContext.navigationCommitted"
    )
    document.committedAt = params.timestamp
    if (rejected?.id === earlier) navigable.failedNavigation = undefined
    if (waitingIds(navigable).size > 0) {
      navigable.stale = { bidi, by: earlier, document: document.id, dropped: false }
    }
    return
  }
  if (isError && known === undefined && (unstarted || !bound)) {
    if (
      navigable.pendingTerminals.some((event) =>
        event.kind === "commit" && event.params.navigation === params.navigation
      )
    ) return
    // Observe the browser's document now. A command reply can establish provenance later, but cannot
    // change this immutable observation or commit the document a second time.
    const document = commit(
      state,
      navigable,
      url,
      originOf(url),
      identifiedFailure ? { _tag: "ErrorPage", navigation: rejected!.id } : { _tag: "UnattributedErrorPage" },
      bidi,
      "bidi:browsingContext.navigationCommitted"
    )
    if (identifiedFailure) navigable.failedNavigation = undefined
    else if (navigable.navigationCommands.size > 0) {
      navigable.pendingTerminals.push({ kind: "commit", params, document: document.id, rejected })
    }
    return
  }
  // A commit with no start seen is no evidence that it replaced the navigations in flight, nor that it is a
  // command's: only the command's reply binds it (`commandNavigations`). While there is an earlier load to account
  // for, one that isn't that load's is a navigation of its own, under no wire identity
  const navigation = known ??
    startNavigation(
      state,
      navigable,
      unstarted ? `unstarted:${bidi}:${url}` : bidi,
      intended(url),
      "crossDocument",
      false,
      null
    )
  const document = commit(
    state,
    navigable,
    url,
    originOf(url),
    isError ? { _tag: "ErrorPage", navigation: navigation.id } : { _tag: "Navigation", navigation: navigation.id },
    bidi,
    "bidi:browsingContext.navigationCommitted"
  )
  // With no command to have taken it, the identity is only held until a start shows whose it is
  if (known === undefined && !unstarted && !bound && !dropped && params.navigation !== null) {
    navigation.commitOnly = true
  }
  // Only a document of its own: one committed above under its identity was an earlier load's
  navigation.documentCommitted = true
  navigation.tookOver = undefined
  document.committedAt = params.timestamp
  if (navigable.page !== navigable) {
    const frames = navigable.page.restoring?.frames
    if (frames?.committed(navigation) === true) {
      state.buffer.later(readNavigationType(state, navigable, frames, navigation, document.id))
    }
  }
  document.navigationStarts = new Map(navigation.starts)
  const outcome: Adapter.NavigationOutcome = isError
    ? { _tag: "Failed", error: navigation.fetchFailed ?? errorText(url), errorDocument: Option.some(document.id) }
    : { _tag: "Committed", document: document.id, response: Option.fromUndefinedOr(navigation.documentHop) }
  // The command's outcome waits until it is known whose load this is
  const guess = navigation.guess
  // A load stamped no earlier than the command was written is the command's. Firefox's stamps are by this machine's
  // clock only where it was launched here
  const ownByStamp = state.options.ownership === "launched" && guess?.sentAt !== undefined &&
    navigation.startedAt !== undefined && navigation.startedAt >= guess.sentAt
  if (ownByStamp) navigation.guess = undefined
  if (guess !== undefined && !ownByStamp && !isError) guess.outcome = outcome
  else endNavigation(state, navigation, outcome, "bidi:browsingContext.navigationCommitted")
  if (isError || navigable.pendingTerminals.length === 0) navigable.failedNavigation = undefined
}

const waitingIds = (navigable: NavigableEntry): ReadonlySet<PageNavigation.Id> =>
  new Set([
    ...navigable.expected.list.map((expected) => expected.id),
    ...Array.from(navigable.commandNavigations.values(), (expected) => expected.id)
  ])

/**
 * The navigate commands waiting for their navigation to start, in the order they were sent, whether or not they have
 * replied.
 */
const waitingCommands = (navigable: NavigableEntry): ReadonlyArray<PageNavigation.Id> => {
  const waiting = waitingIds(navigable)
  // One whose request is already out replaces nothing: it was sent before the navigation it would replace
  return navigable.sentCommands.filter((id) => waiting.has(id) && !navigable.heldCommands.has(id))
}

/** Drops the record of an earlier load's commit with the command waiting on it, which gives up. */
const dropStale = (navigable: NavigableEntry, id: PageNavigation.Id) => {
  const stale = navigable.stale
  if (stale === undefined) return
  const bound = navigable.commandNavigations.get(stale.bidi)
  if (bound === undefined ? navigable.expected.list.some((expected) => expected.id === id) : bound.id === id) {
    navigable.stale = undefined
  }
}

/** Records a navigate command as sent, dropping those that neither await a reply nor wait for a start. */
const recordSent = (navigable: NavigableEntry, id: PageNavigation.Id) => {
  const waiting = waitingIds(navigable)
  const kept = navigable.sentCommands.filter((sent) => navigable.navigationCommands.has(sent) || waiting.has(sent))
  navigable.sentCommands.length = 0
  navigable.sentCommands.push(...kept, id)
}

const failed = (
  state: State,
  navigable: NavigableEntry,
  params: BrowsingContext.NavigationInfo,
  aborted: boolean,
  /** The navigate commands waiting to start as the failure was received (`waitingCommands`). */
  waiting: ReadonlyArray<PageNavigation.Id>
) => {
  const navigation = params.navigation === null ? undefined : state.navigations.get(params.navigation) ??
    (navigable.commandNavigations.has(params.navigation)
      ? startNavigation(state, navigable, params.navigation, intended(params.url ?? ""), "crossDocument", false, null)
      : undefined)
  if (navigation === undefined) return
  const evidence = `bidi:browsingContext.${aborted ? "navigationAborted" : "navigationFailed"}`
  if (!aborted && (navigation.status === 204 || navigation.status === 205)) {
    endNavigation(
      state,
      navigation,
      { _tag: "NoContent", status: navigation.status, response: Option.fromUndefinedOr(navigation.documentHop) },
      evidence
    )
    return
  }
  // Firefox fails the old navigation before it starts the one replacing it, unless its document request had failed
  // on its own
  const replacement = navigation.fetchFailed === undefined && !navigation.sameDocument
    ? navigation.interrupted?.by?.id ?? Kit.replacement(waiting, navigation.id)
    : undefined
  // Firefox can commit the replaced load's document under the command's identity, so it is remembered
  if (replacement !== undefined && waiting.includes(replacement) && !navigation.ended) navigable.replaced = navigation
  // With no cause and no command to replace it, another navigation may be about to start, such as the page's own
  if (
    replacement === undefined && !aborted && !navigation.ended && !navigation.sameDocument &&
    navigation.fetchFailed === undefined
  ) {
    if (navigation.interrupted !== undefined) return
    navigation.interrupted = { by: undefined }
    state.buffer.later(askReplaced(state, navigable, navigation, navigation.interrupted))
    return
  }
  endNavigation(
    state,
    navigation,
    replacement !== undefined
      ? { _tag: "Superseded", by: replacement }
      : {
        _tag: "Failed",
        error: aborted ? "navigation aborted" : navigation.fetchFailed ?? "navigation failed",
        errorDocument: Option.none()
      },
    evidence
  )
}

/**
 * Ends an interrupted navigation as failed if nothing replaced it. The page answers an evaluation after any start it
 * had already sent, so an answer, or a failure, folded with no new start means none is coming.
 */
const askReplaced = (
  state: State,
  navigable: NavigableEntry,
  navigation: NavigationEntry,
  interrupted: NonNullable<NavigationEntry["interrupted"]>,
  evidence = "bidi:browsingContext.navigationFailed"
) =>
  askPage(state, navigable).pipe(
    // A command that took it may be a reload, which starts only after the parent process has answered
    Effect.andThen(Effect.suspend(() => navigation.guess === undefined ? Effect.void : askPage(state, navigable))),
    Effect.andThen(state.buffer.run(() => {
      if (navigable.removed || navigation.interrupted !== interrupted || interrupted.by !== undefined) return
      endInterrupted(state, navigation, evidence)
    }))
  )

/** Waits for the page to answer an evaluation, or fail it, and folds what was received before. */
const askPage = (state: State, navigable: NavigableEntry) =>
  state.send(Script.evaluate({
    expression: "0",
    target: { context: navigable.bidi, sandbox: WorldNames.wire(state.worlds, "__strider_utility__") },
    awaitPromise: false,
    resultOwnership: "none"
  })).pipe(
    Effect.exit,
    Effect.tap(() => Effect.suspend(() => state.root().drainObserved))
  )

/**
 * Whether the tab can be leaving its document, once a new main realm waits. Firefox gives a window a new realm and
 * keeps its document only while the tab is in its first `about:blank`, as after a download: there the document is left
 * only once its main realm has ended. Any other tab's new realm is another document's, though the old realm's end can
 * be reported after the new one has answered, so it isn't waited for. A tab connected to elsewhere than at
 * `about:blank` has a history that wasn't seen.
 */
const mainLeft = (navigable: NavigableEntry) =>
  navigable.past.size > 0 || navigable.document?.url.split("#")[0] !== "about:blank" ||
  !Array.from(navigable.document.realms).some((each) => each.world._tag === "Main" && !each.ended)

/**
 * Ends an interrupted navigation: superseded by the one that started after it, or else failed. A restore the page
 * started may be what overtook it, and the page answers an evaluation before the restored realm says so, so a restore
 * check under way for the navigation is waited for first (`watchForRestore`), whether or not the old main realm has
 * been reported ended. In the first `about:blank`, with its main realm alive, nothing is waited for: a window given a
 * new realm, as after a download, keeps its document (`mainLeft`).
 */
const endInterrupted = (state: State, navigation: NavigationEntry, evidence: string): void => {
  const { navigable } = navigation
  const restoring = navigable.restoring
  if (
    restoring?.navigation === navigation.id && mainLeft(navigable) &&
    restoring.afterAnswer?.(() => {
      if (!navigable.removed && !navigation.ended) endInterrupted(state, navigation, evidence)
    }) === true
  ) return
  endNavigation(
    state,
    navigation,
    navigation.interrupted?.by !== undefined
      ? { _tag: "Superseded", by: navigation.interrupted.by.id }
      : { _tag: "Failed", error: navigation.interrupted?.error ?? "navigation failed", errorDocument: Option.none() },
    evidence
  )
}

/**
 * Ends a navigation whose document request Firefox dropped, once no command of its own is unanswered: nothing more
 * may come for it, as after `window.stop()`. As after a failure with no cause, the page is asked, since a navigation
 * of its own may be about to replace this one. A 204 or 205 ends as having no content instead.
 */
export const settleDropped = (state: State, navigation: NavigationEntry) => {
  const { documentDropped, navigable, status } = navigation
  if (documentDropped === undefined || navigation.ended || status === 204 || status === 205) return
  if (navigation.commandError === undefined && navigable.navigationCommands.has(navigation.id)) return
  const error = navigation.commandError ?? documentDropped
  if (navigation.interrupted !== undefined) {
    navigation.interrupted.error ??= error
    return
  }
  navigation.interrupted = { by: undefined, error }
  state.buffer.later(askReplaced(state, navigable, navigation, navigation.interrupted))
}

/** Whether a tab has had a document at this URL, fragments aside. */
const shown = (navigable: NavigableEntry, url: string) => {
  const bare = (url: string) => url.split("#", 1)[0]
  const target = bare(url)
  return [navigable.document?.url ?? "", ...navigable.past.keys()].some((known) => bare(known) === target)
}

/**
 * Settles a `data:` document whose response completed, when it may be one Firefox blocks: a page sending its own tab to
 * a type it doesn't open there. It blocks that by default, and a launch whose preferences turn the block off asks
 * nothing. Firefox reports nothing after that response, so the page is asked, and an answer with
 * no commit, download, or new start fails the navigation. Its answer can overtake the commit of a large document, so
 * it isn't asked where Firefox may go on to commit: for a command's navigation, a type it opens, or a URL the tab has
 * shown, as on a reload or a step back.
 */
export const settleDataResponse = (state: State, params: Network.ResponseCompletedParameters) => {
  if (!state.blocksDataNavigation) return
  const navigation = params.navigation === null ? undefined : state.navigations.get(params.navigation)
  if (navigation === undefined || navigation.ended || navigation.interrupted !== undefined) return
  const { navigable } = navigation
  const { mimeType, url } = params.response
  if (
    navigable.parent !== undefined || navigation.fromCommand || navigable.navigationCommands.has(navigation.id) ||
    opensDataType(mimeType) || shown(navigable, url)
  ) return
  navigation.interrupted = {
    by: undefined,
    error: `Firefox doesn't let a page send its tab to a data: URL of type ${mimeType}`
  }
  state.buffer.later(
    askReplaced(state, navigable, navigation, navigation.interrupted, "bidi:network.responseCompleted")
  )
}

/** A later command replaces the navigations still waiting to start for commands that have failed. */
const replaceHeld = (state: State, navigable: NavigableEntry, by: PageNavigation.Id) =>
  state.buffer.run(() => {
    for (const held of navigable.heldCommands.values()) {
      if (held.error === undefined || held.expected.id === by) continue
      endHeld(state, navigable, held, { _tag: "Superseded", by }, "bidi:browsingContext.navigate")
    }
  })

const inFlight = (navigable: NavigableEntry) =>
  [...navigable.navigations.values()].some((entry) => !entry.ended && !entry.sameDocument)

/**
 * Asks the page whether anything is ahead of a held navigation: with nothing in flight once it has answered, the
 * navigation ends with its command's error. One still in flight ends it as it ends (`endNavigation`).
 */
const askAhead = (state: State, navigable: NavigableEntry, held: HeldCommand, error: string, evidence: string) =>
  askPage(state, navigable).pipe(
    Effect.andThen(state.buffer.run(() => {
      if (navigable.removed) return
      const by = held.dropped !== undefined ? aheadOf(navigable, held) : undefined
      if (by !== undefined) endHeld(state, navigable, held, { _tag: "Superseded", by }, evidence)
      else if (!inFlight(navigable)) {
        endHeld(state, navigable, held, { _tag: "Failed", error, errorDocument: Option.none() }, evidence)
      }
    }))
  )

/**
 * Ends a held navigation whose request Firefox dropped after its command failed: superseded by the navigation ahead of
 * it, and with none, settled by the page's answer.
 */
export const dropHeld = (state: State, navigable: NavigableEntry, held: HeldCommand, error: string) => {
  const evidence = "bidi:network.fetchError"
  const by = aheadOf(navigable, held)
  if (by !== undefined) endHeld(state, navigable, held, { _tag: "Superseded", by }, evidence)
  else state.buffer.later(askAhead(state, navigable, held, error, evidence))
}

/**
 * Settles a command that failed after Firefox sent its document request, without starting its navigation. The
 * navigation stays open while another is in flight, and ends with it (`endNavigation`). With none, the page is asked:
 * it answers after any start it had already sent.
 */
const holdFailed = (state: State, navigable: NavigableEntry, held: HeldCommand, error: string) =>
  Effect.suspend(() => {
    let ask = false
    const evidence = "bidi:browsingContext.navigate"
    return state.buffer.run(() => {
      held.error = error
      const later = navigable.sentCommands.slice(navigable.sentCommands.indexOf(held.expected.id) + 1)
      const by = later[0] ?? (held.dropped !== undefined ? aheadOf(navigable, held) : held.winner)
      const noContent = heldNoContent(held)
      if (noContent !== undefined) endHeld(state, navigable, held, noContent, evidence)
      else if (held.fetchFailed !== undefined) {
        endHeld(state, navigable, held, {
          _tag: "Failed",
          error: held.fetchFailed,
          errorDocument: Option.none()
        }, evidence)
      } else if (by !== undefined) endHeld(state, navigable, held, { _tag: "Superseded", by }, evidence)
      else ask = !inFlight(navigable)
    }).pipe(
      Effect.andThen(Effect.suspend(() => ask ? askAhead(state, navigable, held, error, evidence) : Effect.void))
    )
  })

/**
 * Firefox 158 keeps one navigation per tab, and a command registers its identity before its load starts: until that
 * navigation finishes or a later command replaces it, every start is labeled with it. So once the command's identity
 * is registered, a start under another one shows the command's never comes. The command goes with that start where it
 * loads what the command would, and is otherwise superseded by it: the commands returned are.
 */
const followStart = (
  navigable: NavigableEntry,
  params: BrowsingContext.NavigationInfo,
  received: number | undefined
): ReadonlyArray<Kit.Expected> => {
  // A start also shows that Firefox didn't drop a load for the document committed in its place
  const stale = navigable.stale
  navigable.stale = undefined
  const bidi = params.navigation!
  const url = Kit.normalize(intended(params.url ?? ""))
  const current = navigable.document?.url
  const atCurrent = current !== undefined && Kit.normalize(current) === url
  // A reload reloads the document the frame has when Firefox gets to it
  const loads = (expected: Kit.Expected) =>
    expected.initiatedAs === "reload" ? atCurrent : Kit.normalize(expected.url) === url
  // Those whose identity was registered before this start was received: by the reply, or by an event under it
  const registered: Array<readonly [string | undefined, Kit.Expected]> = []
  for (const [identity, expected] of navigable.commandNavigations) {
    if (identity === bidi || navigable.droppedStarts.has(identity)) continue
    if (
      identity === stale?.bidi || expected.received === undefined || received === undefined ||
      expected.received < received
    ) registered.push([identity, expected])
  }
  // An event came under an identity no reply has named yet: it is the one unanswered command's
  if (stale !== undefined && stale.bidi !== bidi && !navigable.commandNavigations.has(stale.bidi)) {
    const unanswered = navigable.expected.list.filter((expected) =>
      navigable.navigationCommands.has(expected.id) && !navigable.heldCommands.has(expected.id)
    )
    if (unanswered.length === 1) registered.push([undefined, unanswered[0]!])
  }
  if (navigable.commandNavigations.has(bidi)) return registered.map(([, expected]) => expected)
  const index = registered.findLastIndex(([, expected]) => loads(expected))
  if (index >= 0) {
    const [[identity, expected]] = registered.splice(index, 1) as [(typeof registered)[number]]
    if (identity === undefined) Kit.unexpect(navigable.expected, expected.id)
    else navigable.commandNavigations.delete(identity)
    navigable.commandNavigations.set(
      bidi,
      expected.initiatedAs === "reload" ? { ...expected, url: current! } : expected
    )
  } else if (atCurrent && !navigable.expected.list.some((expected) => Kit.normalize(expected.url) === url)) {
    // With a reload's reply not read and nothing under its identity, the URL is all there is: an earlier load can have
    // replaced the document since the reload was sent
    const reload = navigable.expected.list.findIndex((expected) => expected.initiatedAs === "reload")
    if (reload >= 0) navigable.expected.list[reload] = { ...navigable.expected.list[reload]!, url: current }
  }
  return registered.map(([, expected]) => expected)
}

/** Ends a command whose navigation Firefox never starts, for the one that superseded it. */
const supersedeUnstarted = (
  state: State,
  navigable: NavigableEntry,
  expected: Kit.Expected,
  by: PageNavigation.Id,
  evidence: string
) => {
  endUnstarted(state, navigable, expected, { _tag: "Superseded", by }, evidence)
  const commandEnd = navigable.commandEnds.get(expected.id)
  if (commandEnd !== undefined) Deferred.doneUnsafe(commandEnd, Effect.void)
}

/**
 * Ends the command whose load Firefox dropped for an earlier load's document, once both are known: that no start is
 * coming, and, from the command's reply, that the document committed under its identity.
 */
const endStale = (state: State, navigable: NavigableEntry) => {
  const stale = navigable.stale
  if (stale?.dropped !== true) return
  const expected = navigable.commandNavigations.get(stale.bidi)
  if (expected === undefined) return
  navigable.stale = undefined
  supersedeUnstarted(state, navigable, expected, stale.by, "bidi:browsingContext.load")
}

/**
 * For a command Firefox never answers: once the page has answered twice, as for `askDropped`, with no other start, the
 * load that committed is the command's.
 */
const askGuessed = Effect.fnUntraced(
  function*(state: State, navigation: NavigationEntry, guess: Guess) {
    if (Exit.isFailure(yield* askPage(state, navigation.navigable))) return
    if (Exit.isFailure(yield* askPage(state, navigation.navigable))) return
    yield* state.buffer.run(() => {
      if (navigation.navigable.removed || navigation.guess !== guess) return
      confirmGuess(state, navigation, "bidi:browsingContext.load")
    })
  }
)

/** Settles a command's match by the navigation its reply names (`Guess`), once the events before it are folded. */
const settleReply = (state: State, navigable: NavigableEntry, id: PageNavigation.Id, named: string | null) => {
  const navigation = [...navigable.navigations.values()].find((entry) => entry.id === id && !entry.ended)
  if (navigation?.guess === undefined) return
  const evidence = "bidi:browsingContext.navigate"
  // The reply follows the command's commit, and can then name an identity Firefox never starts: after a commit, only a
  // start moves the command
  if (
    named === null || named === navigation.bidi || navigation.starts.has(named) || state.navigations.has(named) ||
    navigation.guess.outcome !== undefined
  ) {
    confirmGuess(state, navigation, evidence)
  } else {
    // Read before a commit too, that identity may never start: only its start moves the command
    navigation.guess.named = named
  }
}

/** The navigation a command took by URL alone, if it is still unsettled. */
const guessedFor = (navigable: NavigableEntry, id: PageNavigation.Id) =>
  [...navigable.navigations.values()].find((entry) => entry.id === id && entry.guess !== undefined)

/**
 * Asks the page, once its earlier load's document has loaded, whether the command's load still starts. A command sent
 * before that document committed reaches the page's process before this question, and Firefox reports its start
 * before the answer. A reload first asks Firefox's parent process about session history, so the page is asked again,
 * after the parent has answered that.
 */
const askDropped = Effect.fnUntraced(
  function*(state: State, navigable: NavigableEntry, stale: NonNullable<NavigableEntry["stale"]>) {
    // A rejected evaluation is no answer: nothing is then proven, and the command waits on
    if (Exit.isFailure(yield* askPage(state, navigable))) return
    if (Exit.isFailure(yield* askPage(state, navigable))) return
    yield* state.buffer.run(() => {
      if (navigable.removed || navigable.stale !== stale) return
      stale.dropped = true
      endStale(state, navigable)
    })
  }
)

const started = (
  state: State,
  navigable: NavigableEntry,
  params: BrowsingContext.NavigationInfo,
  received: number | undefined
) => {
  if (params.navigation === null) return
  // A start for an identity that only a commit holds shows that commit was an earlier load's
  const held = state.navigations.get(params.navigation)
  if (held !== undefined && held.commitOnly !== true) return
  const pending = [...new Set(navigable.navigations.values())].filter((entry) => !entry.ended && !entry.sameDocument)
  // Delivery can lag behind a newer start or a commit; old starts cannot replace newer work.
  if (
    (navigable.document?.committedAt !== undefined && params.timestamp < navigable.document.committedAt) ||
    pending.some((entry) => [...entry.starts.values()].some((timestamp) => params.timestamp < timestamp))
  ) {
    if (held === undefined) navigable.droppedStarts.add(params.navigation)
    return
  }
  if (held !== undefined) {
    state.navigations.delete(params.navigation)
    held.navigable.navigations.delete(params.navigation)
  }
  // Where nothing opens such a URL, Firefox reports this start and no end: its load stops at once, and BiDi has no
  // event for that. The load never touches the frame, so the navigation is reported whole and nothing else on the
  // frame changes. A command waiting for this URL keeps the start as its own, since it hears from its reply
  const scheme = handedOffScheme(intended(params.url ?? ""))
  const url = Kit.normalize(intended(params.url ?? ""))
  if (
    scheme !== undefined && !navigable.commandNavigations.has(params.navigation) &&
    !navigable.expected.list.some((expected) => Kit.normalize(expected.url) === url)
  ) {
    const id = state.ids.navigation()
    state.buffer.emit({
      _tag: "NavigationStarted",
      navigation: id,
      navigable: navigable.id,
      url: Urls.reported(intended(params.url!)),
      initiatedAs: "crossDocument",
      sameDocument: false
    })
    state.buffer.emit({
      _tag: "NavigationEnded",
      navigation: id,
      outcome: { _tag: "Failed", error: `Firefox doesn't load a ${scheme}: URL itself`, errorDocument: Option.none() },
      evidence: "bidi:browsingContext.navigationStarted"
    })
    return
  }
  // A document request this identity sent before its start is its own, so it separates it from any other
  // pending navigation to the same URL, which would otherwise take this start as its restart
  // The command's reply named this identity before it started
  const replied = pending.find((entry) => entry.guess?.named === params.navigation)
  if (replied !== undefined) handOver(state, replied, params.navigation, "bidi:browsingContext.navigationStarted")
  const early = navigable.earlyDocumentRequests.get(params.navigation)
  navigable.earlyDocumentRequests.delete(params.navigation)
  // An interrupted navigation whose URL starts again, after the one that interrupted it was interrupted too, is
  // that navigation restarted, unless its request was dropped or a document request of this identity says it is another
  const restarted = pending.find((entry) =>
    entry.interrupted?.by?.interrupted !== undefined && !entry.interrupted.by.ended && !entry.interrupted.lost &&
    entry.documentDropped === undefined && Kit.normalize(entry.url) === url
  )
  if (
    restarted !== undefined && !early?.urls.has(url) && navigable.expected.list.length === 0 &&
    navigable.commandNavigations.size === 0 && navigable.navigationCommands.size <= 1 &&
    (navigable.navigationCommands.size === 0 || navigable.navigationCommands.has(restarted.id))
  ) {
    const by = restarted.interrupted!.by!
    restarted.interrupted = undefined
    restarted.starts.set(params.navigation, params.timestamp)
    navigable.navigations.set(params.navigation, restarted)
    state.navigations.set(params.navigation, restarted)
    if (early !== undefined) early.request.navigation = by
    // The other has lost, but ends only with this one: a document request may yet show this identity is a third
    by.interrupted!.by = restarted
    by.interrupted!.lost = true
    return
  }
  // The newest beforeunload prompt open on the page holds what starts now. Firefox announces the start of a held
  // navigation, and of a close, with no URL
  // An iframe's matters only to a traversal of the page that may have made it
  const prompt = navigable.page === navigable || navigable.page.restoring?.frames !== undefined
    ? Array.from(state.obligations.values()).findLast((open) =>
      open._tag === "Prompt" && open.beforeUnload && navigableOf(state, open.context) === navigable
    )
    : undefined
  const holding = prompt?._tag === "Prompt" && prompt.navigation === undefined ? prompt : undefined
  const closes = holding?.closes === true && !params.url
  const previous = pending.length === 1 ? pending[0] : undefined
  if (
    !closes && early === undefined &&
    previous !== undefined && previous.documentHop !== undefined && previous.documentDropped === undefined &&
    // A committed load doesn't restart
    previous.guess?.outcome === undefined &&
    navigable.expected.list.length === 0 &&
    navigable.commandNavigations.size === 0 && navigable.navigationCommands.size <= 1 &&
    (navigable.navigationCommands.size === 0 || navigable.navigationCommands.has(previous.id)) &&
    params.timestamp > Math.max(...previous.starts.values()) &&
    Kit.normalize(previous.url) === Kit.normalize(intended(params.url ?? ""))
  ) {
    // Firefox can restart a navigation under another wire identity without another document request, as after
    // a delayed old-document load or over an interrupted load; that identity then commits the first one's
    // response. Correlate provisionally: a distinct document request for this identity separates it again.
    previous.starts.set(params.navigation, params.timestamp)
    // This is the start the page was asked about
    previous.interrupted = undefined
    navigable.navigations.set(params.navigation, previous)
    state.navigations.set(params.navigation, previous)
    return
  }
  // Firefox skips a second start at the URL it is loading unless a command registered it. So another start at the URL
  // of a load a command took, while the command is unanswered and no other waits for it, is the command's
  const guessed = closes ? undefined : pending.find((entry) => {
    if (entry.guess === undefined || Kit.normalize(entry.url) !== url) return false
    const failedAt = navigable.errorReplies.get(entry.id)
    return !entry.starts.has(params.navigation!) &&
      (failedAt === undefined || received === undefined || received < failedAt)
  })
  if (guessed !== undefined && !navigable.expected.list.some((expected) => Kit.normalize(expected.url) === url)) {
    handOver(state, guessed, params.navigation, "bidi:browsingContext.navigationStarted")
  }
  const superseded = closes ? [] : followStart(navigable, params, received)
  // A start that comes before the traversal's updates have been claimed shows they were the page's own, made on the
  // document being left
  if (!closes) navigable.restoring?.disown?.()
  const navigation = startNavigation(
    state,
    navigable,
    params.navigation,
    intended(params.url ?? ""),
    "crossDocument",
    false,
    closes ? null : undefined,
    closes
  )
  if (holding !== undefined) holding.navigation = navigation
  for (const expected of superseded) {
    supersedeUnstarted(state, navigable, expected, navigation.id, "bidi:browsingContext.navigationStarted")
  }
  navigation.starts.set(params.navigation, params.timestamp)
  navigation.startedAt = params.timestamp
  // A traversal command watches its own
  if (navigable.page === navigable && !closes && !navigation.traversal) {
    watchForRestore(state, navigable, navigation.id)
  }
  if (early !== undefined) {
    early.request.navigation = navigation
    navigation.documentHop = early.request.hop
    for (const url of early.urls) navigation.destinations.add(url)
  }
  // One that took a held request already dropped, its command failed, hears nothing more about it
  settleDropped(state, navigation)
}

/** Resolves attribution only; no deferred event can start a competing navigation or commit a document. */
const resolveTerminals = (state: State, navigable: NavigableEntry) => {
  for (let index = 0; !navigable.removed && index < navigable.pendingTerminals.length;) {
    const event = navigable.pendingTerminals[index]!
    const bidi = event.params.navigation
    const known = bidi === null ? undefined : state.navigations.get(bidi)
    const bound = bidi !== null && navigable.commandNavigations.has(bidi)
    const rejected = event.rejected ?? navigable.failedNavigation
    const matchesFailure = !bound && rejected !== undefined && (known === undefined || known.id === rejected.id) &&
      (rejected.bidi === bidi || (bidi !== null && rejected.aliases?.has(bidi)) ||
        (rejected.bidi === undefined && navigable.navigationCommands.size === 0 &&
          Kit.normalize(rejected.url) === Kit.normalize(intended(event.params.url ?? ""))))
    if (known === undefined && !bound && !matchesFailure && navigable.navigationCommands.size > 0) {
      index++
      continue
    }
    navigable.pendingTerminals.splice(index, 1)
    if (event.kind !== "commit") {
      failed(state, navigable, event.params, event.kind === "abort", event.waiting ?? [])
      continue
    }
    const navigation = known ?? (bound
      ? startNavigation(state, navigable, bidi!, intended(event.params.url ?? ""), "crossDocument", false, null)
      : undefined)
    if (navigation !== undefined && !navigation.ended) {
      // This existing outcome expresses the association without an extra fact.
      endNavigation(state, navigation, {
        _tag: "Failed",
        error: navigation.fetchFailed ?? errorText(event.params.url ?? ""),
        errorDocument: Option.some(event.document!)
      }, "bidi:browsingContext.navigationCommitted (correlated)")
    } else if (matchesFailure) {
      // Its Failed(None) was already published: a second NavigationEnded would be a second outcome.
      state.buffer.emit({ _tag: "ErrorDocumentAttributed", document: event.document!, navigation: rejected!.id })
    }
    if (matchesFailure) navigable.failedNavigation = undefined
  }
  if (navigable.navigationCommands.size === 0 && navigable.pendingTerminals.length === 0) {
    for (const [bidi, navigation] of navigable.navigations) {
      if (!navigation.ended) continue
      navigable.navigations.delete(bidi)
      if (state.navigations.get(bidi) === navigation) state.navigations.delete(bidi)
      navigation.starts.clear()
    }
  }
}

export const register = (handlers: Kit.Handlers<Event>) => {
  const terminal = (state: State, params: BrowsingContext.NavigationInfo, kind: "failure" | "abort") => {
    const navigable = navigableOf(state, params.context)
    if (navigable === undefined) return
    // Only a command waiting as it was received can have replaced it, however late its identity resolves
    const waiting = waitingCommands(navigable)
    if (params.navigation !== null) navigable.droppedStarts.delete(params.navigation)
    if (
      params.navigation !== null &&
      (state.navigations.has(params.navigation) || navigable.commandNavigations.has(params.navigation))
    ) {
      failed(state, navigable, params, kind === "abort", waiting)
    } else if (navigable.navigationCommands.size > 0) {
      navigable.pendingTerminals.push({ kind, params, waiting })
    }
    resolveTerminals(state, navigable)
  }
  return handlers
    .on(BrowsingContext.navigationStarted, (params, { received, state }) => {
      const navigable = navigableOf(state, params.context)
      if (navigable === undefined) return
      started(state, navigable, params, received)
      resolveTerminals(state, navigable)
    })
    .on(BrowsingContext.navigationCommitted, (params, { state }) => {
      const navigable = navigableOf(state, params.context)
      if (navigable === undefined) return
      committed(state, navigable, params)
      resolveTerminals(state, navigable)
    })
    .on(BrowsingContext.navigationFailed, (params, { state }) => terminal(state, params, "failure"))
    .on(BrowsingContext.navigationAborted, (params, { state }) => terminal(state, params, "abort"))
    .on(
      BrowsingContext.fragmentNavigated,
      (params, { state, received }) =>
        sameDocument(state, params.context, params.navigation, params.url ?? "", "fragment", received)
    )
    .on(
      BrowsingContext.historyUpdated,
      (params, { state, received }) =>
        sameDocument(state, params.context, null, params.url ?? "", "historyApi", received)
    )
    .on(
      BrowsingContext.domContentLoaded,
      (params, { state }) => readiness(state, params.context, params.navigation, "interactive", params)
    )
    .on(
      BrowsingContext.load,
      (params, { state }) => readiness(state, params.context, params.navigation, "complete", params)
    )
}

// ── Operations ────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Ends the navigation a command started, if nothing else ended it, once the command is over: at its reply, after
 * the events received before it are folded, or when the command is interrupted, as at its deadline, with no reply
 * from Firefox. One whose document request failed ends with that error. One whose own request was dropped and
 * whose identity committed an earlier navigation's error page ends with the command's error, when there is one:
 * Firefox 158 commits that page under a navigation overlapping the earlier one, then sends nothing more for it.
 * Any other whose request was dropped is settled by the page's answer (`settleDropped`).
 */
const commandSettled = (state: State, navigable: NavigableEntry, id: PageNavigation.Id, error?: string) => {
  if (navigable.removed) return
  const navigation = [...navigable.navigations.values()].find((entry) => entry.id === id)
  if (navigation === undefined || navigation.ended) return
  navigation.commandError ??= error
  const failure = navigation.fetchFailed ??
    (navigation.documentDropped !== undefined && navigation.committedOthersErrorPage ? error : undefined)
  if (failure === undefined) return settleDropped(state, navigation)
  endNavigation(
    state,
    navigation,
    { _tag: "Failed", error: failure, errorDocument: Option.none() },
    "bidi:browsingContext.navigate"
  )
}

/**
 * Sends a navigation command whose navigation was expected as `id`. What the browser doesn't implement fails the
 * operation; any other error, the navigation, which ends at once unless the browser started it (Q233) or sent its
 * document request under another navigation's identity, which keeps it open (`holdFailed`).
 *
 * The command also settles when that navigation ends from the browser's events, since its reply then adds nothing.
 * Otherwise the reply's identity binds an expectation not yet taken, its error ends a navigation that never
 * started, and either ends a started navigation whose document request failed (`commandSettled`). Firefox 158 can
 * leave the command unanswered when the previous document's load fires as a failing
 * navigation starts: it starts the navigation again under another identity and commits the error page under that
 * one, which settles the navigation but never the command. A reply that comes after the navigation ended is dropped.
 */
const sendNavigation = (
  state: State,
  navigable: NavigableEntry,
  id: PageNavigation.Id,
  url: string,
  command: Effect.Effect<BrowsingContext.NavigateResult, Protocol.ProtocolError>,
  /** The evidence that a reply naming no navigation, with none started by the time it is folded, started none. */
  noNavigation?: string
) =>
  Effect.suspend(() => {
    recordSent(navigable, id)
    navigable.navigationCommands.add(id)
    const ended = Deferred.makeUnsafe<void>()
    navigable.commandEnds.set(id, ended)
    // Reconsider `regainWindow` / `reclaimPendingSandboxes` on cleanup only with positive evidence the command stayed
    // on the current document without starting a cross-document navigation; never on interruption or a generic error
    // reply. When the command ends that way before any navigation for `id` is observed in `navigations` or reply-bound
    // in `commandNavigations`, mark `navigationAmbiguous` so later realm destruction does not reclaim a pending
    // destination sandbox onto the departing document before an observed `commit` (or `removeNavigable`) clears the
    // uncertainty. A reply-bound command already blocks reclamation via `commandNavigations` until its bound
    // navigation resolves, so it does not set (and never clears) `navigationAmbiguous`.
    let reconsiderRegain = false
    const markNavigationAmbiguous = () => {
      if (
        !navigable.removed && !reconsiderRegain &&
        ![...navigable.navigations.values()].some((entry) => entry.id === id) &&
        ![...navigable.commandNavigations.values()].some((expected) => expected.id === id)
      ) {
        navigable.navigationAmbiguous = true
      }
    }
    /** Where the reply was received, among the events */
    let received: number | undefined
    const written = Effect.suspend(() => {
      navigable.sentAt.set(id, Date.now())
      return command
    })
    const answered = written.pipe(
      Effect.provideService(ProtocolClient.ReplyReceived, (sequence) => {
        received = sequence
      }),
      Effect.provideService(ProtocolClient.ReplyOutcome, (outcome) => {
        if (outcome === "failure" && received !== undefined) navigable.errorReplies.set(id, received)
      })
    )
    return Effect.raceFirst(answered, Effect.as(Deferred.await(ended), undefined)).pipe(
      Effect.tap((reply) =>
        state.buffer.run(() => {
          if (navigable.removed || reply === undefined || reply.navigation === null) return
          const index = navigable.expected.list.findIndex((expected) => expected.id === id)
          if (index < 0) return
          const [expected] = navigable.expected.list.splice(index, 1)
          navigable.commandNavigations.set(reply.navigation, { ...expected!, received })
          endStale(state, navigable)
        })
      ),
      // The reply bypasses the fold worker: fold the events received before it, as its error path does
      Effect.tap((reply) => reply === undefined ? Effect.void : state.root().drainObserved),
      Effect.tap((reply) =>
        reply === undefined ? Effect.void : state.buffer.run(() => {
          if (!navigable.removed) settleReply(state, navigable, id, reply.navigation)
        })
      ),
      Effect.tap((reply) =>
        noNavigation === undefined || reply === undefined || reply.navigation !== null || navigable.removed
          ? Effect.void
          : Effect.andThen(
            Kit.neverStarted(state.buffer, {
              drained: state.root().drainObserved,
              expectations: navigable.expected,
              navigable: navigable.id,
              navigation: id,
              url,
              error: "the browser started no navigation",
              evidence: noNavigation
            }),
            Effect.sync(() => {
              reconsiderRegain = true
            })
          )
      ),
      Effect.as(id),
      Effect.catch((error) =>
        error.reason._tag === "Unsupported"
          ? Effect.andThen(
            state.buffer.run(() => {
              Kit.unexpect(navigable.expected, id)
              reconsiderRegain = true
            }),
            Effect.fail(Kit.protocolError(error))
          )
          : Effect.suspend(() => {
            let failure: Kit.Expected | undefined
            let previous: NavigableEntry["failedNavigation"]
            return Effect.as(
              Effect.andThen(
                state.buffer.run(() => {
                  failure = navigable.expected.list.find((expected) => expected.id === id)
                  if (failure === undefined || navigable.heldCommands.has(id)) return
                  previous = navigable.failedNavigation
                  navigable.failedNavigation = failure
                }),
                Effect.andThen(
                  state.root().drainObserved,
                  Effect.suspend(() => {
                    const held = navigable.heldCommands.get(id)
                    if (held === undefined) {
                      return Kit.neverStarted(state.buffer, {
                        // Those received before the reply are folded: draining again would wait on later traffic
                        drained: Effect.void,
                        expectations: navigable.expected,
                        navigable: navigable.id,
                        navigation: id,
                        url,
                        error: error.message,
                        evidence: "bidi:browsingContext.navigate"
                      })
                    }
                    // Its request was among the events just folded: it hasn't failed yet
                    return Effect.andThen(
                      state.buffer.run(() => {
                        if (navigable.failedNavigation === failure) navigable.failedNavigation = previous
                      }),
                      holdFailed(state, navigable, held, error.message)
                    )
                  })
                ).pipe(Effect.andThen(state.buffer.run(() => {
                  // No other start came before the error: the navigation it took was its own
                  const guessed = guessedFor(navigable, id)
                  if (guessed !== undefined) confirmGuess(state, guessed, "bidi:browsingContext.navigate")
                  markNavigationAmbiguous()
                  commandSettled(state, navigable, id, error.message)
                })))
              ),
              id
            )
          })
      ),
      Effect.onInterrupt(() =>
        state.buffer.run(() => {
          dropStale(navigable, id)
          Kit.unexpect(navigable.expected, id)
          navigable.heldCommands.delete(id)
          const guessed = guessedFor(navigable, id)
          if (guessed !== undefined) confirmGuess(state, guessed, "bidi:browsingContext.navigate")
          markNavigationAmbiguous()
          const navigation = [...navigable.navigations.values()].find((entry) => entry.id === id)
          if (navigation?.interrupted !== undefined) {
            endInterrupted(state, navigation, "bidi:browsingContext.navigate")
          }
        })
      ),
      Effect.ensuring(state.buffer.run(() => {
        navigable.navigationCommands.delete(id)
        navigable.commandEnds.delete(id)
        navigable.errorReplies.delete(id)
        navigable.sentAt.delete(id)
        // With no command left waiting, as after its error, no later one is the record's
        if (waitingIds(navigable).size === 0) navigable.stale = undefined
        commandSettled(state, navigable, id)
        resolveTerminals(state, navigable)
        if (reconsiderRegain && !navigable.removed && !pending(navigable, id)) {
          regainWindow(state, navigable)
          reclaimPendingSandboxes(state, navigable)
        }
      }))
    )
  })

export const navigate = Effect.fnUntraced(function*(
  state: State,
  id: L1Target.NavigableId,
  url: string,
  options: Adapter.NavigateOptions
) {
  const navigable = yield* navigableById(state, id)
  if (Option.isSome(options.referrer)) {
    return yield* Effect.fail(Kit.unsupported("navigation.referrer", "WebDriver BiDi's navigate takes no referrer"))
  }
  if (Option.isSome(options.referrerPolicy)) {
    return yield* Effect.fail(
      Kit.unsupported("navigation.referrerPolicy", "WebDriver BiDi's navigate takes no referrer policy")
    )
  }
  cancelRestoration(navigable)
  yield* settleCache(state, navigable)
  const navigation = Kit.expect(state.ids, navigable.expected, url)
  yield* replaceHeld(state, navigable, navigation)
  return yield* sendNavigation(
    state,
    navigable,
    navigation,
    url,
    state.send(BrowsingContext.navigate({ context: navigable.bidi, url, wait: "none" }))
  )
})

export const reload = Effect.fnUntraced(
  function*(state: State, id: L1Target.NavigableId, options: { readonly ignoreCache: boolean }) {
    const navigable = yield* navigableById(state, id)
    const url = navigable.document?.url ?? ""
    cancelRestoration(navigable)
    yield* settleCache(state, navigable)
    if (!options.ignoreCache) return yield* sendReload(state, navigable, url)
    // Firefox 158 sets the cache behavior a frame takes as the frame is created, so the page bypasses the cache from
    // before the command until the reloaded document has loaded, with every frame it created, or the navigation ends
    // otherwise or is replaced, the page closes, or the reload fails or is interrupted before its navigation is known
    const hold: CacheHold = { navigation: undefined, document: undefined }
    const owns = (held: CacheHold) => held === hold
    state.cache.reloads.set(navigable.bidi, hold)
    return yield* Effect.andThen(
      Kit.protocol(applyCache(state)),
      sendReload(state, navigable, url, (navigation) => hold.navigation = navigation)
    ).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit)
          ? state.buffer.run(() => {
            // A navigation the command never started, which ended at once, leaves no event to end the hold
            if (hold.document === undefined && !pending(navigable, exit.value)) releaseCacheHold(state, navigable, owns)
          })
          : endCacheHold(state, navigable, owns)
          ? Cleanup.report(
            Cleanup.bounded(restoreCache(state)),
            `BiDi could not restore the cache behavior of ${navigable.bidi} after a reload past the cache`
          )
          : Effect.void
      )
    )
  }
)

const sendReload = (
  state: State,
  navigable: NavigableEntry,
  url: string,
  expected?: (navigation: PageNavigation.Id) => void
) =>
  Effect.suspend(() => {
    const navigation = Kit.expect(state.ids, navigable.expected, url, "reload")
    expected?.(navigation)
    return Effect.andThen(
      replaceHeld(state, navigable, navigation),
      sendNavigation(
        state,
        navigable,
        navigation,
        url,
        // Firefox 158 refuses `ignoreCache` whatever its value, so it is never sent
        state.send(BrowsingContext.reload({ context: navigable.bidi, wait: "none" })),
        // Firefox announces a reload's start before it answers, so a reply naming none, with none started, is one
        // that never started
        "bidi:browsingContext.reload replied with no navigation"
      )
    )
  })

/** Whether a navigation is still to start or in flight on the navigable. */
const pending = (navigable: NavigableEntry, id: PageNavigation.Id) =>
  navigable.expected.list.some((expected) => expected.id === id) ||
  [...navigable.commandNavigations.values()].some((expected) => expected.id === id) ||
  [...navigable.navigations.values()].some((navigation) => navigation.id === id && !navigation.ended)

type Restoration = NonNullable<NavigableEntry["restoring"]>

type AddFrames = (held: ReadonlyArray<HeldEvent>, ended: ReadonlySet<string>) => void

/**
 * Commits the document a navigation restored from the back/forward cache, which `realm` says is at `url`, and ends the
 * navigation as `Restored`. Runs in `restoreWithFrames`, which gives `addFrames`.
 */
const commitRestored = (
  state: State,
  navigable: NavigableEntry,
  restoration: Restoration,
  entry: NavigationEntry,
  realm: RealmEntry,
  url: string,
  evidence: string,
  addFrames: AddFrames,
  /** What was held, where the caller had to take it before this. */
  taken?: Array<HeldEvent>,
  /** Waiting realms the window no longer lists (`commit`). */
  stale?: ReadonlySet<RealmEntry>
) => {
  // A restored page that has changed its URL already, as the held history updates show, is looked for at the one the
  // traversal was announced at first: the new one may be another document's
  const from = ((taken ?? restoration.held).length === 0
    ? undefined
    : navigable.started.get(entry.url) ?? navigable.past.get(entry.url)) ?? navigable.past.get(url)
  // Taken before the commit, which ends the restoration
  const held = taken ?? restoration.held.splice(0)
  const document = commit(
    state,
    navigable,
    url,
    realm.origin,
    from === undefined
      ? { _tag: "Navigation", navigation: entry.id }
      : { _tag: "Restored", navigation: entry.id, from: from.id },
    entry.bidi,
    evidence,
    true,
    stale
  )
  // The restored document has had every URL the one it restores had: a traversal within it may return to one
  for (const past of from?.urls ?? []) document.urls.add(past)
  // It had loaded before it was cached, and Firefox reports none of that again. A later `document.open()` is told
  // by a readiness event on a document already complete.
  document.interactive = true
  document.complete = true
  addFrames(held, restoration.destroyed)
  endNavigation(state, entry, { _tag: "Restored", document: document.id }, evidence)
}

/** The value of a string in a script's result. */
const stringOf = (value: Script.RemoteValue | undefined) => value?.type === "string" ? value.value : undefined

/**
 * Watches a cross-document navigation the page's own frame started for being a restore from the back/forward cache,
 * which the page does with `history.back()` and the like. Firefox reports a start and a new main realm, and no commit.
 * So does a new page, until its commit, which comes before the new realm answers. What answers with a complete
 * document and no commit was restored, where the tab can be leaving its document (`mainLeft`). It is asked in Strider's
 * world: Firefox records promise stacks from a realm's first evaluation, so one in the page's own world would change
 * what a loading page sees. The `about:blank` Firefox shows
 * for a moment before many new pages answers so too, as does a new `about:blank` before its commit: one counts as
 * restored only where the navigation was announced at it, after the page left an earlier document, and it is older than
 * the navigation.
 */
const watchForRestore = (state: State, navigable: NavigableEntry, id: PageNavigation.Id) => {
  const released = Deferred.makeUnsafe<void>()
  const evidence = "bidi:script.realmCreated answered with a complete document and no commit"
  const inFlight = () =>
    [...navigable.navigations.values()].find((entry) => entry.id === restoration.navigation && !entry.ended)
  const valid = (realm: RealmEntry) =>
    navigable.restoring === restoration && !navigable.removed && !realm.ended &&
    navigable.pendingRealms.includes(realm) && inFlight() !== undefined
  const ask = Effect.fnUntraced(function*(realm: RealmEntry) {
    if (!valid(realm)) return
    // Addressed to the context: Firefox 158 fails to find the realm by its id while its window is still coming
    const result = yield* sendInRealm(
      state,
      realm,
      Script.evaluate({
        // The time the document was made is its own: a page clock replaces only the page's world's
        expression: "[location.href, document.readyState, performance.timeOrigin]",
        target: {
          context: navigable.bidi as BrowsingContext.BrowsingContext,
          sandbox: WorldNames.wire(state.worlds, "__strider_utility__")
        },
        awaitPromise: false
      }),
      () => valid(realm)
    ).pipe(Effect.orElseSucceed(() => undefined))
    if (result?.type !== "success" || result.result.type !== "array") return
    const [href, readyState, timeOrigin] = result.result.value ?? []
    const url = stringOf(href)
    if (url === undefined || stringOf(readyState) !== "complete") return
    // A new `about:blank`'s time can read a few milliseconds before the start, and a restored one's much more
    const origin = timeOrigin?.type === "number" ? Number(timeOrigin.value) : undefined
    // Strider's world doesn't name the main realm beside it, and Firefox can replace one it announced without
    // reporting its end, as while a restored page's dialog is open: the window's realms, listed after the answer,
    // are to hold both. One already waiting as they are asked for, and not among them, is an id the window had before
    const waiting = [...navigable.pendingRealms]
    const listed = yield* state.send(
      Script.getRealms({ context: navigable.bidi as BrowsingContext.BrowsingContext })
    ).pipe(Effect.orElseSucceed(() => undefined))
    const live = new Set(listed?.realms.map((each) => each.realm))
    if (!live.has(realm.bidi) || !live.has(result.realm)) return
    const stale = new Set(waiting.filter((each) => !live.has(each.bidi)))
    /** A main realm announced since, which the list is too old to judge: its own check is to commit. */
    const newer = (each: RealmEntry) =>
      each.world._tag === "Main" && !each.ended && !live.has(each.bidi) && !stale.has(each)
    const restored = () => {
      const entry = inFlight()
      // Strider's world in the waiting window is what answered, rather than in the one being left
      const answering = state.realms.get(result.realm)
      if (answering === undefined || !navigable.pendingRealms.includes(answering)) return undefined
      // A window given a new realm, as after a download, keeps its old one
      if (!valid(realm) || entry === undefined || !mainLeft(navigable)) return undefined
      if (navigable.pendingRealms.some(newer)) return undefined
      if (url !== "about:blank") return entry
      const older = navigable.past.size > 0 && origin !== undefined && origin < Math.min(...entry.starts.values()) - 50
      return older && Kit.normalize(entry.url) === url ? entry : undefined
    }
    // The reply bypasses the fold worker: a commit received before it is folded first
    yield* state.root().drainObserved
    // In the first `about:blank`, the old realm's end is what tells a restore apart
    yield* state.buffer.waitFor(() => !valid(realm) || mainLeft(navigable) ? true : undefined)
    let found = false
    yield* state.buffer.run(() => {
      found = restored() !== undefined
    })
    if (!found) return
    yield* restoreWithFrames(state, navigable, (addFrames) => {
      let entry = restored()
      if (entry === undefined) return
      // Taken before the navigation it overtook ends
      const held = restoration.held.splice(0)
      // One going somewhere else: the page's traversal overtook it, and Firefox announces no start of its own
      if (entry.fromCommand || entry.documentHop !== undefined) {
        const traversal = state.ids.navigation()
        restoration.navigation = traversal
        entry = startNavigation(state, navigable, `restored:${traversal}`, url, "traversal", false, {
          id: traversal,
          initiatedAs: "traversal"
        }, true)
      }
      commitRestored(state, navigable, restoration, entry, realm, url, evidence, addFrames, held, stale)
    })
  })
  let asking = 0
  const waiting: Array<() => void> = []
  const answered = Effect.suspend(() => {
    if (--asking > 0 || waiting.length === 0) return Effect.void
    return state.buffer.run(() => {
      for (const then of waiting.splice(0)) then()
    })
  })
  const restoration: Restoration = {
    navigation: id,
    byPage: true,
    held: [],
    created: new Set(),
    destroyed: new Set(),
    release: () => {
      RestoredEvents.release(state, restoration.held)
      const workers = OwnerlessWorkers.heldFor(state, navigable)
      if (workers.length > 0) state.buffer.later(OwnerlessWorkers.settle(state, navigable, workers))
      Deferred.doneUnsafe(released, Effect.void)
    },
    // A page with an open dialog never answers, so the question goes with the record
    arrived: (realm) => {
      asking++
      state.buffer.later(Effect.raceFirst(ask(realm), Deferred.await(released)).pipe(Effect.ensuring(answered)))
    },
    afterAnswer: (then) => {
      if (asking === 0) return false
      waiting.push(then)
      return true
    }
  }
  navigable.restoring = restoration
}

export const traverse = Effect.fnUntraced(function*(state: State, id: L1Target.NavigableId, delta: number) {
  const navigable = yield* navigableById(state, id)
  // An unannounced realm cannot distinguish overlapping traversals. Invalidated commands remain
  // in traversalCommands until their replies, so a third command cannot silently regain ownership.
  const overlapping = (navigable.restoring !== undefined && navigable.restoring.byPage !== true) ||
    navigable.traversalCommands.size > 0
  const ambiguous = navigable.restorationAmbiguous || overlapping
  cancelRestoration(navigable)
  yield* settleCache(state, navigable)
  const navigation = Kit.expect(state.ids, navigable.expected, "", "traversal")
  yield* replaceHeld(state, navigable, navigation)
  if (ambiguous) Kit.unexpect(navigable.expected, navigation)
  let replied = false
  // A successful reply comes once the traversal is done, which a `timeout` one (below) doesn't say. A traversal still
  // in flight then, with a new main-world realm and no commit, restored its document from the back/forward cache,
  // which Firefox reports no other way. It may not even have started one (Firefox 158, leaving its JSON viewer).
  // Either way the realm's `location.href` says where it is: the URL Firefox announces a restore at is the history
  // entry's original one, before any redirect, not the restored document's (Firefox 158.0).
  const evidence = "bidi:browsingContext.traverseHistory replied with a new realm and no commit"
  const restore = (
    entry: NavigationEntry,
    realm: RealmEntry,
    url: string,
    evidence: string,
    addFrames: AddFrames
  ) => commitRestored(state, navigable, restoration, entry, realm, url, evidence, addFrames)
  const pendingRealm = () => navigable.pendingRealms.find((pending) => !pending.ended && pending.world._tag === "Main")
  // History updates that may be the traversal's or the page's own, until something shows which
  const unclaimed: Array<HistoryUpdate> = []
  const claim = (update: HistoryUpdate) => {
    const index = navigable.expected.list.findIndex((expected) => expected.id === navigation)
    updateDocument(state, navigable, update, navigable.expected.list.splice(index, 1)[0]!)
  }
  const disown = () => {
    if (navigable.removed || navigable.document === undefined) return
    for (const update of unclaimed.splice(0)) updateDocument(state, navigable, update, null, true)
  }
  // After a `timeout` reply only a URL this document has had, and isn't showing, can be the traversal's: a
  // same-document traversal goes to an entry this document made
  const judge = (update: HistoryUpdate) => {
    const document = navigable.document!
    if (document.urls.has(update.url) && document.url !== update.url) claim(update)
    else updateDocument(state, navigable, update, null, true)
  }
  /** Settles what was held once the command is answered. */
  const answer = () => {
    restoration.answered = true
    if (navigable.document === undefined || RestoredEvents.replaced(navigable.document)) return disown()
    if (restoration.timedOut) {
      // A claim ends the restoration, which disowns the rest
      while (unclaimed.length > 0) judge(unclaimed.shift()!)
      return
    }
    const [first] = unclaimed
    const through = restoration.sameDocumentThrough
    if (first === undefined) return
    if (first.received === undefined || through === undefined || first.received < through) claim(unclaimed.shift()!)
    // All came after a successful reply, so they are the page's own and no traversal is left to hear from
    else for (const update of unclaimed.splice(0)) updateDocument(state, navigable, update, null)
  }
  const released = Deferred.makeUnsafe<void>()
  const restoration = {
    navigation,
    // An earlier traversal whose reply is still to come may be what moves an iframe
    frames: overlapping ? undefined : SubframeTraversal.make(state.navigables.values(), navigable),
    sameDocumentThrough: undefined as number | undefined,
    answered: false,
    timedOut: false,
    offer: (update: HistoryUpdate) => {
      // A replaced document's updates are held for the restore (`restoredEvents.ts`) before they reach this
      if (RestoredEvents.replaced(navigable.document!)) claim(update)
      else if (restoration.answered) judge(update)
      else unclaimed.push(update)
    },
    disown,
    keptDocument: false,
    held: [] as Array<HeldEvent>,
    created: new Set<NavigableEntry>(),
    destroyed: new Set<string>(),
    release: () => {
      disown()
      RestoredEvents.release(state, restoration.held)
      const workers = OwnerlessWorkers.heldFor(state, navigable)
      if (workers.length > 0) state.buffer.later(OwnerlessWorkers.settle(state, navigable, workers))
      Deferred.doneUnsafe(released, Effect.void)
    },
    arrived: (realm: RealmEntry) => {
      if (replied) state.buffer.later(complete(realm))
    }
  }
  const valid = (realm: RealmEntry) =>
    navigable.restoring === restoration && !navigable.removed && !realm.ended && pendingRealm() === realm
  const complete = Effect.fnUntraced(function*(realm: RealmEntry) {
    if (!valid(realm)) return
    const href = yield* sendInRealm(
      state,
      realm,
      Script.evaluate({
        expression: "location.href",
        target: { realm: realm.bidi },
        awaitPromise: false
      }),
      () => valid(realm)
    ).pipe(
      Effect.map((result) =>
        result.type === "success" && result.result.type === "string" ? result.result.value : undefined
      ),
      Effect.orElseSucceed(() => undefined)
    )
    if (href === undefined || !valid(realm)) {
      return yield* state.buffer.run(() => {
        if (valid(realm)) cancelRestoration(navigable)
      })
    }
    yield* restoreWithFrames(state, navigable, (addFrames) => {
      if (!valid(realm)) return
      const announced = [...navigable.navigations.values()].find((pending) => pending.id === navigation)
      if (announced !== undefined) {
        if (!announced.ended) restore(announced, realm, href, evidence, addFrames)
        return
      }
      const index = navigable.expected.list.findIndex((expected) => expected.id === navigation)
      if (index < 0) return
      disown()
      const [taken] = navigable.expected.list.splice(index, 1)
      const started = startNavigation(state, navigable, `restored:${navigation}`, href, "traversal", false, taken)
      restore(started, realm, href, evidence, addFrames)
    })
  })
  // Install before sending: newer commands and events can invalidate this record while the reply
  // is pending. A late reply may use its own surviving record, but can never install one again.
  navigable.restoring = restoration
  navigable.traversalCommands.add(navigation)
  /** Gives up the page's reservation: the command moved nothing in the page's own frame. */
  const settle = (stayed: boolean) => {
    Kit.unexpect(navigable.expected, navigation)
    if (navigable.restoring === restoration) {
      // Do not clear ambiguity that already existed, or disregard a navigation the browser positively announced.
      if (stayed) {
        restoration.release()
        navigable.restoring = undefined
      } else cancelRestoration(navigable)
    }
    if (stayed && !navigable.removed) {
      regainWindow(state, navigable)
      reclaimPendingSandboxes(state, navigable)
    }
  }
  const release = (noHistory: boolean) =>
    state.buffer.run(() => {
      // Only a `no such history entry` rejection with no announced navigation proves the command did not traverse.
      settle(noHistory && ![...navigable.navigations.values()].some((entry) => entry.id === navigation))
    })
  /** Whether the page's own frame has shown the traversal is its own, or something has ended the wait for it. */
  const claimed = () =>
    navigable.restoring !== restoration || navigable.removed || pendingRealm() !== undefined ||
    (!ambiguous && !navigable.expected.list.some((expected) => expected.id === navigation))
  const passes = ({ url }: HistoryUpdate) => navigable.document!.urls.has(url) && navigable.document!.url !== url
  const beforeReply = ({ received }: HistoryUpdate) => {
    const through = restoration.sameDocumentThrough
    return received === undefined || through === undefined || received < through
  }
  /** Waits until it is told whether an iframe made the traversal, and if one did, returns its navigation. */
  const inFrame = Effect.fnUntraced(function*(frames: SubframeTraversal.Watch) {
    yield* state.buffer.run(() => {
      frames.replied()
      if (claimed() || ambiguous || RestoredEvents.replaced(navigable.document!)) return
      if (restoration.timedOut) return answer()
      // One that returns to a URL the page's document has had is the page's, whatever an iframe did
      const index = unclaimed.findIndex((update) => passes(update) && beforeReply(update))
      if (index < 0) return
      // Those received before it are the page's own, applied first, as received
      for (const update of unclaimed.splice(0, index)) updateDocument(state, navigable, update, null, true)
      claim(unclaimed.shift()!)
    })
    const verdict = () =>
      claimed() ? "none" as const : frames.verdict(restoration.timedOut, unclaimed.some(beforeReply))
    yield* Effect.raceFirst(state.buffer.waitFor(verdict), Deferred.await(released))
    let moved: PageNavigation.Id | undefined
    yield* state.buffer.run(() => {
      const found = claimed() ? undefined : verdict()
      if (found === undefined || found === "none") return
      moved = found.id
      settle(true)
    })
    return moved
  })
  return yield* Effect.gen(function*() {
    const exit = yield* Effect.exit(
      state.send(BrowsingContext.traverseHistory({ context: navigable.bidi, delta })).pipe(
        // Firefox 158 starts the traversal, then answers `timeout` if it doesn't see the history index at the target
        // within 1 s, as when the page is slow to load or adds an entry as it shows. The traversal goes on
        Effect.catch((error) =>
          error.reason._tag === "Rejected" && error.reason.code === "timeout"
            ? Effect.sync(() => {
              restoration.timedOut = true
            })
            : Effect.fail(error)
        ),
        // Replies bypass the fold worker. Keep ownership until earlier observations are folded, and note
        // where the reply came: once it has succeeded, a history update received after it isn't the traversal's.
        Effect.provideService(ProtocolClient.ReplyReceived, (received) => {
          restoration.sameDocumentThrough = received
        }),
        Effect.tap(() => state.root().drainObserved),
        Effect.ensuring(Effect.sync(() => {
          navigable.traversalCommands.delete(navigation)
        }))
      )
    )
    if (exit._tag === "Failure") {
      const noHistory = Option.exists(
        Cause.findErrorOption(exit.cause),
        (error) =>
          error.reason._tag === "Rejected" && error.reason.method === "browsingContext.traverseHistory" &&
          error.reason.code === "no such history entry"
      )
      yield* release(noHistory)
      if (noHistory) return Option.none<PageNavigation.Id>()
      // Nothing says whether the command traversed
      return yield* Kit.protocol(Effect.failCause(exit.cause))
    }
    if (restoration.frames !== undefined) {
      const moved = yield* inFrame(restoration.frames)
      if (moved !== undefined) return Option.some(moved)
    }
    let realm: RealmEntry | undefined
    yield* state.buffer.run(() => {
      if (navigable.restoring === restoration && !ambiguous && !navigable.removed) answer()
      if (navigable.restoring !== restoration) {
        if (restoration.keptDocument && !navigable.removed) {
          regainWindow(state, navigable)
          reclaimPendingSandboxes(state, navigable)
        }
        return
      }
      const entry = [...navigable.navigations.values()].find((pending) => pending.id === navigation)
      if (
        ambiguous || navigable.removed || (entry === undefined
          ? !navigable.expected.list.some((expected) => expected.id === navigation)
          : entry.ended)
      ) {
        cancelRestoration(navigable)
        return
      }
      replied = true
      realm = pendingRealm()
    })
    if (realm !== undefined) yield* complete(realm)
    return Option.some(navigation)
  }).pipe(Effect.onInterrupt(() => release(false)))
})
