/**
 * The WebKit adapter's state: its tables from WebKit's ids to L1's, and the kit's pieces, in one object every module
 * of the adapter takes (`adapterKit.ts`).
 *
 * Identity: stock WebKit numbers frames, loaders and requests from `0.1` in each web process (QUIRKS.md, Q195), and
 * a page's targets are its processes, so each is keyed by the session of the target that named it: frames
 * (`frameKey`), loaders (`loaderKey`), requests (`requestKey`) and execution contexts (`contextKey`). Commands take
 * the target's own ids, as WebKit gave them.
 */
import type * as Cache from "effect/Cache"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import type * as SubscriptionRef from "effect/SubscriptionRef"
import type * as Browser from "../../Browser.ts"
import type * as Dialog from "../../Dialog.ts"
import type * as NetworkConnection from "../../NetworkConnection.ts"
import type * as NetworkRequest from "../../NetworkRequest.ts"
import type * as PageNavigation from "../../PageNavigation.ts"
import type * as Protocol from "../../protocol/Protocol.ts"
import * as L1Target from "../../Target.ts"
import type * as UserContext from "../../UserContext.ts"
import type * as Automation from "../../webkit-automation-protocol/Automation.ts"
import type * as Console from "../../webkit-stock-protocol/Console.ts"
import type * as Network from "../../webkit-stock-protocol/Network.ts"
import type * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as Declarations from "../declarations.ts"
import * as Groups from "../objectGroups.ts"
import type * as ProtocolClient from "../protocolClient.ts"
import type * as RequestSizes from "../requestSizes.ts"
import type * as RequestTiming from "../requestTiming.ts"
import * as Retired from "../retired.ts"
import * as SetupWait from "../setupWait.ts"
import type * as WebKitAutomation from "../webkitAutomation.ts"
import * as WebKitWire from "../webkitWire.ts"

// ── Entries ───────────────────────────────────────────────────────────────────────────────────────────────

export interface ContextEntry {
  readonly requestSizes?: Map<string, RequestSizes.Collector> | undefined
  readonly requestTiming?: Map<string, RequestTiming.Collector> | undefined
  readonly id: UserContext.Id
  /** WebKit's id; the default context's too, once a page in it reports it. */
  browserContextId: string | undefined
  readonly isDefault: boolean
  removing: boolean
  readonly processEnd?: (() => L1Target.CloseReason | undefined) | undefined
}

/** The error page of a failed navigation: its load's id and request, once WebKit has started it. */
export interface AwaitedErrorPage {
  readonly navigation: PageNavigation.Id
  loaderId?: string | undefined
  request?: string | undefined
}

export interface PageEntry {
  event: Event
  readonly id: L1Target.NavigableId
  readonly pageProxyId: string
  readonly session: ProtocolClient.Session
  readonly context: ContextEntry
  /** Document body reads still using this page’s resources, independent of the bounded request history. */
  readonly retaining: Set<RequestEntry>
  readonly popup: boolean
  /**
   * Set once the page is matched to a window Strider asked for. Unlike `popup`, which can be wrong, it's never set on
   * a page another page opened.
   */
  openedByStrider?: boolean | undefined
  readonly ready: Deferred.Deferred<void, Adapter.AdapterError>
  /** The committed target, and the one a cross-site navigation is loading in. */
  target: TargetEntry | undefined
  provisional: TargetEntry | undefined
  readonly main: FrameEntry
  /** The open dialog's obligation, so that only an open dialog is answered. */
  dialog: Adapter.ObligationId | undefined
  viewportFailure?: Adapter.AdapterError | undefined
  /**
   * Why the adapter's setup of the page failed, such as its not keeping the focus its context emulates, or its
   * pairing being rejected: every operation on it but closing it, and answering its dialogs, fails with it.
   */
  focusFailure?: Adapter.AdapterError | undefined
  /**
   * Done once the adapter's own setup of a page it didn't create, such as a popup's focus, has settled, with any
   * failure of it kept in `focusFailure`; operations on the page wait for it. The page's ending settles it too.
   */
  initialization?: Deferred.Deferred<void> | undefined
  /**
   * Until when its setup waits for replies, as `SetupWait` says: what makes the page ready, then the pairing and the
   * setup that follows it. A target that arrives once the page is ready waits `Protocol.CommandTimeout` alone.
   */
  readonly setupUntil?: SetupWait.Until | undefined
  /**
   * Done once the setup that follows the page's pairing with its Automation handle (its declared viewport and
   * focus, and a watch for its dialogs) has run, failing with the page's end where it was cut short. Unset until
   * the handle is found.
   */
  setup?: Deferred.Deferred<void, Adapter.AdapterError> | undefined
  /** Whether the page's window has been given the system's focus, which its emulated focus checks it kept. */
  focusGiven?: boolean | undefined
  closing: L1Target.CloseReason | undefined
  /** Serializes forced closes so concurrent calls send one close and keep the first reason. */
  closeLock?: Semaphore.Semaphore | undefined
  /** Set once `Automation.closeBrowsingContext` has answered, while the page's end event is still pending. */
  closeConfirmed?: boolean | undefined
  /**
   * The receive sequence of `Envelope.pageProxyRemoved`, once the transport has found the page gone: launched, when
   * the page proxy left the target list; attached, when its socket closed and the page list answered. The sessions
   * that end at or after it, its page target's and workers' with its own, end with the page; one whose end was
   * received before it, though folded after, ended on its own.
   */
  removedAt?: number | undefined
  ended: boolean
}

/**
 * A main-frame document load WebKit cancelled in the committed target to transfer across a response-time
 * process swap (as for a `Cross-Origin-Opener-Policy` change), parked on the provisional target until its
 * replayed `Network.requestWillBeSent` adopts it or the provisional target ends.
 */
export interface TransferredLoad {
  readonly request: RequestEntry
  readonly navigation: NavigationEntry
  readonly errorText: string
  readonly canceled: boolean
}

export interface HeldFrameEvent {
  readonly method: string
  readonly params: unknown
  readonly received: number
}

export interface FrameDiscovery {
  readonly generation: number
  readonly held: Array<HeldFrameEvent>
  readonly done: Deferred.Deferred<void>
}

export interface Intercepted {
  readonly url: string
  readonly stage: "request" | "response"
}

export interface TargetEntry {
  event: Event
  readonly targetId: string
  readonly session: ProtocolClient.Session
  readonly page: PageEntry
  /** Whether this target is still a provisional swap target that has not committed. */
  provisional: boolean
  /** Whether it was the first target its page reported. */
  readonly first: boolean
  /** Set once a snapshot of the target has applied, with what failed in it. */
  applied?: { readonly failure: Option.Option<Protocol.ProtocolError | Adapter.AdapterError> } | undefined
  /** A cancelled main-frame document load parked here across a response-time process swap. */
  transferred?: TransferredLoad | undefined
  /** The main frame's key in this target's process (`frameKey`). */
  mainFrameId: string | undefined
  /**
   * The patterns the target has been sent, and whether it has been told to intercept, whether or not it has answered:
   * it carries a command out even where its sender stopped waiting. A refusal leaves the record as it is: WebKit refuses
   * these commands only where it's already as they ask, as with a second enable or a missing pattern.
   */
  readonly intercepts: Map<string, Intercepted>
  interceptionEnabled: boolean
  /** The last message, which a repeat count update repeats. */
  lastConsole: Console.ConsoleMessage | undefined
  ended: boolean
  /** Held from reading the bootstrap script's bundle through sending it. */
  bootstrapLock?: Semaphore.Semaphore | undefined
  /** Held from comparing the intercepts wanted with those sent through writing the difference. */
  interceptLock?: Semaphore.Semaphore | undefined
  /** Identifies the reconciliation that wrote the last removal of a pattern. */
  lastRemoval?: object | undefined
  /** Monotonic generation invalidating in-flight `Page.getResourceTree` discovery runs. */
  discoveryGeneration: number
  /** Active per-target frame discovery holding events until unknown frames resolve. */
  frameDiscovery?: FrameDiscovery | undefined
}

export interface WorkerEntry {
  event: Event
  readonly workerId: string
  readonly session: ProtocolClient.Session
  readonly target: TargetEntry
  /** The worker that started it, or none for one its target's document started. */
  readonly starter: WorkerEntry | undefined
  readonly url: string
  realm: RealmEntry | undefined
  lastConsole: Console.ConsoleMessage | undefined
}

export interface FrameEntry extends Kit.NavigableNode<FrameEntry> {
  /** The frame's key in its current target (`frameKey`). */
  frameId: string
  readonly page: PageEntry
  document: DocumentEntry | undefined
  /** Navigations started by a command that the browser hasn't announced yet, oldest first. */
  readonly expected: Kit.Expectations
  readonly navigations: Map<string, NavigationEntry>
}

export interface DocumentEntry {
  readonly id: L1Target.DocumentId
  readonly frame: FrameEntry
  /** Its loader's key (`loaderKey`). */
  loaderId: string
  url: string
  readonly realms: Set<RealmEntry>
  interactive: boolean
  complete: boolean
  generation: number
}

export interface RealmEntry extends Kit.RealmNode {
  /** The session evaluations go to: the target's, or the worker's. */
  readonly session: ProtocolClient.Session
  /** The execution context; `undefined` for a worker's global scope. */
  readonly contextId: number | undefined
  readonly target: TargetEntry
  readonly document: DocumentEntry | undefined
  readonly world: Adapter.World
}

/** A WebSocket, with what opened it. */
export interface ConnectionEntry {
  readonly id: NetworkConnection.Id
  /** The session whose events report it. */
  readonly session: ProtocolClient.Session
  /** Its page: a socket names no frame, and a worker's is reported as the page's own. */
  readonly page: PageEntry | undefined
  /** The page's main document it was opened under; while unknown, the next one it commits. */
  document: DocumentEntry | undefined
}

/** Why a realm's page is closing, once a close command or its context's removal closes it. */
export const closingOf = (state: State, realm: RealmEntry) => (): L1Target.CloseReason | undefined =>
  closingReason(state, realm.target.page)

/** Why a page is closing, as far as the adapter knows: by command, with its context, or with the browser. */
export const closingReason = (state: State, page: PageEntry): L1Target.CloseReason | undefined =>
  page.closing ??
    page.context.processEnd?.() ??
    (page.context.removing ? new L1Target.PageClosed({ by: "userContextRemoved" }) : state.browserEnd)

/**
 * Why a session that ends with its page proxy's ends: the connection's loss, the page's lost model, or the page's
 * closing reason, and otherwise the page closed itself, which is the only close stock WebKit's list reports.
 */
export const pageEndReason = (
  state: State,
  page: PageEntry,
  why: Protocol.SessionEnded["why"]
): L1Target.CloseReason =>
  why === "connectionLost"
    ? Kit.closed(state)
    : why === "modelUnavailable"
    ? new L1Target.ModelUnavailable({})
    : closingReason(state, page) ?? new L1Target.PageClosed({ by: "script" })

/**
 * Why `page` has ended or is closing; `undefined` while it is open. Its end and the browser's closing are reasons at
 * once, and so is a confirmed close. An unconfirmed one is read under its lock, which is held until the browser
 * answers: a mark still set then is the reason, and one taken back means reading every mark again. A context's removal,
 * and the end of its process, are never taken back. Nothing holding the lock may run a command through
 * `reportingGone`.
 */
const known = (state: State, page: PageEntry): Effect.Effect<L1Target.CloseReason | undefined> =>
  Effect.suspend(() => {
    const ended = () => state.endedPages.get(page.id) ?? state.browserEnd
    const over = ended()
    if (over !== undefined) return Effect.succeed(over)
    if (page.closing === undefined) return Effect.succeed(closingReason(state, page))
    if (page.closeConfirmed === true) return Effect.succeed(page.closing)
    return closeLock(page).withPermits(1)(Effect.sync(() => page.closing && (ended() ?? page.closing))).pipe(
      Effect.flatMap((reason) => reason === undefined ? known(state, page) : Effect.succeed(reason))
    )
  })

/**
 * Reports a command's failure as `Gone` where its page, or its element's document, went under it. A target's session
 * ends with its page, or as a navigation replaces its process, which takes `document` alone with it. Any other refusal
 * means the page is gone only once it has ended or is closing: stock WebKit's pages can't refuse a close, but a close
 * can fail, so while one is on its way it waits to learn whether it succeeds. A missed deadline stays as it is.
 */
export const reportingGone =
  (state: State, page: PageEntry, document?: L1Target.DocumentId) =>
  <A, R>(effect: Effect.Effect<A, Adapter.AdapterError, R>): Effect.Effect<A, Adapter.AdapterError, R> =>
    Effect.catch(effect, (failure) => {
      if (failure.reason._tag !== "Protocol") return Effect.fail(failure)
      const error = failure.reason.error
      const gone = (reason: L1Target.CloseReason) => Kit.gone({ _tag: "Page", id: page.id }, reason)
      const targetGone = Kit.isTargetGone(error)
      if (!targetGone && error.reason._tag !== "Rejected") return Effect.fail(failure)
      if (Kit.isLost(error)) return Effect.fail(Kit.goneLost(page.id, state, state.endedPages.get(page.id), error))
      return Effect.flatMap(known(state, page), (reason) =>
        Effect.fail(
          reason !== undefined
            ? gone(reason)
            : targetGone && document !== undefined
            ? Kit.gone({ _tag: "Document", id: document }, new L1Target.DocumentReplaced({}))
            : failure
        ))
    })

/** Serializes forced closes of `page` so concurrent calls do not clobber `closing` or send duplicate closes. */
export const closeLock = (page: PageEntry) => page.closeLock ??= Semaphore.makeUnsafe(1)

export interface NavigationEntry extends Kit.NavigationNode {
  readonly frame: FrameEntry
  /** Its loader's key (`loaderKey`), rebound if the load transfers to a provisional target. */
  loaderId: string
  readonly url: string
  readonly sameDocument: boolean
  documentHop: NetworkRequest.HopId | undefined
  status: number | undefined
  /** Whether its response asked to be saved, `Content-Disposition: attachment`. */
  attachment: boolean
}

export interface RequestEntry {
  readonly id: NetworkRequest.Id
  session: ProtocolClient.Session
  /** WebKit's id, its target's own; rebound if the load transfers to a provisional target. */
  requestId: string
  /** The request event’s loader key, when reported; rebound if the load transfers to a provisional target. */
  loaderId: string | undefined
  redirects: number
  /**
   * Whether the current hop's response came over the network as itself, not from a cache, a service worker or a
   * route, and not a 304's revalidation: only then are its byte counts its own.
   */
  network: boolean
  hop: NetworkRequest.HopId
  /** When the browser started the current hop, by its wall clock, in milliseconds since the epoch. */
  wallTime: number
  /** The last hop a response was reported for: WebKit can report one twice. */
  responded: NetworkRequest.HopId | undefined
  /** The current hop's response headers as received, which say how its body was framed and coded. */
  responseHeaders: Network.Headers | undefined
  url: string
  readonly frame: FrameEntry | undefined
  /**
   * The context that stores the request's size and timing collectors. It comes from the frame when known and from
   * the target's page otherwise, including for a service worker's script download or a vanished frame's request.
   */
  readonly context: ContextEntry | undefined
  /** Whether this request is a service worker's script download (attributed to its context alone, never a page). */
  readonly serviceWorkerScript?: boolean | undefined
  readonly navigation: NavigationEntry | undefined
  readonly worker: WorkerEntry | undefined
  /** Completes when the last hop finishes loading, or fails with the browser's error text. */
  readonly finished: Deferred.Deferred<void, string>
  /** A route fulfilled it. */
  fulfilled: boolean
  /** What its events called it: a pause doesn't say. */
  readonly resourceType: NetworkRequest.ResourceType
  /** How it started, from its request event, which a paused hop's snapshot reads. */
  readonly cause: Option.Option<NetworkRequest.Cause>
  /** Each hop's body, as `Network.requestWillBeSent` carried it, text (Q164; Q221). */
  readonly postData: Array<string | undefined>
  /** The current hop's method, from its request event. */
  method: string
  /** The current hop's headers as the request event gave them, which leave its cookies out (Q158). */
  requestHeaders: Network.Headers
  /**
   * The hop a route paused at its request phase: its response carries no headers as sent, so they wait for
   * `Network.loadingFinished`'s metrics.
   */
  pausedHop?: NetworkRequest.HopId | undefined
  /**
   * The headers WebKit accepted a route's continue of the paused hop with, which a redirect or a failure, reported
   * with no headers as sent, falls back to. They lack what the network adds, such as `Content-Length` and `Host`.
   */
  routedHeaders?: Network.Headers | undefined
  /** The paused hop's headers as sent are still to be reported. */
  sentPending?: boolean | undefined
  /**
   * A document's response body, read as its load finished where a body collection is declared: WebKit forgets it
   * once the page navigates on (Q179).
   */
  kept: Deferred.Deferred<Uint8Array, Adapter.AdapterError> | undefined
}

export type ObligationEntry =
  | {
    readonly _tag: "PausedRequest"
    readonly id: Adapter.ObligationId
    readonly target: TargetEntry
    readonly requestId: string
    readonly phase: "request" | "response"
    /** The request's body, as stock WebKit's text (QUIRKS.md, Q221). */
    readonly postData: string | undefined
  }
  | {
    readonly _tag: "Prompt"
    readonly id: Adapter.ObligationId
    readonly prompt: Dialog.PromptId
    readonly page: PageEntry
    /** The answer sent, reported when the dialog closes; cleared when Automation rejects it. */
    answer: { readonly accepted: boolean; readonly userText: Option.Option<string> } | undefined
  }
  | {
    readonly _tag: "FileChooser"
    readonly id: Adapter.ObligationId
    readonly page: PageEntry
    /** The input that opened it, where its frame recorded one. */
    readonly element: Adapter.NodeBinding | undefined
  }

export interface HandleEntry {
  readonly session: ProtocolClient.Session
  /** The realm it was made in, whose anchor its group shares. */
  readonly realm: L1Target.RealmId
  readonly objectId: string
  /** The object group it was made in (Q132). */
  readonly group: string | undefined
}

// ── The state ─────────────────────────────────────────────────────────────────────────────────────────────

export interface State extends Kit.Ending {
  readonly handlers: Kit.Handlers<Event>
  readonly options: Adapter.ConnectOptions
  readonly ids: Kit.Ids
  readonly buffer: Kit.FactBuffer
  /** The model's wait for a release on a closing page (`AdapterConnection.closingPages`). */
  closingWait?: Adapter.ClosingWait | undefined
  /** The connection's scope, which runs what a closing page's release leaves waiting. */
  readonly cleanupScope: Scope.Scope
  readonly control: ProtocolClient.FoldControl
  /** The browser's session, once the client is made: the fold never needs it. */
  readonly root: () => ProtocolClient.Session
  readonly capabilities: SubscriptionRef.SubscriptionRef<Browser.CapabilitySet>
  readonly registry: Declarations.Registry
  readonly defaultContext: UserContext.Id
  readonly contexts: Map<UserContext.Id, ContextEntry>
  readonly contextsByWk: Map<string, ContextEntry>
  readonly pages: Map<L1Target.NavigableId, PageEntry>
  /** Why each page that ended did, for an operation that names it after. */
  readonly endedPages: Map<L1Target.NavigableId, L1Target.CloseReason>
  readonly pagesByProxy: Map<string, PageEntry>
  /** The receive sequence of the event the fold is applying. */
  applying: number
  readonly targets: Map<ProtocolClient.Session, TargetEntry>
  readonly workers: Map<ProtocolClient.Session, WorkerEntry>
  readonly frames: Map<string, FrameEntry>
  readonly navigables: Map<L1Target.NavigableId, FrameEntry>
  readonly documents: Map<L1Target.DocumentId, DocumentEntry>
  readonly realms: Map<L1Target.RealmId, RealmEntry>
  readonly realmsByContext: Map<string, RealmEntry>
  readonly navigations: Map<string, NavigationEntry>
  readonly requests: Map<string, RequestEntry>
  readonly hops: Map<NetworkRequest.HopId, RequestEntry>
  /** Retires a finished request by its key: finished requests stay answerable while there is room (Q177). */
  readonly retire: (key: string) => void
  readonly obligations: Map<Adapter.ObligationId, ObligationEntry>
  readonly handles: Map<Adapter.HandleId, HandleEntry>
  readonly groups: Groups.Groups
  /** Each realm's helper (`webkitUtility.ts`), installed on first use; a failure is forgotten at once. */
  readonly helpers: Cache.Cache<L1Target.RealmId, string, Adapter.AdapterError>
  /** Each object group's anchor in a realm, an object made in it, by `anchorKey` (QUIRKS.md, Q132 and Q185). */
  readonly anchors: Cache.Cache<string, string, Adapter.AdapterError>
  /** The WebSockets open, by request key, until they close or what opened them is left (`endConnections`). */
  readonly connections: Map<string, ConnectionEntry>
  /**
   * The URLs of WebSockets created whose handshake hasn't been sent, by request key: `webSocketCreated` names it,
   * the handshake's request event doesn't. With each, the request id its handshake will have, which the socket's
   * connection names when it opens. Each stays until its handshake is sent, its socket closes or fails, or its
   * target ends.
   */
  readonly webSocketUrls: Map<string, { readonly url: string; readonly request: NetworkRequest.Id }>
  /** Requests each target has paused and not resolved: its interception stays on while there are any. */
  readonly pausedRequests: Map<TargetEntry, number>
  /** The failed navigation whose error page each frame is pending for, by frame (QUIRKS.md, Q199). */
  readonly errorPageFor: Map<FrameEntry, AwaitedErrorPage>
  /** The navigation each error page's loader stands for. */
  readonly errorLoaders: Map<string, PageNavigation.Id>
  /** Targets attached now existed before the connection: they are adopted. */
  attachedAtConnect: boolean
  /** Launched: the browser processes, a context's each, whose Automation sessions make and drive pages. */
  readonly automation: WebKitAutomation.Group | undefined
  /** Launched stock WebKit's pages being made, by context, so the page announced next in it is the one made. */
  readonly creating: Map<string, number>
  /** Who waits for new pages, which their setup waits for. */
  readonly setupWait: SetupWait.SetupWait
  /** Each page's Automation handle, once confirmed by a window mark, and the handles already paired. */
  readonly pageHandles: Map<PageEntry, Automation.BrowsingContextHandle>
  readonly pairedHandles: Set<string>
  readonly pairing: Semaphore.Semaphore
  /**
   * Held while a page is given emulated focus and the browser's other emulated pages are checked, and while a page
   * created under the system's focus is given it, which nothing checks, so that one page's activation never falls
   * between another's activation and its check. One per launched browser, since every
   * context's process puts its windows on the same display, whose window manager moves focus across all of them.
   * Taken only through `withFocusPermit`, which waits for it no longer than the operation's deadline.
   */
  readonly focusPermit: Semaphore.Semaphore
  /** The window's size less the viewport's, measured once per process: its toolbar. */
  readonly chrome: Map<string, { readonly width: number; readonly height: number }>
  /** Each page's window as it was before its first resize, to restore when the viewport is released. */
  readonly naturalViewports: WeakMap<PageEntry, { readonly width: number; readonly height: number }>
  readonly naturalWindows: WeakMap<PageEntry, { readonly width: number; readonly height: number }>
  /** Each page's wheel total so far: its wheel source scrolls by the difference (QUIRKS.md, Q223). */
  readonly wheelStates: WeakMap<PageEntry, { width: number; height: number }>
  /** Each frame's Automation handle, once found. */
  readonly frameHandles: WeakMap<FrameEntry, Automation.FrameHandle>
  /** The connection's scope, where each launched process's file choosers are watched; set as it connects. */
  scope: Scope.Scope | undefined
}

/** A connection's empty state. */
export const make = (options: {
  readonly connect: Adapter.ConnectOptions
  readonly handlers: Kit.Handlers<Event>
  readonly ids: Kit.Ids
  readonly buffer: Kit.FactBuffer
  readonly cleanupScope: Scope.Scope
  readonly control: ProtocolClient.FoldControl
  readonly root: () => ProtocolClient.Session
  readonly capabilities: SubscriptionRef.SubscriptionRef<Browser.CapabilitySet>
  readonly helpers: Cache.Cache<L1Target.RealmId, string, Adapter.AdapterError>
  readonly anchors: Cache.Cache<string, string, Adapter.AdapterError>
  readonly pairing: Semaphore.Semaphore
  readonly automation: WebKitAutomation.Group | undefined
}): State => {
  const requests = new Map<string, RequestEntry>()
  const hops = new Map<NetworkRequest.HopId, RequestEntry>()
  const defaultContext = options.ids.userContext()
  return {
    handlers: options.handlers,
    options: options.connect,
    ids: options.ids,
    buffer: options.buffer,
    cleanupScope: options.cleanupScope,
    control: options.control,
    root: options.root,
    capabilities: options.capabilities,
    registry: Declarations.make(),
    defaultContext,
    contexts: new Map([[defaultContext, {
      id: defaultContext,
      browserContextId: undefined,
      isDefault: true,
      removing: false
    }]]),
    contextsByWk: new Map(),
    pages: new Map(),
    endedPages: new Map(),
    pagesByProxy: new Map(),
    applying: 0,
    targets: new Map(),
    workers: new Map(),
    frames: new Map(),
    navigables: new Map(),
    documents: new Map(),
    realms: new Map(),
    realmsByContext: new Map(),
    navigations: new Map(),
    requests,
    hops,
    retire: Retired.make((key: string) => {
      const request = requests.get(key)
      if (request === undefined) return
      requests.delete(key)
      for (let hop = 0; hop <= request.redirects; hop++) hops.delete(options.ids.hop(request.id, hop))
    }),
    obligations: new Map(),
    handles: new Map(),
    groups: Groups.make(),
    helpers: options.helpers,
    anchors: options.anchors,
    connections: new Map(),
    webSocketUrls: new Map(),
    pausedRequests: new Map(),
    errorPageFor: new Map(),
    errorLoaders: new Map(),
    attachedAtConnect: true,
    automation: options.automation,
    creating: new Map(),
    setupWait: SetupWait.make(),
    pageHandles: new Map(),
    pairedHandles: new Set(),
    pairing: options.pairing,
    focusPermit: Semaphore.makeUnsafe(1),
    chrome: new Map(),
    naturalViewports: new WeakMap(),
    naturalWindows: new WeakMap(),
    wheelStates: new WeakMap(),
    frameHandles: new WeakMap(),
    scope: undefined
  }
}

/** What a fold handler gets beside the event's params: the state, and where the session that sent it is. */
export interface Event {
  state: State
  handlers: Kit.Handlers<Event>
  readonly session: ProtocolClient.Session
  readonly page: PageEntry | undefined
  readonly target: TargetEntry | undefined
  readonly worker: WorkerEntry | undefined
}

/** A prebound native dispatch context; its default table is shared and has no optional feature probes. */
export const eventContext = (
  state: State,
  session: ProtocolClient.Session,
  page: PageEntry | undefined,
  target: TargetEntry | undefined,
  worker: WorkerEntry | undefined
): Event => ({ state, handlers: state.handlers, session, page, target, worker })

/** Where a session is: a worker's, a target's, or a page proxy's. */
export const eventOf = (state: State, session: ProtocolClient.Session): Event => {
  const worker = state.workers.get(session)
  if (worker !== undefined) return worker.event
  const target = state.targets.get(session)
  if (target !== undefined) return target.event
  const key = session.key
  if (key === undefined) return eventContext(state, session, undefined, undefined, undefined)
  const route = WebKitWire.route(key)
  const page = state.pagesByProxy.get(route.pageProxyId)
  return page !== undefined && page.session === session
    ? page.event
    : eventContext(page?.event.state ?? state, session, page, undefined, undefined)
}

// ── Keys ──────────────────────────────────────────────────────────────────────────────────────────────────

export const contextKey = (target: TargetEntry, contextId: number) => `${target.session.key ?? ""}|${contextId}`

export const requestKey = (session: ProtocolClient.Session, requestId: string) => `${session.key ?? ""}|${requestId}`

/** A unique retirement key for a transferred request that was never adopted, so `state.hops` stays bounded. */
export const retiredTransferKey = (request: RequestEntry) => `transferred:${request.id}`

/** A frame's key: its id, which its target's process numbered. */
export const frameKey = (target: TargetEntry, frameId: string) => `${target.session.key ?? ""}|${frameId}`

/** A loader's key: its id, which its target's process numbered. */
export const loaderKey = (target: TargetEntry, loaderId: string) => `${target.session.key ?? ""}|${loaderId}`

/** An object group's anchor's key: the realm it's made in, and the group. */
export const anchorKey = (realm: L1Target.RealmId, group: string) => JSON.stringify([realm, group])

/** The realm an anchor's key names. */
export const anchorRealm = (key: string): L1Target.RealmId => (JSON.parse(key) as [L1Target.RealmId, string])[0]

/** The group an anchor's key names. */
export const anchorGroup = (key: string): string => (JSON.parse(key) as [string, string])[1]

/** Where a page sits, for the declarations registry. */
export const placement = (page: PageEntry): Declarations.Placement => ({ page: page.id, context: page.context.id })

/**
 * Takes a pause WebKit answered or forgot out of the obligations, and out of its target's count, which keeps
 * interception enabled. False where it was out already.
 */
export const takePause = (
  state: State,
  obligation: Extract<ObligationEntry, { readonly _tag: "PausedRequest" }>
): boolean => {
  if (!state.obligations.delete(obligation.id)) return false
  state.pausedRequests.set(obligation.target, Math.max(0, (state.pausedRequests.get(obligation.target) ?? 1) - 1))
  return true
}

/** Ends a pause whose request WebKit holds no longer. */
export const endPause = (
  state: State,
  obligation: Extract<ObligationEntry, { readonly _tag: "PausedRequest" }>,
  evidence: string
): void => {
  if (takePause(state, obligation)) {
    state.buffer.emit({ _tag: "ObligationEnded", obligation: obligation.id, reason: "targetGone", evidence })
  }
}

// ── Lookups: an id this connection minted that ended is Gone, any other Foreign ───────────────────────────

const pageGone = (state: State, id: L1Target.NavigableId) =>
  Kit.gone({ _tag: "Page", id }, state.endedPages.get(id) ?? new L1Target.Vanished({}))

/** A live page, whether or not its setup settled: for closing it, which works whatever its setup came to. */
export const livePageOf = (state: State, id: L1Target.NavigableId): Effect.Effect<PageEntry, Adapter.AdapterError> =>
  Kit.lookup(state.ids, state.pages, id, () => pageGone(state, id), (page) => !page.ended)

/**
 * Settles a page's setup with its outcome: a failure, the setup's interruption included, is kept for operations on
 * the page to fail with. The first outcome kept stays.
 */
export const settleInitialization = (page: PageEntry, failure: Adapter.AdapterError | undefined) => {
  if (failure !== undefined && page.focusFailure === undefined) page.focusFailure = failure
  if (page.initialization !== undefined) Deferred.doneUnsafe(page.initialization, Effect.void)
}

/** The page once the adapter's setup of it has settled, failing with why where its setup failed. */
export const initialized = (page: PageEntry): Effect.Effect<PageEntry, Adapter.AdapterError> => {
  const settled = Effect.suspend(() =>
    page.focusFailure === undefined ? Effect.succeed(page) : Effect.fail(page.focusFailure)
  )
  return Effect.suspend(() =>
    page.initialization === undefined ? settled : Deferred.await(page.initialization).pipe(Effect.andThen(settled))
  )
}

/** A live page to operate on, once its setup has settled. */
export const pageOf = (state: State, id: L1Target.NavigableId): Effect.Effect<PageEntry, Adapter.AdapterError> =>
  Effect.flatMap(livePageOf(state, id), initialized)

export const frameById = (state: State, id: L1Target.NavigableId): Effect.Effect<FrameEntry, Adapter.AdapterError> =>
  Kit.lookup(
    state.ids,
    state.navigables,
    id,
    () =>
      state.endedPages.has(id) ? pageGone(state, id) : Kit.gone({ _tag: "Frame", id }, new L1Target.FrameDetached({})),
    (frame) => !frame.removed
  )

export const contextOf = (state: State, id: UserContext.Id): Effect.Effect<ContextEntry, Adapter.AdapterError> =>
  Kit.lookup(
    state.ids,
    state.contexts,
    id,
    () => Kit.gone({ _tag: "UserContext" }, new L1Target.UserContextRemoved({}))
  )

export const documentOf = (
  state: State,
  id: L1Target.DocumentId
): Effect.Effect<DocumentEntry, Adapter.AdapterError> =>
  Kit.lookup(
    state.ids,
    state.documents,
    id,
    () => Kit.gone({ _tag: "Document", id }, new L1Target.DocumentReplaced({}))
  )

export const realmOf = (state: State, id: L1Target.RealmId): Effect.Effect<RealmEntry, Adapter.AdapterError> =>
  Kit.lookup(
    state.ids,
    state.realms,
    id,
    () => Kit.gone({ _tag: "Realm", id }, new L1Target.RealmDestroyed({})),
    (realm) => !realm.ended
  )

/** A page's committed target, which ends when the page does, or crashes. */
export const targetOf = (page: PageEntry): Effect.Effect<TargetEntry, Adapter.AdapterError> =>
  Effect.suspend(() =>
    page.target === undefined || page.target.ended
      ? Effect.fail(Kit.gone({ _tag: "Page", id: page.id }, page.closing ?? new L1Target.PageCrashed({})))
      : Effect.succeed(page.target)
  )

/**
 * A command's reply, or `None` where the browser refused it or its target went; one that got no reply, as when its
 * operation's deadline passed, still fails.
 */
export const answered = <A, R>(effect: Effect.Effect<A, Protocol.ProtocolError, R>) =>
  effect.pipe(
    Effect.map(Option.some),
    Effect.catchIf((error) => error.reason._tag !== "NoReply", () => Effect.succeedNone),
    Kit.protocol
  )
