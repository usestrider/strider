/**
 * Frames, documents and navigations on CDP: the `Page` domain's events, and the commands that navigate.
 *
 * Outcomes are reported only on affirmative evidence (PROTOCOL.md, CDP specifics). A cross-document Page.navigate
 * reply identifies the navigation by frame and loader, independently of the order of reply and events.
 * URL-based matching also checks the announced navigation kind, including whether a reload bypasses the cache.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as Page from "../../cdp/Page.ts"
import type * as L2Page from "../../Page.ts"
import type * as PageNavigation from "../../PageNavigation.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as Reason from "../../Reason.ts"
import * as L1Target from "../../Target.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as BrowserClock from "../browserClock.ts"
import * as Urls from "../urls.ts"
import * as Carried from "./carried.ts"
import { frameMoved, handBackIntercepts } from "./declare.ts"
import { frameDocument, isSameDocument, navigationKind, type ReloadKind } from "./mapping.ts"
import * as Moving from "./moving.ts"
import { emptyErrorStatus, endLeftDocument } from "./network.ts"
import * as PendingWorkers from "./pendingWorkers.ts"
import { documentOpened, furtherThan, reportReadiness } from "./responses.ts"
import {
  canRestore,
  type Deferrable,
  deferred,
  type DocumentEntry,
  type Event,
  frameById,
  type FrameEntry,
  frameOf,
  type NavigationEntry,
  type PageEntry,
  pageOf,
  placement,
  type State,
  type TargetEntry
} from "./state.ts"
import { whileSwapping } from "./swapping.ts"
import { cachedListening, restoreFrames, restoreWorkers } from "./targets.ts"
import {
  attachFrame,
  commit,
  endNavigation,
  endRefusedNavigation,
  finishBeforeUnload,
  removeFrame,
  startNavigation
} from "./tree.ts"

// ── Events ────────────────────────────────────────────────────────────────────────────────────────────────

const restoredTraversal = (frame: FrameEntry, url: string, mainContextUniqueId: string | undefined) => {
  const traversals = Array.from(frame.navigations.values()).filter(canRestore)
  const normalized = Kit.normalize(url)
  // A context can be reported after a competing start, so it can only distinguish traversals to the restored URL.
  // A sole traversal that never had a competitor may have started at a different URL.
  const candidates = traversals.length === 1 && traversals[0]?.replacement === undefined
    ? traversals
    : traversals.filter((pending) => Kit.normalize(pending.url) === normalized)
  const observed = mainContextUniqueId === undefined
    ? []
    : candidates.filter((pending) => pending.incomingMainContext === mainContextUniqueId)
  if (observed.length > 0) return observed.length === 1 ? observed[0] : undefined

  // A session can lack the old document or the context announcement. A URL can then identify only a unique match.
  const [fallback] = candidates
  return candidates.length === 1 && (mainContextUniqueId === undefined || fallback?.incomingMainContext === undefined)
    ? fallback
    : undefined
}

/**
 * A traversal that moves only a subframe is announced on that frame, so the page's waiting one moves there. It goes
 * to an entry at the page's current URL, and no start of the main frame has taken it. The frame must have loaded a
 * document: Chromium calls the first load of each frame in a page just gone back to a history navigation too.
 */
const moveTraversal = (state: State, frame: FrameEntry, url: string) => {
  const main = state.navigables.get(frame.page.id)
  if (main?.document === undefined || frame.document === undefined || frame.document.initialBlank) return
  const at = Kit.normalize(main.document.url)
  const index = main.expected.list.findIndex((expected) =>
    expected.initiatedAs === "traversal" && Kit.normalize(expected.url) === at
  )
  if (index < 0) return
  const [expected] = main.expected.list.splice(index, 1)
  frame.expected.list.push({ ...expected!, url })
}

/** How long a restored page's worker has to start before it is warned about: one still loading its script hasn't. */
const workerStartMillis = 5_000

/**
 * Chromium can lose its report of a worker that started as its page was left, which leaves the worker held for good
 * once the page is restored. Nothing tells such a worker from one still loading its script, so one of this document
 * that no session has attached to is warned about only after a wait, if the page still shows the restore.
 */
const warnOfUnstartedWorkers = (state: State, document: DocumentEntry): void => {
  const { frame, restored } = document
  const page = frame.page.id
  const unstarted = Array.from(state.discovered).filter(([, { attached, startedIn }]) =>
    !attached && startedIn?.page === page && startedIn.loaderId === document.loaderId
  )
  if (unstarted.length === 0) return
  const warn = BrowserClock.sleep(workerStartMillis).pipe(Effect.andThen(Effect.suspend(() => {
    // Another restore of this document waits again
    if (frame.removed || frame.document !== document || document.restored !== restored) return Effect.void
    return Effect.forEach(unstarted, ([id, worker]) => {
      if (state.discovered.get(id) !== worker || worker.attached || worker.warned) return Effect.void
      worker.warned = true
      return Effect.logWarning(
        `The worker ${id} hasn't started since the page ${page} was restored. The restored document started it, or ` +
          "the one before it did as it was left, and Chromium can leave such a worker stuck. If a worker of this page " +
          "doesn't answer, and its script isn't still loading, reloading the page starts it again."
      )
    }, { discard: true })
  })))
  state.buffer.later(Effect.forkIn(warn, state.cleanupScope))
}

/**
 * Lists a restored document's frames and then its workers, and beside that sends the page's interception again, which
 * `restored` waits for both of. Chromium gives an interceptor only to the documents the page shows as it is sent, so
 * what was registered while this one was cached misses it until then. A request it makes as it is shown goes first.
 */
const listRestored = (
  state: State,
  target: TargetEntry,
  document: DocumentEntry,
  unlisted: ReadonlyArray<Deferrable>
): void => {
  const done = Deferred.makeUnsafe<void>()
  document.restored = done
  const listed = restoreFrames(state, target, document, unlisted).pipe(
    Effect.andThen(Effect.suspend(() => restoreWorkers(state, target, document) ?? Effect.void))
  )
  const work = Effect.all([handBackIntercepts(state, target, document.frame.page).pipe(Effect.ignore), listed], {
    concurrency: "unbounded",
    discard: true
  }).pipe(Effect.ensuring(Deferred.succeed(done, undefined)))
  state.buffer.later(Effect.forkIn(work, state.cleanupScope))
  warnOfUnstartedWorkers(state, document)
}

type About = Pick<Deferrable, "frame" | "starts" | "commits" | "restarts" | "attaches">

/**
 * Keeps an event about a frame from the session of a cached iframe, whose frames aren't listed, to fold once it is
 * restored, in the order received among all that the restore brings. A `pageshow` handler's can come before the page's
 * session says anything of the restore. Whether it was.
 */
const keepUntilRestored = <P>(
  params: P,
  event: Event,
  handler: (params: P, event: Event) => void,
  about: About
): boolean => {
  if (event.target?.cached !== true) return false
  ;(event.target.heard ??= []).push(deferred(params, event, handler, about))
  return true
}

const keepUnlisted = <P>(
  params: P,
  event: Event,
  handler: (params: P, event: Event) => void,
  about?: About
): void => {
  const page = event.target?.page
  const unlisted = (page?.restoring ?? page?.incoming)?.unlisted
  unlisted?.push(deferred(params, event, handler, about))
}

/**
 * Drops the `Page` events held about a frame as a commit of it is handled. Only events of a frame not yet listed are
 * held, whether the commit lists it or its new session already has, so all were received before the commit, about the
 * documents it replaces. Messages and contexts are kept elsewhere, and still reported.
 */
const dropHeld = (page: PageEntry, frameId: string): void => {
  const unlisted = (page.restoring ?? page.incoming)?.unlisted
  if (unlisted === undefined) return
  for (let index = unlisted.length - 1; index >= 0; index--) {
    if (unlisted[index]!.frame === frameId) unlisted.splice(index, 1)
  }
}

/**
 * Keeps an event about the page's own document that came from the incoming document of a traversal, to fold once it
 * is committed. Whether it was.
 */
const keepForCommit = <P>(
  frame: FrameEntry,
  params: P,
  event: Event,
  handler: (params: P, event: Event) => void
): boolean => {
  const incoming = frame.parent === undefined ? frame.page.incoming : undefined
  incoming?.kept.push(deferred(params, event, handler))
  return incoming !== undefined
}

export const register = (handlers: Kit.Handlers<Event>) =>
  handlers
    .on(Page.frameAttached, function attached(params, event) {
      if (keepUntilRestored(params, event, attached, { frame: params.frameId, attaches: true })) return
      const { state, target } = event
      if (target === undefined || state.frames.has(params.frameId)) return
      const parent = state.frames.get(params.parentFrameId)
      if (parent === undefined) return keepUnlisted(params, event, attached, { frame: params.frameId, attaches: true })
      const frame = attachFrame(state, params.frameId, parent, target)
      commit(
        state,
        frame,
        { loaderId: `initial:${frame.frameId}`, url: "about:blank", origin: "null", reportedBy: target },
        () => ({ _tag: "InitialBlank" }),
        undefined,
        "cdp:Page.frameAttached"
      )
    })
    .on(Page.frameDetached, function detached(params, event) {
      if (params.reason !== "swap") Moving.removed(event.state, params.frameId)
      if (keepUntilRestored(params, event, detached, { frame: params.frameId })) return
      const { state, received } = event
      const frame = state.frames.get(params.frameId)
      if (params.reason === "swap") return
      if (frame === undefined) return keepUnlisted(params, event, detached, { frame: params.frameId })
      removeFrame(state, frame, new L1Target.FrameDetached({}), "cdp:Page.frameDetached", received)
      Moving.sync(state)
    })
    .on(Page.frameStartedNavigating, function started(params, event) {
      const starts = isSameDocument(params.navigationType) ? undefined : params.loaderId
      if (keepUntilRestored(params, event, started, { frame: params.frameId, starts })) return
      const { state, received } = event
      const frame = state.frames.get(params.frameId)
      if (frame === undefined) return keepUnlisted(params, event, started, { frame: params.frameId })
      if (frame.beforeUnload !== undefined) finishBeforeUnload(state, frame.beforeUnload, received)
      const kind = navigationKind(params.navigationType)
      if (frame.parent !== undefined && kind === "traversal") moveTraversal(state, frame, params.url)
      const navigation = startNavigation(
        state,
        frame,
        params.loaderId,
        params.url,
        kind,
        isSameDocument(params.navigationType),
        received
      )
      const attempt = frame.beforeUnload
      if (!navigation.sameDocument && attempt !== undefined) {
        if (attempt.navigation !== undefined) attempt.navigation.beforeUnload = undefined
        attempt.navigation = navigation
        navigation.beforeUnload = "open"
      }
    })
    .on(Page.frameStoppedLoading, function stopped(params, event) {
      if (event.target?.cached === true) Moving.stopped(event.state, event.target, params.frameId, event.received)
      if (keepUntilRestored(params, event, stopped, { frame: params.frameId })) return
      const { state, received } = event
      const frame = state.frames.get(params.frameId)
      if (frame === undefined) return keepUnlisted(params, event, stopped, { frame: params.frameId })
      if (event.target !== undefined) Moving.stopped(state, event.target, params.frameId, received)
      // Chromium doesn't send this for the main frame between the next document's response and its commit, so the page
      // stayed, even where the navigation stays open, as one aborted does until its download is announced
      if (frame.parent === undefined) frame.page.swapping = false
      // A frame stops loading once no navigation request is left on it, so one a newer navigation replaced has
      // already ended. A document request aborted before any response, as for a URL whose scheme the browser
      // won't load, then ended its navigation. A download is decided from a response, so it isn't one of these.
      // An error status with no body whose error page never committed ended its navigation too
      for (const navigation of Array.from(frame.navigations.values())) {
        navigation.stoppedLoading = true
        if (navigation.beforeUnload === "dismissed") {
          endRefusedNavigation(state, navigation, received)
        } else if (navigation.beforeUnload === "open") {
          navigation.beforeUnload = "stopped"
        }
        if (navigation.sameDocument || navigation.failed === undefined) continue
        if (navigation.failed === "net::ERR_ABORTED" && navigation.responded) continue
        endNavigation(
          state,
          navigation,
          { _tag: "Failed", error: navigation.failed, errorDocument: Option.none() },
          "cdp:Page.frameStoppedLoading",
          received
        )
      }
    })
    .on(Page.frameNavigated, function navigated(params, event) {
      if (event.target?.cached === true && event.target.targetId === params.frame.id) {
        Moving.committed(event.state, params.frame.id, params.frame.loaderId)
      }
      if (keepUntilRestored(params, event, navigated, { frame: params.frame.id, commits: params.frame.loaderId })) {
        return
      }
      const { state, target, received } = event
      if (target === undefined) return
      const f = params.frame
      Carried.committed(state, target, f.loaderId)
      // The main frame's renderer matters only once a setting that renderers share applies to it
      if (
        (target.kind === "iframe" && target.frame?.frameId === f.id) ||
        (target.kind === "page" && f.parentId === undefined)
      ) {
        const left = target.origin
        target.origin = f.securityOrigin
        // Chromium may report every opaque origin, as a sandboxed document's, as the same string
        const changed = left !== f.securityOrigin || left === "://" || left === "null"
        if (changed) target.moves = (target.moves ?? 0) + 1
        if (changed && (target.kind === "iframe" ? left !== undefined : target.rendererAsked === true)) {
          state.buffer.later(frameMoved(state, target))
        }
      }
      const snapshot = { ...frameDocument(f), reportedBy: target }
      let frame = state.frames.get(f.id)
      if (frame === undefined) {
        const parent = frameOf(state, f.parentId)
        if (parent === undefined) return keepUnlisted(params, event, navigated, { frame: f.id, commits: f.loaderId })
        frame = attachFrame(state, f.id, parent, target)
      }
      dropHeld(frame.page, f.id)
      // A frame that joined its parent's renderer committed there under its own session's interception, which ended
      // with that session. The parent's reaches only a document committed before the command
      if (
        (frame.handedBack === true || state.handedBackUnlisted.has(f.id)) && target === frame.parent?.owner
      ) {
        frame.handedBack = undefined
        state.handedBackUnlisted.delete(f.id)
        const moved = frame
        state.buffer.later(
          handBackIntercepts(state, target, frame.page).pipe(
            Effect.ensuring(Effect.sync(() => Moving.settled(state, moved.frameId)))
          )
        )
      }
      // A frame that committed in a session of its own moved nowhere the parent's session has to reach
      if (target.kind === "iframe" && target.frame?.frameId === f.id) Moving.committed(state, f.id, f.loaderId)
      // A page left again takes the iframes its restore had yet to list
      if (frame.parent === undefined) Moving.dropUnlisted(state, frame.page, f.loaderId)
      // Another document takes the place of the one a traversal was to restore, and what ended iframes of it had said
      if (frame.parent === undefined && params.type !== "BackForwardCacheRestore") frame.page.endedEarly = undefined
      // The page's commit ends the incoming document's lead
      const incoming = frame.parent === undefined ? frame.page.incoming : undefined
      if (incoming !== undefined) frame.page.incoming = undefined
      // A new document has none of the workers the page had as it was attached to
      if (frame.parent === undefined) PendingWorkers.clear(state, frame.page)
      const foldKept = () => {
        for (const kept of incoming?.kept ?? []) kept.fold()
      }
      // The document the frame leaves takes its unfinished load with it
      const left = frame.document?.loaderId
      if (left !== undefined && left !== f.loaderId) endLeftDocument(state, frame, left, received)
      const errorPage = f.url.startsWith("chrome-error://")
      // The error page of a navigation that already failed: its document, not a navigation of its own, which
      // would replace one started since
      const failed = errorPage ? frame.failed.get(f.loaderId) : undefined
      frame.failed.clear()
      if (failed !== undefined) {
        commit(
          state,
          frame,
          snapshot,
          () => ({ _tag: "ErrorPage", navigation: failed.id }),
          failed,
          "cdp:Page.frameNavigated",
          received
        )
        foldKept()
        return
      }
      const restored = params.type === "BackForwardCacheRestore"
      const previous = state.documentsByLoader.get(f.loaderId)
      const mainContextUniqueId = previous?.frame === frame ? previous.mainContextUniqueId : undefined
      // A restore commits under the restored document's loader id, not the traversal's. A commit with no start
      // seen, such as a tab's startup navigation that started before the frame tree was read, is no evidence that it
      // replaced the navigations in flight, nor that it is a command's
      const navigation = state.navigations.get(f.loaderId) ??
        (restored ? restoredTraversal(frame, snapshot.url, mainContextUniqueId) : undefined) ??
        startNavigation(state, frame, f.loaderId, snapshot.url, "crossDocument", false, received, false)
      // Chromium shows an error status with no body as an error page, where Firefox and WebKit commit the empty
      // body: it is the response's document. It keeps the error page's URL, whose opaque origin is the one the
      // document has, so nothing reads the response's origin's storage in it
      const emptyStatus = errorPage && emptyErrorStatus(navigation)
      const document = commit(
        state,
        frame,
        snapshot,
        (navigation) =>
          restored && previous !== undefined
            ? { _tag: "Restored", navigation: navigation!.id, from: previous.id }
            : errorPage && !emptyStatus
            ? { _tag: "ErrorPage", navigation: navigation!.id }
            : { _tag: "Navigation", navigation: navigation!.id },
        navigation,
        "cdp:Page.frameNavigated",
        received
      )
      // A document is cached only once it has loaded. Set before what it says since, as of `document.open()`, folds
      if (restored) document.readiness = "complete"
      // Started before the traversal ends, which would otherwise take the restore to be over
      if (restored && frame.parent === undefined) listRestored(state, target, document, incoming?.unlisted ?? [])
      endNavigation(
        state,
        navigation,
        errorPage && !emptyStatus
          ? { _tag: "Failed", error: navigation.failed ?? "error page", errorDocument: Option.some(document.id) }
          : restored
          ? { _tag: "Restored", document: document.id }
          : { _tag: "Committed", document: document.id, response: Option.fromUndefinedOr(navigation.documentHop) },
        "cdp:Page.frameNavigated",
        received
      )
      foldKept()
    })
    .on(Page.navigatedWithinDocument, function moved(params, event) {
      if (keepUntilRestored(params, event, moved, { frame: params.frameId })) return
      const { state, received } = event
      const frame = state.frames.get(params.frameId)
      const document = frame?.document
      if (frame === undefined || document === undefined) {
        return keepUnlisted(params, event, moved, { frame: params.frameId })
      }
      if (keepForCommit(frame, params, event, moved)) return
      const via = params.navigationType === "fragment" ? "fragment" : "historyApi"
      let navigation = [...frame.navigations.values()].find((navigation) =>
        navigation.sameDocument && Kit.normalize(navigation.url) === Kit.normalize(params.url)
      )
      if (navigation === undefined) {
        navigation = startNavigation(
          state,
          frame,
          `same:${frame.frameId}:${params.url}:${Math.random()}`,
          params.url,
          via,
          true,
          received
        )
      }
      document.url = params.url
      state.buffer.emit({
        _tag: "DocumentUrlChanged",
        document: document.id,
        url: Urls.reported(params.url),
        navigation: navigation.id,
        via
      })
      endNavigation(
        state,
        navigation,
        { _tag: "SameDocument", document: document.id, via },
        "cdp:Page.navigatedWithinDocument",
        received
      )
    })
    .on(Page.documentOpened, function opened(params, event) {
      if (keepUntilRestored(params, event, opened, { frame: params.frame.id, restarts: true })) return
      const { state } = event
      const frame = state.frames.get(params.frame.id)
      const document = frame?.document
      if (frame === undefined || document === undefined) {
        return keepUnlisted(params, event, opened, { frame: params.frame.id, restarts: true })
      }
      if (keepForCommit(frame, params, event, opened)) return
      // The snapshot that found the document further along counted this reopening, then held it here
      const attached = document.attachedReadiness
      if (attached?.startedOver === true && event.received < attached.received) {
        attached.startedOver = false
        return
      }
      documentOpened(state, document)
    })
    .on(Page.lifecycleEvent, function lifecycle(params, event) {
      const about = { frame: params.frameId, restarts: params.name === "init" }
      if (keepUntilRestored(params, event, lifecycle, about)) return
      const { state } = event
      const frame = state.frames.get(params.frameId)
      const document = frame?.document
      if (frame === undefined || document === undefined) {
        return keepUnlisted(params, event, lifecycle, { frame: params.frameId, restarts: params.name === "init" })
      }
      if (keepForCommit(frame, params, event, lifecycle)) return
      if (document.loaderId?.startsWith("initial:") && params.name === "init") {
        state.documentsByLoader.delete(document.loaderId)
        document.loaderId = params.loaderId
        state.documentsByLoader.set(params.loaderId, document)
      }
      if (document.loaderId !== params.loaderId) return
      const readiness = params.name === "DOMContentLoaded"
        ? "interactive"
        : params.name === "load"
        ? "complete"
        : undefined
      // `Page.setLifecycleEventsEnabled` replays the events a document already had, so a resync reports a loaded
      // document's `DOMContentLoaded` again: a fact that doesn't move the document forward is dropped
      if (readiness === undefined || document.readiness === "complete" || document.readiness === readiness) return
      // One from before `document.readyState` was read goes no further than the answer
      const attached = document.attachedReadiness
      if (attached !== undefined && event.received < attached.received && furtherThan(readiness, attached.readyState)) {
        return
      }
      document.readiness = readiness
      reportReadiness(state, document, readiness)
    })

// ── Operations ────────────────────────────────────────────────────────────────────────────────────────────

/** CDP's names for the `Referrer-Policy` header's policies. */
const referrerPolicies: Record<L2Page.ReferrerPolicy, Page.ReferrerPolicy> = {
  "no-referrer": "noReferrer",
  "no-referrer-when-downgrade": "noReferrerWhenDowngrade",
  origin: "origin",
  "origin-when-cross-origin": "originWhenCrossOrigin",
  "same-origin": "sameOrigin",
  "strict-origin": "strictOrigin",
  "strict-origin-when-cross-origin": "strictOriginWhenCrossOrigin",
  "unsafe-url": "unsafeUrl"
}

/**
 * The WebUI pages that take Chromium down when a context the browser created over CDP navigates to them, the list
 * Playwright keeps for the same crash (microsoft/playwright#41935). An off-the-record profile disallows them, so
 * Chromium sends the navigation to the original profile, and when the profile was created by
 * `Target.createBrowserContext` the browser segfaults before it replies.
 */
const crashingWebUiHosts = new Set(["apps", "extensions", "help", "history", "password-manager", "settings"])

/**
 * The crashing WebUI host `url` names, in any spelling Chromium reads as one: any case, `chrome:` with any number
 * of slashes or backslashes, one `view-source:` prefix, tabs and newlines anywhere, surrounding spaces or controls,
 * userinfo, a single trailing port, valid or not, and a host that maps to one of them, as fullwidth or escaped
 * letters and soft hyphens do. A nested `view-source:` isn't one (Chromium opens `about:blank`), nor is an
 * authority whose host still holds a colon or brackets after stripping that port (Chromium rejects it as invalid).
 */
export const crashingWebUiHost = (url: string): string | undefined => {
  // The URL parser removes tabs and newlines anywhere, and trims controls and spaces at either end, of the URL and
  // of the one a `view-source:` URL shows
  // oxlint-disable-next-line no-control-regex -- URL parsing trims leading and trailing C0 controls and spaces
  const trim = (text: string) => text.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "")
  let rest = trim(url.replace(/[\t\n\r]/g, "")).toLowerCase()
  if (rest.startsWith("view-source:")) rest = trim(rest.slice("view-source:".length))
  const authority = /^chrome:[/\\]*([^/\\?#]*)/.exec(rest)?.[1]
  if (authority === undefined) return undefined
  // Chromium splits a port at the last `:` after any `]` and drops it on `chrome:`, even when it isn't a number,
  // then maps the remaining host as an HTTP URL's host: colons or brackets reject it, escapes decode, and IDNA
  // folds fullwidth letters and removes soft hyphens
  const hostport = authority.slice(authority.lastIndexOf("@") + 1)
  const colon = hostport.lastIndexOf(":")
  const named = colon > hostport.lastIndexOf("]") ? hostport.slice(0, colon) : hostport
  if (/[:[\]]/.test(named)) return undefined
  let host: string
  try {
    host = new URL(`http://${named}/`).hostname
  } catch {
    return undefined
  }
  return crashingWebUiHosts.has(host) ? host : undefined
}

/** Takes an event already reported for this command, keeping its public navigation id. */
const takeObserved = (
  frame: FrameEntry,
  observed: Set<NavigationEntry>,
  matches: (navigation: NavigationEntry) => boolean
): PageNavigation.Id | undefined => {
  for (const navigation of observed) {
    if (!matches(navigation)) continue
    for (const pending of frame.pendingNavigates) pending.delete(navigation)
    return navigation.id
  }
  return undefined
}

export const navigate = Effect.fnUntraced(function*(
  state: State,
  navigable: L1Target.NavigableId,
  url: string,
  options: Adapter.NavigateOptions
) {
  const frame = yield* frameById(state, navigable)
  // Extra headers that set `Referer` own it: Chromium would send theirs beside a referrer, and send it untrimmed
  // against a policy, cancelling the navigation, so either option is refused before anything is sent
  const headers = state.registry.overrides(placement(frame.page)).get("ExtraHeaders")
  const given = Option.isSome(options.referrer)
    ? "referer"
    : Option.isSome(options.referrerPolicy)
    ? "referrerPolicy"
    : undefined
  if (given !== undefined && headers?._tag === "ExtraHeaders" && "referer" in headers.headers) {
    return yield* Effect.fail(
      new Adapter.AdapterError({
        reason: new Reason.InvalidInput({
          input: given,
          expected: `no ${given} while the page's extra headers set Referer`,
          hint: `the page's extra headers set Referer; remove it from them, or leave out ${given}`
        })
      })
    )
  }
  const webUiHost = frame.page.context.isDefault ? undefined : crashingWebUiHost(url)
  if (webUiHost !== undefined) {
    return yield* Effect.fail(
      new Adapter.AdapterError({
        reason: new Reason.Unsupported({
          capability: `navigation to chrome://${webUiHost}`,
          backend: "Chromium",
          hint: "Chromium exits when a context it created over the protocol opens this page; " +
            "open it in the browser's default context"
        })
      })
    )
  }
  const observed = new Set<NavigationEntry>()
  const session = frame.owner.session
  let waiting = true
  let forget: (() => void) | undefined
  const release = Effect.sync(() => {
    waiting = false
    forget?.()
  })
  if (options.outcomeScope !== undefined) yield* Scope.addFinalizer(options.outcomeScope, release)
  return yield* Effect.gen(function*() {
    frame.pendingNavigates.add(observed)
    const reply = yield* Kit.protocol(
      Page.navigate({
        url,
        frameId: frame.frameId as Page.FrameId,
        ...(Option.isSome(options.referrer) ? { referrer: options.referrer.value } : {}),
        ...(Option.isSome(options.referrerPolicy)
          ? { referrerPolicy: referrerPolicies[options.referrerPolicy.value] }
          : {})
      }).pipe(
        Protocol.on(session),
        Effect.map(Option.some),
        // An out-of-process frame can move to its parent's session before the command's session replies.
        Effect.catchIf(
          (error) => error.reason._tag === "SessionEnded" && error.reason.why === "detached",
          () => Effect.succeedNone
        )
      )
    )

    const result = Option.getOrUndefined(reply)
    const loader = result?.loaderId
    if (loader !== undefined) {
      // The protocol client folds events received before a reply before returning it. The matching event may
      // already have ended the navigation, so the live navigations table alone cannot resolve this reply.
      const known = takeObserved(
        frame,
        observed,
        (navigation) => !navigation.sameDocument && navigation.loaderId === loader
      )
      if (known !== undefined) return known
      const reserved = frame.expectedLoaders.get(loader)
      if (reserved !== undefined) return reserved
      const id = state.ids.navigation()
      if (waiting && !frame.removed) {
        frame.expectedLoaders.set(loader, id)
        forget = () => {
          if (frame.expectedLoaders.get(loader) === id) frame.expectedLoaders.delete(loader)
        }
      }
      return id
    }

    const normalized = Kit.normalize(url)
    const sameDocument = result !== undefined && result.errorText === undefined && result.isDownload !== true
    const byUrl = () =>
      takeObserved(
        frame,
        observed,
        (navigation) =>
          navigation.started && Kit.normalize(navigation.url) === normalized &&
          (navigation.sameDocument ||
            // A cross-document start another command could own stays available for its loader reply.
            (!sameDocument &&
              ![...frame.pendingNavigates].some((pending) => pending !== observed && pending.has(navigation))))
      )
    const error = result?.errorText
    if (error !== undefined) {
      // Fold and report the refusal in order so an already-announced navigation keeps its own outcome.
      let id = state.ids.navigation()
      yield* session.drainObserved
      yield* state.buffer.run(() => {
        const known = byUrl()
        if (known !== undefined) id = known
        else if (!frame.removed) {
          Kit.reportNeverStarted(state.buffer, {
            navigable: frame.id,
            navigation: id,
            url,
            error,
            evidence: "cdp:Page.navigate"
          })
        }
      })
      return id
    }
    const known = byUrl()
    if (known !== undefined) return known
    if (!waiting || frame.removed) return state.ids.navigation()
    const expectations = sameDocument ? frame.expectedSameDocument : frame.expected
    const id = Kit.expect(state.ids, expectations, url)
    forget = () => void Kit.unexpect(expectations, id)
    return id
  }).pipe(Effect.onExit((exit) =>
    Effect.sync(() => {
      frame.pendingNavigates.delete(observed)
      observed.clear()
    }).pipe(Effect.andThen(Exit.isFailure(exit) ? release : Effect.void))
  ))
})

const sendExpected = Effect.fnUntraced(function*(
  state: State,
  frame: FrameEntry,
  url: string,
  kind: ReloadKind | "traversal",
  command: Effect.Effect<unknown, Protocol.ProtocolError>,
  outcomeScope: Scope.Scope | undefined
) {
  const navigation = Kit.expect(state.ids, frame.expected, url, kind)
  // A successful reply may have no start. Remove only this registration if it is still unclaimed.
  const release = Effect.sync(() => void Kit.unexpect(frame.expected, navigation))
  const onWaitEnd = outcomeScope === undefined ? Effect.void : Scope.addFinalizer(outcomeScope, release)
  yield* onWaitEnd.pipe(
    Effect.andThen(Kit.protocol(whileSwapping(command))),
    Effect.onError(() => release)
  )
  return navigation
})

export const reload = Effect.fnUntraced(
  function*(state: State, id: L1Target.NavigableId, options: Adapter.ReloadOptions) {
    const page = yield* pageOf(state, id)
    const frame = state.navigables.get(page.id)!
    const document = frame.document
    return yield* sendExpected(
      state,
      frame,
      document?.unreachableUrl ?? document?.url ?? "",
      options.ignoreCache ? "reloadBypassingCache" : "reload",
      Page.reload({ ignoreCache: options.ignoreCache }).pipe(Protocol.on(page.target.session)),
      options.outcomeScope
    )
  }
)

export const traverse = Effect.fnUntraced(function*(
  state: State,
  id: L1Target.NavigableId,
  delta: number,
  options?: Adapter.NavigationOutcomeOptions
) {
  const page = yield* pageOf(state, id)
  const frame = state.navigables.get(page.id)!
  const history = yield* Kit.protocol(
    whileSwapping(Page.getNavigationHistory().pipe(Protocol.on(page.target.session)))
  )
  const entry = history.entries[history.currentIndex + delta]
  if (entry === undefined) return Option.none<PageNavigation.Id>()
  // A cached document's sessions must be listening before it is restored. The entry's id stays right meanwhile
  yield* cachedListening(state, page, entry.url)
  const navigation = yield* sendExpected(
    state,
    frame,
    entry.url,
    "traversal",
    Page.navigateToHistoryEntry({ entryId: entry.id }).pipe(Protocol.on(page.target.session)),
    options?.outcomeScope
  )
  return Option.some(navigation)
})

/**
 * Waits until a restored document's frames and workers are listed and the page's interception is sent again, or until
 * the document is left, its page ends, or a dialog is open, which holds back the browser's answer.
 */
export const restored = (state: State, id: L1Target.DocumentId): Effect.Effect<void> =>
  Effect.suspend(() => {
    for (const page of state.pages.values()) {
      const frame = state.navigables.get(page.id)
      const document = frame?.document
      if (frame === undefined || document?.id !== id || document.restored === undefined) continue
      const stopped = () =>
        frame.removed || frame.document !== document ||
          Array.from(state.obligations.values()).some((each) => each._tag === "Prompt" && each.target.page === page)
          ? true
          : undefined
      return Effect.raceFirst(Deferred.await(document.restored), state.buffer.waitFor(stopped)).pipe(Effect.asVoid)
    }
    return Effect.void
  })
