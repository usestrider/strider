/**
 * The backend adapter contract (PROTOCOL.md, Backend adapters): what every backend gives L1.
 *
 * - **Facts.** The adapter's fold turns protocol events into facts: protocol-neutral observations about the
 *   model, in L1's ids, delivered to a sink in receive order, before the events are published. L1's fold
 *   applies them to its entities and never sees a protocol event.
 * - **Ids.** The adapter mints every id when it first correlates something, per connection, and keeps the
 *   tables that map them to protocol ids. An id this connection minted whose target has ended is `Gone`: L1 can
 *   name one in the moment between its end and L1 hearing of it. Only an id this connection never minted is
 *   `Foreign`, which is a bug in L1 (`adapterKit.ts`, Ids).
 * - **Operations.** Everything L1 asks of a backend, in L1's ids: contexts and pages, navigation, realms and
 *   evaluation, input, obligations, declarations, capture, storage, permissions, bodies and files.
 *
 * Remote values use WebDriver BiDi's serialization (`script.RemoteValue`), which CDP produces with deep
 * serialization and WebKit's patched protocol can be mapped onto.
 */
import * as Data from "effect/Data"
import type * as Deferred from "effect/Deferred"
import type * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Redacted from "effect/Redacted"
import type * as Scope from "effect/Scope"
import type * as Stream from "effect/Stream"
import type * as SubscriptionRef from "effect/SubscriptionRef"
import type * as Browser from "../Browser.ts"
import type * as ConsoleMessage from "../ConsoleMessage.ts"
import type * as Deadline from "../Deadline.ts"
import type * as Dialog from "../Dialog.ts"
import type * as Download from "../Download.ts"
import type * as MonotonicInstant from "../MonotonicInstant.ts"
import type * as NetworkConnection from "../NetworkConnection.ts"
import type * as NetworkRequest from "../NetworkRequest.ts"
import type * as NetworkResponse from "../NetworkResponse.ts"
import type * as Page from "../Page.ts"
import type * as PageNavigation from "../PageNavigation.ts"
import type * as CdpConnection from "../protocol/CdpConnection.ts"
import type * as Protocol from "../protocol/Protocol.ts"
import type * as Transport from "../protocol/Transport.ts"
import * as Reason from "../Reason.ts"
import type * as Route from "../Route.ts"
import type * as Target from "../Target.ts"
import type * as UncaughtException from "../UncaughtException.ts"
import type * as Url from "../Url.ts"
import type * as UserContext from "../UserContext.ts"
import type * as WebAuthn from "../WebAuthn.ts"
import type * as WebSocketRoute from "../WebSocketRoute.ts"
import * as BrowserClock from "./browserClock.ts"
import type * as Geometry from "./geometry.ts"
import type * as Matrix from "./matrix.ts"

// ── Ids ───────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * How long the calls of one sequence take turns for, before what is left of them goes together: long enough for a
 * browser that answers to answer each, and short for one that doesn't.
 */
export const turnsMillis = 40

/** Id of an obligation: a paused request, a prompt or a file chooser that awaits one decision. */
export type ObligationId = string & { readonly ObligationId: unique symbol }

/** Id of a remote object a caller holds, released with its realm or by `releaseHandles`. */
export type HandleId = string & { readonly HandleId: unique symbol }

/** Id of a declaration's registration. */
export type RegistrationId = string & { readonly RegistrationId: unique symbol }

/**
 * Mints a connection's ids: opaque, short, never a protocol id, and unique within the process, so no two
 * connections mint the same one and an operation's span names its target unambiguously.
 */
export interface Ids {
  readonly userContext: () => UserContext.Id
  readonly navigable: () => Target.NavigableId
  readonly document: () => Target.DocumentId
  readonly realm: () => Target.RealmId
  readonly navigation: () => PageNavigation.Id
  readonly request: () => NetworkRequest.Id
  readonly hop: (request: NetworkRequest.Id, redirects: number) => NetworkRequest.HopId
  /** How many redirects came before a hop, which its id ends with. */
  readonly redirectsOf: (hop: NetworkRequest.HopId) => number
  readonly prompt: () => Dialog.PromptId
  readonly download: () => Download.Id
  readonly connection: () => NetworkConnection.Id
  readonly obligation: () => ObligationId
  readonly handle: () => HandleId
  readonly registration: () => RegistrationId
}

/** The process's counters, one per kind, which every connection's ids share. */
const counters = new Map<string, number>()

/** A connection's ids: a counter per kind behind a prefix (`N3`, `D7`, `Q12.1`), shared by the process's connections. */
export const makeIds = (): Ids => {
  const next = <A extends string>(prefix: string) => (): A => {
    const n = (counters.get(prefix) ?? 0) + 1
    counters.set(prefix, n)
    return `${prefix}${n}` as A
  }
  return {
    userContext: next("U"),
    navigable: next("N"),
    document: next("D"),
    realm: next("R"),
    navigation: next("V"),
    request: next("Q"),
    hop: (request, redirects) => `${request}.${redirects}` as NetworkRequest.HopId,
    redirectsOf: (hop) => Number(hop.slice(hop.lastIndexOf(".") + 1)),
    prompt: next("P"),
    download: next("DL"),
    connection: next("WS"),
    obligation: next("OB"),
    handle: next("H"),
    registration: next("REG")
  }
}

/** Now, on the live monotonic clock, in nanoseconds. */
export const now: () => MonotonicInstant.MonotonicInstant = BrowserClock.now

/** What `observeWebSockets`'s page script can't see, the same on every backend (`networkConnections.script`). */
export const scriptConnectionLimitations: ReadonlyArray<string> = [
  "explicit script consent; only sockets opened after registration, through the constructor it replaced",
  "no saved constructors, WebSocketStream, shared or service workers, EventSource, or sockets a route mocks",
  "messages as the page sends and receives them, not wire frames; one over 1 MiB is Omitted",
  "a failed handshake has a fixed message; a flood past the report bound fails frames with EventOverflow",
  "page scripts can see and interfere with the replacement"
]

// ── Facts ─────────────────────────────────────────────────────────────────────────────────────────────────

/** A realm's world. */
export type World = { readonly _tag: "Main" } | { readonly _tag: "Isolated"; readonly name: string }

/** How a page came to exist. */
export type PageOrigin =
  | { readonly _tag: "Created" }
  | { readonly _tag: "Opened"; readonly opener: Option.Option<Target.NavigableId> }
  | { readonly _tag: "Adopted"; readonly opener: Option.Option<Target.NavigableId> }

/** What created a document. */
export type DocumentCreatedBy =
  | { readonly _tag: "InitialBlank" }
  | { readonly _tag: "Navigation"; readonly navigation: PageNavigation.Id }
  | { readonly _tag: "UnattributedErrorPage" }
  | { readonly _tag: "ErrorPage"; readonly navigation: PageNavigation.Id }
  | { readonly _tag: "Restored"; readonly navigation: PageNavigation.Id; readonly from: Target.DocumentId }
  | { readonly _tag: "Adopted" }

/** What kind of worker a realm runs. */
export type WorkerKind =
  | { readonly _tag: "Dedicated"; readonly owner: Option.Option<Target.RealmId> }
  | { readonly _tag: "Shared" }
  | { readonly _tag: "Service"; readonly scope: Option.Option<string> }

/** How a navigation started. */
export type InitiatedAs =
  | "crossDocument"
  | "fragment"
  | "historyApi"
  | "traversal"
  | "reload"
  | "javascriptUrl"
  | "prerenderActivation"

/** How a navigation ended, reported only with affirmative evidence (CONCEPTS.md §4). */
export type NavigationOutcome =
  | {
    readonly _tag: "Committed"
    readonly document: Target.DocumentId
    readonly response: Option.Option<NetworkRequest.HopId>
  }
  | {
    readonly _tag: "SameDocument"
    readonly document: Target.DocumentId
    readonly via: "fragment" | "historyApi" | "intercepted"
  }
  | { readonly _tag: "Restored"; readonly document: Target.DocumentId }
  | { readonly _tag: "Activated"; readonly document: Target.DocumentId }
  | { readonly _tag: "Download"; readonly download: Option.Option<Download.Id> }
  | { readonly _tag: "NoContent"; readonly status: 204 | 205; readonly response: Option.Option<NetworkRequest.HopId> }
  | {
    readonly _tag: "Failed"
    readonly error: string
    readonly errorDocument: Option.Option<Target.DocumentId>
  }
  | { readonly _tag: "Superseded"; readonly by: PageNavigation.Id }
  | {
    readonly _tag: "Canceled"
    readonly reason: "beforeunload" | "navigateEvent" | "sandbox" | "unloading" | "traversalInProgress"
  }
  | { readonly _tag: "NoOp"; readonly reason: "javascriptNonString" | "noHistoryEntry" }

/** What an obligation is about. */
export type ObligationSubject =
  | {
    readonly _tag: "PausedRequest"
    readonly request: NetworkRequest.NetworkRequest
    readonly phase: "request" | "response" | "auth"
    readonly response: Option.Option<NetworkResponse.NetworkResponse>
    readonly authSource?: "server" | "proxy" | undefined
    readonly challenge: Option.Option<{ readonly origin: string; readonly scheme: string; readonly realm: string }>
    /**
     * The page a request paused in when its initiator names no frame, as when Chromium pauses a keepalive
     * request's redirect after the frame that sent it was removed: the page's routes decide it.
     */
    readonly page?: Target.NavigableId | undefined
    /**
     * The context of a paused request whose initiator names no frame or realm but that the backend knows to be the
     * context's: the context's routes decide it.
     */
    readonly context?: UserContext.Id | undefined
  }
  | {
    readonly _tag: "Prompt"
    readonly prompt: Dialog.PromptId
    readonly page: Target.NavigableId
    /** `unknown` where the browser doesn't say, as stock WebKit's Automation doesn't (QUIRKS.md, Q206). */
    readonly kind: "alert" | "confirm" | "prompt" | "beforeunload" | "unknown"
    readonly message: string
    readonly defaultValue: string
  }
  | {
    readonly _tag: "FileChooser"
    readonly navigable: Target.NavigableId
    readonly multiple: boolean
    readonly element: Option.Option<NodeBinding>
  }

/** A node's binding: the backend's handle on it, valid within one document. */
export interface NodeBinding {
  readonly document: Target.DocumentId
  /** CDP's `backendNodeId`, BiDi's `sharedId`, WebKit's node id: correlation evidence, never shown. */
  readonly binding: string
}

/**
 * A protocol-neutral observation about the model, in L1's ids. Facts that interpret protocol traffic carry
 * `evidence`: the events behind them.
 */
/**
 * How a dialog closed, as the browser reported it: accepted, with the text a prompt was answered with; dismissed; or
 * unknown, when the backend reports a close but not its answer, as stock WebKit doesn't for one Strider didn't answer.
 */
export type PromptOutcome =
  | { readonly _tag: "Accepted"; readonly text: Option.Option<string> }
  | { readonly _tag: "Dismissed" }
  | { readonly _tag: "Unknown" }

export type Fact =
  | {
    readonly _tag: "UserContextAdded"
    readonly context: UserContext.Id
    readonly isDefault: boolean
    /** Created by this connection's `createUserContext`, rather than found. */
    readonly created?: boolean | undefined
    readonly requestTiming?: boolean | undefined
    readonly requestSizes?: boolean | undefined
  }
  | {
    readonly _tag: "UserContextRemoved"
    readonly context: UserContext.Id
    /** The reason an independent context ended, when its process or connection was lost. */
    readonly reason?: Target.CloseReason | undefined
  }
  /**
   * The connection no longer creates the context, which stays open: a failed creation whose removal couldn't be
   * confirmed. It is listed as a context the connection observes.
   */
  | { readonly _tag: "UserContextReleased"; readonly context: UserContext.Id }
  | {
    readonly _tag: "PageAdded"
    readonly page: Target.NavigableId
    readonly context: UserContext.Id
    readonly kind: "tab" | "popup"
    readonly origin: PageOrigin
    readonly url: Url.Url
    /**
     * The page is published only at its `PageReady`, and never after a `PageInitializationFailed`; until then its
     * facts fold, but it isn't among its context's pages or its opener's popups, and its context's event channels
     * receive nothing of it: what it produced is released at `PageReady` and dropped at the failure, which ends a
     * wait on its opener's popups with the failure.
     */
    readonly held?: boolean | undefined
    /** Already running as Strider attached to it, so it may be blocked and stay opening until it answers. */
    readonly running?: true | undefined
  }
  | { readonly _tag: "PageReady"; readonly page: Target.NavigableId }
  | { readonly _tag: "PageInitializationFailed"; readonly page: Target.NavigableId; readonly description: string }
  | {
    readonly _tag: "FrameAdded"
    readonly frame: Target.NavigableId
    readonly parent: Target.NavigableId
    readonly page: Target.NavigableId
  }
  | {
    /**
     * A frame attached while already running has yet to answer its setup (`pending`), as it may for as long as it is
     * blocked, or that setup has ended: with its document, or with none, as when its renderer or its session is gone.
     */
    readonly _tag: "FramePending"
    readonly frame: Target.NavigableId
    readonly pending: boolean
  }
  | {
    /**
     * A page attached while already running has dedicated workers still to be added (`pending`), as it may for as
     * long as it is blocked, or has none left: each was added as a realm, or never will be.
     */
    readonly _tag: "WorkersPending"
    readonly page: Target.NavigableId
    readonly pending: boolean
  }
  | {
    readonly _tag: "NavigableRemoved"
    readonly navigable: Target.NavigableId
    readonly reason: Target.CloseReason
    readonly evidence: string
  }
  | {
    readonly _tag: "DocumentCommitted"
    readonly document: Target.DocumentId
    readonly navigable: Target.NavigableId
    readonly url: Url.Url
    readonly origin: string
    /**
     * The frame's name as the backend reports it with the document: `None` when it reports none, or an empty one.
     */
    readonly name: Option.Option<string>
    readonly createdBy: DocumentCreatedBy
    /** The document it replaced, which ended with `DocumentReplaced`. */
    readonly replaced: Option.Option<Target.DocumentId>
    readonly evidence: string
  }
  | {
    readonly _tag: "DocumentUrlChanged"
    readonly document: Target.DocumentId
    readonly url: Url.Url
    readonly navigation: PageNavigation.Id
    readonly via: "fragment" | "historyApi"
  }
  | { readonly _tag: "DocumentOpened"; readonly document: Target.DocumentId; readonly generation: number }
  | {
    readonly _tag: "DocumentReadiness"
    readonly document: Target.DocumentId
    readonly readiness: "interactive" | "complete"
  }
  | {
    readonly _tag: "RealmAdded"
    readonly realm: Target.RealmId
    readonly origin: string
    readonly kind:
      | {
        readonly _tag: "Window"
        readonly navigable: Target.NavigableId
        readonly document: Target.DocumentId
        readonly world: World
      }
      | {
        readonly _tag: "Worker"
        readonly worker: WorkerKind
        readonly url: Url.Url
        readonly page: Option.Option<Target.NavigableId>
        /** The worker's context, when the backend says: a page's, or a shared or service worker's own. */
        readonly context: Option.Option<UserContext.Id>
      }
  }
  | { readonly _tag: "RealmDocumentAdded"; readonly realm: Target.RealmId; readonly document: Target.DocumentId }
  | { readonly _tag: "RealmRemoved"; readonly realm: Target.RealmId; readonly reason: Target.CloseReason }
  | {
    readonly _tag: "NavigationStarted"
    readonly navigation: PageNavigation.Id
    readonly navigable: Target.NavigableId
    readonly url: Url.Url
    readonly initiatedAs: InitiatedAs
    /**
     * Whether it keeps the navigable's document, as a fragment, history API, or same-document traversal does; a
     * traversal or any other navigation that loads a new document is `false`.
     */
    readonly sameDocument: boolean
  }
  | {
    readonly _tag: "NavigationEnded"
    readonly navigation: PageNavigation.Id
    readonly outcome: NavigationOutcome
    readonly evidence: string
  }
  /**
   * A load failed and the browser may show an error page next, which is no navigation of its own: the navigable
   * stays pending, as for `navigation`, until `ErrorPageSettled`, even once `NavigationEnded` has reported the
   * failure. Sent before that end where the load hadn't committed, so the navigable is never briefly idle; a load
   * that failed after it committed had ended already, and is pending again.
   */
  | {
    readonly _tag: "ErrorPageExpected"
    readonly navigation: PageNavigation.Id
    readonly navigable: Target.NavigableId
    readonly url: Url.Url
  }
  /**
   * Nothing more waits for `navigation`'s error page: it committed (sent after its `DocumentCommitted`), its load
   * failed, the browser shows none, or another navigation replaced it.
   */
  | { readonly _tag: "ErrorPageSettled"; readonly navigation: PageNavigation.Id }
  /**
   * A pointer guard's verdict, sent by the page as its guard decides it: the element that
   * stopped the gesture, or `null` when nothing did. A native fill's watch sends it too, with `null`, once it knows
   * the text wasn't lost: at the insertion's `input`, or after a `beforeinput` without one, as a canceled one
   * (`Adapter.guardVerdicts`).
   */
  | { readonly _tag: "GuardDecided"; readonly token: string; readonly blocked: string | null }
  /**
   * What a pointer guard says it saw (another document's as it sees it, the target's as its document ends): the
   * arming's scope, its sequence number, and what was seen, separated by spaces (`Adapter.guardReports`). What the target's guard decided starts with `=`.
   */
  | { readonly _tag: "GuardReported"; readonly report: string }
  /** Associates an already observed error document with an already ended navigation; never commits it again. */
  | {
    readonly _tag: "ErrorDocumentAttributed"
    readonly document: Target.DocumentId
    readonly navigation: PageNavigation.Id
  }
  | {
    readonly _tag: "RequestSent"
    readonly request: NetworkRequest.NetworkRequest
    /**
     * The page a request was sent in when its initiator names no frame: a WebSocket handshake's, whose events name
     * the page's target but not the frame whose document opened the socket, or a stock WebKit request for a subframe
     * removed in flight before committing.
     */
    readonly page?: Target.NavigableId | undefined
    /**
     * The context of a request whose initiator names no frame or realm but that the backend knows to be the
     * context's, as stock WebKit's download of a service worker's script: its events reach the context alone.
     */
    readonly context?: UserContext.Id | undefined
    /**
     * A provisional hop previously announced by `HopIssued` that this hop adopts, as when CDP pauses a redirect
     * hop before `Network.requestWillBeSent` assigns the real hop id in the redirect chain.
     */
    readonly adopted?: NetworkRequest.HopId | undefined
  }
  /**
   * A hop named before its request event, as when a Fetch pause comes before it: the hop's `RequestSent` (or one
   * that adopts it) follows, or its `HopWithdrawn` if the request event never comes.
   */
  | { readonly _tag: "HopIssued"; readonly hop: NetworkRequest.HopId }
  /** A hop `HopIssued` named whose request event won't come: `targetClosed` when its page or target ended. */
  | { readonly _tag: "HopWithdrawn"; readonly hop: NetworkRequest.HopId; readonly targetClosed: boolean }
  | { readonly _tag: "HopSizes"; readonly hop: NetworkRequest.HopId; readonly sizes: NetworkRequest.Sizes }
  | { readonly _tag: "HopTiming"; readonly hop: NetworkRequest.HopId; readonly timing: NetworkRequest.Timing }
  | { readonly _tag: "ResponseReceived"; readonly response: NetworkResponse.NetworkResponse }
  | {
    readonly _tag: "RequestFinished"
    readonly hop: NetworkRequest.HopId
    /** The response's bytes as transferred, headers and all; `None` where the backend doesn't report them. */
    readonly transferBytes: Option.Option<number>
    /**
     * The response body's own length, content-coded, without transfer framing; `None` where the backend doesn't
     * report it.
     */
    readonly bodyBytes: Option.Option<number>
    /** The request's header block as sent, in bytes; `None` where the backend doesn't report it. */
    readonly requestHeadersBytes: Option.Option<number>
    /** The response's header block as received, in bytes; `None` where the backend doesn't report it. */
    readonly responseHeadersBytes: Option.Option<number>
    /** The response's protocol, where the backend says it only as the response ends (WebKit). */
    readonly httpVersion?: string | undefined
    /** The server's address, where the backend says it only as the response ends (WebKit). */
    readonly serverAddress?: NetworkResponse.ServerAddress | undefined
    /** The TLS version, such as `TLS 1.3`, where the backend says it only as the response ends (WebKit). */
    readonly securityProtocol?: string | undefined
    readonly at: MonotonicInstant.MonotonicInstant
  }
  | {
    /**
     * A hop's headers as the network sent or received them, where the backend reports them apart from the
     * request and response (CDP's `ExtraInfo` events, which carry `Cookie` and `Set-Cookie`).
     */
    readonly _tag: "HopHeaders"
    readonly hop: NetworkRequest.HopId
    readonly phase: "request" | "response"
    /** The header fields in order, a name sent more than once once for each time. */
    readonly fields: ReadonlyArray<NetworkRequest.HeaderField>
  }
  | {
    readonly _tag: "RequestFailed"
    readonly hop: NetworkRequest.HopId
    readonly error: string
    /** The request's header block as sent, in bytes, where the backend reported it before the hop failed. */
    readonly requestHeadersBytes: Option.Option<number>
    /** The response's header block as received, in bytes, where the backend reported it before the hop failed. */
    readonly responseHeadersBytes: Option.Option<number>
    readonly canceled: boolean
    readonly at: MonotonicInstant.MonotonicInstant
  }
  | {
    readonly _tag: "ConnectionOpened"
    readonly connection: NetworkConnection.Id
    readonly kind: NetworkConnection.Kind
    readonly url: Url.Url
    readonly navigable: Option.Option<Target.NavigableId>
    /** A WebSocket's handshake hop, which the backend reports after the socket, with the same request id. */
    readonly handshake?: NetworkRequest.HopId | undefined
  }
  | {
    readonly _tag: "ConnectionFrame"
    readonly connection: NetworkConnection.Id
    readonly frame: NetworkConnection.Frame
  }
  | { readonly _tag: "ConnectionFailed"; readonly connection: NetworkConnection.Id; readonly error: string }
  | {
    readonly _tag: "ConnectionClosed"
    readonly connection: NetworkConnection.Id
    /** Why it ended, where the backend knows better than how the connection closed: its page is closing. */
    readonly reason?: Target.CloseReason | undefined
  }
  | { readonly _tag: "ObligationOpened"; readonly obligation: ObligationId; readonly subject: ObligationSubject }
  | {
    readonly _tag: "ObligationEnded"
    readonly obligation: ObligationId
    readonly reason: "resolved" | "targetGone" | "connectionLost"
    readonly evidence: string
  }
  | {
    readonly _tag: "PromptClosed"
    readonly prompt: Dialog.PromptId
    readonly outcome: PromptOutcome
    /**
     * The adapter knows Strider's answer didn't close the dialog, as when the browser found no dialog to answer, so
     * the close is attributed to `Outside` whatever decision was recorded. Absent where the browser's close event
     * can't tell.
     */
    readonly outside?: boolean | undefined
  }
  | {
    readonly _tag: "DownloadStarted"
    readonly download: Download.Id
    readonly page: Target.NavigableId
    readonly url: Url.Url
    readonly suggestedFilename: string
  }
  | {
    readonly _tag: "DownloadProgress"
    readonly download: Download.Id
    readonly receivedBytes: number
    readonly totalBytes: Option.Option<number>
  }
  | {
    readonly _tag: "DownloadEnded"
    readonly download: Download.Id
    readonly outcome:
      | { readonly _tag: "Completed"; readonly path: Option.Option<string> }
      | { readonly _tag: "Canceled" }
  }
  | {
    readonly _tag: "ConsoleMessage"
    readonly realm: Option.Option<Target.RealmId>
    readonly message: ConsoleMessage.ConsoleMessage
    /**
     * The values the page passed, each object with a handle the model owns, where a `ConsoleArguments` declaration
     * covers the message's page; absent elsewhere, and for the browser's own messages.
     */
    readonly args?: {
      readonly values: ReadonlyArray<RemoteValue>
      /** Releases the values' handles, which the model owns. */
      readonly release: (handles: ReadonlyArray<HandleId>) => Effect.Effect<void>
    } | undefined
  }
  | {
    readonly _tag: "UncaughtException"
    readonly realm: Option.Option<Target.RealmId>
    readonly exception: UncaughtException.UncaughtException
  }

/** Where an adapter delivers facts: called from its fold, in receive order. */
export type Sink = (fact: Fact) => Effect.Effect<void>

// ── Remote values (WebDriver BiDi, script.RemoteValue) ────────────────────────────────────────────────────

/**
 * Names an object that a reply holds in several places, as BiDi's `internalId`, CDP's `weakLocalObjectReference`, and
 * the page's serializer do. Its contents, `value`, are at one of those places, and at none where the object was cut off
 * by the depth limit. It is unique within one reply.
 */
export type Reference = string | number

/** A value in a realm, serialized as WebDriver BiDi serializes it. */
export type RemoteValue =
  | { readonly type: "undefined" }
  | { readonly type: "null" }
  | { readonly type: "string"; readonly value: string }
  | { readonly type: "number"; readonly value: number | "NaN" | "-0" | "Infinity" | "-Infinity" }
  | { readonly type: "boolean"; readonly value: boolean }
  | { readonly type: "bigint"; readonly value: string }
  | {
    readonly type: "array" | "set" | "nodelist" | "htmlcollection"
    readonly handle?: HandleId | undefined
    readonly ref?: Reference | undefined
    readonly value?: ReadonlyArray<RemoteValue> | undefined
  }
  | {
    readonly type: "object" | "map"
    readonly handle?: HandleId | undefined
    readonly ref?: Reference | undefined
    readonly value?: ReadonlyArray<readonly [RemoteValue | string, RemoteValue]> | undefined
  }
  | {
    readonly type: "regexp"
    readonly handle?: HandleId | undefined
    readonly ref?: Reference | undefined
    readonly value?: { readonly pattern: string; readonly flags?: string | undefined } | undefined
  }
  | {
    readonly type: "date"
    readonly handle?: HandleId | undefined
    readonly ref?: Reference | undefined
    /** The date's text, or its time in milliseconds, as the page's serializer sends it. */
    readonly value?: string | number | undefined
  }
  | {
    readonly type: "node"
    readonly handle?: HandleId | undefined
    readonly node?: NodeBinding | undefined
    readonly value?: {
      readonly nodeType: number
      readonly nodeName?: string | undefined
      readonly localName?: string | undefined
      readonly childNodeCount?: number | undefined
      readonly attributes?: Readonly<Record<string, string>> | undefined
    } | undefined
  }
  | {
    readonly type:
      | "symbol"
      | "function"
      | "weakmap"
      | "weakset"
      | "generator"
      | "error"
      | "proxy"
      | "promise"
      | "typedarray"
      | "arraybuffer"
      | "window"
      | "platformobject"
    readonly handle?: HandleId | undefined
  }

/** The node types a protocol's description names with a `#` (`#text`), by that name. */
const describedTypes: Readonly<Record<string, number>> = {
  "#text": 3,
  "#cdata-section": 4,
  "#comment": 8,
  "#document": 9,
  "#document-fragment": 11
}

/**
 * A node handle's value, from the description CDP and WebKit's inspector give a node's remote object: an element's
 * starts with its local name, as CDP's `p#x.note` and WebKit's `<p id="x">` do, and another node's is its name
 * (`#text`).
 * `undefined` where the description says neither.
 */
export const describedNode = (
  description: string | undefined
): Extract<RemoteValue, { readonly type: "node" }>["value"] => {
  if (description === undefined) return undefined
  const named = describedTypes[description]
  if (named !== undefined) return { nodeType: named, nodeName: description }
  const localName = /^<?([A-Za-z][^\s#.[>]*)/.exec(description)?.[1]
  return localName === undefined ? undefined : { nodeType: 1, localName: localName.toLowerCase() }
}

/**
 * An argument for an evaluation: a value to serialize, a handle the caller holds, or a node by its binding,
 * resolved in the realm called, whichever world it came from. A remote value nested in a value that carries a
 * handle crosses as that handle, as BiDi's `script.LocalValue` takes a remote reference at any depth.
 */
export type LocalValue =
  | { readonly _tag: "Value"; readonly value: RemoteValue }
  | { readonly _tag: "Handle"; readonly handle: HandleId }
  | { readonly _tag: "Node"; readonly node: NodeBinding }
  /** A function that sends its argument to the adapter on the named channel, where the protocol has channels. */
  | { readonly _tag: "Channel"; readonly name: string }

/** A function to call in a realm. */
export interface EvaluationCall {
  /** A function declaration, such as `(a, b) => a + b`. */
  readonly functionDeclaration: string
  readonly arguments: ReadonlyArray<LocalValue>
  /** Waits for a returned promise. */
  readonly awaitPromise: boolean
  /** `"value"` serializes the result; `"handle"` keeps objects as handles the caller must release. */
  readonly result: "value" | "handle"
  /** Releases incidental protocol object ids after a by-value result is decoded; no caller owns them. */
  readonly releaseResult?: boolean | undefined

  /**
   * A backend hint: the object group a handle result joins, so that `releaseHandles` given every handle of a group
   * releases them in one command (QUIRKS.md, Q132). It changes how handles are released, never what they are: a
   * backend without groups (BiDi) ignores it, and L1 still releases each handle it holds.
   */
  readonly group?: string | undefined
  /** Grants transient user activation for the call. */
  readonly userActivation: boolean
}

/** What an evaluation produced. */
export type RemoteResult =
  | { readonly _tag: "Value"; readonly value: RemoteValue }
  | {
    readonly _tag: "Exception"
    readonly text: string
    readonly exception: RemoteValue
    readonly stack: Option.Option<string>
    /** The thrown value's name and message, where the adapter knows it is an Error; either may be empty. */
    readonly error?: { readonly name: string; readonly message: string } | undefined
  }

// ── Declarations ──────────────────────────────────────────────────────────────────────────────────────────

/** Where a declaration applies. */
export type DeclarationScope =
  | { readonly _tag: "Browser" }
  | { readonly _tag: "UserContext"; readonly context: UserContext.Id }
  | { readonly _tag: "Page"; readonly page: Target.NavigableId }

/** One setting that changes what pages see. The most specific scope wins, then the most recent. */
export type Override =
  | {
    readonly _tag: "Viewport"
    readonly width: number
    readonly height: number
    readonly deviceScaleFactor: number
    readonly mobile: boolean
  }
  | {
    readonly _tag: "UserAgent"
    readonly userAgent: string
    readonly platform: Option.Option<string>
    /** The user-agent client hints that describe it; CDP's alone. */
    readonly clientHints: Option.Option<
      {
        readonly platform: string
        readonly platformVersion: string
        readonly architecture: string
        readonly model: string
        readonly mobile: boolean
      }
    >
  }
  | { readonly _tag: "Locale"; readonly locale: string }
  | { readonly _tag: "TimeZone"; readonly timeZone: string }
  | {
    readonly _tag: "Geolocation"
    readonly position: Option.Option<
      { readonly latitude: number; readonly longitude: number; readonly accuracy: number }
    >
  }
  | {
    readonly _tag: "Media"
    readonly media: Option.Option<"screen" | "print">
    readonly features: Readonly<Record<string, string>>
  }
  | { readonly _tag: "Offline"; readonly offline: boolean }
  /** Throughput in bytes per second and latency in milliseconds; CDP's alone. */
  | {
    readonly _tag: "NetworkConditions"
    readonly download: number
    readonly upload: number
    readonly latency: number
  }
  /** A slowdown factor for the page's CPU, 1 for none; CDP's alone. */
  | { readonly _tag: "CpuThrottling"; readonly rate: number }
  | { readonly _tag: "ExtraHeaders"; readonly headers: Readonly<Record<string, string>> }
  | { readonly _tag: "JavaScriptEnabled"; readonly enabled: boolean }
  | { readonly _tag: "BypassCsp"; readonly enabled: boolean }
  | { readonly _tag: "Touch"; readonly enabled: boolean; readonly maxTouchPoints: number }
  | { readonly _tag: "FocusEmulation"; readonly enabled: boolean }
  | { readonly _tag: "CacheDisabled"; readonly disabled: boolean }
  /** Whether the scope's requests go past any service worker to the network. */
  | { readonly _tag: "ServiceWorkersBypassed"; readonly bypassed: boolean }

/**
 * A host transport that belongs to one declaration: a WebSocket routing or a binding.
 *
 * Adapters deliver `captured`, `receive`, and `failed` for a realm only after that realm's `RealmAdded` fact has
 * finished in the sink (`FactBuffer.onDelivered`), so L1's model already owns the realm before any connection or
 * bridge event is reported for it.
 */
export interface HostBridge {
  readonly name: string
  readonly token: string
  readonly scope: Scope.Scope
  /**
   * Whether a document restored from the back/forward cache is given the channel again, where the restore cuts it off
   * (BiDi). The channel is put back on `window`, so a page script that takes it from there as it starts needs the
   * host to hand it the new one as well, once the document is restored.
   * @default false
   */
  readonly reconnects?: boolean | undefined
  /** Takes ownership of an installation reference before any socket commands run. */
  readonly captured: (realm: Target.RealmId, handle: HandleId, isAlive?: () => boolean) => Effect.Effect<void>
  readonly receive: (
    realm: Target.RealmId,
    payload: Effect.Effect<string, AdapterError>,
    origin: WebSocketRoute.Initiator,
    // On true, ownership of release transfers to the host, even if fetch never starts.
    // isAlive reads the originating adapter realm entry, never a replacement entry.
    ownership: { readonly isAlive: () => boolean; readonly release?: Effect.Effect<void> | undefined }
  ) => boolean
  /** A realm that ended, with why where the adapter knows: its page's or the browser's reason. */
  readonly ended: (realm: Target.RealmId, reason?: Target.CloseReason | undefined) => void
  readonly failed: (realm: Target.RealmId) => void
}

/** A registration: what it declares, where, and when it was made. */
export type Declaration =
  | {
    readonly _tag: "InitScript"
    readonly hostBridge?: HostBridge | undefined
    readonly source: string
    readonly world: World
    /** `environment` scripts (library shims such as the page clock) run before `user` scripts. */
    readonly phase: "environment" | "user"
    /** Whether it also runs in dedicated workers, before their own script (`initScripts.workers`). */
    readonly workers: boolean
    readonly timing: "beforeAuthorScript" | "bestEffort"
    /**
     * Scripts this one depends on, by registration: it runs in a document only if each of them ran there
     * without throwing.
     */
    readonly after: ReadonlyArray<RegistrationId>
  }
  | {
    readonly _tag: "Intercept"
    /** URL patterns, as `*` globs over the whole URL. */
    readonly patterns: ReadonlyArray<string>
    readonly phases: ReadonlyArray<"request" | "response" | "auth">
    /** As on `Downloads`. */
    readonly retiring?: (() => boolean) | undefined
  }
  | {
    readonly _tag: "Override"
    readonly override: Override
    /** As on `Downloads`. */
    readonly retiring?: (() => boolean) | undefined
  }
  | {
    readonly _tag: "Downloads"
    readonly behavior: { readonly _tag: "Allow"; readonly directory: string } | { readonly _tag: "Deny" }
    /**
     * Whether the context is about to be removed when this declaration is released, which makes undoing it
     * pointless: the context's removal follows. Absent, or false, the release undoes it. A refused removal
     * applies what the declarations in force say again.
     */
    readonly retiring?: (() => boolean) | undefined
  }
  | {
    readonly _tag: "FileChooser"
    /** As on `Downloads`. */
    readonly retiring?: (() => boolean) | undefined
  }
  /** Keeps console messages' arguments in scope as handles, which their `ConsoleMessage` facts carry. */
  | { readonly _tag: "ConsoleArguments" }
  /**
   * Pauses the authentication challenges in scope that the backend can pause (`network.challenges`), as an `auth`
   * intercept pauses one, so the model answers a challenge no route answers, and the browser's prompt never opens.
   */
  | {
    readonly _tag: "Challenges"
    /** As on `Downloads`. */
    readonly retiring?: (() => boolean) | undefined
  }
  | {
    readonly _tag: "BodyCollection"
    /** Which bodies are kept: requests' (Q164), responses', or both. */
    readonly bodies: ReadonlyArray<"request" | "response">
    /** Bytes kept per body, at most; larger ones aren't kept. */
    readonly maxBytes: number
    /**
     * Requests whose response bodies this collection doesn't want, by resource type, such as a trace's scripts.
     * A backend that can tell keeps none of theirs for this collection; another collection may still keep them.
     */
    readonly skipResponses?: ReadonlyArray<NetworkRequest.ResourceType> | undefined
    /** Reserve native encoding overhead for decoded request-byte subscriptions; legacy collectors keep their encoded limit. */
    readonly decodedRequestBytes?: true | undefined
    /**
     * The response bodies are read as they arrive (`responseBodyChunks`), so the backend keeps them where chunks can
     * be read from, rather than where they last longest.
     */
    readonly streamed?: true | undefined
  }

/** The lifetime of the caller's wait for the navigation outcome. */
export interface NavigationOutcomeOptions {
  readonly outcomeScope?: Scope.Scope | undefined
}

export interface ReloadOptions extends NavigationOutcomeOptions {
  readonly ignoreCache: boolean
}

/**
 * A navigation's referrer and the policy applied to it. A referrer while the navigable's extra headers set
 * `Referer` fails with `InvalidInput`, before anything is sent.
 */
export interface NavigateOptions extends NavigationOutcomeOptions {
  readonly referrer: Option.Option<string>
  readonly referrerPolicy: Option.Option<Page.ReferrerPolicy>
}

/** The decision that answers a request with a response of its own. */
export type Fulfillment = Extract<Decision, { readonly _tag: "Fulfill" }>

/** A decision for an obligation. */
export type Decision =
  | {
    readonly _tag: "Continue"
    readonly overrides: Option.Option<{
      readonly url?: string | undefined
      readonly method?: string | undefined
      readonly headers?: Readonly<Record<string, string>> | undefined
      readonly body?: Uint8Array | undefined
    }>
  }
  /**
   * The request is answered with this response, never reaching the server. Without a `statusText`, or with an
   * empty one, the adapter sends the status's standard reason phrase, or `Unknown` for an unassigned status
   * (`statusPhrases.ts`): Firefox and WebKit would report an empty one, and Chromium refuses a status it has
   * no phrase for.
   */
  | {
    readonly _tag: "Fulfill"
    readonly status: number
    readonly statusText?: string | undefined
    readonly headers: Readonly<Record<string, string>>
    readonly body: Uint8Array
  }
  /**
   * A response paused at the response phase continues with its status or headers replaced, and its body as the
   * server sent it (`interception.responseHeaders`, Q93). Several cookies are one `set-cookie` value,
   * a line each. A changed status is sent with its standard reason phrase, as a fulfilled one without a status
   * text is.
   */
  | {
    readonly _tag: "ContinueResponse"
    readonly status: Option.Option<number>
    readonly headers: Option.Option<Readonly<Record<string, string>>>
    /**
     * The server's body, read whole with `continuedResponseBody`, for a backend that sends the change with it;
     * without it, such a backend refuses a change that needs it.
     */
    readonly body?: Uint8Array | undefined
  }
  /**
   * The request fails. `failed` is what every backend can say; the other reasons are CDP's alone
   * (`interception.abortReason`).
   */
  | { readonly _tag: "Fail"; readonly error: Route.AbortReason }
  | {
    readonly _tag: "ProvideCredentials"
    readonly username: string
    readonly password: string
    readonly once?: boolean | undefined
  }
  | { readonly _tag: "DefaultAuth" }
  | { readonly _tag: "CancelAuth" }
  | { readonly _tag: "Accept"; readonly promptText: Option.Option<string> }
  | { readonly _tag: "Dismiss" }
  | { readonly _tag: "SetFiles"; readonly files: ReadonlyArray<string> }
  | { readonly _tag: "Cancel" }

// ── Input ─────────────────────────────────────────────────────────────────────────────────────────────────

/** Which modifier keys are held. */
export interface Modifiers {
  readonly alt: boolean
  readonly control: boolean
  readonly meta: boolean
  readonly shift: boolean
}

/**
 * The frame input is aimed into, with the map from its viewport to the page's coordinates and that of each frame it is
 * inside, outermost first and itself last. An untransformed frame's map is a translation.
 */
export interface InputFrame {
  readonly frame: Target.NavigableId
  readonly matrix: Matrix.Matrix
  readonly path: ReadonlyArray<{
    readonly frame: Target.NavigableId
    readonly matrix: Matrix.Matrix
  }>
}

/** One primitive input event, in CSS pixels relative to the page's viewport. */
export type InputEvent =
  | {
    readonly _tag: "Mouse"
    readonly type: "move" | "down" | "up"
    readonly x: number
    readonly y: number
    readonly button: "none" | "left" | "middle" | "right" | "back" | "forward"
    readonly clickCount: number
    readonly modifiers: Modifiers
    /**
     * The buttons held during the event, as `MouseEvent.buttons` counts them (left 1, right 2, middle 4): L1
     * keeps the page's input state, and adapters keep none of their own.
     */
    readonly buttons: number
    /**
     * A release that leaves the pointer where the browser has it, as the release of a held button does: `x` and `y`
     * say where L1 takes it to be, for a backend that has to name a point.
     */
    readonly inPlace?: true
  }
  | {
    readonly _tag: "Wheel"
    readonly x: number
    readonly y: number
    readonly deltaX: number
    readonly deltaY: number
    readonly modifiers: Modifiers
  }
  | {
    readonly _tag: "Key"
    readonly type: "down" | "up"
    /** The `KeyboardEvent.key` value. */
    readonly key: string
    /** The `KeyboardEvent.code` value. */
    readonly code: string
    /** The text the key inserts, if any. */
    readonly text: Option.Option<string>
    readonly modifiers: Modifiers
    readonly autoRepeat: boolean
  }
  | { readonly _tag: "InsertText"; readonly text: string }
  | {
    readonly _tag: "Touch"
    readonly type: "start" | "move" | "end" | "cancel"
    readonly points: ReadonlyArray<{ readonly x: number; readonly y: number; readonly id: number }>
    readonly modifiers: Modifiers
  }

// ── Capture and storage ───────────────────────────────────────────────────────────────────────────────────

/** Settings for a screenshot. */
export interface ScreenshotOptions {
  readonly format: "png" | "jpeg" | "webp"
  readonly quality: Option.Option<number>
  /** A region of the page in CSS pixels, never captured by scrolling. */
  readonly clip: Option.Option<
    { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  >
  /** Keep clip adjustments inside the visual viewport, excluding scrollbars. */
  readonly clipToViewport?: boolean | undefined
  /** The whole page, beyond the viewport. */
  readonly fullPage: boolean
  /** One image pixel per CSS pixel, or per device pixel (`screenshot.cssScale`). */
  readonly scale: "css" | "device"
  /** A multiplier of a clip's image pixels, over `scale`: 1 unless a clip is given (`screenshot.clipScale`). */
  readonly clipScale: number
  /** The default white background made transparent for PNG and WebP; ignored for JPEG (`screenshot.omitBackground`). */
  readonly omitBackground: boolean
}

/** Settings for printing a page to PDF. */
export interface PdfOptions {
  readonly landscape: boolean
  readonly printBackground: boolean
  readonly scale: number
  /** Inches. */
  readonly paperWidth: number
  readonly paperHeight: number
  readonly margins: { readonly top: number; readonly bottom: number; readonly left: number; readonly right: number }
  readonly pageRanges: Option.Option<string>
  /** HTML templates for each page's header and footer (`pdf.headerFooter`). */
  readonly header: Option.Option<string>
  readonly footer: Option.Option<string>
  /** The page's CSS `@page` size over `paperWidth` and `paperHeight` (`pdf.preferCssPageSize`). */
  readonly preferCssPageSize: boolean
  /** A tagged, accessible PDF (`pdf.tagged`). */
  readonly tagged: boolean
  /** An outline of the document's headings (`pdf.outline`). */
  readonly outline: boolean
  /** Printed once `document.fonts.ready` has settled. */
  readonly waitForFonts: boolean
}

/** A cookie, as every backend can read and write it. */
export interface Cookie {
  readonly name: string
  readonly value: Redacted.Redacted<string>
  readonly domain: string
  readonly path: string
  /** Seconds since the epoch; `None` for a session cookie. */
  readonly expires: Option.Option<number>
  readonly httpOnly: boolean
  readonly secure: boolean
  readonly sameSite: Option.Option<"Strict" | "Lax" | "None">
  /**
   * A partitioned cookie's partition: its top-level site, and whether a cross-site frame set it where the backend
   * says (`cookies.partitioned.crossSiteAncestor`). `None` where the backend doesn't report a listed cookie's
   * partition (`cookies.partitioned.reported`), except in a list of one partition's cookies.
   */
  readonly partitionKey: Option.Option<{
    readonly topLevelSite: string
    readonly crossSiteAncestor: Option.Option<boolean>
  }>
  /** Chromium's priority; `None` elsewhere. */
  readonly priority: Option.Option<"Low" | "Medium" | "High">
}

/** A proxy endpoint's scheme. */
export type ProxyScheme = "http" | "https" | "socks5" | "socks4"

/**
 * A normalized proxy endpoint, `server` as `host:port`; credentials stay redacted until protocol encoding. A bypass
 * entry with a leading dot matches the domain's subdomains, not the domain itself.
 */
export interface ProxyOptions {
  readonly scheme: ProxyScheme
  readonly server: string
  readonly bypass: ReadonlyArray<string>
  readonly credentials?: { readonly username: string; readonly password: Redacted.Redacted<string> } | undefined
}

/** Settings for a new user context. */
export interface UserContextOptions {
  readonly requestTiming?: boolean | undefined
  readonly requestSizes?: boolean | undefined
  readonly reclaimable?: boolean | undefined
  /**
   * Focus is emulated for the context's whole life, so the backend may place its pages where only emulated focus
   * keeps them rendering.
   */
  readonly focusEmulated?: boolean | undefined
  /**
   * The device scale factor the context's viewport is declared with as it's created, for a backend that can set one
   * only as a context starts.
   */
  readonly deviceScaleFactor?: number | undefined
  readonly proxy: Option.Option<ProxyOptions>
  /** The loopback port of the context's client certificate proxy, which its HTTPS traffic must go through. */
  readonly certificateProxy?: Option.Option<number> | undefined
  readonly acceptInsecureCerts: boolean
  /**
   * A `Downloads` declaration for the context follows its creation, before any page can open in it, so the backend
   * need not set the context's download behavior as it creates it.
   */
  readonly downloadsDeclared?: boolean | undefined
}

// ── Capabilities ──────────────────────────────────────────────────────────────────────────────────────────

/** One node of a browser's accessibility tree (`Capability.AxNode`). */
export interface AxNode {
  readonly role: string
  readonly name: string
  readonly properties: Readonly<Record<string, unknown>>
  readonly children: ReadonlyArray<AxNode>
}

/** A remote authenticator; L1 never exposes its protocol ID. */
export interface Authenticator {
  readonly page: Target.NavigableId
  readonly id: string
}

/** Credential mutations, all classified as writes by the bounded adapter. */
export type AuthenticatorUpdate =
  | { readonly _tag: "Add"; readonly credential: WebAuthn.Credential }
  | { readonly _tag: "Remove"; readonly credentialId: Uint8Array }
  | { readonly _tag: "Clear" }
  | { readonly _tag: "Verified"; readonly verified: boolean }
  | { readonly _tag: "Presence"; readonly enabled: boolean }

/** One frame of a screencast, a JPEG, with its size in device pixels and when it arrived. */
export interface ScreencastFrame {
  readonly at: MonotonicInstant.MonotonicInstant
  readonly width: number
  readonly height: number
  readonly jpeg: Uint8Array
}

/** A JPEG's size, from its frame header; zero when it has none. */
export const jpegSize = (bytes: Uint8Array): { readonly width: number; readonly height: number } => {
  let at = 2
  while (at + 9 < bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]!
    // Start of frame: any SOFn but DHT (C4), JPG (C8) and DAC (CC)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: (bytes[at + 5]! << 8) | bytes[at + 6]!, width: (bytes[at + 7]! << 8) | bytes[at + 8]! }
    }
    at += 2 + ((bytes[at + 2]! << 8) | bytes[at + 3]!)
  }
  return { width: 0, height: 0 }
}

// ── Errors ────────────────────────────────────────────────────────────────────────────────────────────────

/** What a target was, for an error. */
export type TargetDescription = Target.Description

/** Why an adapter operation failed, beyond the protocol's own errors. */
export type AdapterErrorReason =
  | Reason.BackendFailure
  | Reason.InvalidInput
  | Page.CaptureInvalidated
  | {
    readonly _tag: "ViewportMismatch"
    readonly requested: { readonly width: number; readonly height: number }
    readonly actual: { readonly width: number; readonly height: number }
    readonly hint: string
  }
  | { readonly _tag: "Gone"; readonly target: TargetDescription; readonly reason: Target.CloseReason }
  | { readonly _tag: "Unsupported"; readonly capability: string; readonly hint: string }
  /** A local file the browser was given by path and couldn't read, such as one that isn't there. */
  | { readonly _tag: "FileUnreadable"; readonly path: string; readonly hint: string }
  | { readonly _tag: "Foreign"; readonly id: string }
  | { readonly _tag: "Protocol"; readonly error: Protocol.ProtocolError }

/**
 * An adapter operation's failure. `unsent` marks an operation that failed before reaching the page, such as an input
 * write before any input was written or an evaluation targeting a realm already replaced before execution, so there is
 * nothing of it to release and a handle-free retry cannot duplicate side effects.
 */
export class AdapterError extends Data.TaggedError("AdapterError")<{
  readonly reason: AdapterErrorReason
  readonly unsent?: true | undefined
}> {
  override get message(): string {
    const reason = this.reason
    switch (reason._tag) {
      case "BackendFailure":
      case "InvalidInput":
        return reason.message
      case "CaptureInvalidated":
        return reason.message
      case "ViewportMismatch":
        return `Viewport ${reason.requested.width}x${reason.requested.height} was not confirmed; measured ${reason.actual.width}x${reason.actual.height} (${reason.hint})`
      case "Gone":
        return `${reason.target._tag} gone: ${reason.reason._tag}`
      case "Unsupported":
        return `Unsupported: ${reason.capability} (${reason.hint})`
      case "FileUnreadable":
        return `Can't read ${reason.path} (${reason.hint})`
      case "Foreign":
        return `${reason.id} wasn't minted by this connection`
      case "Protocol":
        return reason.error.message
    }
  }
}

/** The error, marked as a failure before the operation reached the page. */
export const unsent = (error: AdapterError): AdapterError => new AdapterError({ reason: error.reason, unsent: true })

/**
 * An adapter error for a protocol failure. A command the browser doesn't implement is `Unsupported`, named by
 * its method, as every missing capability is, with the browser's own description as its hint where it gave one;
 * a time zone the browser refuses is `InvalidInput` naming `timezone`; anything else is `Protocol`.
 */
export const protocolError = (error: Protocol.ProtocolError): AdapterError =>
  new AdapterError({
    reason: error.reason._tag === "Unsupported"
      ? {
        _tag: "Unsupported",
        capability: error.reason.method,
        hint: error.reason.description === undefined || error.reason.description === ""
          ? "This browser doesn't implement it"
          : error.reason.description
      }
      : refusedTimeZone(error.reason)
      ? new Reason.InvalidInput({
        input: "timezone",
        expected: "a time zone this browser knows",
        hint: `the browser refused it: ${error.reason.description}`
      })
      : { _tag: "Protocol", error }
  })

/**
 * Whether the browser refused a time zone override's zone as invalid: Chromium's "Invalid timezone id" and
 * Firefox's `invalid argument`. Strider checks a zone against its own table first, so this is one the browser's
 * time zone data doesn't have, such as a name newer than it. Any other failure of the command stays a protocol
 * failure.
 */
const refusedTimeZone = (reason: Protocol.ProtocolError["reason"]): reason is Protocol.Rejected =>
  reason._tag === "Rejected" && reason.reason === "InvalidArgument" &&
  (reason.method === "Emulation.setTimezoneOverride" || reason.method === "emulation.setTimezoneOverride")

// ── The contract ──────────────────────────────────────────────────────────────────────────────────────────

/** How a backend pauses new targets before their scripts run (PROTOCOL.md, Pause-on-start granularity). */
export type PauseScope = "context" | "related" | "opener" | "browser"

/** Settings for connecting an adapter. */
export interface ConnectOptions {
  /** Where facts go. */
  readonly sink: Sink
  /**
   * Whether this connection owns the whole browser, as when it launched it. An owned browser pauses every new
   * page before its scripts run; an attached one pauses only frames and workers of pages it controls.
   */
  readonly claimClient?: Effect.Effect<CdpConnection.CdpConnection, AdapterError, Scope.Scope> | undefined
  readonly browserIdentity?: string | undefined
  readonly ownership: "launched" | "attached"
  /** Whether the default context accepts insecure certificates, as a launch sets for the connection's life. */
  readonly acceptInsecureCerts?: boolean | undefined
  /**
   * The default context's proxy, which a launch set for the whole browser. Its credentials answer the proxy's
   * challenges in the default context, and a context created without a proxy of its own goes direct.
   */
  readonly proxy?: ProxyOptions | undefined
}

/** One connected backend: what L1 asks of it. */
export interface ClaimIdentity {
  readonly browser: string
  readonly context: string
  readonly tab: string
}

export interface Claims {
  /** Dismisses only the identified live prompt on its original session; never accepts. */
  readonly dismiss: (page: Target.NavigableId, prompt: Dialog.PromptId) => Effect.Effect<boolean, AdapterError>
  readonly dialogs: (
    page: Target.NavigableId
  ) => Effect.Effect<ReadonlyArray<{ readonly kind: Page.Prompt["kind"]; readonly message: string }>, AdapterError>
  readonly browser: string
  readonly page: (page: Target.NavigableId) => Effect.Effect<ClaimIdentity, AdapterError>
  readonly context: (context: UserContext.Id) => Effect.Effect<string, AdapterError>
  readonly findPage: (identity: ClaimIdentity) => Effect.Effect<Target.NavigableId | undefined, AdapterError>
  readonly findContext: (context: string) => Effect.Effect<UserContext.Id | undefined, AdapterError>
}

/**
 * How a page is closed: whether its `beforeunload` handlers run first, and the reason `Page.close` was given, which
 * the page's `PageClosed` carries when the close ends it. Closes Strider makes itself give none.
 */
export interface ClosePage {
  readonly runBeforeUnload: boolean
  readonly reason?: string | undefined
  /** Completed after dismissal by adapters that can identify the specific close the prompt refused. */
  readonly refusal?: Deferred.Deferred<void> | undefined
}

/** What a grant or a denial sets a permission to. */
export type PermissionSetting = "granted" | "denied"

/**
 * Pointer input was cut short: its frame detached, or, on BiDi, Firefox refused the input and a navigation had started
 * that can explain the refusal.
 */
export interface FrameEnded {
  /**
   * The presses the gesture wrote, a touch's start being one, whether or not the browser answered them.
   */
  readonly presses: number
}

/**
 * The model's wait for a release that `pages` answer (`ownership.ts`, `whileAnswering`): `None` where the wait ended
 * before the release did: where those pages are closing, once they may hold it, and otherwise after one command
 * timeout.
 */
export type ClosingWait = <A, E, R>(
  pages: ReadonlyArray<Target.NavigableId>,
  release: Effect.Effect<A, E, R>,
  held: Effect.Effect<unknown>
) => Effect.Effect<Option.Option<A>, E, R>

export interface AdapterConnection {
  /**
   * Gives the adapter the model's wait for a release on a closing page (`ownership.ts`), where releasing what was
   * declared on a page can otherwise wait on a reply the browser holds until the page closes. A release that is no
   * longer waited for runs on, and may not have written its commands yet.
   */
  readonly closingPages?: ((wait: ClosingWait) => void) | undefined
  readonly ownership: "launched" | "attached"
  readonly claims?: Claims | undefined
  readonly info: Browser.Info
  readonly capabilities: SubscriptionRef.SubscriptionRef<Browser.CapabilitySet>
  /**
   * A backend hint, which no operation depends on: how widely the backend pauses new targets before their
   * scripts run (PROTOCOL.md, Pause-on-start granularity). Whatever it says, a page is ready, with the declarations
   * in force, when `createPage` returns; what a backend can't pause is in its capabilities (`pauseOnStart.*`).
   */
  readonly pauseScope: PauseScope
  /**
   * Whether a request continued with new headers or a new body goes with the `Cookie` it had when it paused, which
   * the adapter sends again. Elsewhere the browser attaches its store's as the request goes, so the paused request's
   * isn't evidence of the one sent.
   */
  readonly continueKeepsCookie: boolean
  /**
   * The focus a context Strider creates has when its options name none: `"emulated"` where the backend can open its
   * pages as tabs that keep rendering behind one another, `"system"` elsewhere.
   */
  readonly defaultFocus: "system" | "emulated"
  /**
   * Whether the protocol reports a `document.open()` in a page, ordered after the old document's readiness and
   * before its replacement's, so `setContent` can wait for the replacement's readiness in the model. Where it
   * doesn't, `setContent` waits on a listener it registers from its own world, which runs with the page's scripts
   * off too, or from the page's where the backend makes no worlds.
   */
  readonly reportsDocumentOpen: boolean
  /**
   * Whether the browser answers calls into a page while a dialog is open on it. Where it doesn't, an operation that
   * needs such an answer fails with `PromptBlocking` under a dialog nothing will decide, rather than wait.
   */
  readonly answersUnderDialog: boolean
  /**
   * Whether the browser writes a JPEG screenshot itself, running nothing in the page. A trace's polled frames are
   * JPEG only where it does, and PNG elsewhere, so polling never runs an encoder in the traced page.
   */
  readonly writesJpeg: boolean
  /** The default context: it exists for the whole connection. */
  readonly defaultContext: UserContext.Id
  /** Waits as long as the connection lives. */
  readonly closed: Effect.Effect<Transport.ConnectionLost>
  /** The classified reason for a launched connection, available once it ends. */
  readonly processEnd?: (() => Target.CloseReason | undefined) | undefined
  /**
   * Records that the browser is closing, for `reason`. The browser's layer calls it before the adapter's scope
   * closes. It sends nothing and waits for nothing. Afterwards, a page, a realm, a pending call or the connection
   * that ends with no more particular cause ends with `reason`; a known cause, such as a realm's recorded end, a
   * page closed by command or by its context's removal, or a replaced document, keeps precedence.
   */
  readonly closing: (reason: Target.CloseReason) => Effect.Effect<void>
  /**
   * Ends the browser for every client, not only this connection: Chromium's `Browser.close`, BiDi's
   * `browser.close`. It waits for a launched browser's exit, or else for the connection's end, and afterwards a
   * page or the connection that ends with no more particular cause ends with `BrowserClosed`. A backend with no
   * command that ends its browser fails with `Unsupported` (`browser.close`).
   */
  readonly closeBrowser: () => Effect.Effect<void, AdapterError>

  // Contexts and pages
  /**
   * Creates a context. A backend that starts a browser process for it, as stock WebKit's launch does, fails with
   * the calling operation's `Timeout` when that process is still starting at its deadline.
   */
  readonly createUserContext: (
    options: UserContextOptions
  ) => Effect.Effect<UserContext.Id, AdapterError | Deadline.Timeout>
  /**
   * Removes a context, returning once the browser has answered; its end, after its pages', is `UserContextRemoved`,
   * which L1 waits for (`Model.remove`). A second call while the removal is under way does nothing.
   */
  readonly removeUserContext: (context: UserContext.Id) => Effect.Effect<void, AdapterError>
  /** Creates a page and waits until it is ready: initialized, with the declarations in force. */
  readonly createPage: (context: UserContext.Id) => Effect.Effect<Target.NavigableId, AdapterError>
  /**
   * Closes a page, returning once the browser has answered; with `runBeforeUnload`, a backend whose reply waits on
   * the beforeunload prompt returns once the command is sent. Its end is the page's fact, which L1 waits for.
   * Concurrent forced closes (`runBeforeUnload: false`) serialize per page so once one succeeds, later calls return
   * without resending and preserve its `reason`, while a refused or interrupted forced close rolls back its close
   * state (including any spare tab or skipped page declarations on BiDi) so a queued forced close can proceed.
   * `runBeforeUnload` closes run outside that lock so a forced close still preempts an open prompt, keeping ordered
   * active prompt reasons and returning immediately once a forced close has been confirmed. A wire target-gone failure
   * (`NoSuchTarget`, `NoSuchFrame`, or `SessionEnded`) maps to `Gone` (preserving any recorded page end or
   * connection/model/crash session-end reason) and rolls back unconfirmed close state.
   */
  readonly closePage: (page: Target.NavigableId, options: ClosePage) => Effect.Effect<void, AdapterError>
  /** Reads the viewport declaration in force, without measuring the browser window. */
  readonly viewportSize: (page: Target.NavigableId) => Effect.Effect<Option.Option<Page.ViewportSize>, AdapterError>
  readonly activatePage: (page: Target.NavigableId) => Effect.Effect<void, AdapterError>
  /** Runs a full garbage collection of every heap that holds a frame of the page, returning once it has. */
  readonly collectGarbage: (page: Target.NavigableId) => Effect.Effect<void, AdapterError>

  // Navigation
  /** Starts a navigation and returns its id, minted before the command is sent. */
  readonly navigate: (
    navigable: Target.NavigableId,
    url: string,
    options: NavigateOptions
  ) => Effect.Effect<PageNavigation.Id, AdapterError>
  readonly reload: (
    page: Target.NavigableId,
    options: ReloadOptions
  ) => Effect.Effect<PageNavigation.Id, AdapterError>
  /**
   * Moves through history by `delta` entries; `None` when there is no such entry. Where the entry moves only an
   * iframe, the navigation is the iframe's. A backend that learns which only from what the frames do, as BiDi does,
   * returns once it can tell, so the caller's deadline bounds this call too.
   */
  readonly traverse: (
    page: Target.NavigableId,
    delta: number,
    options?: NavigationOutcomeOptions
  ) => Effect.Effect<Option.Option<PageNavigation.Id>, AdapterError>

  /**
   * Waits until what a restore from the back/forward cache brought back with `document`, its frames and workers, is
   * listed in the model, and where the backend has to send its interception again (CDP), until that is done: at once when the
   * document is left, its page ends, or a dialog is open, and where the backend lists them as the restore is reported.
   * Where a restore cuts a host bridge off from the documents it brings back (BiDi), a bridge that `reconnects` is
   * connected to them again.
   */
  readonly restored: (document: Target.DocumentId) => Effect.Effect<void, AdapterError>

  // Realms
  /**
   * The realm of a document's world, created for an isolated world that doesn't exist yet. The main world's is
   * waited for, since a backend reports it a moment after the document commits, until the document ends.
   */
  readonly realm: (document: Target.DocumentId, world: World) => Effect.Effect<Target.RealmId, AdapterError>
  /**
   * Whether an open dialog is known to keep the browser from making a document's world until it closes: the world
   * doesn't exist, and the dialog's frame is in the document's process. A frame whose process the adapter can't
   * tell doesn't count. Never where the browser makes worlds under a dialog, or makes none.
   */
  readonly worldHeld: (document: Target.DocumentId, world: World) => boolean
  /**
   * A round trip on a navigable's connection: one command that changes nothing, then a wait until every event the
   * browser sent before its reply has been folded into the model. A navigable already gone needs no command.
   *
   * `lost` is the document whose realm the caller lost, if that's why it asks. On Firefox a child frame's removal is
   * ordered by its parent's process alone, so the command goes through each parent above the frame, and the wait ends
   * as soon as the frame is removed or has a window past `lost`, which a busy parent then can't delay. That order
   * stays. Ending a frame the tree no longer lists stands in for an event Firefox 158 can lose, and comes out with
   * the pinned Firefox's fix.
   */
  readonly settled: (
    navigable: Target.NavigableId,
    lost: Option.Option<Target.DocumentId>
  ) => Effect.Effect<void>
  /**
   * Waits until every tab the browser had in a context when this was called is in the model or gone: a change to
   * the context's scripts, once answered, then reaches each of its pages by the model's list. A tab the browser
   * never announces is waited for briefly, then logged, and not waited for again; one announced and still held back,
   * until the command timeout or the operation's deadline, and again by the next change. A no-op on Chromium and WebKit, which list a page before
   * sending it any script.
   */
  readonly announced: (context: UserContext.Id) => Effect.Effect<void>
  /**
   * Calls a function in a realm. `Gone` when the realm had ended, in which case nothing is sent, or when it ends
   * under the call. An answer to a call by value stands though its page closed before the adapter read it, whichever
   * the browser sent first (Firefox reports the realm's end before the answer), so a call that closed its own page
   * succeeds where the browser answers it. A call whose answer misses the command's deadline fails with that
   * `NoReply`, its page closed or not, since nothing said whether it ran. On Firefox, when a download replaces a
   * same-document window realm (`regainWindow`), an initial call by value survives onto the replacement realm (so a
   * late by-value answer, including a primitive, still resolves), and a lookup miss or pre-execution missing-realm
   * refusal for a live replacement realm is marked `unsent` so a handle-free call can retry without repeating side
   * effects. A call that returns a handle (whether an object or a primitive `JSHandle`) ends with its owning
   * realm (including across same-document recovery, with any executed handle reply arriving after the realm ended
   * rejected without `unsent` and its root handle disowned), except that on CDP an answer that holds no remote object,
   * a primitive result or exception, stands though it arrives after. A call whose realm a navigation ended ends with it
   * too, as does a followed call (`BoundedAdapter.following`) on every backend. On stock WebKit, an answer still to
   * come is waited for only when a script closed the page, and a value that holds nodes, which go with the realm and
   * take more commands in it to read, ends with the realm however the page closed.
   */
  readonly evaluate: (realm: Target.RealmId, call: EvaluationCall) => Effect.Effect<RemoteResult, AdapterError>
  /**
   * Releases handles: a group given whole in one command (CDP's and WebKit's `Runtime.releaseObjectGroup`), the
   * handles of a realm on BiDi in one `script.disown`, and any other one at a time (Q132).
   */
  readonly releaseHandles: (handles: ReadonlyArray<HandleId>) => Effect.Effect<void>
  /** Releases temporary node bindings where the native protocol holds them as remote objects. */
  readonly releaseNodes: (nodes: ReadonlyArray<NodeBinding>) => Effect.Effect<void>

  // Input
  /**
   * How the backend inserts text (`InsertText`): with the protocol's own command (CDP's `Input.insertText`), or,
   * where the protocol has none that sends no key events, with the page's editing command, which L1 runs in the
   * focused document (`"editingCommand"`, stock WebKit), after a `beforeinput` the engine dispatches where the
   * browser's command fires none (`"beforeInputAndEditingCommand"`, WebDriver BiDi on Firefox). An adapter that
   * doesn't insert natively is never sent `InsertText`.
   */
  readonly textInsertion: "native" | "editingCommand" | "beforeInputAndEditingCommand"
  /**
   * The name of the function in the engine's world that a pointer guard calls with its verdict as it decides, and
   * that the watch of a native fill calls once it knows the text wasn't lost, which the adapter reports as a
   * `GuardDecided` fact; absent where those come only as the reply that removes the guard or watch. Chromium
   * answers no call into a frame that is loading another document until that navigation ends, so a guard's verdict
   * on a gesture that starts one comes this way; a fill that works needs no reply.
   */
  readonly guardVerdicts?: string | undefined
  /**
   * The name of the channel that the pointer guards in a page's documents report on: one in another document as it sees
   * a press, and the target's, as its document ends, what it decided. The adapter reports each as a `GuardReported`
   * fact; absent where that comes only as the reply that removes the guard. A document can end before its guard is
   * removed, the target's on the gesture's own first click, and another one's later where the removals take turns
   * ({@link Adapter.answersInTurn}).
   */
  readonly guardReports?: string | undefined
  /**
   * Whether calls that L1 makes of several documents at once, a pointer guard's arming and removal, are better sent one
   * after the answer to the last. Firefox's WebSocket server holds an answer written straight after another until the
   * first is acknowledged, about 40 ms on Linux, and a request sent in between carries the acknowledgment. Absent where
   * answers that come together cost nothing.
   */
  readonly answersInTurn?: boolean | undefined
  /**
   * Sends input to a page, in its viewport's coordinates. Input aimed inside a frame names it, with the viewport
   * origin, in the page's coordinates, of it and each frame it is inside: a backend that can't deliver page
   * coordinates into a frame sends the frame's own (BiDi). `lands` names the frames the gesture's points land in,
   * the named one by default. On CDP, pointer input whose points all land in frames of one out-of-process frame
   * goes on that frame's own session, in its coordinates, which Chromium routes to it even before it has been drawn.
   * The failures it meets before writing any input, its lookups and refusals, are marked `unsent`, so there is
   * nothing of them to release. It answers {@link FrameEnded} where the frame the input went to detached under it,
   * removed or navigating: the pointer input after that isn't sent, and the keys are. With `guarded`, a guard in that
   * frame says whether the input landed. Without it, CDP answers this only for a gesture that had begun.
   *
   * BiDi answers it, guarded or not and even with no press written, where Firefox refuses the input and a navigation
   * that can explain the refusal had started since the input began, in that frame or page, or one above it. It sends the releases of what
   * the gesture holds itself.
   */
  readonly dispatchInput: (
    page: Target.NavigableId,
    events: ReadonlyArray<InputEvent>,
    frame?: InputFrame,
    lands?: ReadonlyArray<Target.NavigableId>,
    guarded?: boolean
  ) => Effect.Effect<void | FrameEnded, AdapterError>
  /**
   * The frame an element that shows a document holds, such as an iframe, an object, or an embed, by the element's
   * binding; `None` while it holds none. Fails as `Unsupported` where the backend can't tell whether it holds one.
   */
  readonly contentFrame: (node: NodeBinding) => Effect.Effect<Option.Option<Target.NavigableId>, AdapterError>
  /**
   * The deepest element that has a document's focus, through open and closed shadow roots, asked in `world`: `None`
   * where the document has none. A frame element is answered as itself. Fails as `Unsupported` where the backend
   * can't see into closed shadow roots.
   */
  readonly focusedElement: (
    document: Target.DocumentId,
    world: World
  ) => Effect.Effect<Option.Option<{ readonly localName: string; readonly node: NodeBinding }>, AdapterError>
  /** Geometry includes its coordinate document; native queries can cross same-process frame boundaries. */
  readonly geometry: (node: NodeBinding, kind: Geometry.Kind) => Effect.Effect<Geometry.Result, AdapterError>

  // Obligations and declarations
  /**
   * Sends a decision for an obligation. A `Dismiss` of a `beforeunload` prompt returns once the browser has ended the
   * close or navigation the prompt held, so the page takes the next one, whichever of the page's frames opened it.
   * How a backend knows that is its own. Chromium's waits on the session of the renderer that opened the prompt, and
   * fails with the frame's `Gone` if that frame is removed or that session ends before the renderer has answered,
   * since neither ends the attempt as refused. Firefox's answers the prompt on its browsing context.
   * `CloseRequestsResolved` means the adapter confirmed the refusal with the renderer and notified the close
   * requests that shared the attempt through their own `refusal`.
   */
  readonly resolve: (
    obligation: ObligationId,
    decision: Decision
  ) => Effect.Effect<void | "CloseRequestsResolved", AdapterError>
  /**
   * Registers a declaration for the scope: applied to every target in scope before this returns, and to new targets
   * before their scripts run. Fails as `Gone` for a page or context that has ended, or ends while its own declaration
   * is applied. A write is skipped only where what it was for has ended on its own, as a page of a context's or the
   * browser's declaration, or a frame or worker, and the rest are still applied. A lost connection or model fails it.
   */
  readonly declare: (
    scope: DeclarationScope,
    declaration: Declaration
  ) => Effect.Effect<RegistrationId, AdapterError, Scope.Scope>

  // Capture, storage, network, files
  /** Optional document guard, enclosing L1 preparation as well as native dispatch. */
  readonly captureGuard?: {
    readonly run: <A, E, R>(
      page: Target.NavigableId,
      effect: Effect.Effect<A, E, R>
    ) => Effect.Effect<A, E | AdapterError, R>
  } | undefined
  readonly screenshot: (
    page: Target.NavigableId,
    options: ScreenshotOptions
  ) => Effect.Effect<Uint8Array, AdapterError>
  readonly pdf: (page: Target.NavigableId, options: PdfOptions) => Effect.Effect<Uint8Array, AdapterError>
  /**
   * A page printed as PDF, its bytes read in chunks as the stream is pulled; what the browser holds of it is
   * released when the scope closes.
   */
  readonly pdfStream: (
    page: Target.NavigableId,
    options: PdfOptions
  ) => Effect.Effect<Stream.Stream<Uint8Array, AdapterError>, AdapterError, Scope.Scope>

  // Capabilities: what only some backends have; the others fail with `Unsupported`
  /**
   * The browser's own accessibility tree of a page's main frame: its nodes, an ignored one's children given to
   * its parent (`capability.axTree`).
   */
  readonly accessibilityTree: (page: Target.NavigableId) => Effect.Effect<AxNode, AdapterError>
  /**
   * A page's frames as the browser paints them, from now until the scope closes, each acknowledged as it is
   * read (`capability.screencast`).
   */
  readonly screencast: (
    page: Target.NavigableId
  ) => Effect.Effect<Stream.Stream<ScreencastFrame, AdapterError>, AdapterError, Scope.Scope>
  /**
   * Records a page to a video file while the scope lives, in the options' directory or else where its context's
   * downloads go (on WebKit, its video directory): what it returns completes with the file's path once the
   * recording has stopped and the file is written, or fails with `BackendFailure` when no file with a frame could
   * be written (`capability.video`). A recording stops when the scope closes, or before then when its page ends;
   * on Firefox, also when the connection closes the browser, which would otherwise exit leaving the file empty. A
   * connection that ends before the recording stops fails it.
   */
  readonly video: (
    page: Target.NavigableId,
    options: VideoOptions
  ) => Effect.Effect<Effect.Effect<string, AdapterError>, AdapterError, Scope.Scope>
  readonly createAuthenticator: (page: Target.NavigableId) => Effect.Effect<Authenticator, AdapterError>
  readonly releaseAuthenticator: (ref: Authenticator) => Effect.Effect<void, AdapterError>
  readonly authenticatorCredentials: (
    ref: Authenticator
  ) => Effect.Effect<ReadonlyArray<WebAuthn.Credential>, AdapterError>
  readonly updateAuthenticator: (ref: Authenticator, update: AuthenticatorUpdate) => Effect.Effect<void, AdapterError>
  /**
   * The context's cookies; with `within`, a top-level site, at least those in that site's partition. Where the
   * backend doesn't report a listed cookie's partition (`cookies.partitioned.reported`), `within` lists only that
   * partition and the site's own unpartitioned cookies: a cookie it can tell is in the partition has its key, and one
   * it can't tell apart has none.
   */
  readonly cookies: (
    context: UserContext.Id,
    within?: string | undefined
  ) => Effect.Effect<ReadonlyArray<Cookie>, AdapterError>
  readonly setCookies: (context: UserContext.Id, cookies: ReadonlyArray<Cookie>) => Effect.Effect<void, AdapterError>
  /** Deletes these cookies, each the one of its name, domain, path, and partition. */
  readonly deleteCookies: (
    context: UserContext.Id,
    cookies: ReadonlyArray<Cookie>
  ) => Effect.Effect<void, AdapterError>
  readonly clearCookies: (
    context: UserContext.Id,
    options?: { readonly page: Target.NavigableId }
  ) => Effect.Effect<void, AdapterError>
  /**
   * The permissions the browser sets for a name the Permissions API writes, each set on its own by
   * `grantPermissions`: the name alone, unless the browser checks what it covers against several, as Chromium does
   * `local-network-access`. Two names whose permissions meet set the same thing, so L1 decides which declaration
   * wins by these.
   */
  readonly permissionNames: (name: string) => ReadonlyArray<string>
  /**
   * The content the page reads of a response fulfilled with `fulfillment`, where the adapter sent the browser that
   * content itself, as a copy of its own. `None` where the browser decodes the body, so only its own read of the
   * body says what the page read.
   */
  readonly fulfilledContent: (fulfillment: Fulfillment) => Option.Option<Uint8Array>
  /** Sets each permission, as `permissionNames` writes them, to `setting`, for one origin or, with none, every origin. */
  readonly grantPermissions: (
    context: UserContext.Id,
    origin: Option.Option<string>,
    permissions: ReadonlyArray<string>,
    setting: PermissionSetting
  ) => Effect.Effect<void, AdapterError>
  readonly resetPermissions: (context: UserContext.Id) => Effect.Effect<void, AdapterError>
  /** A hop's response body. Where it can't be given, an `Unsupported` failure's `capability` says why. */
  readonly responseBody: (hop: NetworkRequest.HopId) => Effect.Effect<Uint8Array, AdapterError>
  /**
   * A hop's body as the browser receives it: the bytes so far, then each chunk, ending when the hop has loaded. Only
   * a backend that reports chunks has it (`network.bodyChunks`). It isn't bounded by an operation, since a body may
   * never end.
   */
  readonly responseBodyChunks?: ((hop: NetworkRequest.HopId) => Stream.Stream<Uint8Array, AdapterError>) | undefined
  /**
   * The body a hop's request sent, up to `maxBytes`, kept only where a `BodyCollection` covered the request. It is
   * `Unavailable`, or the read fails, where it can't be given.
   */
  readonly captureRequestBody: (
    request: NetworkRequest.NetworkRequest,
    maxBytes: number
  ) => Effect.Effect<RequestBody, AdapterError>
  /** The body a hop's request sent; `None` where the backend reports none (Q164). Fails where it can't be read. */
  readonly requestBody: (hop: NetworkRequest.HopId) => Effect.Effect<Option.Option<Uint8Array>, AdapterError>
  /** The body of a paused request, as it was sent; `None` without one. */
  readonly pausedRequestBody: (obligation: ObligationId) => Effect.Effect<Option.Option<Uint8Array>, AdapterError>
  /**
   * The body of a response paused at the response phase; `Unsupported` where the protocol can't read it
   * (`interception.responseBody`).
   */
  readonly pausedResponseBody: (obligation: ObligationId) => Effect.Effect<Uint8Array, AdapterError>
  /**
   * The server's body a response change must be sent with, read whole, where the backend sends that change with a
   * body rather than continuing the response (Chromium, for a change its continue would leave the network stack
   * ignoring); `None` where it continues the response, body and all, as it arrives. A route reads it within its
   * budget and passes it on in the decision's `body`.
   */
  readonly continuedResponseBody: (
    obligation: ObligationId,
    decision: Extract<Decision, { readonly _tag: "ContinueResponse" }>
  ) => Effect.Effect<Option.Option<Uint8Array>, AdapterError>
  readonly setInputFiles: (
    node: NodeBinding,
    files: ReadonlyArray<string>
  ) => Effect.Effect<void, AdapterError>
  /** Where a download allowed to a directory is written, on the browser's host. */
  readonly downloadPath: (download: Download.Id) => Effect.Effect<Option.Option<string>, AdapterError>
  /** Cancels a download in progress; `Unsupported` where the protocol has no command for it. */
  readonly cancelDownload: (download: Download.Id) => Effect.Effect<void, AdapterError>
}

/** A backend: connects over a transport. */
export interface BackendAdapter {
  readonly connect: (
    transport: Transport.Transport,
    options: ConnectOptions
  ) => Effect.Effect<AdapterConnection, Browser.BrowserError, Scope.Scope>
}

/** PNG dimensions, or zeros for a truncated header. */
export const pngSize = (bytes: Uint8Array): { readonly width: number; readonly height: number } => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return bytes.length < 24 ? { width: 0, height: 0 } : { width: view.getUint32(16), height: view.getUint32(20) }
}

/** A request's native report, without confusing missing, incomplete or text-only data with exact bytes. */
export type RequestBody =
  | { readonly _tag: "Absent" }
  | { readonly _tag: "Bytes"; readonly bytes: Uint8Array }
  | { readonly _tag: "ReportedText"; readonly text: string }
  | { readonly _tag: "Incomplete" }
  | { readonly _tag: "OverLimit" }
  | { readonly _tag: "Unavailable"; readonly why: "notCollected" | "redirect" | "unavailable" }

/**
 * How a video is recorded: its size in pixels, an optional constant frame rate, and a directory for its file. Without
 * a size, the backend fits the viewport into 800 by 800 from what a navigation can't take away: never a page realm.
 */
export interface VideoOptions {
  readonly size: Option.Option<{ readonly width: number; readonly height: number }>
  readonly fps: Option.Option<number>
  /** Where the file goes in place of the context's downloads directory, or the backend's own. */
  readonly directory: Option.Option<string>
}

/**
 * Cookies as a browser deletes them: each set again, in its own partition, with an expiry at the epoch's first
 * second, which is in the past on a browser's wall clock. Each keeps its value: a cookie with an empty name and an
 * empty value is one a browser refuses to set.
 */
export const expired = (cookies: ReadonlyArray<Cookie>): ReadonlyArray<Cookie> =>
  cookies.map((cookie) => ({ ...cookie, expires: Option.some(1) }))
