/**
 * The BiDi adapter's state: its tables from BiDi's ids to L1's, and the kit's pieces, in one object every module of
 * the adapter takes (`adapterKit.ts`).
 *
 * Identity: user contexts are keyed by BiDi's user context (`"default"` for the default one), navigables by their
 * browsing context, realms by BiDi's realm, navigations by BiDi's navigation id (or one made up for a navigation
 * BiDi gives none), requests by BiDi's request id. Every event arrives on the connection's one session.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import * as Hash from "effect/Hash"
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
import * as NetworkResponse from "../../NetworkResponse.ts"
import type * as PageNavigation from "../../PageNavigation.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as L1Target from "../../Target.ts"
import type * as UserContext from "../../UserContext.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as Declarations from "../declarations.ts"
import * as ProtocolClient from "../protocolClient.ts"
import type * as RequestSizes from "../requestSizes.ts"
import * as Retired from "../retired.ts"
import * as SetupWait from "../setupWait.ts"
import * as WorldNames from "../worldNames.ts"
import * as Carry from "./carry.ts"
import type * as Input from "./input.ts"
import type * as SubframeTraversal from "./subframeTraversal.ts"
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
  readonly id: UserContext.Id
  /** BiDi's id: `"default"` for the default context. */
  readonly bidi: BrowserBidi.UserContext
  removing: boolean
  lifecycleLock?: Semaphore.Semaphore | undefined
}

export interface NavigableEntry extends Kit.NavigableNode<NavigableEntry> {
  readonly bidi: BrowsingContext.BrowsingContext
  readonly context: ContextEntry
  /** The page: itself for a top-level context. */
  readonly page: NavigableEntry
  closing: L1Target.CloseReason | undefined
  /**
   * Set while a forced close is checking `lastTab` / opening a spare blank tab before sending `browsingContext.close`,
   * so `lastTab` and `declare.ts` see the pending close without attributing an independent page end to `"command"`.
   */
  closePreparing?: boolean | undefined
  /**
   * Count of `runBeforeUnload: true` closes running `prepareClose` before sending `browsingContext.close`: visible to
   * `lastTab` and blank-tab reclamation without attributing an external end to `"command"` or skipping declarations.
   */
  promptPreparing?: number | undefined
  /** Serializes forced closes so concurrent calls send one close and keep the first reason. */
  closeLock?: Semaphore.Semaphore | undefined
  /** Set once `browsingContext.close` has answered, while the context's end event is still pending. */
  closeConfirmed?: boolean | undefined
  /**
   * A close that runs `beforeunload` was sent and its prompt, if any, hasn't refused it: the context's end is the
   * command's, with its reason, unless its context was removed, whose end stays its own. Kept apart from `closing`,
   * which refuses declarations, since the page stays usable until the prompt is answered.
   */
  closeRequested: L1Target.PageClosed | undefined
  /** Active `runBeforeUnload` close requests in arrival order, with `closeRequested` kept synced to `[0]`. */
  closeRequests?: Array<L1Target.PageClosed> | undefined
  /** The commands' navigations still to start as the first of those closes was requested. */
  closeAfter?: ReadonlySet<PageNavigation.Id> | undefined
  document: DocumentEntry | undefined
  /** What the page has reported of its and its frames' messages, across their documents: on a page's own entry. */
  messages?: Partial<Record<MessageKind, MessageTally>> | undefined
  /**
   * Realms held off `document.realms`: replacement main realms and their sandboxes awaiting the next commit,
   * same-name sandboxes waiting on an existing live sandbox, and mismatched-origin realms (such as a late
   * cross-process sandbox) kept out of unrelated documents until their own commit, `script.realmDestroyed`, or
   * promotion by `reclaimPendingSandboxes`.
   */
  readonly pendingRealms: Array<RealmEntry>
  /**
   * The navigation eligible to observe a restoration, until it ends or the record is cancelled: a traversal command's,
   * from its issuance, or a cross-document navigation the page's own frame started any other way (`byPage`).
   */
  restoring: {
    /** Of a page's own navigation, changed to the traversal's where the restore supersedes that navigation. */
    navigation: PageNavigation.Id
    /** Gives way to commands, and leaves nothing ambiguous as it ends: no traversal of Strider's is to be heard from. */
    readonly byPage?: boolean | undefined
    /**
     * While a new realm is being asked whether its document was restored, keeps `then` to run after the answer, and
     * returns true.
     */
    readonly afterAnswer?: ((then: () => void) => boolean) | undefined
    readonly arrived: (realm: RealmEntry) => void
    /** A successful traversal claims a held history update only if it was received before this reply. */
    readonly sameDocumentThrough?: number | undefined
    /** Set once the reply has settled the history updates held for it. */
    readonly answered?: boolean | undefined
    /** Firefox stopped waiting for the traversal before it was done, so later updates may still be its own. */
    readonly timedOut?: boolean | undefined
    /** Takes a history update that may be the traversal's: holds it, or judges it by its URL after a `timeout`. */
    readonly offer?: ((update: HistoryUpdate) => void) | undefined
    /** Applies the held updates to the current document as the page's own. */
    readonly disown?: (() => void) | undefined
    /** What the page's iframes do meanwhile, where it had any as the command was sent. */
    readonly frames?: SubframeTraversal.Watch | undefined
    /** What the restored page's document reported before it was committed. */
    readonly held: Array<HeldEvent>
    /** The page's frames created since the browser replaced its document, which the restored document keeps. */
    readonly created: Set<NavigableEntry>
    /** The frames that ended during the restore, which a tree read before then may still list. */
    readonly destroyed: Set<string>
    /** Releases what is held, as the restoration ends without committing it. */
    readonly release: () => void
    /** Set when the traversal's own navigation ended in the same document. */
    keptDocument?: boolean | undefined
  } | undefined
  /**
   * Set when a pending restoration is cancelled or its own navigation ends any way but in the same document, since that
   * traversal may still produce a realm, such as a failed navigation's error page; one that ended in the same document
   * leaves it unset. Only an observed commit resets this ambiguity.
   */
  restorationAmbiguous: boolean
  /**
   * Set when a `navigate` or `reload` command ends via caller interruption or a non-`Unsupported` error reply without
   * positive stayed-document evidence and when neither `navigations` nor `commandNavigations` holds that command's
   * navigation (a reply-bound command already blocks reclamation via `commandNavigations` until its bound navigation
   * resolves), since the browser may still commit that navigation and produce a destination sandbox after the
   * command's tracking is gone. Blocks `reclaimPendingSandboxes` (not `regainWindow`) until an observed `commit` or
   * `removeNavigable` resets it.
   */
  navigationAmbiguous: boolean
  /** Traversal commands awaiting replies or their observation drain, including invalidated owners. */
  readonly traversalCommands: Set<PageNavigation.Id>
  /** Navigations started by a command that the browser hasn't announced yet, oldest first. */
  readonly expected: Kit.Expectations
  /** Commands awaiting replies; unknown error commits wait for their navigation identities. */
  readonly navigationCommands: Set<PageNavigation.Id>
  /**
   * Navigate commands in the order they were sent, kept while the command awaits its reply or its navigation waits to
   * start (`expected` or `commandNavigations`).
   */
  readonly sentCommands: Array<PageNavigation.Id>
  /**
   * Where each command's error reply was received, marked as it is read, before the events ahead of it are folded: a
   * start received later is not that command's.
   */
  readonly errorReplies: Map<PageNavigation.Id, number>
  /**
   * When each navigate and reload command was written, by this machine's clock: infinity until it is. A load stamped
   * before that isn't the command's.
   */
  readonly sentAt: Map<PageNavigation.Id, number>
  /** Completed when a command's navigation ends, so the command stops waiting on a reply that may never come. */
  readonly commandEnds: Map<PageNavigation.Id, Deferred.Deferred<void>>
  readonly commandNavigations: Map<
    string,
    Kit.Expected & {
      readonly received?: number | undefined
      /** Its start was already reported, under the navigation it was handed over from. */
      readonly announced?: boolean | undefined
    }
  >
  /** Only unresolved terminal correlation waits; observation and other lifecycle events never wait behind it. */
  readonly pendingTerminals: Array<{
    readonly kind: "commit" | "failure" | "abort"
    readonly params: BrowsingContext.NavigationInfo
    readonly document?: L1Target.DocumentId | undefined
    /** A failure's or abort's: the navigate commands waiting to start as it was received (`waitingCommands`). */
    readonly waiting?: ReadonlyArray<PageNavigation.Id> | undefined
    readonly rejected?:
      | (Kit.Expected & { readonly bidi?: string | undefined; readonly aliases?: ReadonlySet<string> | undefined })
      | undefined
  }>
  /** The last failure can still install its error document. */
  failedNavigation:
    | (Kit.Expected & {
      readonly bidi?: string | undefined
      readonly aliases?: ReadonlySet<string> | undefined
      /** When it first started (`NavigationEntry.startedAt`). */
      readonly startedAt?: number | undefined
    })
    | undefined
  readonly navigations: Map<string, NavigationEntry>
  /**
   * The last load a waiting command replaced, until the next cross-document navigation starts: Firefox can commit its
   * document, once, under an identity with no start received, or under the identity of the navigation that replaced
   * it (`NavigationEntry.displacedBy`), and label its late document requests with another's. It can have taken over
   * from an older one (`NavigationEntry.tookOver`).
   */
  replaced: NavigationEntry | undefined
  /**
   * The last earlier load's document committed under an identity with no start received, while a command waited:
   * Firefox may have dropped that command's load for it.
   */
  stale: {
    readonly bidi: string
    /** The earlier load, which supersedes the command. */
    readonly by: PageNavigation.Id
    readonly document: L1Target.DocumentId
    /** The page has answered since the document loaded, with no start: none is coming. */
    dropped: boolean
  } | undefined
  /**
   * Identities whose start came too late to replace newer work, until they commit or end: a commit under one is still
   * its own.
   */
  readonly droppedStarts: Set<string>
  /** The commands waiting to start whose document request Firefox sent under another navigation's identity. */
  readonly heldCommands: Map<PageNavigation.Id, HeldCommand>
  /**
   * Document requests that arrived under a wire identity before that identity's `navigationStarted`, by identity,
   * with the URLs of their hops: the navigation it starts takes them as its own.
   */
  readonly earlyDocumentRequests: Map<string, { readonly request: RequestEntry; readonly urls: Set<string> }>
  /** Cross-document navigations started on it, counted, so an answer asked before one knows it may be stale. */
  crossDocumentStarts: number
  /** Which of those, by their count, ended leaving its document in place. */
  readonly keptStarts: Set<number>
  /** On a page, how many documents, frames, and realms of its tree have gone. */
  losses: number
  /** The documents it had, by last URL: what a restore from the back/forward cache restores. */
  readonly past: Map<string, PastDocument>
  /** The same documents by the URL their navigation started at, before redirects and the page's own updates. */
  readonly started: Map<string, PastDocument>
  /**
   * For a new top-level tab whose scripts-off switch is being confirmed: done once the confirmation has decided, and
   * a defect naming the switch when it found scripts on. `createPage` waits on it.
   */
  confirmation?: Deferred.Deferred<void> | undefined
  /**
   * Whether this tab's scripts switch is last known to be on through Firefox's privileged channel: set by explicit
   * writes (`applyScriptsSwitch`, `recoverScripts`) and recorded as `false` when observer confirmation
   * (`confirmNewPage`) confirms the observer turned scripts off.
   */
  scriptsWritten?: boolean | undefined
}

/** A reload past the cache holding its page's cache bypassed: its navigation once expected, and its document once committed. */
export interface CacheHold {
  navigation: PageNavigation.Id | undefined
  document: L1Target.DocumentId | undefined
}

/**
 * A document's realm retired by a `NoSuchFrame` rejection while a live same-origin main realm was held pending for an
 * in-flight navigation. Its dedicated workers — including any started while displaced that Firefox still attributes to
 * the realm or an earlier alias — stay open until that navigation resolves: handed to the new main realm if the
 * document stays (`regainWindow`), or ended on commit, navigable removal, explicit `script.realmDestroyed`, or when no
 * pending same-origin main realm remains.
 */
export interface DisplacedRealm {
  readonly bidi: Script.Realm
  /** This realm's own BiDi id plus any prior aliases it carried, indexed in `state.displacedRealms`. */
  readonly bidis: Set<Script.Realm>
  /** This realm's own L1 id plus any prior retired L1 ids it carried, handed to `state.regainedIds` on recovery. */
  readonly ids: Set<L1Target.RealmId>
  readonly document: DocumentEntry
  readonly origin: string
  /** Whether its window, before or since its displacement, has been named as a dedicated worker's owner. */
  hadWorker: boolean
  /** Whether the displaced realm was its document's main-world realm. */
  readonly main: boolean
  /** The dedicated workers it owned that haven't ended. */
  readonly workers: Set<RealmEntry>
}

export type MessageKind = "console" | "javascript"

/** How many times each message of one kind was reported, and heard by each realm that took a window over. */
export interface MessageTally {
  readonly reported: Map<string, number>
  readonly heard: Map<string, number>
}

/** A document a navigable had: what one restoring it takes over. */
export interface PastDocument {
  readonly id: L1Target.DocumentId
  /** Every URL it had. */
  readonly urls: ReadonlySet<string>
}

/** A dedicated worker held until its owner is known (`ownerlessWorkers.ts`). */
export interface OwnerlessWorker {
  readonly realm: Script.Realm
  /** The pages that may own it. */
  readonly candidates: Set<NavigableEntry>
}

export interface DocumentEntry {
  /** The navigation that created it, where one is known. */
  createdById?: PageNavigation.Id | undefined
  readonly id: L1Target.DocumentId
  readonly navigable: NavigableEntry
  url: string
  /**
   * Every URL it has had: the one it committed at, each update's, and for a restored document those of the document
   * it restores. A restored document never seen before has none from before.
   */
  readonly urls: Set<string>
  /** The URL its navigation started at. */
  startUrl: string
  generation: number
  /** The navigation that created it, whose readiness events are this document's. */
  navigation: string | undefined
  committedAt?: number | undefined
  /**
   * Correlated wire identities and their start bounds, retained for this document's readiness, which is judged by the
   * bound alone. An earlier load's document committed under a started navigation's identity has its own load's start.
   */
  navigationStarts?: ReadonlyMap<string, number> | undefined
  readonly realms: Set<RealmEntry>
  /** Realms retired by `NoSuchFrame` while a same-origin replacement main realm was pending. */
  readonly displaced: Set<DisplacedRealm>
  /**
   * Whether a restore from the back/forward cache brought it back, so that a realm joining it may be sent messages the
   * page has reported: the restored page's own document, or that of a frame not yet held when the restored page's tree
   * was added, which can be one a restored frame has just added.
   */
  restored?: boolean | undefined
  /** Whether a main realm of this document was displaced (replacement evidence on commit). */
  displacedMain: boolean
  hadMainRealm: boolean
  /** Reported parsed, since it was committed or last opened again. */
  interactive: boolean
  complete: boolean
  /** Completed once another document replaces it, or its navigable is removed. */
  readonly left: Deferred.Deferred<void>
}

export interface RealmEntry extends Kit.RealmNode {
  readonly bidi: Script.Realm
  /** Prior BiDi realm ids of the same window retired by `regainWindow`, which Firefox still names as worker owners. */
  readonly aliases: Set<Script.Realm>
  /** Prior L1 realm ids of the same window retired by `regainWindow`, indexed in `state.regainedIds` while live. */
  readonly aliasIds: Set<L1Target.RealmId>
  /** The recovered main realm that replaced this realm via `regainWindow`, if any. */
  regainedBy?: RealmEntry | undefined
  readonly navigable: NavigableEntry | undefined
  /** A dedicated worker's owner, which it ends with: the realm that started it, or its window's under a new id. */
  owner?: RealmEntry | undefined
  /** A displaced owner holding this worker open until an in-flight navigation resolves. */
  displacedOwner?: DisplacedRealm | undefined
  /** The dedicated workers it owns that haven't ended. */
  readonly workers: Set<RealmEntry>
  /** Whether it, or an earlier realm id of its window, has been named as a dedicated worker's owner. */
  hadWorker?: boolean | undefined
  /** Whether a commit replaced its document: it stays until Firefox ends it, but takes no more workers. */
  replaced?: boolean | undefined
  /** The messages held while it is pending, checked or recorded as it joins a document (`addWindowRealm`). */
  readonly heldMessages: Map<
    Adapter.Fact,
    { readonly kind: MessageKind; readonly key: string; readonly suppressFrame: boolean }
  >
  /**
   * How it took over a window the page already had, as a restore's new realm or one Firefox gave the same window, so
   * that Firefox sends it messages the page has reported.
   */
  takenOver?: "restored" | "regained" | undefined
  readonly world: Adapter.World
  readonly origin: string
  /** Whether this realm's `RealmAdded` fact has been delivered to the sink (`FactBuffer.onDelivered`). */
  delivered: boolean
}

/**
 * A navigate or reload command's navigation that Firefox hasn't started, though it sent its document request, under
 * the identity of another navigation in flight. It keeps the request, which the navigation takes as it starts.
 */
export interface HeldCommand {
  readonly expected: Kit.Expected
  /** The navigation whose identity the request carried. */
  readonly from: NavigationEntry
  readonly request: RequestEntry
  /** The URLs of the request's hops, normalized. */
  readonly urls: Set<string>
  status?: number | undefined
  /** The request's own failure, which the navigation ends with. */
  fetchFailed?: string | undefined
  /** The request's error when Firefox dropped it, and the navigation with it. */
  dropped?: string | undefined
  /** The error the command failed with, once it has: the navigation is then open until it is seen which page wins. */
  error?: string | undefined
  /** A navigation that committed, or ended for a cause of its own, while this one waited. */
  winner?: PageNavigation.Id | undefined
}

/** The held command whose document request this is, while its navigation hasn't started. */
export const heldBy = (request: RequestEntry): HeldCommand | undefined => {
  for (const held of request.navigable?.heldCommands.values() ?? []) {
    if (held.request === request) return held
  }
  return undefined
}

/** A `historyUpdated` or `fragmentNavigated` as received. */
export interface HistoryUpdate {
  readonly bidi: string | null
  readonly url: string
  readonly via: "fragment" | "historyApi"
  readonly received: number | undefined
}

/** An event held while a page is restored (`restoredEvents.ts`). */
export interface HeldEvent {
  readonly method: string
  readonly params: unknown
  readonly received: number | undefined
}

/**
 * The navigation a request belongs to: the one that took it, or the command's that holds it until it starts.
 */
export const navigationOfRequest = (request: RequestEntry): PageNavigation.Id | undefined =>
  request.navigation?.id ?? heldBy(request)?.expected.id

/** Records a stamp of the browser's clock as it is handled (`State.clock`). */
export const observeStamp = (state: State, stamp: number) => {
  state.clock.least = Math.min(state.clock.least ?? Infinity, Date.now() - stamp)
}

/** Whether what Firefox stamped `stamp` happened before the command `id` was written, so isn't the command's. */
export const stampedBefore = (state: State, navigable: NavigableEntry, id: PageNavigation.Id, stamp: number) => {
  const sentAt = navigable.sentAt.get(id)
  if (sentAt === undefined) return false
  // A launched browser stamps by this machine's clock
  if (state.options.ownership === "launched") return stamp < sentAt
  const { atLeast, least } = state.clock
  return least !== undefined && stamp + Math.max(least, atLeast) < sentAt
}

/**
 * A command's match to a navigation by URL alone, while neither has ended. A load the page starts after the command was
 * sent, but before Firefox handled it, can still be the one matched: a second start at that URL shows it.
 */
export interface Guess {
  readonly expected: Kit.Expected
  /** The identity the command's reply named, read before any start of it: its start takes the command. */
  named?: string | undefined
}

export interface NavigationEntry extends Kit.NavigationNode {
  /** Changes only where its command moves to another navigation (`handOver`). */
  id: PageNavigation.Id
  /** A navigate or reload command took it, and may yet move to another (`handOver`). */
  guess?: Guess | undefined
  /** What it ended with. */
  outcome?: Adapter.NavigationOutcome | undefined
  /** A command whose reply named this load, which had an id of its own: it ends as this one does. */
  adopted?: (Kit.Expected & { readonly announced?: boolean | undefined }) | undefined
  /** When it first started, kept after `starts` is cleared. */
  startedAt?: number | undefined
  /**
   * The load it took over from as it started whose document can still commit: one replaced, one not yet answered
   * for, or the one whose identity its request carried. That one can have taken over from another. Dropped once it
   * commits its own document.
   */
  tookOver?: NavigationEntry | undefined
  /** Start timestamps for the wire identities currently correlated with this logical navigation. */
  readonly starts: Map<string, number>
  readonly bidi: string
  readonly navigable: NavigableEntry
  readonly url: string
  readonly sameDocument: boolean
  /** A move through history, which may restore a document from the back/forward cache. */
  readonly traversal: boolean
  documentHop: NetworkRequest.HopId | undefined
  /** A navigate, reload, or traversal command of Strider's started it. */
  fromCommand: boolean
  /** Where it has gone, normalized: its URL and each hop of its document request, redirects included. */
  readonly destinations: Set<string>
  status: number | undefined
  /**
   * Its document request's error, kept while its navigate or reload command is unanswered: Firefox is still
   * running the navigation then, and it ends at its error page's commit, its `navigationFailed`, or the command's
   * reply, whichever comes first.
   */
  fetchFailed?: string | undefined
  /** Its document request's error when Firefox dropped it: it then ends once its command has failed (`settleDropped`). */
  documentDropped?: string | undefined
  /** The error its navigate or reload command failed with. */
  commandError?: string | undefined
  /** It ended as a download, with no content, or in the same document, which leaves the page's document in place. */
  keptDocument?: boolean | undefined
  /** A cross-document start's number among its navigable's (`crossDocumentStarts`). */
  start?: number | undefined
  /**
   * It is only a commit with no start, which took no command: a start that still comes for its identity shows the
   * commit was an earlier load's.
   */
  commitOnly?: boolean | undefined
  /** Firefox committed its own document, not an earlier load's under its identity. */
  documentCommitted?: boolean | undefined
  /** Its identity committed the error page of an earlier navigation, whose document it is. */
  committedOthersErrorPage?: boolean | undefined
  /**
   * Firefox failed it without a cause, as it does just before naming the navigation that interrupted it, dropped
   * its document request, or completed the response of a `data:` document it may block, so it stays open: until the
   * page answers with none started, or, once one has (`by`), until it is seen which of the two goes on.
   */
  interrupted?: {
    by: NavigationEntry | undefined
    /**
     * What it fails with if nothing replaces it, when a dropped request or its command gave an error, or a completed
     * `data:` response is of a type Firefox blocks.
     */
    error?: string | undefined
    /** `by` restarted, so this one goes when that one ends. */
    lost?: boolean | undefined
  } | undefined
  /** The navigation it overlapped, either way round: Firefox can label one's document request as the other's. */
  overlaps?: NavigationEntry | undefined
  /**
   * The replaced load whose document Firefox committed under this command's identity before the response to the
   * command's own request. The command stays open for its own document, and is superseded by that load if Firefox
   * then drops its request.
   */
  displacedBy?: PageNavigation.Id | undefined
}

export interface HeldChallenge {
  readonly preFacts: ReadonlyArray<Adapter.Fact>
  readonly response: NetworkResponse.NetworkResponse
  /**
   * Set while a response-phase `network.continueResponse` that continued this challenge is still awaiting its reply:
   * completion before the reply reports Firefox's delivered status and headers, while a failure or page close discards
   * it, matching `entry.answering`.
   */
  pendingContinue: boolean
  /**
   * Firefox asked for the hop's credentials and Strider hasn't declined: it is waiting for an answer, or sends the
   * hop again with the ones given, so no document of this hop can commit.
   */
  asked?: boolean | undefined
}

export interface PendingAnswer {
  readonly preFacts: ReadonlyArray<Adapter.Fact>
  readonly response: NetworkResponse.NetworkResponse
}

export interface RequestEntry {
  credentialsAttempted?: boolean | undefined
  /**
   * The current hop's challenged 401 or 407, and its sent headers, sizes and timing, held while credentials may still
   * answer it: until the challenge is answered without credentials, the hop ends, or its page ends; a retry under the
   * same id and redirect count, which credentials bring, drops it.
   */
  challenge?: HeldChallenge | undefined
  terminalRedirect: boolean
  readonly id: NetworkRequest.Id
  readonly bidi: Network.Request
  redirects: number
  hop: NetworkRequest.HopId
  /**
   * The last hop whose response went on to Firefox: as it started, or, held by a route, as the route let it go. A
   * redirect's next hop, or one sent again with credentials, has had none until its own does.
   */
  respondedHop?: NetworkRequest.HopId | undefined
  /** When the browser started the current hop, by its wall clock, in milliseconds since the epoch. */
  wallTime: number
  readonly context: ContextEntry | undefined
  /** The navigable the request started in, as its first hop named it. */
  readonly navigable: NavigableEntry | undefined
  /**
   * The navigable the current hop's `network.beforeRequestSent` named, if Strider knew it then: none for a redirect
   * the browser announces after its frame was removed. The hop's later snapshots attribute it as its sent one does.
   */
  hopNavigable: NavigableEntry | undefined
  /** For a document request, its navigation; one that arrived before its navigation's start takes it at the start. */
  navigation: NavigationEntry | undefined
  /** How the current hop started, from its `network.beforeRequestSent`, which its later phases' snapshots read. */
  cause: Option.Option<NetworkRequest.Cause>
  /** The current hop's completion; a successor gets a fresh latch. */
  finished: Deferred.Deferred<void, string>
  /**
   * A route fulfilled the current hop, which Firefox reports as an ordinary response. A redirect it fulfilled is
   * followed by a hop that goes to the network, so a successor starts unfulfilled.
   */
  fulfilled: boolean
  /** The current hop's header blocks, as its response's start counted them, for a hop that then fails. */
  headerBytes: RequestSizes.HeaderBytes
  /**
   * The response a route's continue reports, from when the command is sent until the browser accepts it or its
   * request goes on, whichever Strider learns first: completion can come before the command's reply.
   */
  answering?: PendingAnswer | undefined
  /**
   * Firefox's `fromCache` for the current hop's response, true for its cache and a service worker alike: where it has
   * no data for such a response's body, the hint mentions the cache.
   */
  fromCache: boolean
  /**
   * Each hop's request body size, `null` where Firefox doesn't say: a request's data is its first body, which a
   * hop that sent none still answers with (QUIRKS.md, Q183).
   */
  readonly bodySizes: Array<number | null>
  /**
   * The last send that carried a body, or one of a size Firefox doesn't say, until that body is given up: Firefox
   * keeps data for a request only then. A redirect or a retry that carries one sets it again.
   */
  heldBody?: Network.RequestData | undefined
}

export type Phase = "request" | "response" | "auth"

/** Reports a hop's held challenge as its response: nothing will send the request again with credentials. */
export const settleChallenge = (
  state: State,
  request: RequestEntry | undefined,
  delivered?: Pick<NetworkResponse.NetworkResponse, "status" | "statusText" | "headers" | "headerFields">
) => {
  if (request?.challenge === undefined) return
  const challenge = request.challenge
  request.challenge = undefined
  for (const fact of challenge.preFacts) state.buffer.emit(fact)
  state.buffer.emit({
    _tag: "ResponseReceived",
    response: delivered === undefined
      ? challenge.response
      : new NetworkResponse.NetworkResponse({ ...challenge.response, ...delivered })
  })
}

/**
 * Whether `response` is a challenged 401 or 407 that Firefox may answer with credentials:
 * 401 with `WWW-Authenticate`, 407 with `Proxy-Authenticate`, or 407 with `WWW-Authenticate` after a prior proxy
 * attempt on this request (Firefox's stale-407 response to an origin challenge).
 */
export const isChallengeResponse = (
  context: ContextEntry | undefined,
  bidiRequest: string,
  response: NetworkResponse.NetworkResponse
): boolean => {
  if (response.status === 401) {
    return response.headerFields.some((header) => header.name.toLowerCase() === "www-authenticate")
  }
  if (response.status === 407) {
    if (response.headerFields.some((header) => header.name.toLowerCase() === "proxy-authenticate")) return true
    return context?.proxyAttempts?.has(bidiRequest) === true &&
      response.headerFields.some((header) => header.name.toLowerCase() === "www-authenticate")
  }
  return false
}

export type ObligationEntry =
  | {
    readonly _tag: "PausedRequest"
    readonly id: Adapter.ObligationId
    readonly request: Network.Request
    readonly phase: Phase
    /** The headers it was sent with, which a new body's `Content-Length` replaces one of. */
    readonly headers: ReadonlyArray<Network.Header>
    /** The body size it was sent with, `null` where Firefox doesn't say. */
    readonly bodySize: number | null
    /** For a later hop of a redirect chain: the header change an earlier hop's continue made, which it carries. */
    readonly carried: Kit.HeaderChange | undefined
    /** The URL it was paused at. */
    readonly url: string
    /** Whether it loads a document into a navigable, the only request Firefox sends on to a new URL intact. */
    readonly navigation: boolean
    readonly context: ContextEntry | undefined
    /**
     * At the response phase, the response as the network gave it, reported once the route decides, with what the
     * route continued it with.
     */
    readonly response: NetworkResponse.NetworkResponse | undefined
    /** At the response phase, the hop's sent headers, sizes, and timing held until the response is reported. */
    readonly preFacts?: ReadonlyArray<Adapter.Fact> | undefined
  }
  | {
    readonly _tag: "Prompt"
    readonly id: Adapter.ObligationId
    readonly prompt: Dialog.PromptId
    readonly context: BrowsingContext.BrowsingContext
    readonly beforeUnload: boolean
    /** A close that runs `beforeunload` raised it, rather than a navigation. */
    readonly closes: boolean
    /** The navigation announced while it was the newest `beforeunload` prompt open on its page. */
    navigation?: NavigationEntry | undefined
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

/** A running screencast: a video recording whose file Firefox finishes only when it is stopped. */
export interface ScreencastEntry {
  /** Its page's browsing context. */
  readonly context: BrowsingContext.BrowsingContext
  /** Stops it, once: a later call waits for the first one's result. */
  readonly stop: Effect.Effect<void>
  /** Fails its file with `error` unless it has settled: the connection ended before it was stopped. */
  readonly lost: (error: Adapter.AdapterError) => void
}

export interface HandleEntry {
  readonly handle: Script.Handle
  readonly realm: Script.Realm
}

// ── The state ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Puts in doubt what a context is recorded to hold, where Firefox may hold other keys than the record says: the
 * modifiers recorded as down, or with `all`, every one recorded.
 */
export const doubt = (held: Input.ContextKeys | undefined, all = false): void => {
  for (const [slot, { state, value }] of held ?? []) {
    if (typeof slot === "string" && (all || state === "down")) held!.set(slot, { value, state: "unknown" })
  }
}

/** A screenshot bound to its page's main document until its native reply (`captureGuard.ts`). */
export interface CaptureGuard {
  readonly page: L1Target.NavigableId
  readonly document: L1Target.DocumentId | undefined
  readonly replaced: (document: L1Target.DocumentId, received: number) => void
}

export interface State extends Kit.Ending {
  readonly proxyBindings: Map<string, {
    readonly credentials: Adapter.ProxyOptions["credentials"]
    pending: number
    retained: boolean
  }>
  /** Connection-owned declaration cleanup can finish after its caller stops waiting. */
  readonly cleanupScope: Scope.Scope
  /** The model's wait for a release on a closing page (`AdapterConnection.closingPages`). */
  closingWait?: Adapter.ClosingWait | undefined
  readonly options: Adapter.ConnectOptions
  readonly ids: Kit.Ids
  /** The names this connection gives its sandboxes on the wire. */
  readonly worlds: WorldNames.WorldNames
  readonly buffer: Kit.FactBuffer
  readonly control: ProtocolClient.FoldControl
  /** What ended restorations held, still to apply. */
  readonly releasedEvents: Array<HeldEvent>
  /** Events about contexts not held, received while a page is restored: any page restored may own them. */
  readonly unknownEvents: Array<HeldEvent>
  /**
   * The dedicated workers announced with no owner while connecting or restoring, until it is known
   * (`ownerlessWorkers.ts`).
   */
  readonly ownerlessWorkers: Map<Script.Realm, OwnerlessWorker>
  /** Set while held events are applied, which are not held again. */
  replaying: boolean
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
  readonly mouseCapture: Map<L1Target.NavigableId, Input.PointerTarget>
  /** The same for a touch, from its start until it ends or is canceled. */
  readonly touchCapture: Map<L1Target.NavigableId, Input.PointerTarget>
  /**
   * The context each page's last mouse event went to, until the page ends. The next one that goes to another first
   * moves the pointer out of each frame of another origin it leaves, and into each it enters (`crossFrames`).
   */
  readonly pointerIn: Map<L1Target.NavigableId, NavigableEntry>
  /**
   * The keys each context was last sent, by page and by the context's BiDi id, which Firefox keeps by the context a
   * command names, so input gives a context the modifiers its events carry, and releases a key where it is down
   * (`dispatchInput`). A key other than a modifier is kept only while it may be down. Kept until the page ends: a frame
   * restored with its page from the back/forward cache brings back the keys it had.
   */
  readonly keysIn: Map<L1Target.NavigableId, Map<string, Input.ContextKeys>>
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
  /** The screenshots in flight, each bound to its page's document. */
  readonly captures: Set<CaptureGuard>
  readonly realms: Map<string, RealmEntry>
  readonly realmsById: Map<L1Target.RealmId, RealmEntry>
  /** Retired BiDi realm ids aliased onto their recovered live window realm (`regainWindow`), cleared when it ends. */
  readonly realmAliases: Map<Script.Realm, RealmEntry>
  /** Retired L1 realm ids whose window was recovered by `regainWindow`, mapped to their live replacement realm. */
  readonly regainedIds: Map<L1Target.RealmId, RealmEntry>
  /** Realms displaced on `NoSuchFrame` during an in-flight navigation, indexed by BiDi realm id and any prior aliases. */
  readonly displacedRealms: Map<Script.Realm, DisplacedRealm>
  /** The page of each dedicated worker, from its owner. */
  readonly workerPages: Map<RealmEntry, NavigableEntry>
  /**
   * What follows each realm the adapter ends, however it ends, with the reason it ended: a host bridge's
   * consumers, which Firefox doesn't always tell with `script.realmDestroyed`.
   */
  readonly realmEnds: Set<(realm: RealmEntry, reason: L1Target.CloseReason) => void>
  /**
   * What follows each `script.realmDestroyed` the fold takes, a held context's too, and one of a realm the model
   * never had: what a host bridge parked for it is forgotten (`contexts.ts`). Not every destruction reaches the fold:
   * a resync's snapshot covers some, and an overload discards queued events.
   */
  readonly realmDestructions: Set<(realm: Script.Realm) => void>
  /** What follows each `browsingContext.contextDestroyed` the fold takes, of a context the model never had too. */
  readonly contextDestructions: Set<(context: string) => void>
  /** Set once the session has ended, for whichever reason: nothing more comes from Firefox. */
  sessionEnded: boolean
  /** The tabs a tree listed that were given up on, never announced, so no later change waits for them. */
  readonly unannounced: Set<string>
  /** What follows each realm a held context claims, once its creation is recorded (`preloads.ts`). */
  readonly realmClaims: Set<(realm: Script.Realm) => void>
  /** What gives a restored realm the channel of each host bridge that reconnects. */
  readonly hostBridges: Set<(realm: RealmEntry) => Effect.Effect<void, Adapter.AdapterError>>
  readonly navigations: Map<string, NavigationEntry>
  readonly requests: Map<string, RequestEntry>
  /**
   * The browser's own requests for a site's icon (`Urls.siteIcon`), by BiDi id, with the context each was made for,
   * until they end or their context is removed, so their redirects and pauses go on unreported too.
   */
  readonly siteIcons: Map<string, string | null>
  readonly hops: Map<NetworkRequest.HopId, RequestEntry>
  /**
   * Retires a request by its BiDi id, once it finishes or its navigable is removed, which Firefox may report no end
   * for: such requests stay answerable while there is room (Q177).
   */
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
  /**
   * A request data collector for each intercept with a request phase, so a route can read a body, and the scope whose
   * requests it keeps.
   */
  readonly requestCollectors: Map<
    Adapter.RegistrationId,
    { readonly collector: Network.Collector; readonly scope: Adapter.DeclarationScope }
  >
  /** The screencasts recording, until each is stopped: closing the browser stops them first. */
  readonly screencasts: Set<ScreencastEntry>
  /** What a launched browser's files, such as a recording's, are read through. */
  readonly fileSystem: FileSystem.FileSystem | undefined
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
  /** Who waits for new pages, which their setup waits for. */
  readonly setupWait: SetupWait.SetupWait
  /**
   * Whether Firefox blocks a page from sending its own tab to most `data:` URLs, as it does by default: a launch
   * reads its preferences, and a running Firefox is taken to.
   */
  blocksDataNavigation: boolean
  /** Firefox's privileged channel, found at connect when the launch named `allowSystemAccess`. */
  systemAccess: SystemAccess.Status
  /** Firefox's privileged channel for canceling downloads, checked apart from the scripts switch's. */
  downloadAccess: SystemAccess.Status
  /**
   * How far a connected browser's clock can be behind this machine's, in milliseconds: the smallest receipt time minus
   * event stamp seen, but no less than a command's reply has shown (`atLeast`).
   */
  readonly clock: { least: number | undefined; atLeast: number }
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
  readonly fileSystem?: FileSystem.FileSystem | undefined
  readonly blocksDataNavigation?: boolean | undefined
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
    cleanupScope: options.cleanupScope,
    options: options.connect,
    ids: options.ids,
    worlds: WorldNames.make(),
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
    keysIn: new Map(),
    endedPages: new Map(),
    documents: new Map(),
    captures: new Set(),
    realms: new Map(),
    realmsById: new Map(),
    realmAliases: new Map(),
    regainedIds: new Map(),
    releasedEvents: [],
    unknownEvents: [],
    ownerlessWorkers: new Map(),
    replaying: false,
    displacedRealms: new Map(),
    workerPages: new Map(),
    realmEnds: new Set(),
    realmDestructions: new Set(),
    contextDestructions: new Set(),
    unannounced: new Set(),
    sessionEnded: false,
    realmClaims: new Set(),
    hostBridges: new Set(),
    navigations: new Map(),
    requests,
    siteIcons: new Map(),
    hops,
    retire: Retired.make((key: string) => {
      const request = requests.get(key)
      // A completed redirect may have resumed since it entered the retirement queue. A removed navigable's request
      // may never finish
      if (request === undefined || !Deferred.isDoneUnsafe(request.finished) && request.navigable?.removed !== true) {
        return
      }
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
    screencasts: new Set(),
    fileSystem: options.fileSystem,
    granted: new Map(),
    preloads: [],
    unconfirmedPreloads: [],
    adopting: true,
    setupWait: SetupWait.make(),
    blocksDataNavigation: options.blocksDataNavigation ?? true,
    systemAccess: SystemAccess.notAllowed,
    downloadAccess: SystemAccess.notAllowed,
    clock: { least: undefined, atLeast: -Infinity },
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

/**
 * How many messages of one kind a page remembers, past which the oldest go, to be reported again if Firefox sends
 * them again. Firefox 158 keeps 1,000 console calls and 250 errors.
 */
export const rememberedMessages = 10_000

/** A message's content as its identity, hashed so that a large one isn't kept. */
export const messageId = (content: ReadonlyArray<unknown>): string => {
  const text = JSON.stringify(content)
  return `${text.length} ${Hash.string(text)}`
}

const tallied = (counts: Map<string, number>, key: string, count: number) => {
  counts.delete(key)
  counts.set(key, count)
  if (counts.size > rememberedMessages) counts.delete(counts.keys().next().value!)
}

/**
 * Records a message the page's `log.entryAdded` is about to report, and says whether to report it. Firefox sends what
 * it keeps for a window again to a realm that takes that window over, `takenOver`, with what the page logged since
 * the window was left mixed in. Messages can share an identity, so the nth copy such a realm hears is new only where
 * the page has reported fewer than n. A new document's own realm, which is not given, is sent nothing it has reported.
 */
export const reportMessage = (
  page: NavigableEntry,
  kind: MessageKind,
  key: string,
  takenOver: Script.Realm | undefined
): boolean => {
  const tally = (page.messages ??= {})[kind] ??= { reported: new Map(), heard: new Map() }
  const known = tally.reported.get(key) ?? 0
  if (takenOver === undefined) {
    tallied(tally.reported, key, known + 1)
    return true
  }
  const heardKey = `${takenOver} ${key}`
  const nth = (tally.heard.get(heardKey) ?? 0) + 1
  tallied(tally.heard, heardKey, nth)
  if (nth <= known) return false
  tallied(tally.reported, key, nth)
  return true
}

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

/**
 * Why `page` has ended or is certain to close; `undefined` while it is open. Its end and the browser's closing are
 * reasons at once, and so is a confirmed close or context removal. An unconfirmed one is read under its lock, which is
 * held until the browser answers: a mark still set then is the reason, and one taken back means reading every mark
 * again, so one set during the wait is waited for too. A close only asked for, which its prompt can refuse, isn't
 * certain. Neither lock is held while waiting for the other, and nothing holding either may run a command through
 * `reportingGone`.
 */
export const certainEnd = (state: State, page: NavigableEntry): Effect.Effect<L1Target.CloseReason | undefined> =>
  Effect.suspend(() => {
    const ended = () => state.endedPages.get(page.id) ?? state.browserEnd
    const over = ended()
    if (over !== undefined) return Effect.succeed(over)
    /** Reads a mark under its lock, and starts over once it has been taken back. */
    const locked = (lock: Semaphore.Semaphore, mark: () => L1Target.CloseReason | undefined) =>
      lock.withPermits(1)(Effect.sync(() => mark() && (ended() ?? mark()))).pipe(
        Effect.flatMap((reason) => reason === undefined ? certainEnd(state, page) : Effect.succeed(reason))
      )
    if (page.closing !== undefined) {
      return page.closeConfirmed === true
        ? Effect.succeed(page.closing)
        : locked(closeLock(page), () => page.closing)
    }
    if (!page.context.removing) return Effect.succeed(undefined)
    const removed = new L1Target.PageClosed({ by: "userContextRemoved" })
    return locked(contextLock(page.context), () => page.context.removing ? removed : undefined)
  })

/**
 * Reports a command's failure as `Gone` where its page, or its element's document, went under it. `own` says it was
 * sent to the page's own browsing context, which is the page, so Firefox knowing no such frame there means the page
 * went. A child frame's context may go while the page lives. That takes `document` alone with it unless the page has
 * ended or its close is certain, as any other refusal does: a close that runs `beforeunload` can still be refused by
 * the page's prompt. While a close or context removal is on its way, it waits to learn whether it succeeds. A missed
 * deadline stays as it is.
 */
export const reportingGone =
  (
    state: State,
    page: NavigableEntry,
    own: boolean,
    document?: L1Target.DocumentId
  ) =>
  <A, R>(effect: Effect.Effect<A, Adapter.AdapterError, R>): Effect.Effect<A, Adapter.AdapterError, R> =>
    Effect.catch(effect, (failure) => {
      if (failure.reason._tag !== "Protocol") return Effect.fail(failure)
      const error = failure.reason.error
      const gone = (reason: L1Target.CloseReason) => Kit.gone({ _tag: "Page", id: page.id }, reason)
      const targetGone = Kit.isTargetGone(error) ||
        (error.reason._tag === "Rejected" && error.reason.reason === "NoSuchFrame")
      if (!targetGone && error.reason._tag !== "Rejected") return Effect.fail(failure)
      if (targetGone) {
        if (own) {
          return Effect.fail(gone(
            state.endedPages.get(page.id) ?? Kit.sessionEndReason(state, error) ?? closingReason(state, page) ??
              new L1Target.PageClosed({ by: "script" })
          ))
        }
        if (
          error.reason._tag === "SessionEnded" &&
          (error.reason.why === "connectionLost" || error.reason.why === "modelUnavailable")
        ) {
          return Effect.fail(gone(state.endedPages.get(page.id) ?? Kit.sessionEndReason(state, error)!))
        }
      }
      return Effect.flatMap(certainEnd(state, page), (certain) =>
        Effect.fail(
          certain !== undefined
            ? gone(certain)
            : targetGone && document !== undefined
            ? Kit.gone({ _tag: "Document", id: document }, new L1Target.DocumentReplaced({}))
            : failure
        ))
    })

/** Held while a context's removal is on its way to Firefox. */
export const contextLock = (context: ContextEntry) => context.lifecycleLock ??= Semaphore.makeUnsafe(1)

/** Serializes forced closes of `navigable` so concurrent calls do not clobber `closing` or send duplicate closes. */
export const closeLock = (navigable: NavigableEntry) => navigable.closeLock ??= Semaphore.makeUnsafe(1)

/** Records an active `runBeforeUnload` close request, keeping the earliest active request in `closeRequested`. */
export const addCloseRequest = (navigable: NavigableEntry, request: L1Target.PageClosed): void => {
  const requests = navigable.closeRequests ??= []
  if (requests.length === 0) navigable.closeAfter = new Set(navigable.expected.list.map((expected) => expected.id))
  requests.push(request)
  navigable.closeRequested = requests[0]
}

/** Removes a failed or interrupted `runBeforeUnload` close request, falling back to the next active one if any. */
export const removeCloseRequest = (navigable: NavigableEntry, request: L1Target.PageClosed): void => {
  const requests = navigable.closeRequests
  if (requests === undefined) {
    if (navigable.closeRequested === request) navigable.closeRequested = undefined
    return
  }
  const index = requests.indexOf(request)
  if (index !== -1) requests.splice(index, 1)
  if (requests.length === 0) navigable.closeRequests = undefined
  navigable.closeRequested = requests[0]
}

/** Clears every pending `runBeforeUnload` close request after a prompt refuses the close. */
export const clearCloseRequests = (navigable: NavigableEntry): void => {
  navigable.closeRequests = undefined
  navigable.closeRequested = undefined
}

/** Why a realm's page is closing, or its browser, for a call that fails before the realm is seen to end. */
export const closingOf = (state: State, realm: RealmEntry) => (): L1Target.CloseReason | undefined =>
  realm.navigable === undefined ? state.browserEnd : closingReason(state, realm.navigable.page)

/** Where a navigable sits, for the declarations registry. */
export const placement = (navigable: NavigableEntry): Declarations.Placement => ({
  page: navigable.page.id,
  context: navigable.context.id
})

/**
 * The contexts or user contexts a scope names, as BiDi's commands take them; the browser's names neither. `undefined`
 * where the scope's page or context has gone: nothing else may be named in its place.
 */
export const scopeParams = (
  state: State,
  scope: Adapter.DeclarationScope
): {
  readonly userContexts?: ReadonlyArray<BrowserBidi.UserContext>
  readonly contexts?: ReadonlyArray<BrowsingContext.BrowsingContext>
} | undefined => {
  switch (scope._tag) {
    case "Browser":
      return {}
    case "UserContext": {
      const context = state.contexts.get(scope.context)
      return context === undefined ? undefined : { userContexts: [context.bidi] }
    }
    case "Page": {
      const page = state.navigablesById.get(scope.page)
      return page === undefined ? undefined : { contexts: [page.bidi] }
    }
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
    () => {
      const recovered = state.regainedIds.get(id)
      const closing = recovered === undefined ? undefined : closingOf(state, recovered)()
      if (closing !== undefined) return Kit.gone({ _tag: "Realm", id }, closing)
      const error = Kit.gone({ _tag: "Realm", id }, new L1Target.RealmDestroyed({}))
      return recovered !== undefined && !recovered.ended ? Adapter.unsent(error) : error
    },
    (realm) => !realm.ended
  )

/** Forget credentials when the connection ends; Firefox's cache binding is not a context-scoped resource. */
export const releaseProxy = (state: State): void => {
  state.proxyBindings.clear()
  for (const context of state.contexts.values()) {
    context.proxy = undefined
    context.proxyAttempts?.clear()
  }
}

// The top frame of the lookup's crash, but for its line and column, which move from build to build
const nullRealmFrame = "#getWindowRealmInfos/<@chrome://remote/content/webdriver-bidi/modules/root/script.sys.mjs:"

/**
 * Whether `error` is Firefox 158's `#getWindowRealmInfos` crash on a `null` per-context broadcast result
 * (`RootTransport._broadcastCommand` mapping any unrelated dying or privileged browsing context to `null`).
 * `#getContextFromTarget` fails strictly before `_forwardToWindowGlobal`, so the target script never ran.
 *
 * It's recognized by where Firefox threw it, not by its message: Firefox words that as
 * `can't access property "context", realm is null` or `can't access property "context" of null`.
 */
export const isNullRealmLookup = (error: Protocol.ProtocolError): boolean =>
  error.reason._tag === "Rejected" &&
  error.reason.reason === "Unrecognized" &&
  error.reason.code === "unknown error" &&
  ProtocolClient.stacktraceOf(error.reason)?.startsWith(nullRealmFrame) === true

/**
 * Sends a `{ realm }`-addressed BiDi script command, retrying Firefox 158's transient `#getWindowRealmInfos`
 * crash (`isNullRealmLookup`, whichever way Firefox words it) paced by Firefox's round trips (at most 8 retries)
 * while the target realm is still alive and `keepRetrying` (if given) still holds. Because `#getContextFromTarget`
 * fails before forwarding to the window, retrying cannot duplicate script side effects, and the tight cap fails
 * promptly on permanent triggers such as a privileged startup tab.
 */
export const sendInRealm = <M extends string, P, A>(
  state: State,
  realm: RealmEntry | Script.Realm,
  command: Protocol.Command<M, P, A>,
  keepRetrying?: () => boolean
): Effect.Effect<A, Protocol.ProtocolError> =>
  state.send(command).pipe(
    Effect.retry({
      while: (error) => {
        if (!isNullRealmLookup(error)) return false
        if (keepRetrying !== undefined && !keepRetrying()) return false
        if (typeof realm === "string") {
          const entry = state.realms.get(realm)
          return entry !== undefined && !entry.ended
        }
        return !realm.ended
      },
      times: 8
    })
  )
