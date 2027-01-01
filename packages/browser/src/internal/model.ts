/**
 * L1's model (CONCEPTS.md §2): one per connection, folded from the adapter's facts and the caller's commands.
 *
 * Each entity is its fixed fields, one state (`Readable`) and a `Deferred` for its end. The fold (`fold.ts`) is
 * the only writer of every entity's state and of the caller's settings: handlers, routes, a context's policy, a
 * page's owner, grants. The adapter's facts and the caller's commands reach it as one ordered stream, each applied
 * in full before the next, so a registration is ordered against the events: a dialog folded after a handler's
 * registration returned is the handler's to decide. Readers get entities by id and read their state through
 * `get` and `changes`; nothing outside the fold holds a ref it could write.
 *
 * What a decision needs from the browser happens apart from the fold: obligations (`obligations.ts`) are decided
 * by the handler the fold chose when they opened, and a page's release (`ownership.ts`) waits for its close.
 */
import type * as DateTime from "effect/DateTime"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import type * as Fiber from "effect/Fiber"
import type * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Option from "effect/Option"
import type * as Redacted from "effect/Redacted"
import type * as Result from "effect/Result"
import * as Scope from "effect/Scope"
import type * as Semaphore from "effect/Semaphore"
import type * as BrowserWorker from "../BrowserWorker.ts"
import type * as ConsoleMessage from "../ConsoleMessage.ts"
import * as Deadline from "../Deadline.ts"
import type * as Declaration from "../Declaration.ts"
import type * as Diagnostics from "../Diagnostics.ts"
import type * as Download from "../Download.ts"
import type * as Keyboard from "../Keyboard.ts"
import type * as MonotonicInstant from "../MonotonicInstant.ts"
import type * as NetworkConnection from "../NetworkConnection.ts"
import type * as NetworkRequest from "../NetworkRequest.ts"
import type * as NetworkResponse from "../NetworkResponse.ts"
import type * as Page from "../Page.ts"
import type * as PageLifecycle from "../PageLifecycle.ts"
import type * as PageNavigation from "../PageNavigation.ts"
import * as Target from "../Target.ts"
import type * as UncaughtException from "../UncaughtException.ts"
import type * as Url from "../Url.ts"
import type * as UserContext from "../UserContext.ts"
import type * as Adapter from "./adapter.ts"
import * as Kit from "./adapterKit.ts"
import * as BoundedAdapter from "./boundedAdapter.ts"
import * as ConsoleArguments from "./consoleArguments.ts"
import type * as Events from "./events.ts"
import type * as Execution from "./execution.ts"
import * as Fold from "./fold.ts"
import type * as Input from "./input.ts"
import * as Obligations from "./obligations.ts"
import * as Ownership from "./ownership.ts"
import type { Readable } from "./readable.ts"
import type * as Redaction from "./redaction.ts"
import * as Restoration from "./restoration.ts"

/** What happens to a dialog no handler claims (UserContext.Options.dialogs; CONCEPTS.md §5). */
export type DialogPolicy = "dismiss" | "accept" | "leaveOpen"

/** A page's status: opening until its first document commits, then open, then closed. */
export type PageStatus =
  | { readonly _tag: "Opening"; readonly url: Url.Url }
  | {
    readonly _tag: "Open"
    readonly url: Url.Url
    readonly document: Page.DocumentStatus
    readonly prompt: Option.Option<Page.Prompt>
    /** The open prompt, when nothing will decide it: no handler, and a `"leaveOpen"` policy. */
    readonly undecided: Option.Option<UndecidedPrompt>
  }
  | { readonly _tag: "Closed"; readonly reason: Target.CloseReason; readonly url: Url.Url }

/** A prompt nothing will decide, as `Reason.PromptBlocking` names it. */
export interface UndecidedPrompt {
  readonly kind: PromptEvent["kind"]
  readonly text: string
}

/** A popup, as its opener's channel has it; its URL arrives with its first navigation. */
export interface PopupEvent {
  readonly page: PageEntry
  readonly url: Readable<Option.Option<Url.Url>>
  /** Why the popup failed to initialize, when it did: it is never published, and a wait for it dies with this. */
  readonly failure?: string | undefined
}

/** A dialog, as the adapter reported it. */
export type PromptEvent = Extract<Adapter.ObligationSubject, { readonly _tag: "Prompt" }>

/** A file chooser, as the adapter reported it. */
export type FileChooserEvent = Extract<Adapter.ObligationSubject, { readonly _tag: "FileChooser" }>

/** A decision a policy made, because no handler did. */
export type AutoResolutionEvent =
  | {
    readonly _tag: "Dialog"
    readonly prompt: PromptEvent
    readonly decision: "accept" | "dismiss"
    readonly policy: DialogPolicy
    readonly at: MonotonicInstant.MonotonicInstant
  }
  | {
    readonly _tag: "FileChooser"
    readonly chooser: FileChooserEvent
    readonly decision: "cancel"
    readonly at: MonotonicInstant.MonotonicInstant
  }
  | {
    readonly _tag: "PausedRequest"
    readonly request: NetworkRequest.NetworkRequest
    readonly decision: "continue"
    readonly at: MonotonicInstant.MonotonicInstant
  }

/** A dialog a handler decided, once the browser applied its decision. */
export interface HandledPromptEvent {
  readonly prompt: PromptEvent
  readonly decision: Adapter.Decision
  /** The registration whose handler decided it. */
  readonly registration: Declaration.Registration
  readonly at: MonotonicInstant.MonotonicInstant
}

/** Who decided a dialog: a handler, the context's policy, or something outside Strider, such as the user. */
export type DialogDecider =
  | { readonly _tag: "Handler" }
  | { readonly _tag: "Policy"; readonly policy: DialogPolicy }
  | { readonly _tag: "Outside" }

/** A dialog that closed, with how it closed and who decided it. */
export interface DialogCloseEvent {
  readonly prompt: PromptEvent
  readonly outcome: Adapter.PromptOutcome
  readonly decidedBy: DialogDecider
  readonly at: MonotonicInstant.MonotonicInstant
}

/** A registered handler, as the model asks it: `Dialog.handle` or `FileChooser.handle`. */
export interface Handler<A> {
  /** The registration `handle` returned for it. */
  readonly registration: Declaration.Registration
  /**
   * Asks the handler, in its own scope, with its own budget: `None` when it failed, was interrupted or ran
   * out of time, so the policy decides.
   */
  readonly decide: (subject: A, obligation: Adapter.ObligationId) => Effect.Effect<Option.Option<Adapter.Decision>>
}

/** A request paused for a decision. */
export type PausedRequestEvent = Extract<Adapter.ObligationSubject, { readonly _tag: "PausedRequest" }>

/**
 * A paused request as the routes before changed it, with `Route.fallthroughWith`: what the routes below see, and
 * what continuing it sends.
 */
export interface ChangedRequest {
  /** The request, changed. */
  readonly request: HttpClientRequest.HttpClientRequest
  /** The request as the routes below see it. */
  readonly seen: NetworkRequest.NetworkRequest
  /** Its body, when a change set one: empty when a change cleared it. */
  readonly body: Option.Option<Uint8Array>
  /** The diagnostics preset of the registration that last updated this pending change. */
  readonly preset: Diagnostics.Preset
  /**
   * Continuing it: only what changed from the request the browser paused, or why it can't be continued with these
   * changes, so it continues unchanged. The registration reporting the refusal supplies the preset for the reason.
   */
  readonly decision: Result.Result<Adapter.Decision, (preset: Diagnostics.Preset) => string>
}

/** What a route said about a paused request. */
export type RouteAnswer =
  & (
    | { readonly _tag: "Decided"; readonly decision: Adapter.Decision }
    /** It passed the request on, changed if it says how. */
    | { readonly _tag: "Fallthrough"; readonly changed?: ChangedRequest | undefined }
    /** It failed, was interrupted, ran out of time or returned what isn't a decision; it logged why. */
    | { readonly _tag: "Failed" }
  )
  & {
    /**
     * What the route does once the request is decided, by whichever route or default: one that has run as often
     * as its `times` allows removes itself then, since releasing its intercept sooner could let the request go on
     * before its decision is sent.
     */
    readonly settled?: Effect.Effect<void> | undefined
  }

/** A route, as the model asks it. */
export interface RouteEntry {
  readonly phase: "request" | "response" | "auth"
  readonly preset: Diagnostics.Preset
  /** The pattern the route was registered for, as a navigation's timeout hint names it. */
  readonly pattern: Redaction.RoutePattern
  readonly matches: (url: string) => boolean
  /** Asks the route, in its own scope, with its own budget, about the request as the routes before it changed it. */
  readonly ask: (
    obligation: Adapter.ObligationId,
    paused: PausedRequestEvent,
    changed: ChangedRequest | undefined
  ) => Effect.Effect<RouteAnswer>
}

/**
 * How a navigation ended, as the navigation channel reports it: what the browser reported, or the removal of the
 * frame it ran in, which ends a navigation the browser reports no end for.
 */
export type NavigationOutcome = Adapter.NavigationOutcome | { readonly _tag: "FrameRemoved" }

/** A navigation of a page, when it ended. */
export interface NavigationEvent {
  readonly navigation: PageNavigation.Id
  /** The page it happened in. */
  readonly page: Target.NavigableId
  /** The navigable it happened in: the page's own id, or a frame's. */
  readonly frame: Target.NavigableId
  /** Where it ended: the committed document's URL, or the one a same-document navigation set; else where it was going. */
  readonly url: Url.Url
  readonly outcome: NavigationOutcome
}

/** How a request hop ended. */
export type HopEnd =
  | {
    readonly _tag: "Finished"
    /** The response's bytes as transferred, headers and all, where the backend reports them. */
    readonly transferBytes: Option.Option<number>
    /** The response body's own length, content-coded, without transfer framing, where the backend reports it. */
    readonly bodyBytes: Option.Option<number>
    /** The request's header block as sent, in bytes, where the backend reports it. */
    readonly requestHeadersBytes: Option.Option<number>
    /** The response's header block as received, in bytes, where the backend reports it. */
    readonly responseHeadersBytes: Option.Option<number>
    readonly at: MonotonicInstant.MonotonicInstant
    /** The protocol, where the backend says it only now (WebKit). */
    readonly httpVersion: Option.Option<string>
    /** The server's address, where the backend says it only now (WebKit). */
    readonly serverAddress: Option.Option<NetworkResponse.ServerAddress>
    /** The TLS version, where the backend says it only now (WebKit). */
    readonly securityProtocol: Option.Option<string>
  }
  | {
    readonly _tag: "Failed"
    readonly error: string
    /** The request's header block as sent, in bytes, where the backend reported it before the hop failed. */
    readonly requestHeadersBytes: Option.Option<number>
    /** The response's header block as received, in bytes, where the backend reported it before the hop failed. */
    readonly responseHeadersBytes: Option.Option<number>
    /** Set only by connection teardown, never inferred from protocol error text. */
    readonly connectionLost?: true
    /** Canceled by a navigation or the page, which isn't a failure of the network (CLI.md, the digest). */
    readonly canceled: boolean
    readonly at: MonotonicInstant.MonotonicInstant
  }
  /** Dropped from the model while still in flight, past `maxHops`. */
  | { readonly _tag: "Forgotten" }

/** What a hop has received so far. */
export interface HopState {
  readonly response: Option.Option<NetworkResponse.NetworkResponse>
  /** The headers as the network sent them, where the backend reports them apart (`HopHeaders`). */
  readonly sent: Option.Option<ReadonlyArray<NetworkRequest.HeaderField>>
  /** The headers as the network received them, likewise. */
  readonly received: Option.Option<ReadonlyArray<NetworkRequest.HeaderField>>
  /** The request as a route's changes sent it, once the browser took them (`ContinuedRequest`). */
  readonly continued: Option.Option<ContinuedRequest>
}

/**
 * A request as a route's changes sent it: what continuing it told the browser to send, set once the browser took
 * the changes. A change the backend refused, so the request went on unchanged, leaves none.
 */
export interface ContinuedRequest {
  readonly url: Url.Url
  readonly method: NetworkRequest.NetworkRequest["method"]
  /** The whole set of headers it was given, when a change set them. */
  readonly headers: Option.Option<Readonly<Record<string, string>>>
  /** The body it was given, when a change set one: empty when a change cleared it. */
  readonly body: Option.Option<Uint8Array>
}

/** One redirect hop of a request, kept until it ends and then while there is room (`maxHops`). */
export interface HopEntry {
  readonly request: NetworkRequest.NetworkRequest
  readonly state: Readable<HopState>
  /**
   * Done once the headers as sent are known, which every adapter reports, or once the hop ends without them
   * (`NetworkRequest.headersSent`).
   */
  readonly sentKnown: Deferred.Deferred<void>
  readonly end: Deferred.Deferred<HopEnd>
  /**
   * The response a route fulfilled the hop with, set as the decision is sent: its body reads answer from it where
   * the adapter sent the content itself (`fulfilledContent`), since the browser doesn't always keep a body it was
   * handed, nor read one the page canceled.
   */
  fulfilled: Option.Option<Adapter.Fulfillment>
  /** Fixed: a request is its initiator's from its first fact. */
  readonly page: Option.Option<PageEntry>
  readonly context: Option.Option<ContextEntry>
}

/**
 * How an issued hop settles: `Reported` with the hop its request event made, which is held from then on by whoever
 * holds this, or `Withdrawn` when the event won't come, `targetClosed` when its page, target or connection ended.
 */
export type IssuedHop =
  | { readonly _tag: "Reported"; readonly hop: HopEntry }
  | { readonly _tag: "Withdrawn"; readonly targetClosed: boolean }

/** A response, with the hop it answers, so a body subscription can wait for the hop to end. */
export interface ResponseEvent {
  readonly response: NetworkResponse.NetworkResponse
  readonly hop: HopEntry
}

/** A hop's end as the browser reported it: never `Forgotten`, nor a failure connection teardown made up. */
export interface RequestEndEvent {
  readonly hop: HopEntry
  readonly end: Exclude<HopEnd, { readonly _tag: "Forgotten" }>
}

/** A download's progress, and where the browser wrote it once it completed. */
export interface DownloadState {
  readonly status: Download.Status
  readonly path: Option.Option<string>
}

/** A directory downloads go into: a temporary one made for a context's setup, removed with it, or a caller's. */
export interface DownloadDirectory {
  readonly path: string
  readonly temporary: boolean
}

export interface DownloadEntry {
  readonly id: Download.Id
  /** Fixed: the page that started it, and its context. */
  readonly page: PageEntry
  readonly context: ContextEntry
  readonly url: Url.Url
  readonly suggestedFilename: string
  /** Fixed when it begins: the directory its context sent it to then, if it set one. */
  readonly directory?: DownloadDirectory | undefined
  readonly state: Readable<DownloadState>
}

export interface WorkerEntry {
  readonly realm: Target.RealmId
  /** Fixed: a realm never changes kind, URL or owner. */
  readonly kind: BrowserWorker.Kind
  readonly url: Url.Url
  readonly page: Option.Option<PageEntry>
  readonly context: Option.Option<ContextEntry>
  readonly closed: Deferred.Deferred<Target.CloseReason>
}

export interface ConnectionEntry {
  readonly id: NetworkConnection.Id
  /** Fixed at open. */
  readonly kind: NetworkConnection.Kind
  readonly url: Url.Url
  readonly openedAt: DateTime.Utc
  readonly page: PageEntry
  /** The frame whose document opened it, where its reporter says: a page script's window does. */
  readonly frame?: Target.NavigableId | undefined
  /** The hop of a WebSocket's handshake, where its reporter knows it: the browser's protocol does. */
  readonly handshake?: NetworkRequest.HopId | undefined
  /** Who reported it: the browser's protocol, or a page script that watches the page's sockets. */
  readonly observedBy: "browser" | "script"
  readonly frames: Events.Channel<NetworkConnection.Frame>
  readonly closed: Deferred.Deferred<Target.CloseReason>
}

/**
 * What a page script reports of a connection, in the realm it runs in: the adapter's connection facts, less the
 * navigable the realm gives, and an overflow, after which the script reports none of the connection's frames.
 */
export type ScriptConnectionFact =
  | {
    readonly _tag: "ConnectionOpened"
    readonly connection: NetworkConnection.Id
    readonly kind: NetworkConnection.Kind
    readonly url: Url.Url
  }
  | {
    readonly _tag: "ConnectionFrame"
    readonly connection: NetworkConnection.Id
    readonly frame: NetworkConnection.Frame
  }
  | { readonly _tag: "ConnectionFailed"; readonly connection: NetworkConnection.Id; readonly error: string }
  | { readonly _tag: "ConnectionOverflowed"; readonly connection: NetworkConnection.Id }
  /** The observation that reported it was removed while it was open. */
  | { readonly _tag: "ConnectionUnobserved"; readonly connection: NetworkConnection.Id }
  | {
    readonly _tag: "ConnectionClosed"
    readonly connection: NetworkConnection.Id
    readonly reason?: Target.CloseReason | undefined
  }

/** The events of a page: one channel per kind. */
export interface PageEvents {
  readonly popup: Events.Channel<PopupEvent>
  readonly dialog: Events.Channel<PromptEvent>
  /** Dialogs a handler decided; the policy's decisions are `autoResolution`'s. */
  readonly handledDialog: Events.Channel<HandledPromptEvent>
  readonly dialogClose: Events.Channel<DialogCloseEvent>
  readonly fileChooser: Events.Channel<FileChooserEvent>
  readonly autoResolution: Events.Channel<AutoResolutionEvent>
  readonly navigation: Events.Channel<NavigationEvent>
  readonly lifecycle: Events.Channel<PageLifecycle.PageLifecycle>
  readonly request: Events.Channel<NetworkRequest.NetworkRequest>
  readonly response: Events.Channel<ResponseEvent>
  readonly requestEnd: Events.Channel<RequestEndEvent>
  readonly console: Events.Channel<ConsoleMessage.ConsoleMessage>
  readonly exception: Events.Channel<UncaughtException.UncaughtException>
  readonly download: Events.Channel<DownloadEntry>
  readonly worker: Events.Channel<WorkerEntry>
  readonly connection: Events.Channel<ConnectionEntry>
}

/** The events of a context: the kinds its modules take a context for. */
export interface ContextEvents {
  readonly autoResolution: Events.Channel<AutoResolutionEvent>
  readonly dialogClose: Events.Channel<DialogCloseEvent>
  readonly navigation: Events.Channel<NavigationEvent>
  readonly lifecycle: Events.Channel<PageLifecycle.PageLifecycle>
  readonly request: Events.Channel<NetworkRequest.NetworkRequest>
  readonly response: Events.Channel<ResponseEvent>
  readonly requestEnd: Events.Channel<RequestEndEvent>
  readonly console: Events.Channel<ConsoleMessage.ConsoleMessage>
  readonly exception: Events.Channel<UncaughtException.UncaughtException>
  readonly download: Events.Channel<DownloadEntry>
  readonly worker: Events.Channel<WorkerEntry>
  readonly connection: Events.Channel<ConnectionEntry>
}

/** A frame of a page: where it is in the tree, and its current document, once one has committed. */
export interface FrameEntry {
  readonly id: Target.NavigableId
  readonly parent: Target.NavigableId
  readonly document: Option.Option<Target.DocumentId>
  /** Set while a frame attached while already running hasn't answered its setup, and that setup hasn't ended. */
  readonly running?: boolean | undefined
  readonly url: Url.Url
  /** Its name, as the backend reported it with its current document. */
  readonly name: Option.Option<string>
}

/** A cross-document navigation currently under way in a frame. */
export interface PendingNavigation {
  readonly navigation: PageNavigation.Id
  readonly frame: Target.NavigableId
  readonly url: Url.Url
}

/**
 * The latest cross-document navigation currently under way in `frame` or any of its ancestors up to `page` (always
 * including `page`), or `undefined` when none is pending. A child frame's navigation does not block its parent or
 * sibling frames; an ancestor's or the main frame's blocks every descendant frame.
 */
export { childPendingNavigation, pendingNavigation } from "./navigated.ts"

/** An unconfirmed input-guard removal (fill guard or stray pointer guard) tracked across pending navigations on its page. */
export interface PendingInputGuard {
  readonly document: Target.DocumentId
  readonly frame: Target.NavigableId
  readonly removal: Fiber.Fiber<unknown, unknown>
  /** Whether an unconfirmed cleanup failure permanently blocks page input (true for fill guards, false for stray pointer guards). */
  readonly failOnError: boolean
  holding: boolean
  done: boolean
}

/**
 * Page-level input guard cleanup state: active holds keeping `input` closed, whether an unconfirmed
 * fill-guard cleanup failure permanently closed `input`, and removals still in flight across pending navigations.
 */
export interface InputGuardState {
  holds: number
  broken: boolean
  readonly pending: Set<PendingInputGuard>
}

/** Everything about a page that changes: what the browser says of it, and the caller's settings for it. */
export interface PageState {
  /** Active dialog details, independent of the bounded event history. */
  readonly dialog: Option.Option<PromptEvent>
  readonly status: PageStatus
  /** Why a page still opening never will. */
  readonly failed?: string | undefined
  /** Its frames, in the order they were added, as `page.frames` shows them under the page. */
  readonly frames: ReadonlyArray<FrameEntry>
  /** Its dedicated workers. */
  readonly workers: ReadonlyArray<WorkerEntry>
  /** Whether dedicated workers it had as it was attached to have yet to join `workers`. */
  readonly workersPending?: boolean | undefined
  /**
   * The navigations to a new document under way in the page's frames, its main frame's included, from their start
   * to their end. A browser may answer nothing evaluated in a frame's document until such a navigation commits.
   */
  readonly navigating: ReadonlyArray<PendingNavigation>
  /**
   * The scope that releases the page, when the library owns it (CONCEPTS.md §3): its creator's, or for a popup,
   * its opener's; a transfer moves it.
   */
  readonly owner: Option.Option<Scope.Scope>
  /** `Dialog.handle` registrations, oldest first: the latest decides. */
  readonly promptHandlers: ReadonlyArray<Handler<PromptEvent>>
  /** `FileChooser.handle` registrations, oldest first: the latest decides. */
  readonly chooserHandlers: ReadonlyArray<Handler<FileChooserEvent>>
  /** Its routes, oldest first: the most recent is asked first. */
  readonly routes: ReadonlyArray<RouteEntry>
  /**
   * How many times a handler answered the page's `beforeunload` prompt with stay, as the browser accepted: a
   * `close` that waits on the prompt fails once it grows.
   */
  readonly stayed: number
}

export interface PageEntry {
  execution: Execution.Dispatch
  readonly id: Target.NavigableId
  /** Fixed: a page never changes context. */
  readonly context: UserContext.Id
  readonly contextEntry: ContextEntry
  readonly state: Readable<PageState>
  readonly closed: Deferred.Deferred<Target.CloseReason>
  /** Input to one page is serialized (CONCEPTS.md §5). */
  readonly input: Semaphore.Semaphore
  /** Attached while already running, so it may be blocked and stay opening until it answers. */
  readonly running: boolean
  /** Fill-guard cleanup holds and failure state guarding `input` across pending navigations. */
  readonly inputGuard: InputGuardState
  /**
   * The keys and buttons held and the pointer's position, which every gesture is built from: written only by the
   * gesture holding `input`, the one state the fold doesn't write (CONCEPTS.md §5).
   */
  readonly inputState: Input.State
  /** The numbers its snapshots prefix a frame document's refs with (`FrameRefs`). */
  readonly frameRefs: FrameRefs
  /** Where its main frame last committed a new document, among the events the fold publishes. */
  readonly navigated: Events.Navigated
  readonly events: PageEvents
  /**
   * The id of the page, or of the frame, the backend says opened this one, which can name a page or frame the model
   * doesn't have yet; `None` when it names none.
   */
  readonly openerId: Option.Option<Target.NavigableId>
  /**
   * The opener's `asOpener`, once the model has the opener, or that of the page of the frame that opened this one:
   * an adopted page can be listed before its opener, so this is set when the opener's page or frame is added. It
   * holds the opener's page while the opener can still be given: a crashed opener's until its context ends, even
   * when the popup is added after the crash.
   */
  opener: OpenerRef | undefined
  /**
   * What this page's popups hold it by. The fold empties it once this page ends other than by crashing, or its
   * context ends, so no popup, live or ended, keeps the page's entry after it can no longer be given.
   */
  readonly asOpener: OpenerRef
}

/** A page as its popups hold it: `undefined` once it can no longer be given as their opener. */
export interface OpenerRef {
  page: PageEntry | undefined
}

/**
 * The numbers a page's snapshots prefix a frame document's refs with (`f2e3`): one for each document and engine
 * table, given the first time a snapshot reaches it, kept while the document lives, and never given again in the
 * page, so a ref names the same element in every snapshot and a navigated frame's old refs name nothing.
 */
export interface FrameRefs {
  /** By `${document} ${generation}`. */
  readonly numbers: Map<string, { readonly document: Target.DocumentId; readonly number: number }>
  /** The last number given. */
  last: number
}

/** A context's settings, from the options it was created with (`UserContext.Options`). */
export interface ContextSettings {
  /**
   * Whether the library created it, so its policies apply: dialogs no handler claims are decided, and file
   * choosers no handler answers are canceled (CONCEPTS.md §5).
   */
  readonly owned: boolean
  /** Whether this context was created for recovery instead of disposal on disconnect. */
  readonly reclaimable: boolean
  /** `None` for a context nobody set a policy for, such as the default context: no automatic decision. */
  readonly policy: Option.Option<DialogPolicy>
  /** Events retained per kind and target, for `history` (`UserContext.Options.eventLog`). */
  readonly eventLog: number
  /** The layout its pages' keyboards type with (`UserContext.Options.keyboardLayout`). */
  readonly keyboardLayout: Keyboard.Layout
  /** The attribute its pages' `getByTestId` matches (`UserContext.Options.testIdAttribute`). */
  readonly testIdAttribute: string
  /** What its pages' relative URLs and URL patterns resolve against (`UserContext.Options.baseURL`). */
  readonly baseURL: string | undefined
}

/** Permissions granted to a context, for an origin or every one, until the grant's scope closes. */
export interface GrantEntry {
  readonly origin: Option.Option<string>
  readonly permissions: ReadonlyArray<string>
  /** What it sets them to: a grant's `granted`, a denial's `denied`. */
  readonly setting: Adapter.PermissionSetting
}

/** Everything about a context that changes: its pages and workers, its end, and the caller's settings. */
export interface ContextState {
  readonly pages: ReadonlyArray<PageEntry>
  /** Its workers: its pages' dedicated workers, and its shared and service workers. */
  readonly workers: ReadonlyArray<WorkerEntry>
  readonly closed: Option.Option<Target.CloseReason>
  readonly settings: ContextSettings
  /** Its routes, oldest first: asked after a page's own. */
  readonly routes: ReadonlyArray<RouteEntry>
  /** The permission grants and denials in force, oldest first, which a reset sets again (`grants.ts`). */
  readonly grants: ReadonlyArray<GrantEntry>
}

export interface StorageSourceObserver {
  /** Called with the page whose document or request reached the origins, where one did. */
  readonly observe: (origins: ReadonlyArray<string>, cookieOnly?: boolean, page?: PageEntry) => void
  readonly origins: Map<Target.NavigableId, string>
}

/** The emulation a context was created with that a trace's header states, with its defaults applied. */
export interface CreatedEmulation {
  readonly viewport?: {
    readonly width: number
    readonly height: number
    readonly deviceScaleFactor: number
    readonly mobile: boolean
  } | undefined
  readonly userAgent?: string | undefined
}

export type LaunchNetworkPolicy = "direct" | "proxy" | "tls" | "unverified"

export interface ContextEntry {
  /** Host request policy known for a context this connection configured. */
  routeFetchPolicy?: LaunchNetworkPolicy | {
    readonly origin: string | undefined
    readonly username: string
    readonly password: Redacted.Redacted<string>
  } | undefined
  /** Created by this connection and not yet handed out: `browser.contexts` leaves it out until it has its handle. */
  awaitingHandle?: boolean | undefined
  storageReplacing?: boolean | undefined
  storageSources?: StorageSourceObserver | undefined
  timings?: Map<NetworkRequest.HopId, NetworkRequest.Timing> | undefined
  sizes?: Map<NetworkRequest.HopId, NetworkRequest.Sizes> | undefined
  /** Where its downloads go now, set on each setup, a reclaim's included; none where it sets no directory. */
  downloads?: DownloadDirectory | undefined
  /**
   * Whether it cancels challenges no route answers, set on each setup, a reclaim's included: its claim carries it, so
   * a reclaim that doesn't set it keeps it.
   */
  cancelsChallenges?: boolean | undefined
  /** The viewport and user agent it was created with, for its life, set on each setup; none where it declares neither. */
  created?: CreatedEmulation | undefined
  readonly id: UserContext.Id
  /** Fixed: the default context exists for the whole connection. */
  readonly isDefault: boolean
  readonly state: Readable<ContextState>
  readonly closed: Deferred.Deferred<Target.CloseReason>
  readonly events: ContextEvents
}

/**
 * What changes about a document: its URL, which a same-document navigation changes, its readiness, and its
 * generation, which `document.open()` increments as it returns readiness to `loading`.
 */
export interface DocumentState {
  readonly url: Url.Url
  readonly readiness: "loading" | "interactive" | "complete"
  readonly generation: number
  /** The model's `realmStamp` when a window realm of the document was last added or removed; 0 while none was. */
  readonly realms: number
}

export interface DocumentEntry {
  readonly id: Target.DocumentId
  /** Fixed: no backend built activates a prerender, which is all that moves a document (CONCEPTS.md §4). */
  readonly navigable: Target.NavigableId
  readonly state: Readable<DocumentState>
  readonly ended: Deferred.Deferred<Target.CloseReason>
}

/** Where an event belongs: the page and the context whose channels it is published on, whichever there are. */
export interface Owner {
  readonly page: Option.Option<PageEntry>
  readonly context: Option.Option<ContextEntry>
}

/** A navigation's outcome, latched once. */
export interface NavigationEntry {
  readonly id: PageNavigation.Id
  readonly outcome: Deferred.Deferred<Adapter.NavigationOutcome>
  /** The page or frame it runs in, once the browser reported its start. */
  navigable?: Target.NavigableId | undefined
  /** Where it was going, once the browser reported its start. */
  url?: Url.Url | undefined
  /** Its document's URL as it ended, where the model had the document: what remains once that is replaced. */
  endedUrl?: Url.Url | undefined
  /**
   * Done when that frame itself is removed, whether or not the navigation has ended; an outcome can still arrive
   * after. Not done when the frame goes with its page.
   */
  readonly removed: Deferred.Deferred<void>
}

/**
 * How far a navigation got, as the model saw it: what a navigation's timeout names. Each stage is the latest the
 * browser reported, so a redirect's next request replaces the one before and clears its pause and status.
 */
export interface NavigationProgress {
  /** Where it was going, once the browser reported its start. */
  readonly started: Option.Option<Url.Url>
  /** Its latest request: where it went, and when the model saw it sent, on the browser's clock. */
  readonly request: Option.Option<{ readonly url: string; readonly sent: MonotonicInstant.MonotonicInstant }>
  /**
   * That request, paused until the browser applies a decision or ends the pause: the pattern of the route being
   * asked about it, or none while it waits for the first; once decided, `decided` says by a route, `route` naming it,
   * or by the default, applied where no route decided.
   */
  readonly paused: Option.Option<{
    readonly route: Option.Option<Redaction.RoutePattern>
    readonly decided?: "route" | "default" | undefined
  }>
  /** The status the response to that request came with, or a paused response carried. */
  readonly status: Option.Option<number>
  /**
   * How it ended, once the browser reported it, as when the end comes before its command's reply: what it left in its
   * frame (a new document, its own document for a same-document navigation, an error page, or none), and the
   * outcome's tag. A commit seen before the end sets it too, and an error page attributed to it, before or after
   * its end, makes it an error page.
   */
  readonly ended?: {
    readonly document: "new" | "same" | "error" | "none"
    readonly outcome: string
  } | undefined
}

/** A navigation as the browser first reported it in a page or a frame. */
export interface ReportedNavigation {
  readonly navigation: PageNavigation.Id
  /** Where it was first seen going: its start's URL, or its first request's. */
  readonly url: string
  /** Its place among every navigation the model has seen reported, counting from 1. */
  readonly sequence: number
}

/** A navigation command in flight in a page or a frame (`Model.navigationCommand`). */
export interface NavigationCommand {
  readonly overlapped: () => boolean
  readonly end: () => void
}

export interface Model {
  /** Owns background cleanup until the connection ends. */
  readonly scope: Scope.Scope
  /** The adapter, its calls bounded by the operation they run in (`boundedAdapter.ts`). */
  readonly adapter: BoundedAdapter.Bounded
  /** Why the connection ended, using the reason for an explicit close or an observed process exit when available. */
  readonly ended: Effect.Effect<Target.CloseReason>
  /** Whether the connection hasn't ended. */
  readonly isConnected: Effect.Effect<boolean>
  /** Ends the browser for every client (`AdapterConnection.closeBrowser`), and waits for the connection's end. */
  readonly closeBrowser: Effect.Effect<void, Adapter.AdapterError | Deadline.Timeout>
  /** The console arguments kept for subscriptions to calls, and their claims. */
  readonly consoleArguments: ConsoleArguments.Table

  // ── Reads: entities by id, and the state they hold ──

  /** Every page of the browser, in the order they were added. */
  readonly pages: Readable<ReadonlyArray<PageEntry>>
  /** Every context of the browser, in the order they were added, until it is removed or the connection is lost. */
  readonly contexts: Readable<ReadonlyArray<ContextEntry>>
  /** Announces `contexts` again, unchanged, once a context has its handle. */
  readonly touchContexts: Effect.Effect<void>
  /** A page the model keeps, by id. */
  readonly page: (id: Target.NavigableId) => Option.Option<PageEntry>
  /** A document the model keeps, by id, until it ends. */
  readonly document: (id: Target.DocumentId) => Option.Option<DocumentEntry>
  /** A page's or a frame's current document; `None` until one commits, and once it is gone. */
  readonly documentOf: (navigable: Target.NavigableId) => Effect.Effect<Option.Option<Target.DocumentId>>
  /** Counts the window realms added and removed, so a reader can tell which documents' realms changed since. */
  readonly realmStamp: () => number
  /** The response of a navigation request, by hop. */
  readonly response: (hop: NetworkRequest.HopId) => Option.Option<NetworkResponse.NetworkResponse>
  /** A hop the model still keeps, by id: its request, its response so far, and its end. */
  readonly hop: (hop: NetworkRequest.HopId) => Option.Option<HopEntry>
  /**
   * A hop the adapter named before its request event came, as a route's request can be, while the model awaits
   * that event: done with the hop as the event folds it, or with why the event won't come.
   */
  readonly issuedHop: (hop: NetworkRequest.HopId) => Option.Option<Deferred.Deferred<IssuedHop>>
  /**
   * Records a request this runtime handed a route handler for a hop, so the reads of a retained hop accept it as an
   * observation of that hop: the pause's own request, or the one a route sees after an earlier route changed it.
   */
  readonly handedOut: (request: NetworkRequest.NetworkRequest) => void
  /**
   * The hop a request observes while the model keeps it: the hop whose own request it is, or the hop a request
   * recorded by `handedOut` names, through the hop a provisional id was adopted onto. `None` for a copy, a request
   * another runtime made, or a hop the model no longer keeps.
   */
  readonly observedHop: (request: NetworkRequest.NetworkRequest) => Option.Option<HopEntry>
  /** Ends when the connection does. */
  readonly lost: Deferred.Deferred<void>

  // ── Commands: each applied by the fold, in order with the facts, before it returns ──

  /** A context's entry, made now if its fact hasn't arrived yet, as when its creation's reply comes first. */
  readonly context: (id: UserContext.Id) => Effect.Effect<ContextEntry>
  /**
   * A context this connection's `createUserContext` just made: when the reply comes before the browser's report, the
   * entry is made here, marked as awaiting its handle, as the report would have made it.
   */
  readonly createdContext: (id: UserContext.Id) => Effect.Effect<ContextEntry>
  /** Sets a context's settings, as the library creates it. */
  readonly configure: (context: ContextEntry, settings: ContextSettings) => Effect.Effect<void>
  /** Observes storage sources only within the requesting context's scope. */
  readonly observeStorageSources: (
    context: ContextEntry,
    observe: StorageSourceObserver["observe"]
  ) => Effect.Effect<void, never, Scope.Scope>
  /**
   * The navigation's entry, created by whichever comes first: its first fact, or the caller waiting for it. Each call
   * holds it for that caller until its `forget`.
   */
  readonly navigation: (id: PageNavigation.Id) => Effect.Effect<NavigationEntry>
  /**
   * How far a navigation got, until it is forgotten or its page or frame goes. One a caller waits on, or the first
   * reported in a frame while a navigation command is in flight there, is kept whatever the bound; any other may be
   * dropped past it, so `None` doesn't mean the browser reported nothing.
   */
  readonly progress: (id: PageNavigation.Id) => Option.Option<NavigationProgress>
  /**
   * The navigation the browser most recently reported for the first time in a page or a frame, by its start or a
   * request or pause that names it, until the navigable goes. A navigation counts only at its first report, so a
   * later request of one the model has seen, such as a redirect's, doesn't make it the latest; one seen so long ago
   * that the model has dropped it would count again.
   */
  readonly latestNavigation: (navigable: Target.NavigableId) => Option.Option<PageNavigation.Id>
  /**
   * The last two navigations first reported in a page or a frame, oldest first, until the navigable goes: enough to
   * tell whether exactly one was reported after a given sequence. Nothing in it ties a navigation to the command
   * that started it.
   */
  readonly reportedNavigations: (navigable: Target.NavigableId) => ReadonlyArray<ReportedNavigation>
  /** The sequence of the navigation most recently reported in any navigable; 0 before any. */
  readonly reportedSequence: () => number
  /**
   * Notes a navigation command this connection sends in a page or a frame, until its `end`, at its reply or exit.
   * `overlapped` says whether another of the connection's navigation commands in that navigable was in flight at any
   * point since this one was sent. Until it ends, the navigable keeps its reports, and the first navigation reported
   * there since it was sent keeps its progress, however many other navigations arrive. Its caller registers it with
   * `end` as the release, so an interruption can't leave it in flight; once it ends, the navigable's reports are
   * trimmed back within their bound.
   */
  readonly navigationCommand: (navigable: Target.NavigableId) => NavigationCommand
  /**
   * Releases one caller's hold on a navigation (`navigation`), once it has its outcome or leaves: each caller holds it
   * once, and the navigation and its progress are forgotten once nothing holds them, another caller or a command.
   */
  readonly forget: (id: PageNavigation.Id) => Effect.Effect<void>
  /**
   * Where the verdict of a pointer guard or a fill's watch arrives, by the token the action armed it with
   * (`Adapter.guardVerdicts`).
   */
  readonly guardVerdict: (token: string) => Effect.Effect<Deferred.Deferred<string | null>>
  /** Forgets a guard's verdict once its action no longer waits for it. */
  readonly forgetGuard: (token: string) => Effect.Effect<void>
  /**
   * What the guards of one arming have reported (`Adapter.guardReports`), from this call on, until `forgetGuard`
   * forgets the token: the guard's scope and sequence number, separated by a space.
   */
  readonly guardReports: (token: string) => Effect.Effect<ReadonlyArray<string>>
  /** Adds a `Dialog.handle` registration to a page for the scope: the latest decides. */
  readonly handlePrompts: (page: PageEntry, handler: Handler<PromptEvent>) => Effect.Effect<void, never, Scope.Scope>
  /** Adds a `FileChooser.handle` registration to a page for the scope: the latest decides. */
  readonly handleChoosers: (
    page: PageEntry,
    handler: Handler<FileChooserEvent>
  ) => Effect.Effect<void, never, Scope.Scope>
  /** Adds a route to a page or a context for the scope: the most recent is asked first. */
  readonly route: (owner: PageEntry | ContextEntry, route: RouteEntry) => Effect.Effect<void, never, Scope.Scope>
  /**
   * Folds what a page script reports of a connection, attributed to the page and context of the realm that reported
   * it, as the adapter's connection facts are; nothing once the realm is gone.
   */
  readonly reportConnection: (realm: Target.RealmId, fact: ScriptConnectionFact) => Effect.Effect<void>
  /** The page a realm belongs to, a worker's too, while the realm lasts; none for one it doesn't know. */
  readonly realmPage: (realm: Target.RealmId) => Option.Option<PageEntry>
  /** Adds a permission grant in force to a context for the scope. */
  readonly grant: (context: ContextEntry, grant: GrantEntry) => Effect.Effect<void, never, Scope.Scope>

  // ── Ownership (CONCEPTS.md §3) ──

  /** Readies `scope` to release pages, before its first page's release is added to it (`ownership.ts`). */
  readonly closesIn: Ownership.Ownership["closesIn"]
  /** Notes a creation's start, and returns what takes over its cleanup if `scope` must wait for it (`ownership.ts`). */
  readonly creating: Ownership.Ownership["creating"]
  /** Makes `scope` the page's owner, which releases it, and its popups, as it closes. */
  readonly own: (page: PageEntry, scope: Scope.Scope) => Effect.Effect<void>
  /**
   * Closes a page its owner's scope released, and waits for the page's end under the default budget; with `by`,
   * only while `by` still owns it.
   */
  readonly release: (page: Target.NavigableId, by?: Scope.Scope) => Effect.Effect<void>
  /**
   * Sends a page's close in a fiber of the model's scope, which runs to its own end however long its sender waits:
   * `Page.close` waits for the page's end instead.
   */
  readonly closeApart: (
    page: Target.NavigableId,
    options: Adapter.ClosePage
  ) => Effect.Effect<Fiber.Fiber<void, Adapter.AdapterError>>
  /** A scope for a created context's finalizers, which its creator's scope closes (`ownership.ts`). */
  readonly holdContext: Ownership.Ownership["holdContext"]
  /**
   * Removes a context its creator's scope released, and waits for its end, after its pages', under the default
   * budget.
   */
  readonly remove: Ownership.Ownership["remove"]
  readonly removedWith: (context: ContextEntry, scope: Scope.Scope, removes: () => boolean) => void
  /** Runs a page's cleanup, waiting for it unless the page is closing and may hold its answer (`ownership.ts`). */
  readonly inPage: Ownership.Ownership["inPage"]
  /** Moves a page's ownership to `to`, which then releases it (CONCEPTS.md §3, transfers). */
  readonly transfer: (page: Target.NavigableId, to: Scope.Scope) => Effect.Effect<void>
}

/**
 * The most request hops remembered at once, for responses to find their request and bodies their end: finished
 * hops are dropped first, oldest first.
 */
export const maxHops = Fold.maxHops

/**
 * A model and its fold. The fold is the adapter's sink, installed before the adapter connects (`connect`), so the
 * model is made first and given its adapter after: what needs the adapter, deciding obligations and releasing
 * pages, waits for it.
 */
export const make = Effect.fnUntraced(function*() {
  const modelScope = yield* Effect.scope
  const ownership = yield* Ownership.make()
  const consoleArguments = ConsoleArguments.make()
  /** The adapter, bounded, once connected */
  let adapter: Model["adapter"] | undefined
  const fold = yield* Fold.make({
    release: ownership.release,
    consoleArguments,
    restored: (page, document) =>
      Effect.suspend(() =>
        adapter === undefined
          ? Effect.void
          : Restoration.run(adapter, page, document).pipe(Effect.forkIn(modelScope), Effect.asVoid)
      )
  })
  // Runs after the browser's own finalizers, which close it, and after the watcher of its connection is gone: what
  // is still open, such as a context or page held past the browser's scope, ends with the browser
  const ended = yield* Deferred.make<Target.CloseReason>()
  /** Whether the browser is closing, so the connection's end says it was closed rather than lost. */
  const ending: Kit.Ending = {}
  yield* Effect.addFinalizer(() =>
    Deferred.succeed(ended, new Target.BrowserClosed({})).pipe(
      Effect.andThen(fold.loseConnection(new Target.BrowserClosed({})))
    )
  )
  yield* Obligations.run({ fold, connected: ownership.connected }).pipe(Effect.forkIn(modelScope))

  let attached: Adapter.AdapterConnection | undefined
  /** Gives the model its adapter, once connected, and folds the connection's loss when it comes. */
  const attach = (connected: Adapter.AdapterConnection): Effect.Effect<Model, never, Scope.Scope> =>
    Effect.gen(function*() {
      attached = connected
      const bounded = BoundedAdapter.make({
        ...connected,
        // A removal that fails releases a context still being created, such as one a late cleanup removes after
        // its creator's deadline: it is listed as observed rather than hidden
        removeUserContext: (id) =>
          connected.removeUserContext(id).pipe(
            Effect.onError(() => fold.sink({ _tag: "UserContextReleased", context: id }))
          )
      })
      connected.closingPages?.((ids, release, held) =>
        Effect.suspend(() => {
          const pages = ids.flatMap((id) => Option.toArray(fold.page(id)))
          return ownership.whileAnswering(pages, release, held)
        })
      )
      adapter = bounded
      yield* ownership.attach(connected, bounded.claims)
      yield* connected.closed.pipe(
        // An explicit close keeps its reason. A launched adapter classifies its process before reporting the loss.
        Effect.andThen(Effect.suspend(() => {
          const reason = ending.browserEnd ?? connected.processEnd?.() ?? new Target.ConnectionLost({})
          return Deferred.succeed(ended, reason).pipe(Effect.andThen(fold.loseConnection(reason)))
        })),
        Effect.forkScoped
      )
      const release = (page: Target.NavigableId, by?: Scope.Scope) =>
        Effect.suspend(() => {
          const entry = fold.page(page)
          return Option.isNone(entry) ? Effect.void : ownership.release(entry.value, by)
        })
      const model: Model = {
        scope: modelScope,
        adapter: bounded,
        ended: Deferred.await(ended),
        isConnected: Effect.map(Deferred.isDone(ended), (done) => !done),
        closeBrowser: Effect.suspend(() => {
          // A connection that has ended has no browser left to close, whatever the backend can do
          if (Deferred.isDoneUnsafe(ended)) return Effect.void
          Kit.requestClose(ending)
          return bounded.closeBrowser().pipe(
            Effect.tapError((error) =>
              Deadline.isTimeout(error) ? Effect.void : Effect.sync(() => Kit.refuseClose(ending))
            ),
            Effect.andThen(Deferred.await(ended))
          )
        }),
        consoleArguments,
        pages: fold.pages,
        contexts: fold.contexts,
        touchContexts: fold.touchContexts,
        page: fold.page,
        document: fold.document,
        documentOf: fold.documentOf,
        realmStamp: fold.realmStamp,
        response: fold.response,
        hop: fold.hop,
        issuedHop: fold.issuedHop,
        handedOut: fold.handedOut,
        observedHop: fold.observedHop,
        lost: fold.lost,
        context: (id) => fold.context(id, false),
        createdContext: (id) => fold.context(id, false, true),
        configure: fold.configure,
        observeStorageSources: fold.observeStorageSources,
        navigation: fold.navigation,
        progress: fold.progress,
        latestNavigation: fold.latestNavigation,
        reportedNavigations: fold.reportedNavigations,
        reportedSequence: fold.reportedSequence,
        navigationCommand: fold.navigationCommand,
        forget: fold.forget,
        guardVerdict: fold.guardVerdict,
        forgetGuard: fold.forgetGuard,
        guardReports: fold.guardReports,
        handlePrompts: (page, handler) => fold.register(page, "promptHandlers", handler),
        handleChoosers: (page, handler) => fold.register(page, "chooserHandlers", handler),
        route: fold.route,
        reportConnection: fold.reportConnection,
        realmPage: fold.realmPage,
        grant: fold.grant,
        own: fold.own,
        release,
        closesIn: ownership.closesIn,
        creating: ownership.creating,
        closeApart: ownership.closeApart,
        holdContext: ownership.holdContext,
        remove: ownership.remove,
        removedWith: ownership.removedWith,
        inPage: ownership.inPage,
        transfer: (page, to) =>
          Effect.suspend(() => {
            const entry = fold.page(page)
            if (Option.isNone(entry)) return Effect.void
            // Readied first: a popup added once the page has its new owner adds its release to that scope too
            return ownership.closesIn(to).pipe(
              Effect.andThen(fold.reown(entry.value, to)),
              Effect.andThen(Scope.addFinalizer(to, ownership.release(entry.value, to)))
            )
          })
      }
      return model
    })

  /** Marks the browser closing, for `BrowserClosed`: what ends from then on, as it shuts down, ends with it. */
  const closing = Kit.closing(ending)(new Target.BrowserClosed({})).pipe(
    Effect.andThen(
      Effect.suspend(() => attached === undefined ? Effect.void : attached.closing(new Target.BrowserClosed({})))
    )
  )
  return { sink: fold.sink, attach, closing }
})
