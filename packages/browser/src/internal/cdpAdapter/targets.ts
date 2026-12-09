/**
 * Targets on CDP: what attaches and ends, and the gate each one runs while paused.
 *
 * - **Attaching.** The browser session auto-attaches pages, service workers and shared workers; each page's
 *   session auto-attaches its out-of-process frames and its workers. A launched browser pauses every new page
 *   before its scripts run; an attached one pauses only frames and workers of pages it attached to, so a user's
 *   tab is never paused (probe 22).
 * - **The gate** writes domain enablement, the frame tree snapshot, Runtime's replay, auto-attachment and the
 *   declarations before resuming a paused target, then collects their replies. Waiting for renderer replies
 *   before resume deadlocks a popup in a new browsing context group. Resume also runs on failure. The gate
 *   never waits on another target: a paused popup blocks its opener.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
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
import type * as ProtocolClient from "../protocolClient.ts"
import * as Urls from "../urls.ts"
import { configureTarget, configureWorker, type Setup, workerCache } from "./declare.ts"
import * as HostBridge from "./hostBridge.ts"
import * as Input from "./input.ts"
import { frameUrl, targetKind } from "./mapping.ts"
import {
  closingReason,
  ContextEntry,
  credentialsScope,
  dispatchContext,
  dropPending,
  type Event,
  type FrameEntry,
  type PageEntry,
  pageless,
  placement,
  type State,
  type TargetEntry
} from "./state.ts"
import { addFrame, commit, contextFor, endNavigation, endPage, newFrame, removeRealm } from "./tree.ts"

// ── Attaching and ending ──────────────────────────────────────────────────────────────────────────────────

// A new browsing context group's renderer may not exist until the first response is answered. These
// decisions and their network/navigation attribution are independent of the frame snapshot and must run
// even while its renderer replies are pending. Network history must retain the first request too.
const initialProgress = (method: string) =>
  method.startsWith("Network.") || method === Page.frameStartedNavigating.method ||
  method === Fetch.requestPaused.method || method === Fetch.authRequired.method

const newTarget = (
  state: State,
  kind: TargetEntry["kind"],
  info: Target.TargetInfo,
  session: ProtocolClient.Session,
  page: PageEntry | undefined,
  frame: FrameEntry | undefined
): TargetEntry => {
  const target: TargetEntry = {
    event: undefined as unknown as import("./state.ts").DispatchContext,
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

const attached = (state: State, parent: TargetEntry | undefined, params: Target.AttachedToTargetParams) => {
  const session = state.control.session(params.sessionId as string as Protocol.SessionKey)
  if (session === undefined) return
  const info = params.targetInfo
  const kind = targetKind(info.type)
  const parentPage = parent?.page
  switch (kind) {
    case "page": {
      const context = contextFor(state, info.browserContextId)
      const target = newTarget(state, kind, info, session, undefined, undefined)
      const reserved = state.reservedIds.get(info.targetId)
      state.reservedIds.delete(info.targetId)
      const id = reserved?.id ?? state.ids.navigable()
      const openerId = info.openerId === undefined
        ? Option.none<L1Target.NavigableId>()
        : Option.some(state.targetsById.get(info.openerId)?.page?.id ?? reserveId(state, info.openerId, id))
      const page: PageEntry = {
        id,
        targetId: info.targetId,
        context,
        target,
        openerId: info.openerId,
        ready: Deferred.makeUnsafe(),
        treeRead: Deferred.makeUnsafe(),
        closing: undefined,
        closeRequested: undefined,
        ended: false
      }
      const entry = { ...target, page }
      entry.event.target = entry
      state.targets.set(session, entry)
      state.targetsById.set(info.targetId, entry)
      state.pages.set(page.id, page)
      // The main frame's id is the target's
      const main = newFrame({ frameId: info.targetId, id: page.id, page, parent: undefined, owner: entry })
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
        url: Urls.reported(info.url)
      })
      state.control.sync(
        session,
        context.gate(state, entry, page, params.waitingForDebugger, state.attachedAtConnect),
        params.waitingForDebugger ? initialProgress : undefined
      )
      return
    }
    case "iframe": {
      const frame = state.frames.get(info.targetId)
      const target = newTarget(state, kind, info, session, frame?.page ?? parentPage, frame)
      state.targets.set(session, target)
      state.targetsById.set(info.targetId, target)
      if (frame !== undefined) frame.owner = target
      state.control.sync(session, gate(state, target, target.page, params.waitingForDebugger, false))
      return
    }
    case "worker":
    case "service_worker":
    case "shared_worker": {
      const target: TargetEntry = {
        ...newTarget(state, kind, info, session, kind === "worker" ? parentPage : undefined, undefined),
        ownerFrameId: kind === "worker" ? info.parentFrameId : undefined,
        attachedBy: kind === "worker" ? parent : undefined
      }
      target.event.target = target
      // Made before the worker's main script can pause, which Chromium reports after the attach
      if (kind === "shared_worker") target.interceptsWritten = Deferred.makeUnsafe<void>()
      state.targets.set(session, target)
      state.targetsById.set(info.targetId, target)
      const context = target.page?.context ?? (info.browserContextId === undefined
        ? undefined
        : state.contextsByCdp.get(info.browserContextId))
      if (context !== undefined) {
        state.workerContexts.set(target, context)
        state.control.sync(session, context.workerGate(state, target, params.waitingForDebugger))
      } else state.control.sync(session, workerGate(state, target, params.waitingForDebugger))
      return
    }
    case "other": {
      state.targets.set(session, newTarget(state, kind, info, session, undefined, undefined))
      state.control.sync(
        session,
        resume(session, params.waitingForDebugger).pipe(
          Effect.as({ through: 0, apply: Effect.void } satisfies ProtocolClient.Synced)
        )
      )
      return
    }
  }
}

/** Ends a dedicated worker's hold on evaluations in its realm (`workerGate`). */
const release = (target: TargetEntry): void => {
  if (target.scriptLoaded === undefined) return
  Deferred.doneUnsafe(target.scriptLoaded, Effect.void)
  target.scriptLoaded = undefined
}

/** Ends a shared worker's hold on its main script (`workerGate`). */
const interceptsWritten = (target: TargetEntry): void => {
  if (target.interceptsWritten !== undefined) Deferred.doneUnsafe(target.interceptsWritten, Effect.void)
}

/** A session ended: its target's realms end, and a page's session takes the page with it. */
export const ended = (state: State, session: ProtocolClient.Session, reason: Protocol.SessionEnded) => {
  const target = state.targets.get(session)
  if (target === undefined) {
    // The browser's session ended: so did every service worker Strider let go of
    if (session.key === undefined) {
      for (const worker of Array.from(state.releasedWorkers.values())) workerDestroyed(state, worker, Kit.closed(state))
    }
    return
  }
  if (target.ended) return
  target.ended = true
  release(target)
  interceptsWritten(target)
  target.proxyAuth?.clear()
  for (const [key, pending] of state.pendingAttribution) {
    if (pending.target === target) dropPending(state, key, true)
  }
  if (target.page === undefined) state.credentialsAttempted.delete(credentialsScope(target))
  else {
    // A worker or frame target ending inside a live page can no longer finish its requests, so their chains'
    // attempts go with it; the page's other chains keep theirs
    const attempted = state.credentialsAttempted.get(credentialsScope(target))
    for (const request of state.requests.values()) {
      if (request.target === target) attempted?.delete(request.requestId)
    }
  }
  state.targets.delete(session)
  if (state.targetsById.get(target.targetId) === target) state.targetsById.delete(target.targetId)
  // A service worker Strider let go of runs until Chromium ends it, which `Target.targetDestroyed` reports
  if (target.released === true && reason.why === "detached") {
    state.releasedWorkers.set(target.targetId, target)
    return
  }
  state.workerContexts.delete(target)
  const page = target.kind === "page" ? target.page : undefined
  const why: L1Target.CloseReason | undefined = page === undefined
    ? undefined
    : reason.why === "connectionLost"
    ? Kit.closed(state)
    : reason.why === "modelUnavailable"
    ? new L1Target.ModelUnavailable({})
    : closingReason(state, page) ?? new L1Target.PageClosed({ by: "script" })
  // A page's realms end with it, for its reason; a worker's or a frame's are destroyed
  for (const realm of Array.from(state.realms.values())) {
    if (realm.target === target) {
      removeRealm(
        state,
        realm,
        why ??
          (reason.why === "connectionLost" ? Kit.closed(state) : state.browserEnd ?? new L1Target.RealmDestroyed({}))
      )
    }
  }
  switch (target.kind) {
    case "page": {
      if (page !== undefined && why !== undefined) {
        endPage(state, page, why, `cdp: the page's session ended (${reason.why})`)
      }
      return
    }
    case "iframe": {
      // The frame moved back into its parent's process, which now owns it
      const frame = target.frame
      if (frame !== undefined && !frame.removed && frame.parent !== undefined) frame.owner = frame.parent.owner
      return
    }
    default:
      return
  }
}

/** A service worker Strider let go of has ended: its realm ends with it. */
const workerDestroyed = (state: State, target: TargetEntry, why: L1Target.CloseReason) => {
  state.releasedWorkers.delete(target.targetId)
  state.workerContexts.delete(target)
  for (const realm of Array.from(state.realms.values())) {
    if (realm.target === target) removeRealm(state, realm, why)
  }
}

/** The session's model can't be trusted: a page's is rebuilt from a fresh frame tree, as at initialization. */
export const lost = (state: State, session: ProtocolClient.Session) => {
  // A resync cannot recover discarded chunks. Keep independent native totals, but never publish an undercount.
  for (const request of state.requests.values()) {
    if (request.target.session !== session) continue
    const sizes = request.frame?.page.context.requestSizes?.get(request.hop)
    if (sizes !== undefined) sizes.decoded = undefined
  }
  const target = state.targets.get(session)
  if (target?.kind === "page" && target.page !== undefined) {
    state.control.sync(session, snapshot(state, target, target.page, false, false).pipe(Effect.scoped))
  } else {
    state.control.sync(session, Effect.succeed({ through: 0, apply: Effect.void }))
  }
}

// ── The gate ──────────────────────────────────────────────────────────────────────────────────────────────

const resume = (session: ProtocolClient.Session, waiting: boolean) =>
  waiting ? Runtime.runIfWaitingForDebugger().pipe(Protocol.on(session), Effect.ignore) : Effect.void

/** Installs a frame tree snapshot: the documents it shows, which the events after it build on. */
const installTree = (state: State, target: TargetEntry, tree: Page.FrameTree, adopted: boolean): void => {
  const visit = (node: Page.FrameTree, parent: FrameEntry | undefined) => {
    let frame = state.frames.get(node.frame.id)
    if (frame === undefined) {
      if (parent === undefined) return
      frame = addFrame(state, node.frame.id, parent, target)
    }
    frame.owner = target
    if (frame.document?.loaderId !== node.frame.loaderId) {
      const navigation = state.navigations.get(node.frame.loaderId)
      const document = commit(
        state,
        frame,
        { loaderId: node.frame.loaderId, url: frameUrl(node.frame), origin: node.frame.securityOrigin },
        (navigation) =>
          navigation !== undefined
            ? { _tag: "Navigation", navigation: navigation.id }
            : adopted || node.frame.url !== "about:blank"
            ? { _tag: "Adopted" }
            : { _tag: "InitialBlank" },
        navigation,
        "cdp:Page.getFrameTree"
      )
      if (navigation !== undefined) {
        endNavigation(
          state,
          navigation,
          { _tag: "Committed", document: document.id, response: Option.fromUndefinedOr(navigation.documentHop) },
          "cdp:Page.getFrameTree"
        )
      }
    }
    for (const child of node.childFrames ?? []) visit(child, frame)
  }
  visit(tree, target.frame?.parent)
}

interface InitialSnapshot {
  readonly result: Page.GetFrameTreeResult
  readonly received: number
  readonly failure: Option.Option<Protocol.ProtocolError>
}

const snapshot = Effect.fnUntraced(function*(
  state: State,
  target: TargetEntry,
  page: PageEntry | undefined,
  adopted: boolean,
  configure: boolean,
  waiting = false,
  release = Effect.void,
  paused = waiting
): Effect.fn.Return<ProtocolClient.Synced, Protocol.ProtocolError, Scope.Scope> {
  const on = Protocol.on(target.session)
  // The folder watch goes in every document a page or frame target creates, before the page's scripts, and in the
  // ones a running target already has (`folderWatchScript` in input.ts). A target paused before its first document
  // has none, and a frame target paused there would answer an evaluation only once it resumes. A target that
  // refuses the script still sets folders: the wait installs the watch as it's armed, behind the page's listeners.
  const watch = configure && page !== undefined && (target.kind === "page" || target.kind === "iframe")
    ? Option.some(Page.addScriptToEvaluateOnNewDocument({
      source: Input.folderWatchScript,
      worldName: Input.utilityWorld.name,
      ...(paused ? {} : { runImmediately: true })
    }))
    : Option.none()
  const read = Effect.sync(() => {
    if (page !== undefined && target.kind === "page") Deferred.doneUnsafe(page.treeRead, Effect.void)
  })
  const autoAttach = Target.setAutoAttach({
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
    filter: [{ type: "service_worker", exclude: true }, { type: "shared_worker", exclude: true }, {}]
  })
  const initialized = waiting
    ? Effect.gen(function*(): Effect.fn.Return<InitialSnapshot, Protocol.ProtocolError, Scope.Scope> {
      const scope = yield* Effect.scope
      const replies: Array<Effect.Effect<void, Protocol.ProtocolError>> = []
      const declarations: Array<Effect.Effect<void, Protocol.ProtocolError>> = []
      const setup: Setup = {
        send: Effect.fnUntraced(function*(command, receive) {
          const reply = yield* target.session.start(command, scope)
          declarations.push(reply.pipe(Effect.tap(({ result }) => Effect.sync(() => receive?.(result))), Effect.asVoid))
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
      yield* enable(Page.setLifecycleEventsEnabled({ enabled: true }))
      yield* enable(Network.enable({}))
      if (page?.context.ignoreCertificateErrors) yield* enable(Security.setIgnoreCertificateErrors({ ignore: true }))
      const tree = yield* target.session.start(Page.getFrameTree(), scope)
      // Runtime's replay follows the tree on the wire, so its contexts survive the snapshot's boundary.
      replies.push((yield* target.session.start(Runtime.enable(), scope)).pipe(Effect.asVoid))
      // What the browser writes to the console itself comes only through the Log domain
      yield* enable(Log.enable())
      if (Option.isSome(watch)) replies.push((yield* target.session.start(watch.value, scope)).pipe(Effect.ignore))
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
      return { ...snapshot, failure: Option.orElse(writeFailure, () => declarationFailure) }
    })
    : Effect.gen(function*(): Effect.fn.Return<InitialSnapshot, Protocol.ProtocolError, Scope.Scope> {
      yield* Effect.all([
        Page.enable().pipe(on),
        Page.setLifecycleEventsEnabled({ enabled: true }).pipe(on),
        Network.enable({}).pipe(on),
        page?.context.ignoreCertificateErrors
          ? Security.setIgnoreCertificateErrors({ ignore: true }).pipe(on)
          : Effect.void,
        Option.isSome(watch) ? watch.value.pipe(on, Effect.ignore) : Effect.void
      ], { concurrency: "unbounded", discard: true })
      const tree = yield* target.session.sendSequenced(Page.getFrameTree())
      yield* read
      yield* Effect.all([Runtime.enable().pipe(on), Log.enable().pipe(on)], { concurrency: "unbounded", discard: true })
      yield* autoAttach.pipe(on)
      const failure = yield* (configure && page !== undefined ? configureTarget(state, target, page) : Effect.void)
        .pipe(Effect.flip, Effect.option)
      return { ...tree, failure }
    })
  const { result, received, failure } = yield* initialized
  return {
    through: received,
    apply: Effect.suspend(() => {
      installTree(state, target, result.frameTree, adopted)
      if (page !== undefined && target.kind === "page") {
        if (failure._tag === "Some") {
          state.buffer.emit({ _tag: "PageInitializationFailed", page: page.id, description: failure.value.message })
          Deferred.doneUnsafe(
            page.ready,
            Effect.fail(Kit.protocolError(failure.value))
          )
        } else {
          state.buffer.emit({ _tag: "PageReady", page: page.id })
          Deferred.doneUnsafe(page.ready, Effect.void)
        }
      }
      return state.buffer.flush
    })
  } satisfies ProtocolClient.Synced
})

const gate = Effect.fnUntraced(
  function*(state: State, target: TargetEntry, page: PageEntry | undefined, waiting: boolean, adopted: boolean) {
    let resumed = false
    const release = resume(target.session, waiting).pipe(Effect.tap(() =>
      Effect.sync(() => {
        resumed = true
      })
    ))
    // Only a page's setup is staged: queued and sent together with the resume. An iframe that is waiting for the
    // debugger resumes only after its setup ends, so that setup must not await a reply from its renderer, which
    // stays paused until then (a `Page.createIsolatedWorld` there hangs the page's load).
    const staged = waiting && target.kind === "page"
    return yield* snapshot(
      state,
      target,
      page,
      adopted,
      true,
      staged,
      release,
      waiting
    ).pipe(
      staged ? Effect.onError(() => resumed ? Effect.void : release) : Effect.ensuring(release),
      Effect.scoped
    )
  }
)

// A service worker waiting for the debugger hasn't started, and answers `Runtime.enable` only once it has
// (recorded): the domains are enabled and the worker resumed in one go, in that order, before any reply.
const workerGate = Effect.fnUntraced(function*(state: State, target: TargetEntry, waiting: boolean) {
  const on = Protocol.on(target.session)
  // A dedicated worker that gets init scripts pauses before its first script, where its global is whole: one
  // waiting for the debugger has no timers yet (QUIRKS.md, Q187)
  const scripted = target.kind === "worker" && target.page !== undefined && waiting &&
    Option.isSome(state.registry.workerBundle(placement(target.page)))
  // Chromium reports a dedicated worker's context as soon as its script's headers arrive, before the script has
  // loaded. An evaluation sent in between can fail a check on the worker's thread and crash the renderer, or go
  // unanswered, so evaluations in the worker wait until `Inspector.workerScriptLoaded` (recorded on
  // Chromium 155). For a worker that gets init scripts, that event can't be relied on: it may come only after the
  // resume, or not at all. Such a worker pauses at the breakpoint below once its script is fetched and parsed, so
  // the hold also ends when the init scripts have run and the worker resumed, whichever comes first. The
  // worker's end ends the hold too, and the evaluation then fails with the realm's end. There is no version check:
  // Strider is tested on one Chromium, which sends the event, and a version that doesn't would hold evaluations
  // until their deadline rather than crash. A worker attached already running has loaded its script and gets none.
  if (target.kind === "worker" && waiting) target.scriptLoaded = Deferred.makeUnsafe<void>()
  if (scripted) {
    yield* Effect.all([
      Debugger.enable({}).pipe(on),
      Debugger.setInstrumentationBreakpoint({ instrumentation: "beforeScriptExecution" }).pipe(on)
    ], { discard: true }).pipe(Effect.ignore)
  }
  // A shared worker's main script is held until its `Fetch.enable` has its reply, and no longer: the worker's other
  // commands are answered only once it runs, which it can't before its script is fetched
  const written = Effect.sync(() => interceptsWritten(target))
  const service = target.kind === "service_worker"
  yield* Effect.all([
    Runtime.enable().pipe(on),
    Log.enable().pipe(on),
    Network.enable({}).pipe(on),
    // A service worker reports its version turning redundant through a binding (`watchRedundant`). It pauses before
    // its script, where the watch is installed ahead of the script's own listeners. One attached without waiting for
    // the debugger pauses there too when its script hasn't run yet (recorded on Chromium 155).
    ...(service
      ? [
        Runtime.addBinding({ name: redundantBinding }).pipe(on),
        Debugger.enable({}).pipe(on),
        Debugger.setInstrumentationBreakpoint({ instrumentation: "beforeScriptExecution" }).pipe(on)
      ]
      : []),
    ...(pageless(target)
      ? configureWorker(state, target, (command) => command.pipe(on, Effect.asVoid), written)
      : [workerCache(state, target, (command) => command.pipe(on, Effect.asVoid))]),
    resume(target.session, waiting)
  ], {
    concurrency: "unbounded",
    discard: true
  }).pipe(Effect.ensuring(written), Effect.ignore)
  // A worker already running when attached has run its script: the watch goes in after the script's listeners. The
  // evaluation itself pauses at the breakpoint, where the watch goes in, unless the worker's script paused first. One
  // whose global has no version yet hasn't started its script, and keeps the breakpoint until it does.
  if (service && !waiting && (yield* watch(target))) {
    yield* Debugger.disable().pipe(on, Effect.ignore)
  }
  return { through: 0, apply: Effect.void } satisfies ProtocolClient.Synced
})

// Chromium doesn't end a service worker while a session is attached to it, even once its version is redundant and
// nothing can use it again, and it sends no protocol event when the version turns redundant (recorded on
// Chromium 155). The worker's own `statechange` says so: unregistered with no page left to control, or replaced by a
// newer version. A listener reports it through a binding, which keeps no command pending, and Strider then lets go
// of the worker, which Chromium ends at once. The worker's realm ends when Chromium destroys its target, not when
// Strider detaches (`ended`). A worker that still controls a page isn't redundant, so it stays attached.
const redundantBinding = "__striderServiceWorkerRedundant"

// Installed before the worker's script where it can be, so the script's own listeners, which may stop the event's
// propagation, come after it. Everything it calls once installed is taken then, before the script can replace it,
// and the report comes before the listener's removal, so a removal that fails can't stop it. The binding's global is
// removed once the listener holds it. It answers `pending` while the worker's global has no version yet, which it
// gets just before its script runs, and `absent` once the watch is in.
const watchRedundant = `(() => { const report = self.${redundantBinding}; if (typeof report !== 'function') ` +
  "return 'absent'; const version = self.serviceWorker; if (version === null) return 'pending'; " +
  "const apply = Reflect.apply; " +
  "const state = Object.getOwnPropertyDescriptor(ServiceWorker.prototype, 'state').get; " +
  "const add = EventTarget.prototype.addEventListener; const remove = EventTarget.prototype.removeEventListener; " +
  "const check = () => { if (apply(state, version, []) !== 'redundant') return; report(''); " +
  "try { apply(remove, version, ['statechange', check]); } catch {} }; " +
  `apply(add, version, ['statechange', check]); delete self.${redundantBinding}; check(); return 'installed'; })()`

// Installs a service worker's redundancy watch: false while the worker's global has no version yet. A watch that
// can't be installed is logged, since Strider won't then let go of the worker when it's unregistered.
const watch = (target: TargetEntry): Effect.Effect<boolean> =>
  Runtime.evaluate({ expression: watchRedundant, returnByValue: true }).pipe(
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
      target.ended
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
// Bridge calls that arrived before their realm was known are delivered once the snapshot is installed.
export const webSocketGate: import("./state.ts").ContextGate = Effect.fnUntraced(
  function*(state, target, page, waiting, adopted) {
    const synced = yield* gate(state, target, page, waiting, adopted)
    return {
      through: synced.through,
      apply: synced.apply.pipe(Effect.andThen(Effect.suspend(() => {
        HostBridge.flush(state, target)
        return state.buffer.flush
      })))
    }
  }
)

export const webSocketWorkerGate: import("./state.ts").WorkerGate = Effect.fnUntraced(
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

export const register = (handlers: Kit.Handlers<Event>) =>
  handlers
    .on(Target.attachedToTarget, (params, { state, target }) => attached(state, target, params))
    // The session's own end, delivered by `ended`, carries everything
    .on(Target.detachedFromTarget, () => {})
    // Discovery reports only service workers: one Strider let go of has ended. One destroyed before its detach
    // reached Strider ends with its session.
    .on(Target.targetDestroyed, (params, { state }) => {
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
      // The worker always goes on, and the breakpoint stays only while its global has no version yet
      if (target.kind === "service_worker") {
        state.buffer.later(
          watch(target).pipe(Effect.flatMap((done) =>
            Debugger.resume({}).pipe(
              on,
              Effect.ignore,
              Effect.andThen(done ? Debugger.disable().pipe(on) : Effect.void)
            )
          ))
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
          Option.isNone(bundle) ? Effect.void : Runtime.evaluate({ expression: bundle.value }).pipe(on),
          // Disabling the debugger clears its breakpoint
          Debugger.resume({}).pipe(on),
          Debugger.disable().pipe(on)
        ], { discard: true }).pipe(Effect.ensuring(Effect.sync(() => release(target))))
      )
    })
    .on(Runtime.bindingCalled, (params, { state, target }) => {
      if (params.name === redundantBinding && target?.kind === "service_worker") releaseRedundant(state, target)
    })
    // A dedicated worker's script has loaded: evaluations held for it go out
    .on(Inspector.workerScriptLoaded, (_params, { target }) => {
      if (target !== undefined) release(target)
    })
    .on(Target.targetCrashed, (params, { state }) => {
      const page = state.targetsById.get(params.targetId)?.page
      if (page !== undefined) endPage(state, page, new L1Target.PageCrashed({}), "cdp:Target.targetCrashed")
    })
    .on(Inspector.targetCrashed, (_params, { state, target }) => {
      if (target?.kind === "page" && target.page !== undefined) {
        endPage(state, target.page, new L1Target.PageCrashed({}), "cdp:Inspector.targetCrashed")
      }
    })
