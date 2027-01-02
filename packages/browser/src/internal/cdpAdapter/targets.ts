/**
 * Targets on CDP: what attaches and ends, and the gate each one runs while paused.
 *
 * - **Attaching.** The browser session auto-attaches pages, service workers and shared workers; each page's
 *   session auto-attaches its out-of-process frames and its workers. A launched browser pauses every new page
 *   before its scripts run; an attached one asks to pause only frames and workers of pages it attached to (probe
 *   22). Chromium still holds every popup that can access its opener, in any tab, while a client auto-attaches, and
 *   reports it not waiting, so Strider resumes each one attached after the reply to the browser's auto-attach.
 * - **The gate** runs while a target is paused. For a paused page it writes domain enablement, the frame tree
 *   snapshot, the lifecycle and Runtime replays (which follow the snapshot so they fold on top of it),
 *   auto-attachment and the declarations before resuming the target, then collects their replies; waiting for
 *   renderer replies before resume deadlocks a popup in a new browsing context group. For a paused out-of-process
 *   iframe it collects the setup and frame-tree snapshot while still paused, then resumes in `Synced.after` once
 *   the snapshot and held events have folded and the session is unheld, so post-resume events fold in wire order.
 *   Worker gates take no snapshot: connect-time service and shared workers run their gate inside `control.sync` so
 *   `connect` can wait for their initial realm (`state.connectWorkers`), while dedicated workers and post-connect
 *   service and shared workers unhold immediately and run their gate in `Synced.after` so post-resume events fold
 *   in wire order. Resume also runs on failure. The gate never waits on another target: a paused popup blocks its
 *   opener. A page's dialogs fold while its gate waits, since a dialog holds back the renderer's replies until it
 *   closes. A page that isn't held gets its init script bundles after that, in `Synced.after`, and is ready only
 *   then: a script runs in its blank document as it is added, and can wait on a request, whose pause the sync holds.
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as Debugger from "../../cdp/Debugger.ts"
import * as Fetch from "../../cdp/Fetch.ts"
import * as Inspector from "../../cdp/Inspector.ts"
import * as Log from "../../cdp/Log.ts"
import * as Network from "../../cdp/Network.ts"
import * as Page from "../../cdp/Page.ts"
import * as Runtime from "../../cdp/Runtime.ts"
import * as Security from "../../cdp/Security.ts"
import * as Target from "../../cdp/Target.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as L1Target from "../../Target.ts"
import * as Kit from "../adapterKit.ts"
import * as BrowserClock from "../browserClock.ts"
import * as Declarations from "../declarations.ts"
import type * as ProtocolClient from "../protocolClient.ts"
import * as SetupWait from "../setupWait.ts"
import * as Urls from "../urls.ts"
import * as WorldNames from "../worldNames.ts"
import {
  applyMissedFocus,
  applyScripts,
  carryIntercepts,
  configureDedicatedWorker,
  configureTarget,
  configureWorker,
  heldElsewhere,
  listenBeside,
  mirrorForServiceWorker,
  reconcileTarget,
  restoreSettings,
  type Setup
} from "./declare.ts"
import * as HostBridge from "./hostBridge.ts"
import * as Input from "./input.ts"
import { frameDocument, targetKind } from "./mapping.ts"
import * as Moving from "./moving.ts"
import { handOver } from "./network.ts"
import * as PendingWorkers from "./pendingWorkers.ts"
import { documentOpened, furtherThan, mayMissExtraInfo, releaseHeld, reportReadiness } from "./responses.ts"
import {
  type AttachedReadiness,
  autoAttachLock,
  awaitingTree,
  closingOf,
  closingReason,
  ContextEntry,
  type ContextGate,
  credentialsScope,
  type Deferrable,
  type DispatchContext,
  dispatchContext,
  type DocumentEntry,
  dropPendingWhere,
  dropUnlisted,
  dropUnroutedAuthPauses,
  endConnections,
  endObligations,
  type Event,
  foldKept,
  forgetWorker,
  type FrameEntry,
  handOverEnded,
  type KeptFrame,
  loseButton,
  markRequestEventGap,
  type Orphan,
  type PageEntry,
  pageless,
  placement,
  rendererGone,
  requestScope,
  restorePending,
  type Restoring,
  retireLeft,
  settlePendingLoss,
  settleWithoutWorkers,
  sizesOf,
  type State,
  type TargetEntry,
  traversing,
  type WindowSize,
  type WorkerGate
} from "./state.ts"
import { whileSwapping } from "./swapping.ts"
import {
  addFrame,
  attachFrame,
  beforeUnloadRendererEnding,
  commit,
  contextFor,
  endNavigation,
  endPage,
  newFrame,
  ownSession,
  releaseAfterTraversal,
  removeRealm
} from "./tree.ts"

// ── Attaching and ending ──────────────────────────────────────────────────────────────────────────────────

// A dialog blocks its renderer, and Chromium leaves a reply the renderer owes unanswered until the dialog closes,
// so a page's dialogs reach the dialog policy while its initial sync still waits on replies: the policy answers
// through the browser, which needs no renderer.
const dialogs = (method: string) =>
  method === Page.javascriptDialogOpening.method || method === Page.javascriptDialogClosed.method

// A new browsing context group's renderer may not exist until the first response is answered. These
// decisions and their network/navigation attribution are independent of the frame snapshot and must run
// even while its renderer replies are pending. Network history must retain the first request too.
const initialProgress = (method: string) =>
  method.startsWith("Network.") || method === Page.frameStartedNavigating.method ||
  method === Fetch.requestPaused.method || method === Fetch.authRequired.method || dialogs(method)

// A page's crash ends it while its sync waits, since the replies the sync waits on don't come from a renderer that
// is gone (`snapshot`)
const crash = (method: string) => method === Inspector.targetCrashed.method
const dialogsOrCrash = (method: string) => crash(method) || dialogs(method)
const initialProgressOrCrash = (method: string) => crash(method) || initialProgress(method)
/**
 * What a cached iframe's session folds at once. Its dedicated worker's requests are heard only on a session enabled
 * before the page is restored, so the worker's attach can't wait for the iframe's setup.
 */
const keptProgress = (method: string, params: unknown) =>
  initialProgressOrCrash(method) || (method === Target.attachedToTarget.method &&
    // As received: an attach that won't decode isn't selected, and fails as it's folded
    (params as { readonly targetInfo?: { readonly type?: unknown } | null } | null | undefined)?.targetInfo?.type ===
      "worker")

const newTarget = (
  state: State,
  kind: TargetEntry["kind"],
  info: Target.TargetInfo,
  session: ProtocolClient.Session,
  page: PageEntry | undefined,
  frame: FrameEntry | undefined
): TargetEntry => {
  const target: TargetEntry = {
    event: undefined as unknown as DispatchContext,
    kind,
    targetId: info.targetId,
    session,
    page,
    frame,
    url: info.url,
    realm: undefined,
    intercepts: "",
    scripts: new Map(),
    ended: false
  }
  target.event = dispatchContext(state, target)
  return target
}

/**
 * The id a page not yet attached will take, so a popup listed before its opener can name it, held for as long as a
 * popup that names it is open. Chromium names a popup's opener by its page's target, even when a frame in another
 * process opened it.
 */
const reserveId = (state: State, targetId: string, popup: L1Target.NavigableId): L1Target.NavigableId => {
  const known = state.reservedIds.get(targetId)
  if (known !== undefined) {
    known.popups.add(popup)
    return known.id
  }
  const id = state.ids.navigable()
  state.reservedIds.set(targetId, { id, popups: new Set([popup]) })
  return id
}

/**
 * Moves the unfinished requests of an iframe's or a dedicated worker's ended entry to the one it is attached again as,
 * as the back/forward cache keeps and restores it, so their later events are found and what reads them finds its live
 * session. One whose `ExtraInfo` comes on another session from then on, as an iframe's and its workers' do, may lose it
 * between the two, and its new session wasn't asked for its bytes. A page's own worker's stays on the page's session.
 */
const takeOverRequests = (state: State, next: TargetEntry) => {
  const before = (entry: TargetEntry | undefined) =>
    entry !== undefined && entry.ended && entry.kind === next.kind && entry.targetId === next.targetId
  // A copy: a moved request is put back in the table
  for (const request of Array.from(state.requests.values())) {
    if (Deferred.isDoneUnsafe(request.finished)) continue
    if (before(request.worker)) request.worker = next
    if (before(request.responder)) request.responder = next
    if (!before(request.target)) continue
    if (requestScope(request.target).session !== requestScope(next).session) {
      mayMissExtraInfo(state, request)
      if (request.kept !== undefined) request.kept.moved = true
    }
    state.requests.move(request, next)
  }
}

/** Whether a request sent from an iframe's process, by the iframe or a dedicated worker in it, has not ended. */
const hasUnfinishedRequests = (state: State, targetId: string) => {
  for (const request of state.requests.values()) {
    if (Deferred.isDoneUnsafe(request.finished)) continue
    const scope = requestScope(request.target)
    if (scope.kind === "iframe" && scope.targetId === targetId) return true
  }
  return false
}

/**
 * The page, document, and frame a new worker was started in: those of the worker that started it, or else of the frame
 * `parentFrameId` names, as `parentId` is the page's target for a same-site iframe's worker too. The document is the
 * page's, which a frame's worker is cached and restored with. Unknown for a frame the page no longer has, as one of a
 * document it has left.
 */
const startedIn = (state: State, { parentId, parentFrameId }: Target.TargetInfo) => {
  const worker = parentId === undefined ? undefined : state.discovered.get(parentId)
  if (worker?.type === "worker") return worker.startedIn
  if (parentFrameId === undefined) return undefined
  const page = state.frames.get(parentFrameId)?.page
  const loaderId = page === undefined ? undefined : state.navigables.get(page.id)?.document?.loaderId
  return page === undefined || loaderId === undefined
    ? undefined
    : { page: page.id, loaderId, frameId: parentFrameId }
}

const attached = (
  state: State,
  parent: TargetEntry | undefined,
  params: Target.AttachedToTargetParams,
  received: number,
  held?: ProtocolClient.Session
) => {
  const info = params.targetInfo
  // Before any check of the session: a worker detached again by now was still released by the attach
  if (info.type === "worker") {
    const discovered = state.discovered.get(info.targetId)
    if (discovered !== undefined) discovered.attached = true
  }
  const key = params.sessionId as string as Protocol.SessionKey
  const session = held ?? state.control.session(key)
  if (session === undefined) return
  const kind = targetKind(info.type)
  const parentPage = parent?.page
  // A side session the browser session attached to a page or frame already known (`attachSide` in `declare.ts`): no
  // target of its own, and synced at once, so its events, which the fold drops, aren't held
  const sides = parent === undefined ? state.sidesAttaching.get(info.targetId) : undefined
  if (sides !== undefined) {
    if (sides > 1) state.sidesAttaching.set(info.targetId, sides - 1)
    else state.sidesAttaching.delete(info.targetId)
    state.sideSessions.add(session)
    state.control.sync(session, Effect.succeed({ through: received, apply: Effect.void }))
    return
  }
  switch (kind) {
    case "page": {
      const context = contextFor(state, info.browserContextId)
      const target = newTarget(state, kind, info, session, undefined, undefined)
      const reserved = state.reservedIds.get(info.targetId)
      state.reservedIds.delete(info.targetId)
      const id = reserved?.id ?? state.ids.navigable()
      const openerId = info.openerId === undefined
        ? Option.none<L1Target.NavigableId>()
        : Option.some(
          state.targetsById.get(info.openerId)?.page?.id ?? state.crashedTargets.get(info.openerId)?.id ??
            reserveId(state, info.openerId, id)
        )
      const asked = !state.attachedAtConnect && info.openerId === undefined
        ? state.setupWait.asked(context.id)
        : Option.none()
      // Chromium holds a popup that can access its opener while the browser session auto-attaches, and says it isn't
      // waiting when that auto-attach didn't ask it to. One attached before the reply to it already existed
      const waiting = params.waitingForDebugger ||
        (info.canAccessOpener === true && state.autoAttachReplied !== undefined && received > state.autoAttachReplied)
      // One a `newPage` may have asked for waits as long as that call, and no longer
      const running = !waiting && Option.isNone(asked)
      const page: PageEntry = {
        id,
        targetId: info.targetId,
        context,
        target,
        openerId: info.openerId,
        ready: Deferred.makeUnsafe(),
        treeRead: Deferred.makeUnsafe(),
        rendererChecked: Deferred.makeUnsafe(),
        closing: undefined,
        closeRequested: undefined,
        ended: false,
        running
      }
      Object.assign(target, { page })
      state.targets.set(session, target)
      state.targetsById.set(info.targetId, target)
      state.pages.set(page.id, page)
      // The main frame's id is the target's
      const main = newFrame({ frameId: info.targetId, id: page.id, page, parent: undefined, owner: target })
      state.frames.set(info.targetId, main)
      state.navigables.set(page.id, main)
      state.buffer.emit({
        _tag: "PageAdded",
        page: page.id,
        context: context.id,
        kind: info.openerId === undefined ? "tab" : "popup",
        origin: state.attachedAtConnect
          ? { _tag: "Adopted", opener: openerId }
          : info.openerId === undefined
          ? { _tag: "Created" }
          : { _tag: "Opened", opener: openerId },
        url: Urls.reported(info.url),
        ...(running ? { running } : {})
      })
      if (running) PendingWorkers.mark(state, page)
      // Held for Strider, a page answers its setup; one already running may be blocked
      const until = waiting
        ? (state.attachedAtConnect ? state.setupWait.atLaunch() : asked)
        : Option.orElse(asked, () => state.setupWait.running())
      state.control.sync(
        session,
        SetupWait.syncUntil(until)(
          context.gate(state, target, page, waiting, state.attachedAtConnect)
        ),
        waiting ? initialProgressOrCrash : dialogsOrCrash
      )
      return
    }
    case "iframe": {
      const kept = state.keptFrames.get(info.targetId)
      if (kept !== undefined) {
        if (params.waitingForDebugger) newRenderer(state, kept)
        // The session asked for, too late to be of use: left idle until its reply detaches it
        else if (kept.superseded === true) return idle(state, session, received)
        else if (kept.asked !== true) kept.arrived = session
        else return attachedKept(state, kept, parent, info, session, received)
      }
      // A restore brings out-of-process frames back before it commits, under a page whose document is about to be
      // replaced and frames the model doesn't have yet. The session stays held until the restore is over
      const restoring = parent?.page
      if (held === undefined && restoring !== undefined && !params.waitingForDebugger) {
        if (restorePending(state, restoring)) {
          ;(restoring.heldAttaches ??= []).push(() => {
            if (state.control.received(key) === session) attached(state, parent, params, received, session)
          })
          return
        }
      }
      const known = state.frames.get(info.targetId)
      // Chromium leaves an out-of-process frame out of its parent's frame tree, so a client that attached after
      // the frame was added has seen no event for it: the frame is added under the parent its target names
      const parentFrame = known === undefined && info.parentFrameId !== undefined
        ? state.frames.get(info.parentFrameId)
        : undefined
      const created = newTarget(state, kind, info, session, known?.page ?? parentFrame?.page ?? parentPage, known)
      const frame = known ??
        (parentFrame === undefined ? undefined : attachFrame(state, info.targetId, parentFrame, created))
      const under = created.page === undefined ? undefined : state.navigables.get(created.page.id)?.document?.loaderId
      // Under a session that may be kept through the cache, this one may be too (`keepAttached`), and Chromium reports
      // its contexts only once
      const contexts = parent?.contexts === undefined ? undefined : new Map<string, Deferrable>()
      const target = { ...created, frame, attachedBy: parent, under, contexts }
      // Chromium's own attach of a restored iframe that was left alone
      const remembered = state.keptFrames.get(info.targetId)
      if (remembered !== undefined && remembered.arrived !== undefined) {
        state.keptFrames.delete(info.targetId)
      }
      target.event.target = target
      state.targets.set(session, target)
      state.targetsById.set(info.targetId, target)
      // An iframe held for the debugger has a new renderer, which answers for nothing sent before
      if (!params.waitingForDebugger) takeOverRequests(state, target)
      if (frame !== undefined) {
        frame.owner = target
        handOver(state, frame)
        if (!params.waitingForDebugger) {
          frame.pendingSetup = target
          state.buffer.emit({ _tag: "FramePending", frame: frame.id, pending: true })
        }
      }
      const until = !params.waitingForDebugger
        ? state.setupWait.running()
        : state.attachedAtConnect
        ? state.setupWait.atLaunch()
        : Option.none()
      state.control.sync(
        session,
        SetupWait.syncUntil(until)(gate(state, target, target.page, params.waitingForDebugger, false)),
        crash
      )
      return
    }
    case "worker":
    case "service_worker":
    case "shared_worker": {
      // A page's, frame's or worker's session auto-attaches service workers only because Chromium reports and holds
      // a new service worker's script request, on any session, only when one does (recorded on Chromium 155). The
      // browser session's attach is the worker's one entry, and this one is detached without one. The detach
      // releases the worker's start hold, so it waits until the browser session's gate has the reply to its
      // `Fetch.enable`: sooner, the script request would go out before the worker's network events and routes are in
      // place. Chromium needs no `Runtime.runIfWaitingForDebugger` on this session first (recorded on Chromium 155).
      // This attach can also come after Strider let the worker go as redundant and the browser session's detach
      // ended its entry: the released entry's intercepts were settled when it ended, so this one is detached at once,
      // since any attached session keeps the worker running. A worker the browser session hasn't attached yet, in
      // neither map, still waits for it.
      if (kind === "service_worker" && parent !== undefined) {
        const targetId = info.targetId
        state.buffer.start(
          state.buffer.waitFor(() => {
            if (state.control.session(key) !== session) return Effect.void
            const entry = state.targetsById.get(targetId) ?? state.releasedWorkers.get(targetId)
            return entry?.kind === "service_worker" && entry.interceptsWritten !== undefined
              ? Deferred.await(entry.interceptsWritten).pipe(
                Effect.andThen(
                  Target.detachFromTarget({ sessionId: params.sessionId }).pipe(Protocol.on(parent.session))
                )
              )
              : undefined
          }).pipe(Effect.flatten)
        )
        return
      }
      // A worker attached under a target whose document is cached is cached with it: its owner is that document,
      // whatever the page shows now
      const cached = kind === "worker" && parent?.cached === true
      // A dedicated worker already running under a page, with no document known for it, may be one of a document in
      // the back/forward cache, which Chromium reports as it does the current one's (`placeWorker`)
      const unplaced = kind === "worker" && !params.waitingForDebugger && !cached && parent?.kind === "page" &&
        parentPage !== undefined && state.workerOwners.get(info.targetId)?.loaderId === undefined
      if (kind === "worker" && parent !== undefined && parentPage !== undefined) {
        const shown = state.navigables.get(parentPage.id)?.document
        const loaderId = cached ? parent.under : shown?.loaderId
        // A resync shows the page's document ahead of the attaches held meanwhile, so one received before it may be of
        // an earlier document
        const earlier = !cached && shown?.shownAt !== undefined && received < shown.shownAt
        const owner = state.workerOwners.get(info.targetId)
        // A target may also auto-attach while a restore is recovering it. Keep one session, belonging to the
        // document that started the worker, even if another traversal superseded the attachment command.
        if (
          state.targetsById.has(info.targetId) ||
          (owner !== undefined &&
            (owner.page !== parentPage.id || (owner.loaderId !== undefined && owner.loaderId !== loaderId)))
        ) {
          state.buffer.later(Target.detachFromTarget({ sessionId: params.sessionId }).pipe(Protocol.on(parent.session)))
          return
        }
        // A worker detached as it attached, as its page was left, still runs, so a restore attaches it again. Only the
        // target's end, which drops this entry, says otherwise, and an attach handled after that end records nothing
        if (
          owner === undefined && (unplaced || loaderId !== undefined) &&
          (parent.kind === "page" || parent.kind === "iframe") && state.discovered.has(info.targetId)
        ) {
          state.workerOwners.set(info.targetId, {
            page: parentPage.id,
            loaderId: unplaced || earlier ? undefined : loaderId,
            parentId: parent.targetId
          })
        }
      }
      const target: TargetEntry = {
        ...newTarget(state, kind, info, session, kind === "worker" ? parentPage : undefined, undefined),
        ownerFrameId: kind === "worker" ? info.parentFrameId : undefined,
        attachedBy: kind === "worker" ? parent : undefined,
        under: cached ? parent.under : undefined,
        cached: cached || unplaced,
        placing: unplaced
      }
      target.event.target = target
      if (kind === "worker") {
        // An attach held back can be handled after the target's end, which would never drop a new entry. The session
        // holds its own, as it may still be replaying when the target's end is handled
        const known = state.workerReports.get(info.targetId)
        target.reported = known ?? {}
        if (known === undefined && state.discovered.has(info.targetId)) {
          state.workerReports.set(info.targetId, target.reported)
        }
      }
      // Made before the worker's main script can pause, which Chromium reports after the attach, and for a service
      // worker before a page's session attaches it too, whose detach waits on it
      if (kind === "shared_worker" || kind === "service_worker") target.interceptsWritten = Deferred.makeUnsafe<void>()
      // Received before the browser session's auto-attach reply, it was one of the targets that auto-attach found
      if (
        kind === "service_worker" && (state.autoAttachReplied === undefined || received < state.autoAttachReplied)
      ) {
        target.existing = true
        // Made before another client holding it can resume it, which Chromium may report before this worker's gate
        // runs (`workerGate`)
        if (!params.waitingForDebugger) target.entryLoaded = Deferred.makeUnsafe<void>()
      }
      // Chromium reports a dedicated worker's context as soon as its script's headers arrive, before the script has
      // loaded. An evaluation sent in between can fail a check on the worker's thread and crash the renderer, or go
      // unanswered, so evaluations in the worker wait until `Inspector.workerScriptLoaded` (recorded on
      // Chromium 155, which sends it as a session attaches where the script has already run, and later where it
      // hasn't). Allocated here before the session unholds so an early detach (`endTarget`) releases it and
      // `workerGate` starting later in `Synced.after` can never re-arm it. For a worker that gets init scripts, that
      // event can't be relied on (it may come only after resume, or not at all), so the hold also ends when the init
      // scripts have run and the worker resumed, whichever comes first. The worker's end ends the hold too, and the
      // evaluation then fails with the realm's end. There is no version check: Strider is tested on one Chromium,
      // which sends the event, and a version that doesn't would hold evaluations until their deadline rather than
      // crash.
      if (kind === "worker") target.scriptLoaded = Deferred.makeUnsafe<void>()
      state.targets.set(session, target)
      state.targetsById.set(info.targetId, target)
      if (kind === "worker") takeOverRequests(state, target)
      if (kind === "worker" && !state.listenedWorkers.has(info.targetId) && requestScope(target).kind === "iframe") {
        state.buffer.later(listenBeside(state, target))
      }
      // Connect does not await dedicated-worker gates: a page that has such a worker still to list is marked instead
      // (`pendingWorkers.ts`), so `page.workers` waits. A page can start intercepting before an already-running
      // worker enables Network, and enabling it cannot replay request starts that have already happened.
      // A cached one isn't ready until the restore has set it up (`adoptWorkers`)
      if (kind === "worker" && (cached || !params.waitingForDebugger)) target.workerReady = Deferred.makeUnsafe()
      if (cached || unplaced) target.listening = Deferred.makeUnsafe()
      if (kind === "worker" && !params.waitingForDebugger) markRequestEventGap(state, target)
      const context = target.page?.context ?? (info.browserContextId === undefined
        ? undefined
        : state.contextsByCdp.get(info.browserContextId))
      if (context !== undefined) state.workerContexts.set(target, context)
      const gateEffect = cached
        ? cachedWorkerGate(target, params.waitingForDebugger)
        : gateWorker(state, target, params.waitingForDebugger)
      if (unplaced) {
        state.control.sync(
          session,
          Effect.succeed(
            {
              through: 0,
              apply: Effect.void,
              after: placeWorker(state, target, parent)
            } satisfies ProtocolClient.Synced
          )
        )
      } else if (state.attachedAtConnect && kind !== "worker") {
        // A connect-time service or shared worker is listed once its sync is done, so `connect` waits for it
        state.connectWorkers.push(session)
        state.control.sync(session, SetupWait.syncUntil(state.setupWait.atLaunch())(gateEffect))
      } else {
        // Worker gates take no snapshot (`through: 0, apply: Effect.void`), so dedicated workers and post-connect
        // service/shared workers unhold their session immediately and run the gate in `Synced.after`. Holding the
        // session until every concurrent gate reply returns parks post-resume worker events in `ingest.held` while
        // replies on other sessions advance past them.
        state.control.sync(
          session,
          Effect.succeed(
            {
              through: 0,
              apply: Effect.void,
              after: runWorkerGate(state, target, gateEffect, !cached)
            } satisfies ProtocolClient.Synced
          )
        )
      }
      return
    }
    case "other": {
      state.targets.set(session, newTarget(state, kind, info, session, undefined, undefined))
      state.control.sync(
        session,
        Effect.succeed(
          {
            through: 0,
            apply: Effect.void,
            after: params.waitingForDebugger ? resume(session, true) : undefined
          } satisfies ProtocolClient.Synced
        )
      )
      return
    }
  }
}

/** A worker's setup, under what its context declares where it has one (`workerGate`). */
const gateWorker = (state: State, target: TargetEntry, waiting: boolean) => {
  const context = state.workerContexts.get(target)
  return context !== undefined
    ? context.workerGate(state, target, waiting)
    : workerGate(state, target, waiting)
}

/**
 * What a cached worker's session is sent: enough to hear its requests and the workers it started. Nothing reports a
 * realm, so the worker isn't listed while another document shows. The rest of its setup waits for the restore
 * (`adoptWorkers`).
 */
const cachedWorkerGate = (target: TargetEntry, waiting: boolean) => {
  const on = Protocol.on(target.session)
  return Effect.succeed(
    {
      through: 0,
      apply: Effect.void,
      after: Effect.all([
        Network.enable({}).pipe(on, Effect.ignore),
        autoAttach.pipe(on, Effect.ignore),
        resume(target.session, waiting)
      ], { concurrency: "unbounded", discard: true })
    } satisfies ProtocolClient.Synced
  )
}

// Posts a task with the worker global's own scheduler, even where its script shadows or replaces the name: the native
// getter stays on the global's prototype chain, past the global's own properties. No free identifiers, so the
// script's declarations don't reach it. A script that replaces `Scheduler.prototype.postTask` itself with one that
// doesn't post a task is taken for current, so its worker is listed even while cached.
const postedTask = "((g) => { const Obj = ({}).__proto__.constructor; " +
  "const call = (() => {}).call.bind((() => {}).call); " +
  "for (let o = Obj.getPrototypeOf(g); o !== null; o = Obj.getPrototypeOf(o)) { " +
  "const own = Obj.getOwnPropertyDescriptor(o, 'scheduler'); if (own === undefined) continue; " +
  "const scheduler = call(own.get, g); " +
  "return call(Obj.getPrototypeOf(scheduler).postTask, scheduler, () => 'ran', { priority: 'user-blocking' }); } " +
  "})(this)"

/**
 * Finds whether a worker already running belongs to the document its page shows, and lists it only then. Nothing
 * Chromium sends tells a worker of a document in the back/forward cache from one of the current document, but a task
 * posted in it never runs: the inspector's queue and the worker's task queues are each first in, first out, and caching
 * stops only the latter, so a second evaluation, sent after the first one's reply, is answered before the task only
 * where the worker is stopped. A posted message or a timer wouldn't do, as Chromium may throttle those in a hidden tab.
 *
 * Until then the worker is set up as a cached one. One found cached keeps its session, and is listed if its task runs
 * after all, as for a page that was itself frozen. One that answers nothing, as in a synchronous request, is waited
 * for no longer than a command, and is listed once its task runs. Only the task's own answer shows that it ran: a
 * worker where it can't be posted isn't listed, and that is logged.
 */
const placeWorker = (state: State, target: TargetEntry, parent: TargetEntry) => {
  const on = Protocol.on(target.session)
  const ready = target.workerReady!
  const loaded = target.scriptLoaded
  const page = target.page!
  const evaluate = (expression: string, awaitPromise = false) =>
    Runtime.evaluate({ expression, awaitPromise, returnByValue: true }).pipe(
      on,
      Effect.provideService(Protocol.CommandTimeout, Duration.infinity)
    )
  const foundCached = Effect.suspend(() => {
    if (!target.ended) {
      target.placing = false
      PendingWorkers.ended(state, target.targetId)
      Deferred.doneUnsafe(ready, Effect.void)
    }
    return state.buffer.flush
  })
  const adopt = Effect.sync(() => {
    if (target.ended) return
    target.placing = false
    target.cached = false
    const loaderId = state.navigables.get(page.id)?.document?.loaderId
    if (loaderId !== undefined) {
      state.workerOwners.set(target.targetId as Target.TargetID, {
        page: page.id,
        loaderId,
        parentId: parent.targetId
      })
    }
    // Before this worker's own setup, whose auto-attach reply takes a cached worker under it for one that won't come
    adoptWorkers(state, target)
    state.buffer.later(
      Effect.forkIn(runWorkerGate(state, target, gateWorker(state, target, false), true), state.cleanupScope)
    )
  })
  const place = Effect.gen(function*() {
    if (loaded !== undefined) yield* Deferred.await(loaded)
    if (target.ended) return
    const task = yield* Effect.forkChild(evaluate(postedTask, true), { startImmediately: true })
    const stopped = yield* Effect.raceFirst(
      Fiber.join(task).pipe(Effect.as(false)),
      evaluate("0").pipe(Effect.andThen(evaluate("0")), Effect.as(true))
    )
    if (stopped) yield* state.control.run(foundCached)
    const reply = yield* Fiber.join(task)
    const details = reply.exceptionDetails
    if (details !== undefined || reply.result.value !== "ran") {
      yield* Effect.logWarning(
        `The worker ${target.targetId} isn't listed: ${
          details?.exception?.description ?? details?.text ?? "the task posted in it didn't answer"
        }`
      )
      return yield* state.control.run(foundCached)
    }
    yield* state.control.settled(parent.session)
    yield* state.control.run(adopt.pipe(Effect.andThen(Effect.suspend(() => state.buffer.flush))))
  }).pipe(
    // A session that ended needs no warning
    Effect.tapError((error) =>
      target.ended || (error._tag === "ProtocolError" && error.reason._tag === "SessionEnded")
        ? Effect.void
        : Effect.logWarning(`The worker ${target.targetId} isn't listed`, error)
    ),
    Effect.catchCause(() => state.control.run(foundCached))
  )
  const giveUp = Effect.gen(function*() {
    yield* BrowserClock.onLive(Effect.sleep(yield* Protocol.CommandTimeout))
    yield* state.control.run(Effect.suspend(() => target.placing ? foundCached : Effect.void))
  })
  const listening = Deferred.succeed(target.listening!, undefined)
  return Effect.all([
    cachedWorkerGate(target, false).pipe(Effect.flatMap((synced) => synced.after), Effect.ensuring(listening)),
    Effect.forkIn(place, state.cleanupScope, { startImmediately: true }).pipe(
      Effect.andThen(Effect.raceFirst(Deferred.await(ready), giveUp))
    )
  ], { concurrency: "unbounded", discard: true })
}

/**
 * Runs once `target` has had its `setAutoAttach` reply, or that command was given up, after the events received by now
 * have folded. A worker's setup is over by then.
 */
const autoAttachAnswered = (state: State, target: TargetEntry) =>
  state.control.run(
    Effect.suspend(() => {
      if (!target.ended) {
        PendingWorkers.answered(state, target)
        // After any realm it reported. One that answered none of its setup is listed once it does
        if (target.kind === "worker") PendingWorkers.stopWaiting(state, target)
      }
      return state.buffer.flush
    })
  )

/**
 * Runs a worker's gate on its unheld session. The worker is ready once its full gate has run; a cached worker's gate
 * (`cachedWorkerGate`) leaves it waiting for the one at the restore, or for its session's end.
 */
const runWorkerGate = <E>(
  state: State,
  target: TargetEntry,
  gate: Effect.Effect<ProtocolClient.Synced, E>,
  full: boolean
) =>
  gate.pipe(
    Effect.flatMap((synced) => synced.after ?? Effect.void),
    // Only a full setup ends the page's wait: a cached worker's can end after the worker was adopted, before its
    // full setup has listed it
    Effect.andThen(full ? autoAttachAnswered(state, target) : Effect.void),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.sync(() => state.control.end(target.session, "modelUnavailable"))
    ),
    Effect.ensuring(Effect.sync(() => {
      if (full && target.workerReady !== undefined) {
        Deferred.doneUnsafe(target.workerReady, Effect.void)
      }
      if (target.listening !== undefined) Deferred.doneUnsafe(target.listening, Effect.void)
    }))
  )

/**
 * Sets up the cached workers under a restored iframe, or under a worker found to be the current document's
 * (`placeWorker`), and those they started, on the sessions they have.
 */
const adoptWorkers = (state: State, parent: TargetEntry) => {
  for (const worker of state.targets.values()) {
    if (worker.kind !== "worker" || worker.attachedBy !== parent || worker.cached !== true || worker.ended) continue
    worker.cached = false
    state.buffer.later(
      Effect.forkIn(runWorkerGate(state, worker, gateWorker(state, worker, false), true), state.cleanupScope)
    )
    adoptWorkers(state, worker)
  }
}

/**
 * Attaches to a cross-site iframe again as soon as its session is detached, which is how Chromium leaves it as its
 * page goes into the back/forward cache. The attach fails for an iframe that is gone or moved into its parent's
 * process. Nothing waits on it: the page may go back by itself.
 */
const keep = (state: State, target: TargetEntry) => {
  const page = target.page
  if (page === undefined || page.ended || page.closing !== undefined || page.target.ended) return
  // Only an iframe whose page is being left, or has been, can be in the cache
  if (!isLeft(state, page, target.under)) return
  const kept: KeptFrame = {
    page,
    targetId: target.targetId,
    ...parentage(state, target.frame),
    loaderId: target.under,
    url: urlLeft(state, page, target.under)
  }
  state.keptFrames.set(target.targetId, kept)
  askCached(state, page, target.under)
}

/**
 * What holds an iframe's parent frame, as the frames say as they are left. A cross-site ancestor whose session ended
 * first has given its frame back to its own parent, and is known by being kept.
 */
const parentage = (state: State, frame: FrameEntry | undefined) => {
  const between: Array<string> = []
  let ancestor = frame?.parent
  while (ancestor?.parent !== undefined) {
    if (ancestor.owner.targetId === ancestor.frameId || state.keptFrames.has(ancestor.frameId)) break
    between.push(ancestor.frameId)
    ancestor = ancestor.parent
  }
  return {
    parentFrameId: frame?.parent?.frameId,
    holderFrameId: ancestor?.parent === undefined ? undefined : ancestor.frameId,
    between
  }
}

/** The URL of the page's document of `loaderId`, or undefined where the page shows another by now. */
const urlLeft = (state: State, page: PageEntry, loaderId: string | undefined): string | undefined => {
  const document = state.navigables.get(page.id)?.document
  return document !== undefined && document.loaderId === loaderId ? document.url : undefined
}

/**
 * Asks for the sessions of the iframes cached with a document of a page, where the page has something to keep on them
 * (`hasKeepsakes`) or one of them has a request in flight, whose end only a session hears. All of them are asked for,
 * or none: Chromium attaches an iframe left alone under its parent's kept session while the page is still cached, where
 * it would be set up as a new one, with no parent listed. Where they aren't asked for here, going back, or forward, to
 * their document asks for them (`cachedListening`).
 */
const askCached = (state: State, page: PageEntry, loaderId: string | undefined) => {
  const cached = Array.from(state.keptFrames.values()).filter((kept) =>
    kept.page === page && kept.loaderId === loaderId
  )
  if (
    !hasKeepsakes(state, page) &&
    !cached.some((kept) => kept.asked === true || hasUnfinishedRequests(state, kept.targetId))
  ) return
  for (const kept of cached) {
    // One Chromium has attached already is its restore's to set up
    if (kept.asked === true || kept.arrived !== undefined) continue
    state.buffer.later(Effect.forkIn(ask(state, kept), state.cleanupScope))
  }
}

/**
 * Whether a page has a route, a binding, an init script, or an override in force, which its cached iframes need on a
 * session of their own to have them as they're restored. A viewport is the page's alone, and focus emulation, which
 * every context declares, is only ever written at the restore. Cached iframes are given sessions without one of these
 * where one of them has a request in flight (`askCached`), and as the page goes back, or forward, to their document
 * (`cachedListening`).
 */
const hasKeepsakes = (state: State, page: PageEntry): boolean => {
  const where = placement(page)
  return state.registry.all().some(({ declaration, scope }) =>
    Declarations.covers(scope, where) && (
      declaration._tag === "Intercept" || declaration._tag === "InitScript" ||
      (declaration._tag === "Override" && declaration.override._tag !== "Viewport" &&
        declaration.override._tag !== "FocusEmulation")
    )
  )
}

const ask = (state: State, kept: KeptFrame): Effect.Effect<void> => {
  kept.asked = true
  const asking = kept.asking = Deferred.makeUnsafe<void>()
  // On the page's session, which outlives that of an iframe cached along with this one
  const on = Protocol.on(kept.page.target.session)
  return Target.attachToTarget({ targetId: kept.targetId as Target.TargetID, flatten: true }).pipe(
    on,
    Effect.matchEffect({
      onFailure: () =>
        state.control.run(Effect.sync(() => {
          if (kept.session === undefined && state.keptFrames.get(kept.targetId) === kept) {
            state.keptFrames.delete(kept.targetId)
          }
        })),
      onSuccess: ({ sessionId }) =>
        state.control.run(Effect.suspend(() => {
          kept.explicit = sessionId
          if (kept.superseded === true) {
            if (state.keptFrames.get(kept.targetId) === kept) state.keptFrames.delete(kept.targetId)
            detach(state, kept, sessionId)
          } else if (kept.idle?.key === kept.explicit) detachSurplus(state, kept)
          return state.buffer.flush
        }))
    }),
    Effect.ensuring(Deferred.succeed(asking, undefined))
  )
}

/**
 * Asks for a session on each iframe cached with the document a page goes back, or forward, to that has none yet, then
 * waits until the sessions asked for on that document's iframes and workers are listening. That is each cached document
 * left at `url`, or at a URL not known. Chromium attaches an iframe itself only as the restore starts, and it can leave
 * its document before that session listens, taking what it logged and threw with it. The wait covers each iframe's
 * attach and setup, each cached worker's first setup, and what is attached again as a page is left again. A worker is
 * reported before the answer that sets up what started it, so each round looks for those the last one reported. It ends
 * early for what goes, and altogether once the page ends or a dialog is open on it. It can't hold back a page that goes
 * back by itself.
 */
export const cachedListening = (state: State, page: PageEntry, url: string): Effect.Effect<void> =>
  Effect.suspend(() => {
    const restorable = Kit.normalize(url)
    const restores = (kept: KeptFrame) =>
      kept.page === page && (kept.url === undefined || Kit.normalize(kept.url) === restorable)
    const unasked = Array.from(state.keptFrames.values()).filter((kept) =>
      restores(kept) && kept.asked !== true && kept.arrived === undefined
    )
    const seen = new Set<object>()
    const until = (over: () => boolean) => state.buffer.waitFor(() => over() ? true : undefined)
    const round: Effect.Effect<void> = Effect.suspend(() => {
      const waiting: Array<Effect.Effect<unknown>> = []
      const wait = (key: object, done: Effect.Effect<unknown>, gone: () => boolean) => {
        if (seen.has(key)) return
        seen.add(key)
        waiting.push(Effect.raceFirst(done, until(gone)))
      }
      const listening = (target: TargetEntry, done: Effect.Effect<unknown>) =>
        Effect.andThen(done, target.session.drainObserved)
      const loaders = new Set<string | undefined>()
      for (const kept of state.keptFrames.values()) {
        if (!restores(kept)) continue
        loaders.add(kept.loaderId)
        if (kept.asking !== undefined && !Deferred.isDoneUnsafe(kept.asking)) {
          wait(kept.asking, Deferred.await(kept.asking), () => state.keptFrames.get(kept.targetId) !== kept)
        }
        const target = kept.target
        if (target === undefined || target.ended || target.cached !== true) continue
        wait(target, listening(target, state.control.settled(target.session)), () => target.ended)
        for (const answered of kept.recaching ?? []) {
          if (Deferred.isDoneUnsafe(answered)) continue
          wait(answered, listening(target, Deferred.await(answered)), () => target.ended)
        }
      }
      for (const target of state.targets.values()) {
        const done = target.listening
        if (target.page !== page || target.cached !== true || target.ended || done === undefined) continue
        if (!loaders.has(target.under)) continue
        wait(done, listening(target, Deferred.await(done)), () => target.ended)
      }
      if (waiting.length === 0) return Effect.void
      return Effect.all(waiting, { concurrency: "unbounded", discard: true }).pipe(Effect.andThen(round))
    })
    const listening = Effect.raceFirst(
      round,
      until(() =>
        page.ended || page.target.ended ||
        Array.from(state.obligations.values()).some((each) => each._tag === "Prompt" && each.target.page === page)
      )
    )
    // Apart from the caller: one interrupted once an attach is sent would leave the session unrecognized
    return Effect.forEach(unasked, (kept) => Effect.forkIn(ask(state, kept), state.cleanupScope), { discard: true })
      .pipe(
        Effect.andThen(listening),
        Effect.asVoid
      )
  })

/**
 * Attaches to the cached iframes that were left alone and now have something to keep, as after a route is added while
 * their page is cached. Ends once their setup is written, so a `back()` after it is covered.
 */
export const attachCached = (state: State): Effect.Effect<void> =>
  Effect.suspend(() => {
    const waiting = Array.from(state.keptFrames.values()).filter((kept) =>
      kept.asked !== true && kept.arrived === undefined && !kept.page.ended && !kept.page.target.ended &&
      isLeft(state, kept.page, kept.loaderId) &&
      hasKeepsakes(state, kept.page)
    )
    return Effect.forEach(
      waiting,
      // Apart from the caller: one interrupted once the attach is sent would leave the session unrecognized
      (kept) =>
        ask(state, kept).pipe(
          Effect.andThen(
            Effect.suspend(() => kept.target === undefined ? Effect.void : state.control.settled(kept.target.session))
          ),
          Effect.forkIn(state.cleanupScope),
          Effect.flatMap(Fiber.join)
        ),
      { concurrency: "unbounded", discard: true }
    )
  })

/** Whether the page shows another document than the one of `loaderId`, or is on its way to one. */
const isLeft = (state: State, page: PageEntry, loaderId: string | undefined): boolean => {
  const main = state.navigables.get(page.id)
  return main !== undefined && (main.document?.loaderId !== loaderId ||
    Array.from(main.navigations.values()).some((navigation) => !navigation.sameDocument && !navigation.ended))
}

const detach = (state: State, kept: KeptFrame, sessionId: Target.SessionID) =>
  state.buffer.later(
    Target.detachFromTarget({ sessionId }).pipe(Protocol.on(kept.page.target.session), Effect.ignore)
  )

/**
 * A kept iframe attaches held for the debugger: it has moved to a new renderer, and is set up as a new one. A session
 * asked for and not yet attached is detached once it is, and one already set up goes now.
 */
const newRenderer = (state: State, kept: KeptFrame) => {
  if (kept.asked === true && kept.session === undefined && kept.explicit === undefined) {
    kept.superseded = true
    return
  }
  state.keptFrames.delete(kept.targetId)
  const target = kept.target
  if (target === undefined || target.ended) return
  const sessionId = target.session.key as string as Target.SessionID
  // As the session asked for, so its end doesn't ask for another
  kept.explicit = sessionId
  endTarget(state, target, new Protocol.SessionEnded({ why: "detached" }))
  detach(state, kept, sessionId)
}

/** Lets a session be that nothing is to be done on. */
const idle = (state: State, session: ProtocolClient.Session, received: number) => {
  state.sideSessions.add(session)
  state.control.sync(session, Effect.succeed({ through: received, apply: Effect.void }))
}

/** The session asked for came second: it is never detached as the page is left, so it can't say when. */
const detachSurplus = (state: State, kept: KeptFrame) => {
  const session = kept.idle
  if (session === undefined) return
  kept.idle = undefined
  state.idleSessions.delete(session)
  detach(state, kept, session.key as string as Target.SessionID)
}

/**
 * The first session of a kept iframe is set up as the iframe's, with everything written at once and nothing that runs
 * script in the document, which would evict a cached page. A second is left idle: two enabled sessions would each
 * report the same binding call. It lists a restored iframe that had no parent listed (`adopt`), as where the parent's
 * attach was refused: Chromium attaches it under its parent's new session, once the parent is listed.
 */
const attachedKept = (
  state: State,
  kept: KeptFrame,
  parent: TargetEntry | undefined,
  info: Target.TargetInfo,
  session: ProtocolClient.Session,
  received: number
) => {
  if (kept.session !== undefined) {
    kept.idle = session
    state.idleSessions.set(session, kept)
    idle(state, session, received)
    if (kept.explicit === session.key) detachSurplus(state, kept)
    if (kept.restored === true) adopt(state, kept)
    return
  }
  kept.session = session
  const target: TargetEntry = {
    ...newTarget(state, "iframe", info, session, kept.page, undefined),
    attachedBy: parent,
    under: kept.loaderId,
    cached: true,
    kept,
    contexts: new Map()
  }
  target.event.target = target
  kept.target = target
  state.targets.set(session, target)
  state.targetsById.set(info.targetId, target)
  takeOverRequests(state, target)
  state.control.sync(
    session,
    snapshot(state, target, kept.page, false, true, true, Effect.void, true).pipe(Effect.scoped),
    keptProgress
  )
  if (kept.restored === true) adopt(state, kept)
}

/**
 * Lists a restored iframe again, on the session kept for it. The contexts it reported and what it heard while cached are
 * folded, or added to `heard` for the caller to fold among what else the restore kept. One whose session hasn't
 * attached, or whose parent isn't listed, is marked as restored, to be listed as a session of its attaches
 * (`attachedKept`).
 *
 * The frames listed are those recorded as the iframe was cached again (`cacheAgain`). Where none were, as on a first
 * restore or where the model no longer had the iframe's frame, they are those of the whole tree read while cached.
 */
const adopt = (state: State, kept: KeptFrame, heard?: Array<Deferrable>): boolean => {
  const target = kept.target
  if (target === undefined) {
    kept.restored = true
    return false
  }
  if (target.cached !== true || target.ended || kept.page.ended) return false
  let frame = state.frames.get(kept.targetId)
  if (frame === undefined) {
    const parent = kept.parentFrameId === undefined ? undefined : state.frames.get(kept.parentFrameId)
    if (parent === undefined) {
      kept.restored = true
      return false
    }
    frame = addFrame(state, kept.targetId, parent, target)
  }
  frame.owner = target
  frame.handedBack = undefined
  Object.assign(target, { cached: false, frame })
  handOver(state, frame)
  // The frames known from before the iframe was cached again, which what is held then brings up to date. Without them,
  // those of the tree read: on a first restore, one still being read is installed by the session's sync, as any frame's is
  const listed = kept.frames === undefined ? kept.tree?.frameTree : renamed(kept.frames, kept.tree?.frameTree)
  if (listed !== undefined) {
    installTree(state, target, listed, true, kept.tree?.received ?? 0)
    // A document that was cached had loaded
    for (const each of state.frames.values()) {
      if (each.owner !== target || each.document === undefined || each.document.readiness === "complete") continue
      each.document.readiness = "complete"
      reportReadiness(state, each.document, "complete")
    }
  }
  // A context of a frame that one of these events adds folds behind it, so they go in the order received
  const said = [...target.contexts?.values() ?? [], ...target.heard?.splice(0) ?? []]
    .sort((a, b) => a.received - b.received)
  if (heard === undefined) { for (const event of said) event.fold() }
  else heard.push(...said)
  state.buffer.later(Effect.forkIn(applyMissedFocus(state, target), state.cleanupScope))
  adoptWorkers(state, target)
  return true
}

/**
 * The frames of the target's session under `frame`, itself included, as a frame tree of the documents they show. Frames
 * of other sessions, and those inside them, aren't the target's.
 */
const listedFrames = (target: TargetEntry, frame: FrameEntry): Page.FrameTree | undefined => {
  const document = frame.document
  if (frame.owner !== target || document?.loaderId === undefined) return undefined
  return {
    frame: {
      id: frame.frameId,
      loaderId: document.loaderId,
      url: document.url,
      unreachableUrl: document.unreachableUrl,
      securityOrigin: document.origin,
      name: document.name
    } as Page.Frame,
    childFrames: Array.from(frame.children).flatMap((child) => listedFrames(target, child) ?? [])
  }
}

/** `frames` with each frame named as `tree` says, where `tree` has it at the same document. */
const renamed = (frames: Page.FrameTree, tree: Page.FrameTree | undefined): Page.FrameTree => {
  const names = new Map<string, string | undefined>()
  const read = ({ childFrames, frame }: Page.FrameTree): void => {
    names.set(frame.loaderId, frame.name)
    childFrames?.forEach(read)
  }
  if (tree !== undefined) read(tree)
  const visit = ({ childFrames, frame }: Page.FrameTree): Page.FrameTree => ({
    frame: names.has(frame.loaderId) ? { ...frame, name: names.get(frame.loaderId) } as Page.Frame : frame,
    childFrames: (childFrames ?? []).map(visit)
  })
  return visit(frames)
}

/** Lists the iframes kept for a restored document, an outer one before those inside it. */
const adoptKept = (state: State, page: PageEntry, loaderId: string | undefined, heard: Array<Deferrable>) => {
  const waiting = new Set(
    Array.from(state.keptFrames.values()).filter((kept) => kept.page === page && kept.loaderId === loaderId)
  )
  let progressed = true
  while (progressed) {
    progressed = false
    for (const kept of waiting) {
      if (!adopt(state, kept, heard)) continue
      waiting.delete(kept)
      progressed = true
    }
  }
}

/**
 * Ends the workers attached under a target whose document is cached again, the innermost first. Each is still
 * remembered as its document's. Returns the ones the target attached itself.
 *
 * A worker is unheard on its own session from here until it is attached again; a cross-site iframe's is heard then by
 * its listening session (`listenBeside`), which this leaves.
 */
const endWorkers = (state: State, parent: TargetEntry) => {
  const ended: Array<Target.TargetID> = []
  for (const worker of Array.from(state.targets.values())) {
    if (worker.kind !== "worker" || worker.attachedBy !== parent) continue
    endWorkers(state, worker)
    const owner = state.workerOwners.get(worker.targetId as Target.TargetID)
    const sessionId = worker.session.key as string as Target.SessionID
    endTarget(state, worker, new Protocol.SessionEnded({ why: "detached" }))
    if (owner !== undefined) state.workerOwners.set(worker.targetId as Target.TargetID, owner)
    state.buffer.later(Target.detachFromTarget({ sessionId }).pipe(Protocol.on(parent.session), Effect.ignore))
    ended.push(worker.targetId as Target.TargetID)
  }
  return ended
}

/**
 * Keeps each iframe Chromium attached under a target's kept session, as one the target's document added once restored.
 * Chromium doesn't detach it as the page is left, so `keep` never sees it: its one session is both the one kept and the
 * one whose detach says the iframe is gone. It is cached with the target, whose document it is in, whatever the page
 * showed as it attached.
 */
const keepAttached = (state: State, target: TargetEntry, { loaderId, page }: KeptFrame) => {
  for (const inside of state.targets.values()) {
    if (inside.kind !== "iframe" || inside.attachedBy !== target || inside.kept !== undefined) continue
    const sessionId = inside.session.key as string
    const kept: KeptFrame = {
      page,
      targetId: inside.targetId,
      ...parentage(state, inside.frame),
      loaderId,
      session: inside.session,
      target: inside,
      explicit: sessionId,
      // Nothing is to be asked for
      asked: true
    }
    Object.assign(inside, { kept, under: loaderId })
    state.keptFrames.set(inside.targetId, kept)
  }
}

/**
 * A restored iframe's idle session detached: its page was left again, or the iframe moved to its parent's renderer. The
 * kept session, still attached, isn't told of a page being left; for a move, its own detach follows.
 *
 * Its frames are recorded as they are now, since everything its session says from here is held for the next restore. The
 * frame tree, read again for the names, is answered later, and can lack a frame whose messages are held.
 *
 * Its dedicated workers' sessions, which would go on reporting their realms, are ended, and the workers are attached
 * again on the kept session as cached ones, which hear their requests. A worker one of them started comes with its
 * auto-attach. The attach fails for a worker that is gone, as when the iframe is moving.
 */
const cacheAgain = (state: State, kept: KeptFrame) => {
  const target = kept.target
  if (target === undefined || target.ended || target.cached === true) return
  // Before the iframes inside this one hand their frames to this session
  kept.frames = target.frame === undefined || target.frame.removed ? undefined : listedFrames(target, target.frame)
  // The iframes inside this one, at any depth, were left with it: those whose parent frame is this session's, which may
  // be a same-site frame below this one. Each one's sessions are children of this one's kept session, which Chromium
  // doesn't detach as the page is left, so it has no signal of its own: neither one kept before, whose idle session
  // stays, nor one attached since, which has no entry yet. The frame entries say whose the parent is even where the
  // page's commit has removed the frames
  keepAttached(state, target, kept)
  for (const inside of state.keptFrames.values()) {
    if (inside.target?.frame?.parent?.owner === target) cacheAgain(state, inside)
  }
  const recaching: Array<Deferred.Deferred<void>> = []
  const answered = <A, E>(effect: Effect.Effect<A, E>) => {
    const done = Deferred.makeUnsafe<void>()
    recaching.push(done)
    return effect.pipe(Effect.ignore, Effect.ensuring(Deferred.succeed(done, undefined)))
  }
  kept.recaching = recaching
  kept.url = urlLeft(state, kept.page, kept.loaderId)
  for (const targetId of endWorkers(state, target)) {
    state.buffer.later(
      answered(Target.attachToTarget({ targetId, flatten: true }).pipe(Protocol.on(target.session)))
    )
  }
  dropInput(state, target)
  const frame = target.frame
  if (frame !== undefined && !frame.removed && frame.parent !== undefined && frame.owner === target) {
    frame.owner = frame.parent.owner
    // It may be moving to that renderer instead, which the idle session's detach doesn't tell apart (`adopt` unmarks
    // a frame that was cached)
    frame.handedBack = true
    handOver(state, frame)
  }
  Object.assign(target, { cached: true, frame: undefined })
  kept.restored = false
  kept.idle = undefined
  kept.tree = undefined
  const read = target.session.sendSequenced(Page.getFrameTree()).pipe(
    Effect.flatMap(({ received, result }) =>
      state.control.run(Effect.sync(() => {
        kept.tree = { frameTree: result.frameTree, received }
      }))
    )
  )
  state.buffer.later(Effect.forkIn(answered(read), state.cleanupScope))
}

/** Ends a dedicated worker's hold on evaluations in its realm (allocated in `attached`). */
const release = (target: TargetEntry): void => {
  if (target.scriptLoaded === undefined) return
  Deferred.doneUnsafe(target.scriptLoaded, Effect.void)
  target.scriptLoaded = undefined
}

/**
 * Reports a shared or service worker's interception written: its gate's `Fetch.enable` has its reply, success or
 * error, or there was none to send, or the worker ended. A shared worker's main script, paused on the frame that
 * fetched it, waits on it (`Obligations`), and so does a page session's detach of a service worker (`attached`).
 */
const interceptsWritten = (target: TargetEntry): void => {
  if (target.interceptsWritten !== undefined) Deferred.doneUnsafe(target.interceptsWritten, Effect.void)
}

/** Drops the input a target holds: a lost button, and its capture, drag, and hover state. */
const dropInput = (state: State, target: TargetEntry) => {
  loseButton(state, target)
  // Drop input capture, drag, and hover state before returning frame ownership to the parent so `each.owner === target` matches
  if (target.page !== undefined) {
    const pageId = target.page.id
    if (state.pressedOn.get(pageId)?.target === target) {
      state.pressedOn.delete(pageId)
      state.pressedAt.delete(pageId)
    }
    if (state.touchCapture.get(pageId)?.target === target) state.touchCapture.delete(pageId)
    if (state.pointerOn.get(pageId) === target) state.pointerOn.delete(pageId)
    const pressed = state.pressedIn.get(pageId)
    if (pressed?.some((each) => each.owner === target)) {
      state.pressedIn.set(pageId, pressed.filter((each) => each.owner !== target))
    }
    const drag = state.drags.get(pageId)
    if (drag !== undefined) {
      if (drag.source === target || drag.press?.target === target) {
        state.drags.delete(pageId)
      } else if (drag.at?.target === target) {
        drag.at = undefined
        drag.entered = false
      }
    }
    const pendingDrag = state.pendingDrag.get(pageId)
    if (pendingDrag?.source === target) pendingDrag.dead = true
  }
}

/**
 * Drops per-target network, pause, auth, carried-header, drag, and input capture/pointer state, ends non-page
 * obligations for `target`, and returns an out-of-process frame to its parent. Returns whether any carried
 * redirect-header or credential-attempt hold on `target` was dropped, together with any other live targets whose
 * credential-attempt holds were dropped and need their interception reconciled.
 */
const dropTargetState = (
  state: State,
  target: TargetEntry,
  evidence: string
): { readonly droppedOwnHold: boolean; readonly surviving: ReadonlySet<TargetEntry> } => {
  // Its requests' `ExtraInfo` and ends can't come now: their held responses go with the headers they have
  releaseHeld(
    state,
    (request) => request.target === target || request.responder === target || requestScope(request.target) === target
  )
  target.prefetchRedirects?.clear()
  target.proxyAuth?.clear()
  target.unroutedAuthPauses?.clear()
  dropInput(state, target)
  let droppedCarried = false
  for (const [key, carried] of state.carried) {
    if (carried.target === target) {
      state.carried.delete(key)
      if (carried.letGo === "aborted") Moving.failed(state, key)
      droppedCarried = true
    }
  }
  if (target.kind === "iframe") Moving.lostHolder(state, target.targetId)
  // An out-of-process frame whose renderer crashed or detached moves back under its parent until it reloads
  const frame = target.kind === "iframe" ? target.frame : undefined
  if (frame !== undefined && !frame.removed && frame.parent !== undefined && frame.owner === target) {
    frame.owner = frame.parent.owner
    frame.handedBack = true
    handOver(state, frame)
  }
  dropPendingWhere(state, (pending) => pending.target === target, true)
  for (const [key, undecided] of state.undecidedPauses) {
    if (undecided.target !== target) continue
    state.undecidedPauses.delete(key)
    settlePendingLoss(state, key)
  }
  // A preflight still waiting for the request it precedes is never reported, nor are its events
  for (const [key, waiting] of state.awaitingInitiator) {
    if (waiting.target !== target) continue
    state.awaitingInitiator.delete(key)
    state.earlyHeaders.delete(key)
    settlePendingLoss(state, key)
  }
  let droppedAttemptHold = false
  const surviving = new Set<TargetEntry>()
  if (target.page === undefined) {
    const scope = credentialsScope(target)
    const own = state.credentialsAttempted.get(scope)
    if (own !== undefined) {
      for (const held of own.values()) {
        if (held === target) droppedAttemptHold = true
        else if (held !== undefined && !held.ended) surviving.add(held)
      }
      state.credentialsAttempted.delete(scope)
    }
    if (target.kind === "shared_worker") {
      // A shared worker's main script pauses on its creating page or frame under `target.targetId`, while its
      // lifecycle ends here on the worker target.
      dropUnroutedAuthPauses(state, target, undefined, target.targetId)
      for (const attempted of state.credentialsAttempted.values()) {
        if (!attempted.has(target.targetId)) continue
        const held = attempted.get(target.targetId)
        attempted.delete(target.targetId)
        if (held === target) droppedAttemptHold = true
        else if (held !== undefined && !held.ended) surviving.add(held)
      }
    }
  } else {
    // A worker or frame target ending inside a live page can no longer finish its requests, so their chains'
    // attempts go with it; the page's other chains keep theirs, and any surviving target that held interception for
    // those chains is reconciled.
    const attempted = state.credentialsAttempted.get(credentialsScope(target))
    const endedRequests = target.kind === "page" ? undefined : new Map<string, Set<TargetEntry>>()
    for (const request of state.requests.values()) {
      if (request.target !== target && request.responder !== target) continue
      dropUnroutedAuthPauses(state, target, request, request.requestId)
      if (endedRequests !== undefined) {
        let holders = endedRequests.get(request.requestId)
        if (holders === undefined) {
          holders = new Set([target, requestScope(target)])
          endedRequests.set(request.requestId, holders)
        }
        holders.add(request.attribution.target)
        if (request.attribution.pausedOn !== undefined) holders.add(request.attribution.pausedOn)
      }
      if (attempted !== undefined) {
        const held = attempted.get(request.requestId)
        attempted.delete(request.requestId)
        if (held === target) droppedAttemptHold = true
        else if (held !== undefined && !held.ended) surviving.add(held)
      }
    }
    if (endedRequests !== undefined && endedRequests.size > 0) {
      endObligations(
        state,
        (obligation) =>
          obligation._tag === "PausedRequest" &&
          obligation.networkId !== undefined &&
          (endedRequests.get(obligation.networkId)?.has(obligation.target) ?? false),
        evidence
      )
    }
    if (attempted !== undefined) {
      for (const [networkId, held] of attempted) {
        if (held === target) {
          attempted.set(networkId, undefined)
          droppedAttemptHold = true
        }
      }
    }
  }
  // Its sockets' handshakes can no longer be sent
  for (const [key, pending] of state.webSocketUrls) {
    if (pending.target === target || requestScope(pending.target) === target) state.webSocketUrls.delete(key)
  }
  if (target.kind !== "page") {
    endObligations(
      state,
      (obligation) =>
        obligation.target === target ||
        (target.kind === "shared_worker" &&
          obligation._tag === "PausedRequest" &&
          obligation.networkId === target.targetId),
      evidence
    )
  }
  return { droppedOwnHold: droppedCarried || droppedAttemptHold, surviving }
}

/**
 * A target's renderer is gone. A page ends as crashed first, and its session ends once that end is delivered
 * (`afterDelivery`), failing pending commands and any sent after. An out-of-process frame's target and session stay
 * open until detach, since Chromium reuses the same session when the frame reloads: only renderer state and held
 * responses drop, pending commands fail through `FoldControl.failPending`, its frame returns to its parent until
 * reload (`reloaded`), and renderer-side declarations skip it while recording missed changes (browser-process
 * `Fetch` writes still apply immediately). Any other target's session is left alone (a service worker sends
 * `Inspector.targetCrashed` when it stops and restarts on the same session).
 */
const crashed = (state: State, target: TargetEntry, evidence: string, received: number) => {
  if (target.kind !== "page" && target.kind !== "iframe") return
  if (rendererGone(target)) return
  const frame = target.frame ?? (target.page === undefined ? undefined : state.navigables.get(target.page.id))
  if (frame !== undefined) beforeUnloadRendererEnding(state, frame, target, received)
  Deferred.doneUnsafe(target.gone ??= Deferred.makeUnsafe<number>(), Effect.succeed(received))
  if (target.kind === "page") {
    const session = target.session
    const end = Effect.sync(() => state.control.end(session, "crashed"))
    if (target.page !== undefined) {
      endPage(state, target.page, new L1Target.PageCrashed({}), evidence)
      state.buffer.afterDelivery(end)
    } else state.buffer.later(end)
  } else if (target.kind === "iframe") {
    rendererEnded(state, target)
  }
}

/** Reports that the setup a frame was pending on has ended, however it did, unless a later attach's is pending. */
const settled = (state: State, target: TargetEntry) => {
  const frame = target.frame
  if (frame === undefined || frame.pendingSetup !== target) return
  frame.pendingSetup = undefined
  state.buffer.emit({ _tag: "FramePending", frame: frame.id, pending: false })
}

const rendererEnded = (state: State, target: TargetEntry) => {
  settled(state, target)
  PendingWorkers.ended(state, target.targetId)
  Deferred.doneUnsafe(target.rendererChecked ??= Deferred.makeUnsafe(), Effect.void)
  const { droppedOwnHold, surviving } = dropTargetState(state, target, "cdp: the iframe's renderer crashed")
  const pageEnd = target.page === undefined ? undefined : state.endedPages.get(target.page.id)
  for (const realm of Array.from(state.realms.values())) {
    if (realm.target === target) {
      removeRealm(state, realm, pageEnd ?? state.browserEnd ?? new L1Target.RealmDestroyed({}))
    }
  }
  endConnections(state, (connection) => connection.target === target || requestScope(connection.target) === target, {
    withPage: true
  })
  for (const held of surviving) state.buffer.later(carryIntercepts(state, held).pipe(Effect.ignore))
  const session = target.session
  state.buffer.later(
    Effect.sync(() => state.control.failPending(session, "crashed")).pipe(
      Effect.andThen(() =>
        droppedOwnHold && !target.ended ? carryIntercepts(state, target).pipe(Effect.ignore) : Effect.void
      )
    )
  )
}

/**
 * A crashed frame target has a renderer again, after its frame was navigated: its frame returns to it immediately,
 * then its model is rebuilt from a fresh frame tree and its declarations are reconciled (`reconcileTarget`).
 * Chromium keeps the session attached across crash and reload: `Runtime` is disabled and enabled again after
 * `Page.getFrameTree` so contexts are replayed behind the snapshot, while `Page.setLifecycleEventsEnabled({ enabled: true })`
 * replays readiness on Chromium 155 without needing to be disabled first.
 */
const reloaded = (state: State, target: TargetEntry) => {
  if (target.kind !== "iframe" || target.ended || target.page === undefined || !rendererGone(target)) return
  target.gone = undefined
  target.rendererChecked = undefined
  const frame = target.frame
  if (frame !== undefined && !frame.removed && frame.owner !== target) {
    frame.owner = target
    handOver(state, frame)
  }
  state.control.sync(
    target.session,
    snapshot(state, target, target.page, false, false, false, Effect.void, false, true).pipe(Effect.scoped),
    initialProgressOrCrash
  )
}

/**
 * A restore cut short: the page was left again while the session Chromium attached to its iframe was still held, so
 * the iframe is cached again. Something to keep on it may have been declared while it was held.
 */
const leftHeld = (state: State, session: ProtocolClient.Session) => {
  for (const kept of state.keptFrames.values()) {
    if (kept.arrived !== session) continue
    kept.arrived = undefined
    if (isLeft(state, kept.page, kept.loaderId)) askCached(state, kept.page, kept.loaderId)
  }
}

/** A session ended: its target's realms end, and a page's session takes the page with it. */
export const ended = (state: State, session: ProtocolClient.Session, reason: Protocol.SessionEnded) => {
  const idle = state.idleSessions.get(session)
  if (idle !== undefined) {
    state.idleSessions.delete(session)
    if (idle.idle === session && reason.why === "detached") cacheAgain(state, idle)
    return
  }
  const target = state.targets.get(session)
  if (target === undefined) {
    leftHeld(state, session)
    // The browser's session ended: so did every service worker Strider let go of
    if (session.key === undefined) {
      for (const worker of Array.from(state.releasedWorkers.values())) workerDestroyed(state, worker, Kit.closed(state))
    }
    return
  }
  endTarget(state, target, reason)
}

/**
 * Keeps the messages a cached iframe's ended session heard with what its page's session holds, once the page has a
 * record of the restore, so that they are reported once the frames are listed, before anything that session hears
 * later, and in the order received, the starts of replays among them. Only those of the restored document are: a
 * traversal that ends without restoring it, or that restores another history entry's, drops them.
 */
const keepOutlived = (state: State, target: TargetEntry, heard: ReadonlyArray<Deferrable>) => {
  const page = target.page
  const under = target.kept?.loaderId
  if (page === undefined || under === undefined) return
  // Nothing is held back where it said nothing
  if (!heard.some((event) => event.outlived !== undefined && event.afresh !== true)) return
  // Ids start over where the iframe changes process on the session, so a message's context is the last one created
  // with its id before the message was received
  const created = [...target.contexts?.values() ?? [], ...heard]
    .flatMap(({ context, received }) => context === undefined ? [] : [{ context, received }])
    .sort((a, b) => a.received - b.received)
  const contextsAt = (received: number) =>
    new Map(created.flatMap((each) => each.received < received ? [[each.context.id, each.context] as const] : []))
  const waits = () => awaitingTree(state, page)
  const messages = heard.flatMap(({ outlived, received }): Array<Orphan> =>
    outlived === undefined ? [] : [{
      of: target,
      received,
      contextId: undefined,
      uniqueId: undefined,
      waits,
      left: true,
      fold: () => {
        if (state.navigables.get(page.id)?.document?.loaderId === under) outlived(contextsAt(received))
      }
    }]
  )
  page.target.orphans = [...page.target.orphans ?? [], ...messages].sort((a, b) => a.received - b.received)
}

const endTarget = (state: State, target: TargetEntry, reason: Protocol.SessionEnded) => {
  const session = target.session
  if (target.ended) return
  const frame = target.frame ??
    (target.kind === "page" && target.page !== undefined ? state.navigables.get(target.page.id) : undefined)
  // The protocol client fails pending commands at session end. A successful reply on that session arrived earlier.
  if (frame !== undefined) beforeUnloadRendererEnding(state, frame, target, Infinity)
  // What its page said is reported before its realms go
  if (target.kind === "page") dropUnlisted(target, true)
  target.ended = true
  settled(state, target)
  if (target.kind === "worker" || target.kind === "iframe") PendingWorkers.ended(state, target.targetId)
  if (target.kind === "page" && target.page !== undefined) PendingWorkers.clear(state, target.page)
  if (reason.why === "connectionLost" || reason.why === "modelUnavailable") target.lost = true
  if (target.workerReady !== undefined) Deferred.doneUnsafe(target.workerReady, Effect.void)
  if (target.listening !== undefined) Deferred.doneUnsafe(target.listening, Effect.void)
  Deferred.doneUnsafe(target.rendererChecked ??= Deferred.makeUnsafe(), Effect.void)
  release(target)
  interceptsWritten(target)
  const { surviving } = dropTargetState(state, target, `cdp: the ${target.kind}'s session ended (${reason.why})`)
  // After a frame's document request is handed back to its parent
  retireLeft(state, (request) => request.target === target || request.worker === target)
  endConnections(state, (connection) => connection.target === target || requestScope(connection.target) === target, {
    withPage: true,
    ended: reason.why
  })
  for (const held of surviving) state.buffer.later(carryIntercepts(state, held).pipe(Effect.ignore))
  state.targets.delete(session)
  state.buffer.later(restoreSettings(state, target))
  if (state.targetsById.get(target.targetId) === target) state.targetsById.delete(target.targetId)
  if (target.kind === "worker") settleWithoutWorkers(state, target)
  // After what above ends its requests, which say why for themselves
  for (const cut of state.streamsCut.get(session) ?? []) cut()
  if (target.kind === "page") {
    for (const kept of state.keptFrames.values()) {
      if (kept.page === target.page) state.keptFrames.delete(kept.targetId)
    }
    if (target.page !== undefined) Moving.dropUnlisted(state, target.page)
  }
  if (target.kind === "iframe") {
    // One that goes while still cached, as by moving to its parent's renderer during a restore, is never adopted. It
    // may have no frame yet to mark as handed back, which is recorded for the commit on its parent's session. What
    // it said of its frames is kept with the rest of what the restore kept, marked as this session's. The session has
    // ended, so of that only the start of the last load it started on the iframe still counts, as that of the move,
    // and only while it is under way (`restoreFrames`). What it logged and threw is still to be reported
    // (`keepOutlived`). A traversal starts before the page has either record of the restore, which its contexts being
    // cleared or its commit makes, so one that ends by then is held on the page until it has one
    if (target.cached === true) {
      const said = target.heard?.splice(0) ?? []
      const page = target.page
      const handOver = (restore: Restoring) => {
        restore.unlisted.push(
          ...said.flatMap((event) => event.frame === undefined ? [] : [{ ...event, ended: target }])
        )
        keepOutlived(state, target, said)
      }
      const restore = page?.restoring ?? page?.incoming
      if (restore !== undefined) handOver(restore)
      else if (page !== undefined && traversing(state, page)) (page.endedEarly ??= []).push(handOver)
      // So that they fold rather than being kept again
      target.cached = false
      if (reason.why === "detached" && target.kept !== undefined) Moving.handedBackCached(state, target.kept)
    }
    if (target.kept !== undefined && state.keptFrames.get(target.targetId) === target.kept) {
      state.keptFrames.delete(target.targetId)
    }
    // The session asked for stays through the cache, so its detach says the iframe is gone
    if (reason.why === "detached" && (target.kept === undefined || target.kept.explicit !== session.key)) {
      keep(state, target)
    }
  }
  // A service worker Strider let go of runs until Chromium ends it, which `Target.targetDestroyed` reports
  if (target.released === true && reason.why === "detached") {
    state.releasedWorkers.set(target.targetId, target)
    return
  }
  forgetWorker(state, target)
  const page = target.kind === "page" ? target.page : undefined
  const why: L1Target.CloseReason | undefined = page === undefined
    ? undefined
    : reason.why === "connectionLost"
    ? Kit.closed(state)
    : reason.why === "modelUnavailable"
    ? new L1Target.ModelUnavailable({})
    : reason.why === "crashed"
    ? new L1Target.PageCrashed({})
    : closingReason(state, page) ?? new L1Target.PageClosed({ by: "script" })
  // A page's realms end with it, for its reason. A worker's or a frame's end with their page's reason where the page
  // ended first, as a crashed page's children do, or is closing, as the browser ends a dedicated worker's session
  // before its page's; otherwise they are destroyed
  const owner = page === undefined ? target.page : undefined
  for (const realm of Array.from(state.realms.values())) {
    if (realm.target === target) {
      removeRealm(
        state,
        realm,
        why ??
          (owner === undefined
            ? undefined
            : state.endedPages.get(owner.id) ??
              (reason.why === "connectionLost" ? undefined : closingOf(state, realm)())) ??
          (reason.why === "connectionLost" ? Kit.closed(state) : state.browserEnd ?? new L1Target.RealmDestroyed({}))
      )
    }
  }
  if (target.kind === "page" && page !== undefined && why !== undefined) {
    endPage(state, page, why, `cdp: the page's session ended (${reason.why})`)
  }
}

/** A service worker Strider let go of has ended: its realm ends with it. */
const workerDestroyed = (state: State, target: TargetEntry, why: L1Target.CloseReason) => {
  state.releasedWorkers.delete(target.targetId)
  forgetWorker(state, target)
  for (const realm of Array.from(state.realms.values())) {
    if (realm.target === target) removeRealm(state, realm, why)
  }
}

/** The session's model can't be trusted: a page's is rebuilt from a fresh frame tree, as at initialization. */
export const lost = (state: State, session: ProtocolClient.Session) => {
  // A resync cannot recover discarded chunks. Keep independent native totals, but never publish an undercount.
  for (const request of state.requests.values()) {
    if (request.target.session !== session && request.responder?.session !== session) continue
    const sizes = sizesOf(state, request)
    if (sizes !== undefined) sizes.decoded = undefined
  }
  const target = state.targets.get(session)
  // Overflow does not identify the discarded requests, and a frame-tree resync cannot replay their events.
  if (target !== undefined) markRequestEventGap(state, target)
  // Nor can it say whether a held response's `ExtraInfo` was among what it discarded, so they go now. Chromium sends
  // a request's `ExtraInfo` on its scope's session (`requestScope`), the page's or the frame's for a dedicated worker's
  // fetch, whose own session reports the rest, so only a loss there bears on the wait: a lost end on the reporting
  // session is the request-event gap's (`markRequestEventGap`)
  releaseHeld(state, (request) => requestScope(request.target).session === session)
  // A response still to come may be promised an `ExtraInfo` that was discarded before it, for the requests it knows
  // and for those it knows only by an `ExtraInfo` that came first, which a dedicated worker announces later
  for (const request of state.requests.values()) {
    if (requestScope(request.target).session === session) mayMissExtraInfo(state, request)
  }
  const scoped = `${session.key ?? ""}|`
  for (const [key, early] of state.earlyHeaders) {
    if (key.startsWith(scoped)) early.unsure = true
  }
  // and for those it knows by id before registering them: a CORS preflight waiting for the fetch it names, and a
  // request whose Fetch pause came before its request event. Each starts marked when it is registered, as one with an
  // early `ExtraInfo` does, and the mark goes with its wait if it is never registered
  for (const table of [state.awaitingInitiator, state.pendingAttribution, state.undecidedPauses]) {
    for (const key of table.keys()) {
      if (key.startsWith(scoped) && !state.requests.has(key)) state.lostWhilePending.add(key)
    }
  }
  target?.prefetchRedirects?.clear()
  if (target?.kind === "page" && target.page !== undefined) {
    state.control.sync(
      session,
      snapshot(state, target, target.page, false, false).pipe(Effect.scoped),
      crash
    )
  } else {
    state.control.sync(session, Effect.succeed({ through: 0, apply: Effect.void }))
  }
}

// ── The gate ──────────────────────────────────────────────────────────────────────────────────────────────

const resume = (session: ProtocolClient.Session, waiting: boolean) =>
  waiting ? Runtime.runIfWaitingForDebugger().pipe(Protocol.on(session), Effect.ignore) : Effect.void

/** Installs a frame tree snapshot: the documents it shows, which the events after it build on. */
const installTree = (
  state: State,
  target: TargetEntry,
  tree: Page.FrameTree,
  adopted: boolean,
  received: number
): void => {
  const visit = (node: Page.FrameTree, parent: FrameEntry | undefined) => {
    let frame = state.frames.get(node.frame.id)
    if (frame !== undefined) {
      // A tree read as a frame moves to a renderer of its own can still have it, once its session is attached. It is
      // that session's, which also says what document it and the frames inside it show. One that moved back has
      // detached by now, and one whose renderer is gone has left the frame to its parent's
      const own = ownSession(state, node.frame.id)
      if (own !== undefined && own !== target && !rendererGone(own)) return
      frame.owner = target
    } else if (parent === undefined) return
    else frame = addFrame(state, node.frame.id, parent, target)
    if (frame.document?.loaderId !== node.frame.loaderId) {
      // Another document for the page, even a restored one: a resync lists no cached iframes, so what ended ones had
      // said would otherwise wait for a later restore
      if (frame.parent === undefined) frame.page.endedEarly = undefined
      const navigation = state.navigations.get(node.frame.loaderId)
      const document = commit(
        state,
        frame,
        { ...frameDocument(node.frame), reportedBy: target },
        (navigation) =>
          navigation !== undefined
            ? { _tag: "Navigation", navigation: navigation.id }
            // A page `window.open` opened lists its initial empty document with no URL until its first commit
            : adopted || (node.frame.url !== "about:blank" && node.frame.url !== "")
            ? { _tag: "Adopted" }
            : { _tag: "InitialBlank" },
        navigation,
        "cdp:Page.getFrameTree"
      )
      document.shownAt = received
      if (navigation !== undefined) {
        endNavigation(
          state,
          navigation,
          { _tag: "Committed", document: document.id, response: Option.fromUndefinedOr(navigation.documentHop) },
          "cdp:Page.getFrameTree",
          received
        )
      }
    } else frame.document.reportedBy = target
    for (const child of node.childFrames ?? []) visit(child, frame)
  }
  visit(tree, target.frame?.parent)
}

interface InitialSnapshot {
  /** The frame tree, or none for a page that ended first, as by a crash. */
  readonly result: Page.GetFrameTreeResult | undefined
  readonly received: number
  readonly failure: Option.Option<Protocol.ProtocolError>
  /** The documents of the tree that answered they haven't loaded. */
  readonly running?: ReadonlyArray<RunningDocument> | undefined
}

interface RunningDocument extends AttachedReadiness {
  readonly frameId: string
  readonly loaderId: string
}

/**
 * Asks each document of a running target's tree how far it has loaded, in a world of Strider's, since a page can
 * redefine `document.readyState` in its own. A read that fails says nothing.
 */
const readRunning = (
  state: State,
  target: TargetEntry,
  tree: Page.FrameTree
): Effect.Effect<ReadonlyArray<RunningDocument>> => {
  const read = Effect.fnUntraced(function*(frame: Page.Frame) {
    const { executionContextId } = yield* Page.createIsolatedWorld({
      frameId: frame.id,
      worldName: WorldNames.wire(state.worlds, "__strider_readiness")
    }).pipe(Protocol.on(target.session))
    const { received, result } = yield* target.session.sendSequenced(Runtime.evaluate({
      expression: "document.readyState",
      contextId: executionContextId,
      returnByValue: true
    }))
    const readyState = result.result.value
    return readyState === "loading" || readyState === "interactive"
      ? [{ frameId: frame.id, loaderId: frame.loaderId, readyState, received } satisfies RunningDocument]
      : []
  })
  const frames = (node: Page.FrameTree): Array<Page.Frame> => [node.frame, ...(node.childFrames ?? []).flatMap(frames)]
  return Effect.forEach(frames(tree), (frame) => read(frame).pipe(Effect.orElseSucceed(() => [])), {
    concurrency: "unbounded"
  }).pipe(Effect.map((documents) => documents.flat()))
}

/**
 * Holds each document back to what it answered. One the model has further along was reopened in events the session
 * lost, so it starts over.
 */
const holdRunning = (state: State, running: ReadonlyArray<RunningDocument>) => {
  for (const { frameId, loaderId, readyState, received } of running) {
    const document = state.frames.get(frameId)?.document
    if (document === undefined || document.loaderId !== loaderId) continue
    const startedOver = furtherThan(document.readiness, readyState)
    if (startedOver) documentOpened(state, document)
    document.attachedReadiness = { readyState, received, startedOver }
  }
}

/**
 * What a page, frame or dedicated worker asks to be told of: the frames and dedicated workers it starts, each held
 * until its gate resumes it. Service and shared workers belong to the context, and are attached from the browser's
 * session. Service workers are asked for here too, only so that Chromium reports a new one's script request, and
 * each is detached once the browser session's gate is in place (`attached`). A dedicated worker reports the workers
 * it starts only if asked on its own session.
 */
const autoAttach = Target.setAutoAttach({
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: [{ type: "shared_worker", exclude: true }, {}]
})

/** Reattach the restored document's workers without picking up workers of other cached documents in the same tab. */
export const restoreWorkers = (
  state: State,
  target: TargetEntry,
  document: DocumentEntry
): Effect.Effect<void> | undefined => {
  const frame = document.frame
  if (frame.parent !== undefined) return undefined
  const byParent = new Map<string, Array<Target.TargetID>>()
  // One with no document known may be this one's: it's placed once attached (`placeWorker`)
  for (const [id, owner] of state.workerOwners) {
    if (owner.page !== frame.page.id || (owner.loaderId !== undefined && owner.loaderId !== document.loaderId)) continue
    const children = byParent.get(owner.parentId)
    if (children === undefined) byParent.set(owner.parentId, [id])
    else children.push(id)
  }
  if (byParent.size === 0) return undefined
  const left = () => frame.removed || frame.document !== document
  const visit = (target: TargetEntry): Effect.Effect<void> =>
    Effect.gen(function*() {
      if (left() || target.ended) return
      if (target.kind === "worker") {
        if (target.workerReady === undefined) return
        // Runtime.enable replays the context and the worker's auto-attach reports any nested workers.
        yield* Deferred.await(target.workerReady)
      } else {
        yield* state.control.settled(target.session)
        if (left() || target.ended) return
        // Reissuing auto-attach on a page also reattaches workers of other cached documents. Attach the
        // remembered targets through their original parent instead. A worker can close during the restore.
        yield* Effect.forEach(
          byParent.get(target.targetId) ?? [],
          (targetId) =>
            Effect.suspend(() =>
              left() || state.targetsById.has(targetId) || !state.workerOwners.has(targetId)
                ? Effect.void
                : Target.attachToTarget({ targetId, flatten: true }).pipe(Protocol.on(target.session), Effect.ignore)
            ),
          { concurrency: "unbounded", discard: true }
        )
      }
      yield* target.session.drainObserved
      if (left() || target.ended) {
        return
      }
      const children = Array.from(state.targets.values()).filter((child) =>
        child.attachedBy === target && (child.cached !== true || child.placing === true)
      )
      yield* Effect.forEach(children, visit, { concurrency: "unbounded", discard: true })
    })
  return Effect.raceFirst(visit(target), state.buffer.waitFor(() => left() ? true : undefined)).pipe(Effect.asVoid)
}

/**
 * The events in the order given, but for each message of an ended session (`Orphan.left`), which comes just before the
 * next other message: the frames added in between, as the one its iframe moved into, are listed by then.
 */
const behindFrames = (events: ReadonlyArray<Deferrable | Orphan>): ReadonlyArray<Deferrable | Orphan> => {
  const ordered: Array<Deferrable | Orphan> = []
  const left: Array<Deferrable | Orphan> = []
  for (const event of events) {
    if ("left" in event && event.left === true) {
      left.push(event)
      continue
    }
    const message = ("waits" in event && event.waits !== undefined) ||
      (event.outlived !== undefined && event.afresh !== true)
    if (message) ordered.push(...left.splice(0))
    ordered.push(event)
  }
  return [...ordered, ...left]
}

/**
 * Reads a restored document's frames. Chromium announces only the page's own commit: a same-site frame comes back with
 * its execution contexts alone, and the frame tree, which leaves out out-of-process frames, is what names it. Those
 * attach before the commit, and are attached once the tree's frames are in. Events about frames not yet listed,
 * `unlisted` since the incoming document took over among them, contexts, and what the sessions kept for its cached
 * iframes heard are kept meanwhile, and folded in the order received once the tree's frames are listed. So are the
 * contexts and messages of frames that move to a process of their own meanwhile, on sessions of their own, with which
 * the page's list orders them (`keeper`). Of what an
 * ended session of an iframe heard, only the last start of the iframe's own load of another document is folded, as that
 * of the move that ended the session, any earlier load being over. It folds only where that document hasn't committed
 * on that session, nor the iframe any document on another since. The rest was about documents that went with the
 * session. Where a frame's commit comes first, whether it lists the frame or the frame's new session already has,
 * what was held about the frame until then is dropped (`navigation.ts`). An ended session's console calls, exceptions,
 * and `Log` entries, which the page's session keeps (`keepOutlived`), still fold at their place in that order, each
 * just before the next message (`behindFrames`). The effect returned ends once the frames are listed, those attached
 * inside them included.
 */
export const restoreFrames = (
  state: State,
  target: TargetEntry,
  document: DocumentEntry,
  unlisted: ReadonlyArray<Deferrable>
): Effect.Effect<void> => {
  const frame = document.frame
  const page = frame.page
  const restoring: Restoring = { unlisted: [...unlisted] }
  page.restoring = restoring
  handOverEnded(page, restoring)
  const over = () => {
    if (page.restoring === restoring) {
      page.restoring = undefined
      releaseAfterTraversal(state, page)
    }
  }
  const install = (tree: Page.FrameTree, received: number) => {
    const kept = [...restoring.unlisted.splice(0), ...(target.orphans?.splice(0) ?? [])]
    // The sessions showing a document in each frame before the tree's are listed, which no commit is heard for. The
    // blank one a frame is attached with is none: its session may have committed nothing yet
    const showing = new Map(
      Array.from(state.frames.values()).flatMap((each) =>
        each.document === undefined || each.document.initialBlank ? [] : [[each.frameId, each.owner] as const]
      )
    )
    // The last load of another document each ended session started on its iframe. A move ends the session, so it is the
    // move's: an earlier one is over, whether it committed or not. Picked before `underWay`, so that a later load that
    // committed doesn't leave an earlier one in its place
    const lastStarts = new Map(
      kept.flatMap((event) =>
        event.ended !== undefined && event.starts !== undefined && event.frame === event.ended.targetId
          ? [[event.ended, event] as const]
          : []
      )
    )
    // Whether the load an ended session started on its iframe is still under way. A commit of it on that session, or of
    // any document on another, may have applied, or be among those the page's session holds, as where the iframe's
    // parent isn't listed yet. Those an outer cached iframe's session holds aren't seen here: `adoptKept` adds them later
    const underWay = (ended: TargetEntry, loaderId: string) =>
      (showing.get(ended.targetId) ?? ended) === ended &&
      !kept.some((event) =>
        event.frame === ended.targetId && event.commits !== undefined &&
        (event.ended !== ended || event.commits === loaderId)
      )
    const events = kept
      .filter((event) =>
        event.ended === undefined ||
        (lastStarts.get(event.ended) === event && underWay(event.ended, event.starts!))
      )
      .sort((a, b) => a.received - b.received)
    const dropped = new Set<Deferrable>()
    // The tree says where a frame is, not how it got there, which only the frame's own events do
    const list = (node: Page.FrameTree, parent: FrameEntry) => {
      let child = state.frames.get(node.frame.id)
      if (child === undefined) {
        const own = events.filter((event) => event.frame === node.frame.id)
        // Attached since the page was left, so its events say all there is of it, and of the frames inside it
        if (own.some((event) => event.attaches)) return
        // It has committed the tree's document since the page was left: its first commit adds it. What it said before
        // was about the cached document, which is gone, and nothing names it
        if (own.some((event) => event.commits === node.frame.loaderId)) {
          const first = own.findIndex((event) => event.commits !== undefined)
          for (const event of own.slice(0, first)) dropped.add(event)
          return
        }
        child = addFrame(state, node.frame.id, parent, target)
        const added = commit(
          state,
          child,
          { ...frameDocument(node.frame), reportedBy: target },
          () => ({ _tag: "Adopted" }),
          undefined,
          "cdp:Page.getFrameTree",
          received
        )
        // A frame that has started a load since is where its own events say; any other was cached, so it has loaded
        if (!own.some((event) => event.restarts)) {
          added.readiness = "complete"
          reportReadiness(state, added, "complete")
        }
      }
      // One at another document has that document's frames, not the tree's
      if (child.document?.loaderId !== node.frame.loaderId) return
      for (const each of node.childFrames ?? []) list(each, child)
    }
    for (const each of tree.childFrames ?? []) list(each, frame)
    const heard: Array<Deferrable> = []
    adoptKept(state, page, document.loaderId, heard)
    // What ended sessions heard folds in its place among the rest
    restoring.listed = true
    // Across frames and sessions, in the order the changes happened. One about a frame that is never listed does nothing
    const ordered = [...events, ...heard].filter((event) => !dropped.has(event)).sort((a, b) => a.received - b.received)
    foldKept(target, behindFrames(ordered))
  }
  const read = whileSwapping(target.session.sendSequenced(Page.getFrameTree())).pipe(
    Effect.flatMap(({ received, result }) =>
      state.control.run(Effect.suspend(() => {
        const tree = result.frameTree
        if (
          frame.removed || frame.document !== document || target.ended || tree.frame.loaderId !== document.loaderId
        ) return Effect.void
        install(tree, received)
        over()
        return state.buffer.flush
      }))
    ),
    // A read that fails leaves the restore with no same-site frames, and may leave a moved iframe never listed
    Effect.tapError(() => state.control.run(Effect.sync(() => Moving.dropUnlisted(state, page)))),
    Effect.ignore,
    Effect.ensuring(state.control.run(Effect.suspend(() => {
      over()
      return state.buffer.flush
    })))
  )
  // A frame inside an out-of-process one attaches on that frame's session as it is set up
  const settled = new Set<TargetEntry>()
  const attachedSettled: Effect.Effect<void> = Effect.suspend(() => {
    const waiting = Array.from(state.targets.values()).filter((child) =>
      child.kind === "iframe" && child.page === page && child.cached !== true && !settled.has(child)
    )
    if (waiting.length === 0) return Effect.void
    return Effect.forEach(waiting, (child) => {
      settled.add(child)
      return state.control.settled(child.session)
    }, { concurrency: "unbounded", discard: true }).pipe(Effect.andThen(attachedSettled))
  })
  return read.pipe(Effect.andThen(attachedSettled))
}

const snapshot = Effect.fnUntraced(function*(
  state: State,
  target: TargetEntry,
  page: PageEntry | undefined,
  adopted: boolean,
  configure: boolean,
  waiting = false,
  release = Effect.void,
  paused = waiting,
  replay = false
): Effect.fn.Return<ProtocolClient.Synced, Protocol.ProtocolError, Scope.Scope> {
  const on = Protocol.on(target.session)
  // The folder watch goes in every document a page or frame target creates, before the page's scripts, and in the
  // ones a running target already has (`folderWatchScript` in input.ts). A target paused before its first document
  // has none, and a frame target paused there would answer an evaluation only once it resumes. A target that
  // refuses the script still sets folders: the wait installs the watch as it's armed, behind the page's listeners.
  const watch = (configure || replay) && !target.folderWatchInstalled && page !== undefined &&
      (target.kind === "page" || target.kind === "iframe")
    ? Option.some(Page.addScriptToEvaluateOnNewDocument({
      source: Input.folderWatchScript,
      worldName: WorldNames.wire(state.worlds, Input.utilityWorld.name),
      ...(paused ? {} : { runImmediately: true })
    }))
    : Option.none()
  // The guard's verdict binding, in every engine world the target's documents get (`Input.guardBinding`)
  const verdicts = page !== undefined && (target.kind === "page" || target.kind === "iframe")
    ? Option.some(Runtime.addBinding({
      name: Input.guardBinding,
      executionContextName: WorldNames.wire(state.worlds, Input.utilityWorld.name)
    }))
    : Option.none()
  const read = Effect.sync(() => {
    if (page !== undefined && target.kind === "page") Deferred.doneUnsafe(page.treeRead, Effect.void)
  })
  // A page or frame target whose renderer is gone, as one that crashed before this connection attached, answers
  // none of the commands below until it has a renderer again. The browser answers `Inspector.enable` itself, and for
  // such a target reports `Inspector.targetCrashed` before the reply (recorded on Chromium 155, for a page and for
  // an out-of-process frame). So it goes first, the crash is folded during the sync, and the snapshot then stops
  // waiting, with no tree. A resync and a reload run the same way.
  const crashable = target.kind === "page" || target.kind === "iframe"
  const gone = crashable ? (target.gone ??= Deferred.makeUnsafe<number>()) : undefined
  const inspect = Effect.fnUntraced(function*(scope: Scope.Scope) {
    if (!crashable) return undefined
    // Allocate before sending `Inspector.enable`, so a crash folding during the write completes the same deferred.
    // Once what came before the reply is folded, any crash it reported has been folded too: for a crashed page or
    // frame, `endPage`'s `afterDelivery` or `rendererEnded` completes `done` instead, so `connect` sees a crashed
    // page removed before listing pages.
    const done = target.kind === "page" ? page?.rendererChecked : (target.rendererChecked ??= Deferred.makeUnsafe())
    const reply = yield* target.session.start(Inspector.enable(), scope)
    const checked = done === undefined ? Effect.void : reply.pipe(
      Effect.exit,
      Effect.andThen(state.control.run(Effect.sync(() => {
        if (!(target.kind === "page" && page?.ended) && !rendererGone(target)) {
          Deferred.doneUnsafe(done, Effect.void)
        }
      })))
    )
    return { reply, checked }
  })
  const untilEnded = (
    inspector: Effect.Success<ReturnType<typeof inspect>>,
    waiting: Effect.Effect<InitialSnapshot, Protocol.ProtocolError, Scope.Scope>
  ): Effect.Effect<InitialSnapshot, Protocol.ProtocolError, Scope.Scope> =>
    gone === undefined || inspector === undefined ? waiting : Effect.raceFirst(
      Effect.all([inspector.checked, waiting], { concurrency: "unbounded" }).pipe(
        Effect.map(([, snapshot]) => snapshot)
      ),
      Deferred.await(gone).pipe(
        Effect.map((received): InitialSnapshot => ({ result: undefined, received, failure: Option.none() }))
      )
    )
  // A target waiting for the debugger has its setup queued and sent with its resume, and then awaited
  const staged = Effect.fnUntraced(
    function*(scope: Scope.Scope): Effect.fn.Return<InitialSnapshot, Protocol.ProtocolError, Scope.Scope> {
      const replies: Array<Effect.Effect<void, Protocol.ProtocolError>> = []
      const declarations: Array<Effect.Effect<void, Protocol.ProtocolError>> = []
      const setup: Setup = {
        send: Effect.fnUntraced(function*(command, receive) {
          const reply = yield* target.session.start(command, scope)
          declarations.push(reply.pipe(
            Effect.tap(({ result }) => Effect.sync(() => receive?.(result))),
            Effect.asVoid,
            Effect.catchIf(heldElsewhere, () => Effect.void)
          ))
        }),
        read: Effect.fnUntraced(function*(command, receive) {
          const reply = yield* target.session.start(command, scope)
          replies.push(reply.pipe(
            Effect.match({
              onFailure: () => receive(undefined),
              onSuccess: ({ result }) => receive(result)
            })
          ))
        })
      }
      const enable: Setup["send"] = Effect.fnUntraced(function*(command) {
        replies.push((yield* target.session.start(command, scope)).pipe(Effect.asVoid))
      })
      yield* enable(Page.enable())
      yield* enable(Network.enable({}))
      if (page?.context.ignoreCertificateErrors) yield* enable(Security.setIgnoreCertificateErrors({ ignore: true }))
      const tree = yield* target.session.start(Page.getFrameTree(), scope)
      // Runtime's replay, and the lifecycle events Chromium replays for the documents the tree shows, follow the
      // tree on the wire, so its contexts and its documents' readiness survive the snapshot's boundary.
      yield* enable(Page.setLifecycleEventsEnabled({ enabled: true }))
      replies.push((yield* target.session.start(Runtime.enable(), scope)).pipe(Effect.asVoid))
      // What the browser writes to the console itself comes only through the Log domain
      yield* enable(Log.enable())
      if (Option.isSome(watch)) {
        replies.push((yield* target.session.start(watch.value, scope)).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              target.folderWatchInstalled = true
            })
          ),
          Effect.ignore
        ))
      }
      if (Option.isSome(verdicts)) {
        replies.push((yield* target.session.start(verdicts.value, scope)).pipe(Effect.ignore))
      }
      // Browser-owned workers must not wait on a second session here.
      replies.push((yield* target.session.start(autoAttach, scope)).pipe(Effect.asVoid))
      const written = page === undefined ? Effect.void : configureTarget(state, target, page, setup)
      const writeFailure = yield* written.pipe(Effect.flip, Effect.option)
      yield* release
      const [snapshot, , declarationFailure] = yield* Effect.all([
        tree.pipe(Effect.tap(read)),
        Effect.all(replies, { concurrency: "unbounded", discard: true }),
        Effect.all(declarations.map((reply) => reply.pipe(Effect.flip, Effect.option)), { concurrency: "unbounded" })
          .pipe(
            Effect.map((failures) => failures.find(Option.isSome) ?? Option.none())
          )
      ], { concurrency: "unbounded" })
      const failure = Option.orElse(writeFailure, () => declarationFailure)
      if (configure && page !== undefined && Option.isNone(failure)) target.configured = true
      // A kept session's iframe restored before its setup was over has run since, and may have reopened its document.
      // One still cached isn't asked: running script in it would evict it
      const running = target.kept !== undefined && target.cached !== true && snapshot.result !== undefined
        ? yield* readRunning(state, target, snapshot.result.frameTree)
        : undefined
      return { ...snapshot, failure, running }
    }
  )
  const unstaged = Effect.gen(function*(): Effect.fn.Return<InitialSnapshot, Protocol.ProtocolError, Scope.Scope> {
    yield* Effect.all([
      Page.enable().pipe(on),
      Network.enable({}).pipe(on),
      page?.context.ignoreCertificateErrors
        ? Security.setIgnoreCertificateErrors({ ignore: true }).pipe(on)
        : Effect.void,
      Option.isSome(watch)
        ? watch.value.pipe(
          on,
          Effect.tap(() =>
            Effect.sync(() => {
              target.folderWatchInstalled = true
            })
          ),
          Effect.ignore
        )
        : Effect.void
    ], { concurrency: "unbounded", discard: true })
    // A resync holds the session's events, a dialog's too, and a dialog holds back the read until it closes. So the
    // read gives up as one opens, and the sync's end lets the dialog reach its handler behind the events before it
    const prompted = !configure && !replay
      ? Option.some(yield* target.session.subscribe(Page.javascriptDialogOpening))
      : Option.none()
    const tree = yield* target.session.sendSequenced(Page.getFrameTree())
    yield* read
    // An enabled Runtime reports existing contexts only when disabled and enabled again; Chromium 155 replays
    // lifecycle events on `setLifecycleEventsEnabled({ enabled: true })` without needing `{ enabled: false }` first.
    // What Runtime sends again follows the reply, while events received before it may still be held to fold
    if (replay) target.hearAfreshAfter = (yield* target.session.sendSequenced(Runtime.disable())).received
    // Enabled after the tree, as the gate does, so the lifecycle events Chromium replays for its documents are
    // folded on top of it
    yield* Effect.all([
      Page.setLifecycleEventsEnabled({ enabled: true }).pipe(on),
      Runtime.enable().pipe(on),
      Log.enable().pipe(on),
      Option.isSome(verdicts) ? verdicts.value.pipe(on, Effect.ignore) : Effect.void
    ], { concurrency: "unbounded", discard: true })
    // A declaration can already be waiting on a `setAutoAttach` of its own, which this one would answer early
    const set = autoAttachLock(target).withPermits(1)(autoAttach.pipe(on)).pipe(
      Effect.andThen(
        (page === undefined
          ? Effect.void
          : configure
          ? configureTarget(state, target, page)
          : replay
          ? reconcileTarget(state, target, page)
          : Effect.void).pipe(Effect.flip, Effect.option)
      )
    )
    // What was just replayed says `load` of a document reopened since, so a target that is running is asked. One
    // paused before its first document has nothing to reopen, and wouldn't answer. It is asked alongside the rest,
    // so the frames auto-attach brings don't wait for the answer
    const asked = paused || page === undefined || (target.kind !== "page" && target.kind !== "iframe")
      ? Effect.succeed(undefined)
      : Option.match(prompted, {
        onNone: () => readRunning(state, target, tree.result.frameTree),
        onSome: (opened) =>
          Effect.raceFirst(
            readRunning(state, target, tree.result.frameTree),
            opened.pipe(Stream.take(1), Stream.runDrain, Effect.as(undefined))
          )
      })
    const [running, failure] = yield* Effect.all([asked, set], { concurrency: "unbounded" })
    return { ...tree, failure, running }
  })
  const initialized = Effect.gen(function*() {
    const scope = yield* Effect.scope
    const inspector = yield* inspect(scope)
    return yield* untilEnded(inspector, waiting ? staged(scope) : unstaged)
  }).pipe(
    // `failPending` can settle an in-flight snapshot command before `Deferred.await(gone)` wins `raceFirst`;
    // treat that crash as a clean empty snapshot rather than `SyncFailed` / `modelUnavailable`.
    Effect.catch((error) =>
      gone !== undefined && Deferred.isDoneUnsafe(gone)
        ? Deferred.await(gone).pipe(
          Effect.map((received): InitialSnapshot => ({ result: undefined, received, failure: Option.none() }))
        )
        : Effect.fail(error)
    )
  )
  const { result, received, failure, running } = yield* initialized
  return {
    through: received,
    apply: Effect.suspend(() => {
      // A target whose renderer went during the sync, or after it but before this is installed, has nothing to
      // install: its crash ended the page, or dropped what the frame's renderer held
      if (
        result === undefined || target.ended || (gone !== undefined && Deferred.isDoneUnsafe(gone)) ||
        (target.kind === "page" && page?.ended)
      ) return state.buffer.flush
      // A cached document's frames are listed only once it is restored (`adopt`)
      if (target.cached === true && target.kept !== undefined) {
        target.kept.tree = { frameTree: result.frameTree, received }
        return state.buffer.flush
      }
      // A resync during a traversal ends the incoming document's lead, since the commit that would may be among what
      // was lost. The tree covers the `Page` events kept for it, but not the contexts of frames it lists: the resync
      // leaves `Runtime` enabled, so Chromium doesn't announce them again
      const resynced = target.kind === "page" ? page : undefined
      // Taken first, since a navigation the tree ends drops them
      const orphans = resynced === undefined ? undefined : target.orphans
      if (resynced !== undefined) {
        resynced.incoming = undefined
        resynced.swapping = false
        target.orphans = undefined
      }
      installTree(state, target, result.frameTree, adopted, received)
      if (running !== undefined) holdRunning(state, running)
      if (resynced !== undefined) {
        // After the tree, whose commit of a new document keeps the frames that document added
        for (const child of state.navigables.get(resynced.id)?.children ?? []) child.incoming = false
        foldKept(target, orphans ?? [])
        // The frames they are under are listed now, though the traversal may still be pending
        for (const attach of resynced.heldAttaches?.splice(0) ?? []) attach()
      }
      // A frame held before its first document shows none that the session committed
      if (!paused && target.kind === "iframe") target.origin = result.frameTree.frame.securityOrigin
      // Only what configures a page reports how that went, once: a resync's snapshot reports nothing. Where the page
      // isn't held, a setup that succeeded still has its scripts to write (`writeDueScripts`), which reports
      if (configure && page !== undefined && target.kind === "page") {
        if (failure._tag === "Some") {
          state.buffer.emit({ _tag: "PageInitializationFailed", page: page.id, description: failure.value.message })
          Deferred.doneUnsafe(
            page.ready,
            Effect.fail(Kit.protocolError(failure.value))
          )
        } else if (waiting) {
          state.buffer.emit({ _tag: "PageReady", page: page.id })
          Deferred.doneUnsafe(page.ready, Effect.void)
        }
      }
      settled(state, target)
      return state.buffer.flush
    })
  } satisfies ProtocolClient.Synced
})

/**
 * Writes the scripts of a page that isn't held, once its sync is over and its session's events fold as they come,
 * then reports it ready, or failed. A page that ends first has its `ready` failed by its end.
 */
const writeDueScripts = (state: State, target: TargetEntry, page: PageEntry) =>
  Effect.suspend(() => {
    // The rest of its setup failed, which its sync reported, or the page ended
    if (Deferred.isDoneUnsafe(page.ready)) return Effect.void
    return applyScripts(state, target, page, true).pipe(
      Effect.exit,
      Effect.flatMap((written) =>
        state.control.run(Effect.suspend(() => {
          if (page.ended || Deferred.isDoneUnsafe(page.ready)) return Effect.void
          if (Exit.isSuccess(written)) {
            target.configured = true
            state.buffer.emit({ _tag: "PageReady", page: page.id })
            Deferred.doneUnsafe(page.ready, Effect.void)
          } else {
            const error = Cause.squash(written.cause) as Protocol.ProtocolError
            state.buffer.emit({ _tag: "PageInitializationFailed", page: page.id, description: error.message })
            Deferred.doneUnsafe(page.ready, Effect.fail(Kit.protocolError(error)))
          }
          return state.buffer.flush
        }))
      )
    )
  })

const gate = Effect.fnUntraced(
  function*(state: State, target: TargetEntry, page: PageEntry | undefined, waiting: boolean, adopted: boolean) {
    let resumed = false
    const release = Effect.suspend(() =>
      rendererGone(target)
        ? Effect.void
        : resume(target.session, waiting).pipe(Effect.tap(() =>
          Effect.sync(() => {
            resumed = true
          })
        ))
    )
    // Only a page's setup is staged: queued and sent together with the resume. An iframe that is waiting for the
    // debugger finishes its setup while still paused, then resumes in `Synced.after` once its snapshot and held
    // events have folded and its session is unheld, so post-resume events fold in wire order rather than parking
    // behind the sync. Its setup must not await a reply from its renderer, which stays paused until then (a
    // `Page.createIsolatedWorld` there hangs the page's load).
    const staged = waiting && target.kind === "page"
    const due = !waiting && target.kind === "page" && page !== undefined ? page : undefined
    const synced = yield* snapshot(
      state,
      target,
      page,
      adopted,
      true,
      staged,
      release,
      waiting
    ).pipe(
      Effect.onError(() => resumed ? Effect.void : release),
      Effect.scoped
    )
    const answered = autoAttachAnswered(state, target)
    if (due !== undefined) return { ...synced, after: Effect.andThen(answered, writeDueScripts(state, target, due)) }
    if (!waiting) return { ...synced, after: answered }
    return staged ? synced : { ...synced, after: release }
  }
)

// A service worker waiting for the debugger hasn't started, and answers `Runtime.enable` only once it has (recorded):
// the domains are enabled and the worker resumed in one go, in that order, before any reply. Strider resumes the start
// holds it places, and no others. Chromium keeps one start hold per worker, which any attached client's
// `Runtime.runIfWaitingForDebugger` releases, and it holds a service worker a page starts when the page's session
// auto-attaches waiting for the debugger, as each of Strider's does, though that session detaches it once the browser
// session's gate has the reply to its `Fetch.enable` (`attached`). On a connection the browser session's auto-attach
// doesn't wait, so that worker's attach reports it not waiting (recorded on Chromium 155). So a service worker that
// starts once Strider's pages could hold it is resumed whatever its attach says, which also releases another client's
// hold on it, as a launched browser's waiting browser session does. One whose attach was received before the reply to
// the browser session's auto-attach already existed then (`existing`): it, and a shared worker, which a page's session
// doesn't hold, are resumed only when their attach waits. A service worker started again on its session is re-armed and
// resumed by `Inspector.targetReloadedAfterCrash` (`register`), without this gate, whose other setup the session keeps.
// Connect-time service and shared workers run this gate inside `control.sync` so `connect` can wait on `settled`;
// dedicated workers and post-connect service/shared workers run it in `Synced.after` once the session is already
// unheld.
const workerGate = Effect.fnUntraced(function*(state: State, target: TargetEntry, waiting: boolean) {
  const on = Protocol.on(target.session)
  // A dedicated worker that gets init scripts pauses before its first script, where its global is whole: one
  // waiting for the debugger has no timers yet (QUIRKS.md, Q187). `attached` already allocated `target.scriptLoaded`
  // for paused dedicated workers; for scripted ones, `Debugger.paused` also releases it once the bundle runs.
  const scripted = target.kind === "worker" && target.page !== undefined && waiting &&
    Option.isSome(state.registry.workerBundle(placement(target.page)))
  if (scripted) {
    yield* Effect.all([
      Debugger.enable({}).pipe(on),
      Debugger.setInstrumentationBreakpoint({ instrumentation: "beforeScriptExecution" }).pipe(on)
    ], { discard: true }).pipe(Effect.ignore)
  }
  // A shared worker's main script is held until its `Fetch.enable` has its reply, and no longer: the worker's other
  // commands are answered only once it runs, which it can't before its script is fetched. A service worker's page
  // sessions detach it only then (`attached`). Each command's protocol error is ignored on its own, so one failing
  // doesn't interrupt the others: the interception write in particular, which `interceptsWritten` would then report
  // before Chromium had answered it. A defect still ends the gate, and with it the worker's session.
  const written = Effect.sync(() => interceptsWritten(target))
  const service = target.kind === "service_worker"
  // Before the worker can answer a request: its context's collecting pages keep its responses' bodies
  // (`writeBodyMirror` in `declare.ts`)
  if (service) yield* mirrorForServiceWorker(state, target)
  const commands: ReadonlyArray<Effect.Effect<unknown, unknown>> = [
    Runtime.enable().pipe(on),
    Log.enable().pipe(on),
    Network.enable({}).pipe(on),
    // A service worker reports its version turning redundant through a binding (`watchRedundant`). It pauses before
    // its script, where the watch is installed ahead of the script's own listeners. One held by a page's session
    // though attached without waiting pauses there too once resumed, and these setup commands answer without blocking
    // even on a busy worker (recorded on Chromium 155). One that existed before Strider connected and doesn't wait gets
    // only the binding (`armRedundancyWatch`).
    ...(service ? armRedundancyWatch(state, target, target.entryLoaded === undefined) : []),
    // Sent before the resume, so a worker this one starts at once is held for its own gate
    ...(target.kind === "worker" ? [autoAttach.pipe(on)] : []),
    ...(pageless(target)
      ? configureWorker(state, target, (command) => command.pipe(on, Effect.asVoid), written)
      : configureDedicatedWorker(state, target, (command) => command.pipe(on, Effect.asVoid))),
    resume(target.session, waiting || (service && target.existing !== true))
  ]
  yield* Effect.all(commands.map((command) => Effect.ignore(command)), {
    concurrency: "unbounded",
    discard: true
  }).pipe(Effect.ensuring(written))
  // A service worker attached without waiting may have run its script already: the watch goes in from `Synced.after`
  // (for a connect-time worker, once `control.sync` finishes and unholds the session so `FoldControl.settled` never
  // waits on an evaluation; for a post-connect worker, chained directly after this gate finishes on the already-unheld
  // session), avoiding deadlocks with held `Debugger.paused` on an idle worker and blocking on a busy one. The
  // evaluation's own script pauses at the armed breakpoint; the `Debugger.paused` handler resumes it with no watch of
  // its own, and the watch goes in as the evaluation then runs. One whose global has no version yet hasn't started
  // its script, and keeps the breakpoint until it does. A worker that existed before Strider connected has no
  // breakpoint and no `Debugger` (`armRedundancyWatch`), so the evaluation doesn't pause. Its first evaluation is
  // unconditional and may install the watch at any point in the script, even while another client has its top level
  // paused. One another client still holds answers `pending`, and the watch is evaluated again once Chromium reports
  // its script loaded (`Inspector.workerScriptLoaded`), which it does after the script's top level has run, so only
  // that evaluation comes after the script's own listeners. A `pending` answer there means the script left the global
  // with no version, and is logged as the worker having no watch.
  const entryLoaded = target.entryLoaded
  const untilLoaded = entryLoaded === undefined ? Effect.void : Effect.raceFirst(
    Deferred.await(entryLoaded),
    target.session.ended
  )
  return {
    through: 0,
    apply: Effect.void,
    after: !service || waiting
      ? undefined
      : entryLoaded !== undefined
      ? watch(state, target).pipe(
        Effect.flatMap((done) =>
          done || target.ended
            ? Effect.void
            : untilLoaded.pipe(
              Effect.andThen(watch(state, target)),
              Effect.flatMap((done) =>
                done || target.ended
                  ? Effect.void
                  : Effect.logWarning(
                    `The service worker ${target.targetId} has no redundancy watch: its global has no version after its script loaded`
                  )
              )
            )
        )
      )
      : Effect.suspend(() => target.watched === true ? Effect.succeed(true) : watch(state, target)).pipe(
        Effect.flatMap((done) => done ? Debugger.disable().pipe(on, Effect.ignore) : Effect.void)
      )
  } satisfies ProtocolClient.Synced
})

/**
 * Arms a service worker's redundancy binding and pre-script breakpoint before its script runs. Each command handles
 * its own failure—quiet when the session has ended, logged as a warning on a live session—so an arming failure never
 * interrupts sibling gate commands (`Runtime.enable`, `configureWorker`) or `resume` in `workerGate` or
 * `Inspector.targetReloadedAfterCrash`.
 *
 * A worker that existed before Strider connected and doesn't wait for the debugger may be held by another client,
 * which Strider leaves to resume it. It gets the binding alone (`paused` false): with `Debugger` enabled on Strider's
 * session, any script that pauses inside that hold, Strider's evaluation at its breakpoint or the other client's
 * `debugger;` statement, leaves the worker never starting once that client resumes it (recorded on Chromium 155).
 */
const armRedundancyWatch = (state: State, target: TargetEntry, paused: boolean) => {
  const on = Protocol.on(target.session)
  const arm = <M extends string, P, A>(command: Protocol.Command<M, P, A>): Effect.Effect<void> =>
    command.pipe(
      on,
      Effect.asVoid,
      Effect.catch((error) =>
        target.ended || error.reason._tag === "SessionEnded"
          ? Effect.void
          : Effect.logWarning(
            `The service worker ${target.targetId} failed to arm its redundancy watch (${command.method})`,
            error
          )
      )
    )
  return [
    arm(Runtime.addBinding({ name: state.redundantBinding })),
    ...(paused
      ? [
        arm(Debugger.enable({})),
        arm(Debugger.setInstrumentationBreakpoint({ instrumentation: "beforeScriptExecution" }))
      ]
      : [])
  ]
}

// Chromium doesn't end a service worker while a session is attached to it, even once its version is redundant and
// nothing can use it again, and it sends no protocol event when the version turns redundant (recorded on
// Chromium 155). The worker's own `statechange` says so: unregistered with no page left to control, or replaced by a
// newer version. A listener reports it through a per-connection random non-identifier binding (`state.redundantBinding`),
// which keeps no command pending, and Strider then lets go of the worker, which Chromium ends at once. Because `:` and
// `-` cannot appear in any JavaScript identifier, no top-level declaration (`function`, `var`, `let`, `const`, `class`)
// can collide with or overwrite the binding during `GlobalDeclarationInstantiation`, and the per-connection UUID keeps
// already-running scripts and sibling connections from predicting or colliding with it. The worker's realm ends when
// Chromium destroys its target, not when Strider detaches (`ended`). A worker that still controls a page isn't
// redundant, so it stays attached.
//
// Installed before the worker's script where it can be, so the script's own listeners, which may stop the event's
// propagation, come after it. The expression is a non-strict IIFE passed top-level `this` with zero free identifiers:
// V8's `beforeScriptExecution` pause runs after `GlobalDeclarationInstantiation`, when top-level `const`/`let`/`class`
// bindings already exist uninitialized in the global lexical environment and top-level hoisted `function` declarations
// have already overwritten configurable own properties on the global object. Capturing `Object` from `{}.__proto__`,
// the `ServiceWorker` and `EventTarget` methods from `g.serviceWorker`'s prototype chain, and a bound
// `Function.prototype.call` avoids unqualified global lookups and stays immune to both pre-pause shadowing and
// post-pause poisoning of `Function.prototype.{call,apply,bind}`, `Reflect.apply`, `ServiceWorker.prototype.state`,
// and `EventTarget.prototype.removeEventListener`. A classic top-level hoisted `function serviceWorker()` overwrites
// the own `serviceWorker` property during declaration instantiation before the pause; its install failure is logged
// by `watch` and the worker still resumes. The report comes before the listener's removal, so a removal that fails
// can't stop it. Reading `g.serviceWorker` and installing the listener run inside `try ... finally`, deleting the
// binding's global on normal install or if reading `g.serviceWorker` or installation throws, while keeping it intact
// when `g.serviceWorker` is `null` (`pending`, before the worker's global has a version yet, which it gets just before
// its script runs). It answers `absent` once the watch is in.
const watchRedundant = (binding: string) => {
  const key = JSON.stringify(binding)
  return `((g) => { const report = g[${key}]; if (typeof report !== 'function') return 'absent'; ` +
    "let keep = false; try { " +
    "const version = g.serviceWorker; if (version === null) { keep = true; return 'pending'; } " +
    "const Obj = ({}).__proto__.constructor; " +
    "const call = (() => {}).call.bind((() => {}).call); " +
    "const swProto = Obj.getPrototypeOf(version); " +
    "const state = Obj.getOwnPropertyDescriptor(swProto, 'state').get; " +
    "const etProto = Obj.getPrototypeOf(swProto); " +
    "const add = etProto.addEventListener; const remove = etProto.removeEventListener; " +
    "const check = () => { if (call(state, version) !== 'redundant') return; report(''); " +
    "try { call(remove, version, 'statechange', check); } catch {} }; " +
    "call(add, version, 'statechange', check); check(); return 'installed'; " +
    `} finally { if (!keep) delete g[${key}]; } })(this)`
}

// Installs a service worker's redundancy watch: false while the worker's global has no version yet. A watch that
// can't be installed is logged, since Strider won't then let go of the worker when it's unregistered.
const watch = (state: State, target: TargetEntry): Effect.Effect<boolean> =>
  Runtime.evaluate({ expression: watchRedundant(state.redundantBinding), returnByValue: true }).pipe(
    Protocol.on(target.session),
    Effect.flatMap((reply) => {
      const details = reply.exceptionDetails
      if (details !== undefined) {
        return Effect.logWarning(
          `The service worker ${target.targetId} has no redundancy watch: ${
            details.exception?.description ?? details.text
          }`
        ).pipe(Effect.as(true))
      }
      if (reply.result.value === "installed") target.watched = true
      else if (reply.result.value === "absent" && target.watched !== true) {
        return Effect.logWarning(`The service worker ${target.targetId} has no redundancy binding`).pipe(
          Effect.as(true)
        )
      }
      return Effect.succeed(reply.result.value !== "pending")
    }),
    Effect.catch((error) =>
      target.ended || error.reason._tag === "SessionEnded"
        ? Effect.succeed(true)
        : Effect.logWarning(`The service worker ${target.targetId} has no redundancy watch`, error).pipe(
          Effect.as(true)
        )
    )
  )

/** A service worker's version turned redundant: Strider detaches from it so Chromium can end it. */
const releaseRedundant = (state: State, target: TargetEntry) => {
  if (target.ended || target.released === true || target.session.key === undefined) return
  target.released = true
  state.buffer.later(
    Target.detachFromTarget({ sessionId: Target.SessionID.make(target.session.key) }).pipe(Protocol.on(state.root()))
  )
}

// Ordinary contexts share the original gates. Only an opted-in context gets own gate properties.
ContextEntry.prototype.gate = gate
ContextEntry.prototype.workerGate = workerGate

// A context with a script WebSocket route gates its pages as any other context does: the bridge's bindings and
// capture script are part of the staged setup, so a page that opens with no URL, such as a popup, gets them with its
// routes, headers and overrides before its one resume. Its first navigation is then intercepted like any other.
// Bridge calls that arrived before their realm was delivered reach the bridge once `state.buffer.flush` delivers it.
export const webSocketGate: ContextGate = Effect.fnUntraced(
  function*(state, target, page, waiting, adopted) {
    const synced = yield* gate(state, target, page, waiting, adopted)
    return {
      ...synced,
      apply: synced.apply.pipe(
        Effect.andThen(state.buffer.flush),
        Effect.andThen(Effect.sync(() => HostBridge.flush(state, target)))
      )
    }
  }
)

export const webSocketWorkerGate: WorkerGate = Effect.fnUntraced(
  function*(state, target, waiting) {
    const bindings = yield* HostBridge.prepare(state, target, undefined, false)
    const results = yield* Effect.all([
      Effect.forEach(bindings, (binding) => binding.pipe(Protocol.on(target.session)), { discard: true }),
      workerGate(state, target, waiting)
    ], { concurrency: "unbounded" })
    return results[1]
  }
)

let gateUsers: WeakMap<ContextEntry, { total: number; workers: number }> | undefined
export const installHostBridgeGates = Effect.fnUntraced(
  function*(context: ContextEntry, scope: Scope.Scope, workers: boolean) {
    gateUsers ??= new WeakMap()
    let users = gateUsers.get(context)
    if (users === undefined) {
      users = { total: 0, workers: 0 }
      gateUsers.set(context, users)
    }
    users.total++
    context.gate = webSocketGate
    if (workers) {
      users.workers++
      context.workerGate = webSocketWorkerGate
    }
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => {
        users.total--
        if (workers) users.workers--
        if (users.workers === 0 && Object.hasOwn(context, "workerGate")) {
          delete (context as Partial<ContextEntry>).workerGate
        }
        if (users.total === 0) {
          delete (context as Partial<ContextEntry>).gate
          gateUsers!.delete(context)
        }
      })
    )
  }
)

// ── Events ────────────────────────────────────────────────────────────────────────────────────────────────

/** Handles a service worker's redundancy binding call. */
export const bindingCalled = (params: Runtime.BindingCalledParams, { state, target }: Event) => {
  if (params.name === state.redundantBinding && target?.kind === "service_worker") releaseRedundant(state, target)
}

/**
 * The width and height a `window.open` call's features ask for, as `width` or `innerWidth` and `height` or
 * `innerHeight`, or undefined unless they give both as positive numbers: a window asked for one side only is
 * left at its default size.
 */
const askedSize = (features: ReadonlyArray<string>): WindowSize | undefined => {
  let width = 0
  let height = 0
  for (const feature of features) {
    const match = /^(?:inner)?(width|height)=(\d+)/i.exec(feature.trim())
    if (match === null) continue
    const value = Number(match[2])
    if (match[1]!.toLowerCase() === "width") width = value
    else height = value
  }
  return width > 0 && height > 0 ? { width, height } : undefined
}

export const register = (handlers: Kit.Handlers<Event>) =>
  handlers
    .on(Target.attachedToTarget, (params, { state, target, received }) => attached(state, target, params, received))
    // Arrives on the opener's page or out-of-process frame session before its popup attaches, and for a call the
    // browser blocks, which opens nothing
    .on(Page.windowOpen, (params, { state, target }) => {
      if (
        state.popupWindowFrame === undefined ||
        (target?.kind !== "page" && target?.kind !== "iframe") ||
        target.page === undefined ||
        target.page.ended
      ) return
      const size = askedSize(params.windowFeatures)
      if (size !== undefined) (target.page.windowOpens ??= []).push(size)
    })
    // The session's own end, delivered by `ended`, carries everything
    .on(Target.detachedFromTarget, () => {})
    // Discovery names what the browser already has before the reply to `Target.setDiscoverTargets`. A worker's
    // `parentFrameId` is the frame that started it, which may be no target, so its `parentId` comes first
    .on(Target.targetCreated, ({ targetInfo }, { state }) => {
      if (targetInfo.type !== "worker" && targetInfo.type !== "iframe") return
      state.discovered.set(targetInfo.targetId, {
        type: targetInfo.type,
        parent: targetInfo.parentId ?? targetInfo.parentFrameId,
        startedIn: targetInfo.type === "worker" ? startedIn(state, targetInfo) : undefined,
        attached: false,
        warned: false
      })
    })
    // Discovery also ends native targets whose sessions ended earlier.
    .on(Target.targetDestroyed, (params, { state }) => {
      PendingWorkers.ended(state, params.targetId)
      state.discovered.delete(params.targetId)
      state.workerOwners.delete(params.targetId)
      state.workerReports.delete(params.targetId)
      // A cached iframe evicted with no session of Strider's on it is told of here alone
      if (!state.targetsById.has(params.targetId)) state.keptFrames.delete(params.targetId)
      const released = state.releasedWorkers.get(params.targetId)
      if (released !== undefined) {
        workerDestroyed(state, released, state.browserEnd ?? new L1Target.RealmDestroyed({}))
        return
      }
      const target = state.targetsById.get(params.targetId)
      if (target?.released === true) target.released = false
    })
    // A dedicated worker paused before its first script by its gate's breakpoint: its init scripts run, and it
    // goes on. A service worker paused there gets its redundancy watch.
    .on(Debugger.paused, (params, { state, target }) => {
      if (target === undefined || params.reason !== "instrumentation") return
      const on = Protocol.on(target.session)
      // The worker always goes on, and the breakpoint stays only while its global has no version yet. When
      // finishing, `Debugger.disable` clears the breakpoint and resumes execution in one command, avoiding a
      // Chromium 155 SIGILL crash when `Debugger.resume` is followed by `Debugger.disable` on worker scripts with no
      // executable top-level statements.
      if (target.kind === "service_worker") {
        // An evaluation's own script, which has no URL, pauses there too while the breakpoint is armed, as the
        // fallback watch from `workerGate`'s `Synced.after` does on a running worker. It's resumed with no watch of
        // its own: one sent from its pause would pause in turn, and on a worker still held before its script that
        // never ends (recorded on Chromium 155). The watch goes in as that evaluation runs once resumed, or here at
        // the worker's own script.
        if (params.data?.url === "") {
          state.buffer.later(Debugger.resume({}).pipe(on))
          return
        }
        state.buffer.later(
          Effect.suspend(() => target.watched === true ? Effect.succeed(true) : watch(state, target)).pipe(
            Effect.flatMap((done) => done ? Debugger.disable().pipe(on) : Debugger.resume({}).pipe(on))
          )
        )
        return
      }
      if (target.kind !== "worker") {
        return
      }
      const bundle = target.page === undefined
        ? Option.none<string>()
        : state.registry.workerBundle(placement(target.page))
      state.buffer.later(
        Effect.all([
          Option.isNone(bundle) ? Effect.void : Runtime.evaluate({ expression: bundle.value }).pipe(on, Effect.ignore),
          // `Debugger.disable` clears the breakpoint and resumes execution in one command, avoiding a Chromium 155
          // SIGILL crash when `Debugger.resume` is followed by `Debugger.disable` on worker scripts with no
          // executable top-level statements.
          Debugger.disable().pipe(on)
        ], { discard: true }).pipe(Effect.ensuring(Effect.sync(() => release(target))))
      )
    })
    // A dedicated worker's script has loaded: evaluations held for it go out. A service worker that existed before
    // Strider connected ran its script's top level: a watch that found it not yet started goes in (`workerGate`).
    // Chromium sends this on a held worker only once it is resumed, after its top level, and at once on attaching to
    // a running one (recorded on Chromium 155).
    .on(Inspector.workerScriptLoaded, (_params, { target }) => {
      if (target === undefined) return
      release(target)
      if (target.entryLoaded !== undefined) Deferred.doneUnsafe(target.entryLoaded, Effect.void)
    })
    // Both crash events end a page's session and drop a frame's renderer state without ending its session: a service
    // worker that merely stops sends `Inspector.targetCrashed` too, and needs its session to start again
    .on(Target.targetCrashed, (params, { state, received }) => {
      const target = state.targetsById.get(params.targetId)
      if (target !== undefined) crashed(state, target, "cdp:Target.targetCrashed", received)
    })
    .on(Inspector.targetCrashed, (_params, { state, target, received }) => {
      if (target !== undefined) crashed(state, target, "cdp:Inspector.targetCrashed", received)
    })
    // A service worker that stopped, as `ServiceWorker.stopWorker` stops one, starts again on the session that
    // holds it, with no new attach: `Inspector.targetCrashed`, then this event, then its old realm cleared and a new
    // one created. It waits for the debugger as a new worker does, so the redundancy breakpoint is re-armed and the
    // worker resumed after the flush without holding the already-live session (the `Debugger` domain was disabled
    // after its first start). The rest of its gate's setup holds across the restart: the session's domains and
    // bindings stay enabled, its interception and overrides stay written (recorded on Chromium 155). A shared worker
    // that ends detaches, and one started again is a new target. A crashed out-of-process frame reloads on its
    // session too, rebuilding its model and reconciling its declarations.
    .on(Inspector.targetReloadedAfterCrash, (_params, { state, target }) => {
      if (target === undefined) return
      if (target.kind === "service_worker") {
        target.watched = undefined
        state.buffer.later(
          Effect.all([
            ...armRedundancyWatch(state, target, true),
            resume(target.session, true)
          ], { concurrency: "unbounded", discard: true })
        )
      } else if (target.kind === "iframe") {
        reloaded(state, target)
      }
    })
