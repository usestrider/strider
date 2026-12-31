/**
 * Pages, targets and workers on stock WebKit: what arrives and ends, and the gate each runs while paused.
 *
 * - **Pages are page proxies.** The transport presents each page as one, in our envelope (`webkitEnvelope.ts`):
 *   it outlives navigations. Its inspector target is the page in a web process, which a cross-site or response-time
 *   process swap (such as a `Cross-Origin-Opener-Policy` change) replaces: the new target is provisional until
 *   `Target.didCommitProvisionalTarget`, and its main frame has a new frame id, which this maps onto the same
 *   navigable.
 * - **The gate.** Targets can start paused once their page asks (`Target.setPauseOnStart`). The adapter stages the
 *   resource tree and target declarations ahead of runtime and console events, then resumes paused targets in a
 *   finalizer. Staging also lets declarations reach unpaused popups before their first navigation where the browser
 *   allows it. On a launched browser, a page's first target also keeps its document's constructors for the engine
 *   (`keepConstructors`), since the bootstrap script doesn't run there. A worker waits the same way until
 *   `Worker.initialized`.
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Protocol from "../../protocol/Protocol.ts"
import * as L1Target from "../../Target.ts"
import * as Console from "../../webkit-stock-protocol/Console.ts"
import * as Network from "../../webkit-stock-protocol/Network.ts"
import * as Page from "../../webkit-stock-protocol/Page.ts"
import * as Runtime from "../../webkit-stock-protocol/Runtime.ts"
import * as Target from "../../webkit-stock-protocol/Target.ts"
import * as Worker from "../../webkit-stock-protocol/Worker.ts"
import * as Kit from "../adapterKit.ts"
import * as Engine from "../engine.ts"
import type * as ProtocolClient from "../protocolClient.ts"
import * as SetupWait from "../setupWait.ts"
import * as Urls from "../urls.ts"
import * as Envelope from "../webkitEnvelope.ts"
import * as WebKitWire from "../webkitWire.ts"
import { focusEmulated, pageHandleOf, startSetup, viewportEmulated } from "./automation.ts"
import { mainRealmOf } from "./console.ts"
import { configureTarget, type Stage } from "./declare.ts"
import { cancelFrameDiscovery, flushFrameDiscovery } from "./frameDiscovery.ts"
import { failProvisionalRequest, settleTransferred } from "./network.ts"
import {
  closingReason,
  type Event,
  eventContext,
  eventOf,
  type FrameEntry,
  frameKey,
  loaderKey,
  pageEndReason,
  type PageEntry,
  placement,
  type RealmEntry,
  settleInitialization,
  type State,
  type TargetEntry,
  type WorkerEntry
} from "./state.ts"
import {
  addFrame,
  commit,
  contextFor,
  endConnections,
  endNavigation,
  endPage,
  failLoad,
  originOf,
  releaseContextRequests,
  removeRealm
} from "./tree.ts"

// ── Arriving and ending ───────────────────────────────────────────────────────────────────────────────────

const pageProxyCreated = (state: State, params: Envelope.PageProxyCreatedParams) => {
  const session = state.control.session(WebKitWire.pageProxyKey(params.pageProxyId))
  if (session === undefined) return
  const context = contextFor(state, params.browserContextId)
  const id = state.ids.navigable()
  // Launched stock WebKit: a page the connection is making in this context, or one a page opened
  const pending = state.automation === undefined ? 0 : state.creating.get(params.browserContextId) ?? 0
  const launchedCreated = state.automation !== undefined && !state.attachedAtConnect && pending > 0
  const launchedPopup = state.automation !== undefined && !state.attachedAtConnect && pending === 0
  if (launchedCreated) state.creating.set(params.browserContextId, pending - 1)
  // The counts above don't say which page is which, so any page announced during a `newPage` may be the one it asked for
  // An attached browser makes no page for Strider, so each one it announces is already running
  const running = state.automation === undefined || state.attachedAtConnect
  const setupUntil = running ? state.setupWait.running() : state.setupWait.asked(context.id)
  const page: PageEntry = {
    event: undefined as unknown as Event,
    setupUntil,
    id,
    pageProxyId: params.pageProxyId,
    session,
    context,
    popup: launchedPopup,
    ready: Deferred.makeUnsafe(),
    retaining: new Set(),
    target: undefined,
    provisional: undefined,
    main: undefined as unknown as FrameEntry,
    dialog: undefined,
    closing: undefined,
    ended: false
  }
  page.event = eventContext(state, session, page, undefined, undefined)
  const main: FrameEntry = {
    frameId: "",
    id,
    page,
    parent: undefined,
    children: new Set(),
    document: undefined,
    expected: Kit.makeExpectations(),
    navigations: new Map(),
    removed: false
  }
  ;(page as { main: FrameEntry }).main = main
  state.pages.set(id, page)
  state.pagesByProxy.set(params.pageProxyId, page)
  state.navigables.set(id, main)
  state.buffer.emit({
    _tag: "PageAdded",
    page: id,
    context: context.id,
    kind: launchedPopup ? "popup" : "tab",
    // Stock WebKit's pages are the browser's own when attached; launched, one the connection asked for is made
    // here, and any other was opened by a page, which stock WebKit doesn't name (QUIRKS.md, Q212)
    origin: state.attachedAtConnect || state.automation === undefined
      ? { _tag: "Adopted", opener: Option.none() }
      : launchedCreated
      ? { _tag: "Created" }
      : { _tag: "Opened", opener: Option.none() },
    url: Urls.reported("about:blank"),
    ...(running ? { running } : {})
  })
  // The proxy has no snapshot. Fold its events in order as they arrive so initial target setup can start
  // while the pause request for future targets is still pending.
  state.control.sync(session, SetupWait.syncUntil(setupUntil)(pageProxyGate(page)), () => true)
}

const targetCreated = (state: State, page: PageEntry, params: Target.TargetCreatedParams) => {
  const info = params.targetInfo
  const session = state.control.session(WebKitWire.targetKey(page.pageProxyId, info.targetId))
  if (session === undefined || info.type !== "page") {
    if (session !== undefined) {
      state.control.sync(session, Effect.succeed({ through: 0, apply: Effect.void }))
    }
    return
  }
  const first = page.target === undefined && page.provisional === undefined
  const target: TargetEntry = {
    event: undefined as unknown as Event,
    targetId: info.targetId,
    session,
    page,
    provisional: info.isProvisional === true,
    first,
    mainFrameId: undefined,
    intercepts: new Map(),
    interceptionEnabled: false,
    lastConsole: undefined,
    ended: false,
    discoveryGeneration: 0
  }
  target.event = eventContext(state, session, page, target, undefined)
  state.targets.set(session, target)
  if (target.provisional) page.provisional = target
  else page.target = target
  // A target that arrives once the page is ready is a later navigation's, which no `newPage` or launch waits for
  const setupUntil = Deferred.isDoneUnsafe(page.ready) ? Option.none() : page.setupUntil ?? Option.none()
  state.control.sync(session, SetupWait.syncUntil(setupUntil)(gate(state, target, first, info.isPaused === true)))
}

/**
 * A session's end: a worker's, a target's, or a page proxy's, which ends its page. `received` is the receive
 * sequence of the message that ended it; without one, the end counts as received now.
 */
export const ended = (
  state: State,
  session: ProtocolClient.Session,
  reason: Protocol.SessionEnded,
  received?: number
) => endedEvent(eventOf(state, session), reason, received)

export const endedEvent = (
  { state, session, worker, target, page: proxyPage }: Event,
  reason: Protocol.SessionEnded,
  received: number = Number.POSITIVE_INFINITY
) => {
  // Its sockets' handshakes can no longer be sent
  const keys = `${session.key ?? ""}|`
  for (const key of state.webSocketUrls.keys()) if (key.startsWith(keys)) state.webSocketUrls.delete(key)
  // A worker's realm ends with its page's reason while the page closes, or once its page proxy has left the list,
  // whose session ends after the worker's; otherwise it is destroyed
  if (worker !== undefined) {
    state.workers.delete(session)
    if (worker.realm !== undefined) {
      removeRealm(state, worker.realm, realmEndReason(state, worker.target.page, reason, received))
    }
    return
  }
  if (target !== undefined) {
    flushFrameDiscovery(state, target)
    target.ended = true
    const page = target.page
    const evidence = `webkit: the target's session ended (${reason.why})`
    // A sync that failed, or fell behind, leaves no snapshot to settle the page with
    if (reason.why === "modelUnavailable" && !page.ended && ownsPage(page, target)) {
      settleReady(state, page, Option.some(new Protocol.ProtocolError({ reason })))
    }
    if (target.transferred !== undefined) settleTransferred(state, target, evidence)
    // A target its page has moved on from takes its sockets with it, as one that lost the model does, which may end
    // while the page goes on. Another the page still has is left to the commit that replaces its document, or to the
    // page's end
    if (page.target !== target || reason.why === "modelUnavailable") {
      endConnections(state, (connection) => connection.session === session, { withPage: true, ended: reason.why })
    }
    for (const [key, request] of Array.from(state.requests)) {
      if (request.session !== session) continue
      if (
        target.provisional && !page.ended && request.frame !== undefined && !Deferred.isDoneUnsafe(request.finished)
      ) {
        failProvisionalRequest(state, key, request)
      } else if (!Deferred.isDoneUnsafe(request.finished)) {
        Deferred.doneUnsafe(request.finished, Effect.fail("Target ended"))
        state.retire(key)
      }
    }
    if (target.provisional && !page.ended) {
      for (const navigation of Array.from(page.main.navigations.values())) {
        if (navigation.ended || !navigation.loaderId.startsWith(keys)) continue
        const replacement = Kit.replacement(
          navigation.frame.expected.list.map((expected) => expected.id),
          navigation.id
        )
        if (replacement !== undefined) {
          endNavigation(state, navigation, { _tag: "Superseded", by: replacement }, evidence)
        } else {
          failLoad(state, navigation, "Target ended", evidence)
        }
      }
    }
    releaseContextRequests(state, (request) => request.session === session)
    state.targets.delete(session)
    state.pausedRequests.delete(target)
    if (!page.ended && state.obligations !== undefined) {
      for (const [id, obligation] of Array.from(state.obligations)) {
        if (obligation._tag === "PausedRequest" && obligation.target === target) {
          state.obligations.delete(id)
          state.buffer.emit({ _tag: "ObligationEnded", obligation: id, reason: "targetGone", evidence })
        }
      }
    }
    // A closing page's target, or one whose page proxy has left the list, takes its realms with the page, for the
    // page's reason; one that ends as the page swaps processes destroys them
    const why = realmEndReason(state, page, reason, received)
    for (const realm of Array.from(state.realms.values())) {
      if (realm.target === target) removeRealm(state, realm, why)
    }
    if (page.provisional === target) page.provisional = undefined
    if (
      target.provisional &&
      target.mainFrameId !== undefined &&
      target.mainFrameId !== page.main.frameId &&
      state.frames.get(target.mainFrameId) === page.main
    ) {
      state.frames.delete(target.mainFrameId)
    }
    // The page keeps its ended target, which says why it ended when the page proxy reports it
    return
  }
  const page = proxyPage?.session === session ? proxyPage : undefined
  if (page === undefined) return
  endPage(state, page, pageEndReason(state, page, reason.why), `webkit: the page proxy's session ended (${reason.why})`)
}

// Why a page target's or worker's realms end. An end received at or after the page's removal
// (`Envelope.pageProxyRemoved`) came with the page proxy's, which follows theirs and decides the page's reason, so
// they take that reason now. One received before it is the target's or worker's own, as on a process swap or
// `Worker.workerTerminated`, even when ingestion holds it until after the removal is folded, as for a worker still
// setting up; it destroys its realms unless the page is closing.
const realmEndReason = (
  state: State,
  page: PageEntry,
  reason: Protocol.SessionEnded,
  received: number
): L1Target.CloseReason =>
  page.removedAt !== undefined && received >= page.removedAt
    ? pageEndReason(state, page, reason.why)
    : reason.why === "connectionLost"
    ? Kit.closed(state)
    : closingReason(state, page) ?? new L1Target.RealmDestroyed({})

export const register = (handlers: Kit.Handlers<Event>) =>
  handlers
    .on(Envelope.pageProxyCreated, (params, { state }) => pageProxyCreated(state, params))
    .on(Envelope.pageProxyRemoved, (params, { state }) => {
      const page = state.pagesByProxy.get(params.pageProxyId)
      if (page !== undefined) page.removedAt ??= state.applying
    })
    .on(Target.targetCreated, (params, { state, page }) => {
      if (page !== undefined) targetCreated(state, page, params)
    })
    .on(Target.didCommitProvisionalTarget, (params, { state, page }) => {
      const target = page?.provisional
      if (page === undefined || target === undefined || target.targetId !== params.newTargetId) return
      if (page.target !== undefined) flushFrameDiscovery(state, page.target)
      page.provisional = undefined
      target.provisional = false
      page.target = target
      // The main frame is the same navigable under the new process's frame id
      const old = page.main.frameId
      if (target.mainFrameId !== undefined) {
        if (state.frames.get(old) === page.main && old !== target.mainFrameId) state.frames.delete(old)
        page.main.frameId = target.mainFrameId
        state.frames.set(target.mainFrameId, page.main)
      }
      // Its snapshot applied while it was provisional, and the target it replaces may have ended before its own did
      if (target.applied !== undefined) settleReady(state, page, target.applied.failure)
    })
    // A target announces the workers its documents start, and a worker the workers it starts
    .on(Worker.workerCreated, (params, { state, session: on, target, worker: starter }) => {
      if (target === undefined || on.key === undefined) return
      const key = WebKitWire.workerKey(WebKitWire.route(on.key), params.workerId)
      const session = key === undefined ? undefined : state.control.session(key)
      if (session === undefined) return
      const worker: WorkerEntry = {
        event: undefined as unknown as Event,
        workerId: params.workerId,
        session,
        target,
        starter,
        url: params.url,
        realm: undefined,
        lastConsole: undefined
      }
      worker.event = eventContext(state, session, target.page, target, worker)
      const realm: RealmEntry = {
        id: state.ids.realm(),
        session,
        contextId: undefined,
        target,
        document: undefined,
        world: { _tag: "Main" },
        ended: false,
        pending: false,
        held: []
      }
      worker.realm = realm
      state.workers.set(session, worker)
      state.realms.set(realm.id, realm)
      state.buffer.emit({
        _tag: "RealmAdded",
        realm: realm.id,
        origin: originOf(params.url),
        kind: {
          _tag: "Worker",
          worker: {
            _tag: "Dedicated",
            owner: Option.fromUndefinedOr(starter === undefined ? mainRealmOf(target)?.id : starter.realm?.id)
          },
          url: Urls.reported(params.url),
          page: Option.some(target.page.id),
          context: Option.some(target.page.context.id)
        }
      })
      state.control.sync(session, workerGate(state, worker))
    })
    .on(Worker.workerTerminated, () => {
      // The worker's session ends with it, and its end carries everything. WebKit can omit this event when the
      // page's main document is replaced, so that commit ends the page's workers too (`commit`, in `tree.ts`)
    })

// ── The gate ──────────────────────────────────────────────────────────────────────────────────────────────

/** Installs a resource tree: the documents it shows, which the events after it build on. */
const installTree = (state: State, target: TargetEntry, tree: Page.FrameResourceTree, first: boolean) => {
  const page = target.page
  const mainFrame = frameKey(target, tree.frame.id)
  target.mainFrameId = mainFrame
  if (target.provisional) {
    // The navigation it loads commits in the page's main frame, under this frame id; a superseded provisional
    // target never overwrites the committed main frame id or commits its empty about:blank document
    if (!target.ended) state.frames.set(mainFrame, page.main)
    return
  }
  page.main.frameId = mainFrame
  state.frames.set(mainFrame, page.main)
  const visit = (node: Page.FrameResourceTree, frame: FrameEntry) => {
    const loader = node.frame.loaderId === ""
      ? `initial:${frameKey(target, node.frame.id)}`
      : loaderKey(target, node.frame.loaderId)
    if (frame.document?.loaderId !== loader || frame.document === undefined) {
      const blank = node.frame.url === "" || node.frame.url === "about:blank"
      const navigation = state.navigations.get(loader)
      const document = commit(
        state,
        frame,
        {
          loaderId: loader,
          url: node.frame.url === "" ? "about:blank" : node.frame.url,
          origin: node.frame.securityOrigin,
          name: node.frame.name
        },
        navigation !== undefined
          ? { _tag: "Navigation", navigation: navigation.id }
          : first && blank && !state.attachedAtConnect
          ? { _tag: "InitialBlank" }
          : { _tag: "Adopted" },
        "webkit:Page.getResourceTree"
      )
      if (navigation !== undefined) {
        endNavigation(
          state,
          navigation,
          { _tag: "Committed", document: document.id, response: Option.fromUndefinedOr(navigation.documentHop) },
          "webkit:Page.getResourceTree"
        )
      }
    }
    for (const child of node.childFrames ?? []) {
      const key = frameKey(target, child.frame.id)
      visit(child, state.frames.get(key) ?? addFrame(state, key, frame))
    }
  }
  visit(tree, page.main)
}

/**
 * Whether a target may settle its page's readiness: the page's current target, or its first while that is still the
 * provisional one. Any other provisional target may once it commits.
 */
const ownsPage = (page: PageEntry, target: TargetEntry): boolean =>
  page.target === target || (target.first && page.provisional === target)

/**
 * Reports a page ready, or its initialization failed, once, for a target that owns the page (`ownsPage`): when its
 * snapshot applies, when it commits having applied one, or when its session ends because its model became
 * unavailable. A process swap can end a page's first target before its snapshot applies, and then the target that
 * replaced it does this.
 */
const settleReady = (state: State, page: PageEntry, failure: NonNullable<TargetEntry["applied"]>["failure"]) => {
  if (Deferred.isDoneUnsafe(page.ready)) return
  if (failure._tag === "Some") {
    state.buffer.emit({ _tag: "PageInitializationFailed", page: page.id, description: failure.value.message })
    Deferred.doneUnsafe(
      page.ready,
      Effect.fail(failure.value._tag === "AdapterError" ? failure.value : Kit.protocolError(failure.value))
    )
    return
  }
  // Operations on a popup with a declared viewport or emulated focus wait for its window setup.
  const pairing = page.popup && (focusEmulated(state, page) || viewportEmulated(state, page))
  if (pairing) page.initialization = Deferred.makeUnsafe<void>()
  state.buffer.emit({ _tag: "PageReady", page: page.id })
  Deferred.doneUnsafe(page.ready, Effect.void)
  if (pairing) {
    startSetup(
      state,
      page,
      pageHandleOf(state, page).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() =>
            settleInitialization(
              page,
              Exit.isSuccess(exit)
                ? undefined
                : Option.getOrElse(
                  Cause.findErrorOption(exit.cause),
                  () => Kit.gone({ _tag: "Page", id: page.id }, page.closing ?? new L1Target.Vanished({}))
                )
            )
          )
        )
      )
    )
  }
}

/** Takes the target snapshot and enables its domains without waiting between command writes. */
export const snapshot = Effect.fnUntraced(function*(
  state: State,
  target: TargetEntry,
  first: boolean,
  configure = true
) {
  const scope = yield* Effect.scope
  const start = <M extends string, P, A>(command: Protocol.Command<M, P, A>) => target.session.start(command, scope)
  const declarationReplies: Array<Effect.Effect<Option.Option<Protocol.ProtocolError>>> = []
  const stage: Stage = Effect.fnUntraced(function*(write) {
    const replies: Array<Effect.Effect<unknown, Protocol.ProtocolError>> = []
    yield* write(Effect.fnUntraced(function*(command) {
      replies.push(yield* start(command))
    }))
    declarationReplies.push(
      Effect.all(replies, { concurrency: "unbounded", discard: true }).pipe(
        Effect.flip,
        Effect.option
      )
    )
  })

  const pageEnabled = yield* start(Page.enable())
  const tree = yield* start(Page.getResourceTree())
  const networkEnabled = yield* start(Network.enable())
  // Install the host bridge as the bootstrap script is staged, before held events can fold.
  const writeFailure = configure
    ? yield* configureTarget(state, target, stage).pipe(Effect.flip, Effect.option)
    : Option.none()
  // The tree is the replay boundary. Runtime replays contexts after the tree, then Console replays
  // messages that can use those contexts.
  const runtimeEnabled = yield* start(Runtime.enable())
  const consoleEnabled = yield* start(Console.enable())
  const workerEnabled = yield* start(Worker.enable())
  // An adopted page's document loaded before we came, and no event will say how far: it's asked (QUIRKS.md,
  // Q201). The bootstrap script doesn't run in a page's first document, so on a launched browser the same read
  // keeps its constructors for the engine before the page is ready for its caller.
  const probe = first
    ? yield* start(Runtime.evaluate({
      expression: `${
        state.automation === undefined ? "" : Engine.keepConstructors + Engine.keepWindow(false)
      } document.readyState`,
      returnByValue: true
    })).pipe(Effect.option)
    : Option.none()
  const ready = Option.isSome(probe)
    ? probe.value.pipe(Effect.map(({ result }) => result.result.value as unknown), Effect.option)
    : Effect.succeed(Option.none())
  const [{ result, received }, readyState, failures] = yield* Effect.all([
    tree,
    ready,
    Effect.all(declarationReplies, { concurrency: "unbounded" }),
    Effect.all([pageEnabled, networkEnabled, runtimeEnabled, consoleEnabled, workerEnabled], {
      concurrency: "unbounded",
      discard: true
    })
  ], { concurrency: "unbounded" })
  const failure = Option.orElse(writeFailure, () => failures.find(Option.isSome) ?? Option.none())
  const page = target.page
  return {
    through: received,
    apply: Effect.suspend(() => {
      installTree(state, target, result.frameTree, first)
      const adopted = page.main.document
      if (adopted !== undefined && Option.isSome(readyState)) {
        if (readyState.value === "interactive" || readyState.value === "complete") {
          adopted.interactive = true
          state.buffer.emit({ _tag: "DocumentReadiness", document: adopted.id, readiness: "interactive" })
        }
        if (readyState.value === "complete") {
          adopted.complete = true
          state.buffer.emit({ _tag: "DocumentReadiness", document: adopted.id, readiness: "complete" })
        }
      }
      target.applied = { failure }
      if (ownsPage(page, target)) settleReady(state, page, failure)
      return state.buffer.flush
    })
  } satisfies ProtocolClient.Synced
}, Effect.scoped)

const resume = (target: TargetEntry, paused: boolean) =>
  paused
    ? Target.resume({ targetId: target.targetId }).pipe(Protocol.on(target.page.session), Effect.ignore)
    : Effect.void

const gate = (state: State, target: TargetEntry, first: boolean, paused: boolean) =>
  // The window's size is the viewport, set once the page is paired (`afterPairing`)
  snapshot(state, target, first).pipe(Effect.ensuring(resume(target, paused)))

const workerGate = (state: State, worker: WorkerEntry) =>
  Effect.gen(function*() {
    const on = Protocol.on(worker.session)
    // `Worker` reports the workers this one starts, which then wait for their own gate as this one does
    yield* Effect.all([Runtime.enable().pipe(on), Console.enable().pipe(on), Worker.enable().pipe(on)], {
      concurrency: "unbounded",
      discard: true
    }).pipe(Effect.ignore)
    // A new worker waits for `Worker.initialized`, so this runs before its own script
    const bundle = state.registry.workerBundle(placement(worker.target.page))
    if (Option.isSome(bundle)) yield* Runtime.evaluate({ expression: bundle.value }).pipe(on, Effect.ignore)
    return { through: 0, apply: Effect.void } satisfies ProtocolClient.Synced
  }).pipe(
    Effect.ensuring(
      Worker.initialized({ workerId: worker.workerId }).pipe(
        Protocol.on(worker.starter?.session ?? worker.target.session),
        Effect.ignore
      )
    )
  )

/** Stock WebKit pauses a page's new targets when asked. */
const pageProxyGate = Effect.fnUntraced(function*(page: PageEntry) {
  yield* Target.setPauseOnStart({ pauseOnStart: true }).pipe(Protocol.on(page.session), Effect.ignore)
  return { through: 0, apply: Effect.void } satisfies ProtocolClient.Synced
})

/** A target whose events were lost: its model is rebuilt from a fresh resource tree, as at initialization. */
export const lostEvent = ({ state, session, target }: Event) => {
  if (target !== undefined) cancelFrameDiscovery(target)
  state.control.sync(
    session,
    target !== undefined
      ? snapshot(state, target, false, false)
      : Effect.succeed({ through: 0, apply: Effect.void })
  )
}
