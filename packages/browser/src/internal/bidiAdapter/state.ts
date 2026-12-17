/**
 * The BiDi adapter's state: its tables from BiDi's ids to L1's, and the kit's pieces, in one object every module of
 * the adapter takes (`adapterKit.ts`).
 *
 * Identity: user contexts are keyed by BiDi's user context (`"default"` for the default one), navigables by their
 * browsing context, realms by BiDi's realm, navigations by BiDi's navigation id (or one made up for a navigation
 * BiDi gives none), requests by BiDi's request id. Every event arrives on the connection's one session.
 */
import * as Deferred from "effect/Deferred"
import type * as Effect from "effect/Effect"
import type * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import type * as BrowserBidi from "../../bidi-protocol/Browser.ts"
import type * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import type * as Network from "../../bidi-protocol/Network.ts"
import type * as Script from "../../bidi-protocol/Script.ts"
import type * as Dialog from "../../Dialog.ts"
import type * as Download from "../../Download.ts"
import type * as NetworkRequest from "../../NetworkRequest.ts"
import type * as PageNavigation from "../../PageNavigation.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as L1Target from "../../Target.ts"
import type * as UserContext from "../../UserContext.ts"
import type * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as Declarations from "../declarations.ts"
import type * as ProtocolClient from "../protocolClient.ts"
import * as Proxy from "../proxy.ts"
import * as Retired from "../retired.ts"
import * as Carry from "./carry.ts"
import * as SystemAccess from "./systemAccess.ts"

// ── Entries ───────────────────────────────────────────────────────────────────────────────────────────────

export interface ContextEntry {
  readonly requestTiming?: boolean | undefined
  readonly requestSizes?: boolean | undefined
  /** A navigable has existed, so setup rollback cannot establish that the proxy cache stayed unused. */
  proxyUsed?: boolean | undefined
  proxy?: Adapter.ProxyOptions | undefined
  proxyIntercept?: Network.Intercept | undefined
  proxyAttempts?: Set<string> | undefined
  /** Targets (`origin:<origin>` for 401, `proxy:<endpoint>` or `"proxy"` for 407) Firefox may cache credentials for. */
  credentialTargets?: Set<string> | undefined
  readonly id: UserContext.Id
  /** BiDi's id: `"default"` for the default context. */
  readonly bidi: BrowserBidi.UserContext
  removing: boolean
}

export interface NavigableEntry extends Kit.NavigableNode<NavigableEntry> {
  readonly bidi: BrowsingContext.BrowsingContext
  readonly context: ContextEntry
  /** The page: itself for a top-level context. */
  readonly page: NavigableEntry
  closing: L1Target.CloseReason | undefined
  /**
   * A close that runs `beforeunload` was sent and its prompt, if any, hasn't refused it: the context's end is the
   * command's, with its reason, unless its context was removed, whose end stays its own. Kept apart from `closing`,
   * which refuses declarations, since the page stays usable until the prompt is answered.
   */
  closeRequested: L1Target.PageClosed | undefined
  document: DocumentEntry | undefined
  /**
   * Realms created for the next document, before it commits: replacement main realms, and the sandboxes held with
   * them, including a same-name sandbox that arrives before the main realm.
   */
  readonly pendingRealms: Array<RealmEntry>
  /**
   * The traversal eligible to observe a restoration, from command issuance until its own navigation ends or it is
   * cancelled.
   */
  restoring: {
    readonly navigation: PageNavigation.Id
    readonly arrived: (realm: RealmEntry) => void
    /** Only events received before this reply may claim the same-document traversal. */
    readonly sameDocumentThrough?: number | undefined
  } | undefined
  /**
   * Set when a pending restoration is cancelled or its own navigation ends any way but in the same document, since that
   * traversal may still produce a realm, such as a failed navigation's error page; one that ended in the same document
   * leaves it unset. Only an observed commit resets this ambiguity.
   */
  restorationAmbiguous: boolean
  /** Traversal commands awaiting replies or their observation drain, including invalidated owners. */
  readonly traversalCommands: Set<PageNavigation.Id>
  /** Navigations started by a command that the browser hasn't announced yet, oldest first. */
  readonly expected: Kit.Expectations
  /** Commands awaiting replies; unknown error commits wait for their navigation identities. */
  readonly navigationCommands: Set<PageNavigation.Id>
  /** Completed when a command's navigation ends, so the command stops waiting on a reply that may never come. */
  readonly commandEnds: Map<PageNavigation.Id, Deferred.Deferred<void>>
  readonly commandNavigations: Map<string, Kit.Expected>
  /** Only unresolved terminal correlation waits; observation and other lifecycle events never wait behind it. */
  readonly pendingTerminals: Array<{
    readonly kind: "commit" | "failure" | "abort"
    readonly params: BrowsingContext.NavigationInfo
    readonly document?: L1Target.DocumentId | undefined
    readonly rejected?:
      | (Kit.Expected & { readonly bidi?: string | undefined; readonly aliases?: ReadonlySet<string> | undefined })
      | undefined
  }>
  /** The last failure can still install its error document. */
  failedNavigation:
    | (Kit.Expected & { readonly bidi?: string | undefined; readonly aliases?: ReadonlySet<string> | undefined })
    | undefined
  readonly navigations: Map<string, NavigationEntry>
  /**
   * Document requests that arrived under a wire identity before that identity's `navigationStarted`, by identity,
   * with the URLs of their hops: the navigation it starts takes them as its own.
   */
  readonly earlyDocumentRequests: Map<string, { readonly request: RequestEntry; readonly urls: Set<string> }>
  /** The documents it had, by URL: what a restore from the back/forward cache restores. */
  readonly past: Map<string, L1Target.DocumentId>
  /**
   * For a new top-level tab whose scripts-off switch is being confirmed: done once the confirmation has decided, and
   * a defect naming the switch when it found scripts on. `createPage` waits on it.
   */
  confirmation?: Deferred.Deferred<void> | undefined
  /** Whether the last finished write of this tab's scripts switch, through Firefox's privileged channel, set it on. */
  scriptsWritten?: boolean | undefined
}

/** A reload past the cache holding its page's cache bypassed: its navigation once expected, and its document once committed. */
export interface CacheHold {
  navigation: PageNavigation.Id | undefined
  document: L1Target.DocumentId | undefined
}

export interface DocumentEntry {
  readonly id: L1Target.DocumentId
  readonly navigable: NavigableEntry
  url: string
  generation: number
  /** The navigation that created it, whose readiness events are this document's. */
  navigation: string | undefined
  committedAt?: number | undefined
  /** Correlated wire identities and their start bounds, retained for this document's readiness. */
  navigationStarts?: ReadonlyMap<string, number> | undefined
  readonly realms: Set<RealmEntry>
  hadMainRealm: boolean
  complete: boolean
}

export interface RealmEntry extends Kit.RealmNode {
  readonly bidi: Script.Realm
  readonly navigable: NavigableEntry | undefined
  /** A dedicated worker's owner: the realm that started it. */
  readonly owner?: RealmEntry | undefined
  readonly world: Adapter.World
  readonly origin: string
}

export interface NavigationEntry extends Kit.NavigationNode {
  /** Start timestamps for the wire identities currently correlated with this logical navigation. */
  readonly starts: Map<string, number>
  readonly bidi: string
  readonly navigable: NavigableEntry
  readonly url: string
  readonly sameDocument: boolean
  /** A move through history, which may restore a document from the back/forward cache. */
  readonly traversal: boolean
  documentHop: NetworkRequest.HopId | undefined
  /** Where it has gone, normalized: its URL and each hop of its document request, redirects included. */
  readonly destinations: Set<string>
  status: number | undefined
  /**
   * Its document request's error, kept while its navigate or reload command is unanswered: Firefox is still
   * running the navigation then, and it ends at its error page's commit, its `navigationFailed`, or the command's
   * reply, whichever comes first.
   */
  fetchFailed?: string | undefined
  /** Its document request was aborted. */
  documentAborted?: boolean | undefined
  /** Its identity committed the error page of an earlier navigation, whose document it is. */
  committedOthersErrorPage?: boolean | undefined
}

export interface HeldChallenge {
  readonly facts: ReadonlyArray<Adapter.Fact>
  readonly target: string | undefined
  /** Set once `network.authRequired` arrives for this challenge, so a pending round trip leaves it to the auth answer. */
  authRequired: boolean
}

export interface RequestEntry {
  credentialsAttempted?: boolean | undefined
  /**
   * The current hop's 401 or 407 with a challenge, and its sizes and timing, held while credentials may still answer
   * it: until a round trip shows no challenge or retry followed (when no credentials could be cached for its target),
   * the challenge is answered without credentials, the hop ends, or its page ends; a retry under the same id and
   * redirect count, which credentials bring, drops it.
   */
  challenge?: HeldChallenge | undefined
  /**
   * The target of a challenge already reported for this hop: if Firefox still retries the hop anyway (for example,
   * from credentials cached outside Strider), the target is remembered so a wrong guess happens at most once per
   * target.
   */
  releasedChallengeTarget?: string | undefined
  terminalRedirect: boolean
  readonly id: NetworkRequest.Id
  readonly bidi: Network.Request
  redirects: number
  hop: NetworkRequest.HopId
  readonly context: ContextEntry | undefined
  readonly navigable: NavigableEntry | undefined
  /** For a document request, its navigation; one that arrived before its navigation's start takes it at the start. */
  navigation: NavigationEntry | undefined
  /** How the current hop started, from its `network.beforeRequestSent`, which its later phases' snapshots read. */
  cause: Option.Option<NetworkRequest.Cause>
  /** The current hop's completion; a successor gets a fresh latch. */
  finished: Deferred.Deferred<void, string>
  /** A route fulfilled it, which Firefox reports as an ordinary response. */
  fulfilled: boolean
  /**
   * Each hop's request body size, `null` where Firefox doesn't say: a request's data is its first body, which a
   * hop that sent none still answers with (QUIRKS.md, Q183).
   */
  readonly bodySizes: Array<number | null>
}

export type Phase = "request" | "response" | "auth"

/** Reports a hop's held challenge as its response: nothing will send the request again with credentials. */
export const settleChallenge = (state: State, request: RequestEntry | undefined) => {
  if (request?.challenge === undefined) return
  const challenge = request.challenge
  request.challenge = undefined
  request.releasedChallengeTarget = challenge.target
  for (const fact of challenge.facts) state.buffer.emit(fact)
}

/** Target key for an HTTP 401 origin challenge. */
export const originCredentialTarget = (url: string): string | undefined => {
  const origin = URL.parse(url)?.origin
  return origin === undefined || origin === "null" ? undefined : `origin:${origin}`
}

/** Target key for an HTTP 407 proxy challenge. */
export const proxyCredentialTarget = (context: ContextEntry | undefined): string =>
  context?.proxy === undefined ? "proxy" : `proxy:${Proxy.endpoint(context.proxy)}`

/** Records that Firefox may hold cached credentials for `target` in `context` (and browser-wide for a known proxy). */
export const rememberCredentialTarget = (
  state: State,
  context: ContextEntry | undefined,
  target: string | undefined
): void => {
  if (target === undefined) return
  if (context !== undefined) {
    context.credentialTargets ??= new Set()
    context.credentialTargets.add(target)
  }
  if (target.startsWith("proxy:")) state.authenticatedProxies.add(target)
}

/** Whether Firefox may already hold cached credentials for `target` in `context`. */
export const hasCredentialTarget = (
  state: State,
  context: ContextEntry | undefined,
  target: string | undefined
): boolean => {
  if (target === undefined) return false
  if (context?.credentialTargets?.has(target) === true) return true
  return target.startsWith("proxy:") && state.authenticatedProxies.has(target)
}

/** Records the origin when a URL carries `user:pass` credentials that Firefox may cache. */
export const rememberUrlCredentials = (
  state: State,
  context: ContextEntry | undefined,
  url: string
): void => {
  const parsed = URL.parse(url)
  if (parsed === null || parsed.origin === "null" || (parsed.username === "" && parsed.password === "")) return
  rememberCredentialTarget(state, context, `origin:${parsed.origin}`)
}

export type ObligationEntry =
  | {
    readonly _tag: "PausedRequest"
    readonly id: Adapter.ObligationId
    readonly request: Network.Request
    readonly phase: Phase
    /** The headers it was sent with, which a new body's `Content-Length` replaces one of. */
    readonly headers: ReadonlyArray<Network.Header>
    /** For a later hop of a redirect chain: the header change an earlier hop's continue made, which it carries. */
    readonly carried: Kit.HeaderChange | undefined
    /** The URL it was paused at. */
    readonly url: string
    /** Whether it loads a document into a navigable, the only request Firefox sends on to a new URL intact. */
    readonly navigation: boolean
    readonly context: ContextEntry | undefined
    readonly authTarget?: string | undefined
  }
  | {
    readonly _tag: "Prompt"
    readonly id: Adapter.ObligationId
    readonly prompt: Dialog.PromptId
    readonly context: BrowsingContext.BrowsingContext
    readonly beforeUnload: boolean
  }
  | {
    readonly _tag: "FileChooser"
    readonly id: Adapter.ObligationId
    readonly context: BrowsingContext.BrowsingContext
    readonly element: Script.SharedId | undefined
  }

export interface InterceptEntry {
  readonly registration: Adapter.RegistrationId
  readonly bidi: Network.Intercept
  readonly scope: Adapter.DeclarationScope
  readonly globs: ReadonlyArray<RegExp>
  readonly phases: ReadonlyArray<Phase>
}

export interface DownloadEntry {
  readonly id: Download.Id
  path: string | undefined
  /** Whether BiDi reported its end. */
  ended: boolean
  /** What finds it in Firefox's download list: its tab's BiDi id, its URL and start time, and its folder. */
  readonly context: BrowsingContext.BrowsingContext
  readonly url: string
  readonly timestamp: number
  /** The folder Strider told Firefox to put it in, if any. */
  readonly folder: string | undefined
}

export interface HandleEntry {
  readonly handle: Script.Handle
  readonly realm: Script.Realm
}

// ── The state ─────────────────────────────────────────────────────────────────────────────────────────────

export interface State extends Kit.Ending {
  readonly proxyBindings: Map<string, {
    readonly credentials: Adapter.ProxyOptions["credentials"]
    pending: number
    retained: boolean
  }>
  /** Known proxy endpoints (`proxy:<endpoint>`) Firefox may hold cached credentials for across user contexts. */
  readonly authenticatedProxies: Set<string>
  /** Connection-owned declaration cleanup can finish after its caller stops waiting. */
  readonly cleanupScope: Scope.Scope
  readonly options: Adapter.ConnectOptions
  readonly ids: Kit.Ids
  readonly buffer: Kit.FactBuffer
  readonly control: ProtocolClient.FoldControl
  /** The connection's one session, once the client is made: the fold never needs it. */
  readonly root: () => ProtocolClient.Session
  /** Sends a command on the session. */
  readonly send: <M extends string, P, A>(
    command: Protocol.Command<M, P, A>
  ) => Effect.Effect<A, Protocol.ProtocolError>
  readonly registry: Declarations.Registry
  readonly defaultContext: UserContext.Id
  readonly contexts: Map<UserContext.Id, ContextEntry>
  readonly contextsByBidi: Map<string, ContextEntry>
  readonly navigables: Map<string, NavigableEntry>
  /**
   * The context, and its origin and size, that a page's pointer input naming no frame went to when a button was
   * pressed, until every button is up; the mouse input between goes there too, while it lasts.
   */
  readonly mouseCapture: Map<L1Target.NavigableId, import("./input.ts").PointerTarget>
  /** The same for a touch, from its start until it ends or is canceled. */
  readonly touchCapture: Map<L1Target.NavigableId, import("./input.ts").PointerTarget>
  /**
   * The context each page's last mouse event went to, until the page ends. The next one that goes to another first
   * moves the pointer out of each frame of another origin it leaves, and into each it enters (`crossFrames`).
   */
  readonly pointerIn: Map<L1Target.NavigableId, NavigableEntry>
  readonly navigablesById: Map<L1Target.NavigableId, NavigableEntry>
  /**
   * Navigable ids given out before their navigable is known: an attached browser can list a popup before the page
   * or frame that opened it, so the popup names its opener by the id that page or frame then takes, held while a
   * popup that names it is open.
   */
  readonly reservedIds: Map<
    string,
    { readonly id: L1Target.NavigableId; readonly popups: Set<L1Target.NavigableId> }
  >
  /** Why each page that ended did, for an operation that names it after. */
  readonly endedPages: Map<L1Target.NavigableId, L1Target.CloseReason>
  readonly documents: Map<L1Target.DocumentId, DocumentEntry>
  readonly realms: Map<string, RealmEntry>
  readonly realmsById: Map<L1Target.RealmId, RealmEntry>
  /** The page of each dedicated worker, from its owner. */
  readonly workerPages: Map<RealmEntry, NavigableEntry>
  readonly navigations: Map<string, NavigationEntry>
  readonly requests: Map<string, RequestEntry>
  readonly hops: Map<NetworkRequest.HopId, RequestEntry>
  /** Retires a finished request by its BiDi id: finished requests stay answerable while there is room (Q177). */
  readonly retire: (key: string) => void
  readonly obligations: Map<Adapter.ObligationId, ObligationEntry>
  readonly downloads: Map<string, DownloadEntry>
  readonly downloadsById: Map<Download.Id, DownloadEntry>
  readonly handles: Map<Adapter.HandleId, HandleEntry>
  readonly intercepts: Map<Adapter.RegistrationId, InterceptEntry>
  /** The header change a route's continue made to a request, which each later hop of its redirects carries. */
  readonly carried: Map<Network.Request, Carry.Entry>
  /** The intercept pausing every request of a page with a carried change, by its top-level context (`""`: none). */
  readonly carryIntercepts: Map<string, Network.Intercept>
  /** Serializes adding and removing those intercepts. */
  readonly carryLock: Semaphore.Semaphore
  /** Body collections' data collectors. */
  readonly collectors: Map<Adapter.RegistrationId, Network.Collector>
  /** A request data collector for each intercept with a request phase, so a route can read a body. */
  readonly requestCollectors: Map<Adapter.RegistrationId, Network.Collector>
  /** Permissions granted or denied, by context, as `[origin, name]` JSON: BiDi has no reset, so they are set back. */
  readonly granted: Map<UserContext.Id, Set<string>>
  /**
   * The preload scripts whose removal Firefox never answered, so may still be registered: each reconciliation sends
   * their removal again.
   */
  unconfirmedPreloads: ReadonlyArray<Script.PreloadScript>
  /** The preload scripts registered, in order. */
  preloads: ReadonlyArray<
    {
      readonly script: Script.PreloadScript
      readonly declaration: Adapter.RegistrationId
      readonly owners?: ReadonlyArray<Adapter.RegistrationId>
    }
  >
  /** Contexts reported now existed before the connection: they are adopted. */
  adopting: boolean
  /** Firefox's privileged channel, found at connect when the launch named `allowSystemAccess`. */
  systemAccess: SystemAccess.Status
  /** Firefox's privileged channel for canceling downloads, checked apart from the scripts switch's. */
  downloadAccess: SystemAccess.Status
  /**
   * The cache behavior last set: the session's, and each page's where it differs from it, by browsing context.
   * Setting the session's clears every page's. Its lock keeps one change at a time, each reading the registry
   * once the one before it has been sent.
   */
  readonly cache: {
    /** The session's setting; `"unknown"` while a command that sets it is unanswered or failed */
    bypass: boolean | "unknown"
    /** Each page's own setting where it differs from the session's, or is `"unknown"` as `bypass` is */
    readonly pages: Map<string, boolean | "unknown">
    /**
     * The reload past the cache that holds each page's cache bypassed, by page, until its navigation's document
     * loads, the navigation ends otherwise or is replaced, the page closes, or the reload is interrupted
     */
    readonly reloads: Map<string, CacheHold>
    /** How many holds have ended, and through which of them the cache behavior they leave is known in force */
    ended: number
    restored: number
    readonly lock: Semaphore.Semaphore
  }
}

/** A connection's empty state, with its default context mapped to BiDi's `"default"`. */
export const make = (options: {
  readonly cleanupScope: Scope.Scope
  readonly connect: Adapter.ConnectOptions
  readonly ids: Kit.Ids
  readonly buffer: Kit.FactBuffer
  readonly control: ProtocolClient.FoldControl
  readonly root: () => ProtocolClient.Session
}): State => {
  const requests = new Map<string, RequestEntry>()
  const hops = new Map<NetworkRequest.HopId, RequestEntry>()
  const defaultContext: ContextEntry = {
    id: options.ids.userContext(),
    bidi: "default" as BrowserBidi.UserContext,
    removing: false
  }
  const state: State = {
    proxyBindings: new Map(),
    authenticatedProxies: new Set(),
    cleanupScope: options.cleanupScope,
    options: options.connect,
    ids: options.ids,
    buffer: options.buffer,
    control: options.control,
    root: options.root,
    send: (command) => Protocol.on(command, options.root()),
    registry: Declarations.make(),
    defaultContext: defaultContext.id,
    contexts: new Map([[defaultContext.id, defaultContext]]),
    contextsByBidi: new Map([[defaultContext.bidi, defaultContext]]),
    navigables: new Map(),
    navigablesById: new Map(),
    reservedIds: new Map(),
    mouseCapture: new Map(),
    touchCapture: new Map(),
    pointerIn: new Map(),
    endedPages: new Map(),
    documents: new Map(),
    realms: new Map(),
    realmsById: new Map(),
    workerPages: new Map(),
    navigations: new Map(),
    requests,
    hops,
    retire: Retired.make((key: string) => {
      const request = requests.get(key)
      // A completed redirect may have resumed since it entered the retirement queue.
      if (request === undefined || !Deferred.isDoneUnsafe(request.finished)) return
      requests.delete(key)
      for (let hop = 0; hop <= request.redirects; hop++) hops.delete(options.ids.hop(request.id, hop))
      // A document request whose navigation never started leaves with it, whatever the navigable does next
      const early = request.navigable?.earlyDocumentRequests
      if (early !== undefined) {
        for (const [bidi, entry] of early) if (entry.request === request) early.delete(bidi)
      }
      // A redirect a fetch doesn't follow completes as a followed one does, so its carried change ends here
      Carry.drop(state, key)
    }),
    obligations: new Map(),
    downloads: new Map(),
    downloadsById: new Map(),
    handles: new Map(),
    intercepts: new Map(),
    carried: new Map(),
    carryIntercepts: new Map(),
    carryLock: Semaphore.makeUnsafe(1),
    collectors: new Map(),
    requestCollectors: new Map(),
    granted: new Map(),
    preloads: [],
    unconfirmedPreloads: [],
    adopting: true,
    systemAccess: SystemAccess.notAllowed,
    downloadAccess: SystemAccess.notAllowed,
    cache: { bypass: false, pages: new Map(), reloads: new Map(), ended: 0, restored: 0, lock: Semaphore.makeUnsafe(1) }
  }
  return state
}

/** What a fold handler gets beside the event's params: every event is the one session's. */
export interface Event {
  readonly received?: number | undefined
  readonly state: State
}

// ── Keys ──────────────────────────────────────────────────────────────────────────────────────────────────

export const navigableOf = (state: State, context: string | null | undefined) =>
  context === null || context === undefined ? undefined : state.navigables.get(context)

export const networkContextOf = (
  state: State,
  params: { readonly userContext?: string | null | undefined; readonly context?: string | null | undefined },
  request?: RequestEntry | undefined
): ContextEntry | undefined =>
  (params.userContext != null ? state.contextsByBidi.get(params.userContext) : undefined) ??
    navigableOf(state, params.context)?.context ??
    request?.context ??
    request?.navigable?.context

/**
 * Why a page is closing, once something closes it: a close command's, or its context's removal. A page that closes
 * itself, by script, has no reason until its context is destroyed.
 */
export const closingReason = (state: State, page: NavigableEntry): L1Target.CloseReason | undefined =>
  page.closing ?? (page.context.removing
    ? new L1Target.PageClosed({ by: "userContextRemoved" })
    : page.closeRequested ?? state.browserEnd)

/** Why a realm's page is closing, or its browser, for a call that fails before the realm is seen to end. */
export const closingOf = (state: State, realm: RealmEntry) => (): L1Target.CloseReason | undefined =>
  realm.navigable === undefined ? state.browserEnd : closingReason(state, realm.navigable.page)

/** Where a navigable sits, for the declarations registry. */
export const placement = (navigable: NavigableEntry): Declarations.Placement => ({
  page: navigable.page.id,
  context: navigable.context.id
})

/** The contexts or user contexts a scope names, as BiDi's commands take them; the browser's names neither. */
export const scopeParams = (
  state: State,
  scope: Adapter.DeclarationScope
): {
  readonly userContexts?: ReadonlyArray<BrowserBidi.UserContext>
  readonly contexts?: ReadonlyArray<BrowsingContext.BrowsingContext>
} => {
  switch (scope._tag) {
    case "Browser":
      return {}
    case "UserContext":
      return { userContexts: [state.contexts.get(scope.context)?.bidi ?? ("default" as BrowserBidi.UserContext)] }
    case "Page":
      return { contexts: [state.navigablesById.get(scope.page)?.bidi ?? ("" as BrowsingContext.BrowsingContext)] }
  }
}

// ── Lookups: an id this connection minted that ended is Gone, any other Foreign ───────────────────────────

const pageGone = (state: State, id: L1Target.NavigableId) =>
  Kit.gone({ _tag: "Page", id }, state.endedPages.get(id) ?? new L1Target.Vanished({}))

/** A page or a frame. */
export const navigableById = (
  state: State,
  id: L1Target.NavigableId
): Effect.Effect<NavigableEntry, Adapter.AdapterError> =>
  Kit.lookup(
    state.ids,
    state.navigablesById,
    id,
    () =>
      state.endedPages.has(id) ? pageGone(state, id) : Kit.gone({ _tag: "Frame", id }, new L1Target.FrameDetached({})),
    (navigable) => !navigable.removed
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
    state.realmsById,
    id,
    () => Kit.gone({ _tag: "Realm", id }, new L1Target.RealmDestroyed({})),
    (realm) => !realm.ended
  )

/** Forget credentials when the connection ends; Firefox's cache binding is not a context-scoped resource. */
export const releaseProxy = (state: State): void => {
  state.proxyBindings.clear()
  state.authenticatedProxies.clear()
  for (const context of state.contexts.values()) {
    context.proxy = undefined
    context.proxyAttempts?.clear()
  }
}
