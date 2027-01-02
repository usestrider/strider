/**
 * The CDP adapter's state: its tables from CDP's ids to L1's, and the kit's pieces, in one object every module of
 * the adapter takes (`adapterKit.ts`).
 *
 * Identity: frames are keyed by frame id, documents by loader id, realms by `uniqueId` (context ids repeat after a
 * process swap), navigations by loader id, requests by session and request id.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import type * as Fiber from "effect/Fiber"
import * as Hash from "effect/Hash"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import type * as Fetch from "../../cdp/Fetch.ts"
import type * as Input from "../../cdp/Input.ts"
import type * as Network from "../../cdp/Network.ts"
import * as Page from "../../cdp/Page.ts"
import type * as Target from "../../cdp/Target.ts"
import type * as Dialog from "../../Dialog.ts"
import type * as Download from "../../Download.ts"
import type * as NetworkConnection from "../../NetworkConnection.ts"
import type * as NetworkRequest from "../../NetworkRequest.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as L1Target from "../../Target.ts"
import type * as UserContext from "../../UserContext.ts"
import type * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as Declarations from "../declarations.ts"
import type * as Gestures from "../input.ts"
import type * as Matrix from "../matrix.ts"
import * as Groups from "../objectGroups.ts"
import type * as ProtocolClient from "../protocolClient.ts"
import type * as Sizes from "../requestSizes.ts"
import type * as Timing from "../requestTiming.ts"
import * as Retired from "../retired.ts"
import * as SetupWait from "../setupWait.ts"
import * as WorldNames from "../worldNames.ts"
import { type Move, sync, type Unlisted } from "./moving.ts"

// ── Entries ───────────────────────────────────────────────────────────────────────────────────────────────

export type ContextGate = (
  state: State,
  target: TargetEntry,
  page: PageEntry | undefined,
  waiting: boolean,
  adopted: boolean
) => Effect.Effect<ProtocolClient.Synced, Adapter.AdapterError | Protocol.ProtocolError>
export type WorkerGate = (
  state: State,
  target: TargetEntry,
  waiting: boolean
) => Effect.Effect<ProtocolClient.Synced, Adapter.AdapterError | Protocol.ProtocolError>

export class ContextEntry {
  declare requestSizes?: Map<string, Sizes.Collector> | undefined
  declare requestTiming?: Map<string, Timing.Collector> | undefined
  declare proxy?: Adapter.ProxyOptions | undefined
  declare readonly id: UserContext.Id
  /** CDP's id; the default context's too, once a page in it reports it. */
  declare browserContextId: string | undefined
  declare readonly isDefault: boolean
  /** Focus is emulated for the context's whole life: its pages are tabs, which render only with it. */
  declare focusEmulated?: boolean | undefined
  /**
   * A service worker has attached in the context, so its pages that collect bodies get a body mirror
   * (`TargetEntry.bodyMirror`), until their collection ends: a context with none pays nothing for them.
   */
  declare serviceWorker?: true | undefined
  /** The context's pages ignore certificate errors: it accepts them, or its client certificate proxy checks them. */
  declare ignoreCertificateErrors?: boolean | undefined
  /**
   * The context's overrides whose releases were skipped because its removal was to follow, by kind, which a removal
   * the browser refuses releases after all (`restoreContext`).
   */
  declare retiredOverrides?: Map<Adapter.Override["_tag"], Adapter.Declaration> | undefined
  declare removing: boolean
  declare disposed?: boolean | undefined
  declare lifecycleLock?: Semaphore.Semaphore | undefined
  /**
   * A declaration gave its downloads a directory, and the context still answers for it: set as the declaration is
   * registered, or as the context is made while a browser-wide one is in force (`keepEndedFramesIfDeclared`), kept
   * while the context retires, and cleared when the declaration is released with the context left open or when the
   * context is removed.
   */
  declare keepsEndedFrames?: boolean | undefined
  /** The ids of its frames that have ended, which `State.retiredFrames` holds (`retireFrame`). */
  declare retiredFrames?: Set<string> | undefined
  declare gate: ContextGate
  declare workerGate: WorkerGate
  constructor(id: UserContext.Id, browserContextId: string | undefined, isDefault: boolean) {
    this.id = id
    this.browserContextId = browserContextId
    this.isDefault = isDefault
    this.removing = false
  }
}

/** Serialize context commands with disposal; removal in progress alone does not prove it succeeded. */
export const contextLock = (context: ContextEntry) => context.lifecycleLock ??= Semaphore.makeUnsafe(1)

export type TargetKind = "page" | "iframe" | "worker" | "service_worker" | "shared_worker" | "other"

/**
 * How many messages of one kind are remembered, past which the oldest go, to be reported again if Chromium sends them
 * again. It keeps 1,000 in a store, and a page can have several.
 */
const remembered = 10_000

export type MessageKind = "exception" | "entry"

/** How many times each message was reported or heard, the oldest first. */
export interface Tally extends Partial<Record<MessageKind, Map<string, number>>> {
  /**
   * Console calls, together for each target and time, each count by the context id the call was sent with. A time's
   * counts are forgotten whole, so that their sum never includes a call it has also forgotten.
   */
  console?: Map<string, Map<number, number>> | undefined
}

const tallied = <A>(counts: Map<string, A>, key: string, count: A) => {
  counts.set(key, count)
  if (counts.size > remembered) counts.delete(counts.keys().next().value!)
}

/** A `Log` entry's content as its identity, hashed so that a large message isn't kept. */
export const contentId = (content: ReadonlyArray<unknown>): string => {
  const text = JSON.stringify(content)
  return `${text.length} ${Hash.string(text)}`
}

/** The counts of what the session has heard since its last replay began, as of the message received at `received`. */
const hearingOf = (target: TargetEntry, received: number): Tally => {
  if (target.hearAfreshAfter !== undefined && received > target.hearAfreshAfter) {
    target.hearAfreshAfter = undefined
    replaying(target)
  }
  return target.hearing ??= {}
}

/**
 * What was reported of what a session's target keeps: a page's and its iframes' together, and each dedicated worker's
 * own, over all its sessions. Nothing for another target.
 */
const reportedOf = (target: TargetEntry): Tally | undefined => {
  if (target.kind === "worker") return target.reported
  if (target.kind !== "page" && target.kind !== "iframe") return undefined
  return target.page === undefined ? undefined : target.page.reported ??= {}
}

/**
 * Whether the page or dedicated worker has reported an exception or a `Log` entry that Chromium sends again, which is
 * then not reported. Otherwise it's recorded as reported. `id` is what Chromium stores with a message and sends the
 * same each time: an exception's number, a session's own, so told apart by target too, and a `Log` entry's content,
 * without the target, since sessions share those. Messages can share a timestamp and `id`, so the nth copy a session
 * hears since its last replay began is new only where the page or worker has reported fewer than n. `received` is the
 * message's receive sequence.
 */
export const reportedBefore = (
  target: TargetEntry,
  kind: MessageKind,
  at: number,
  id: number | string,
  received: number
): boolean => {
  const memory = reportedOf(target)
  if (memory === undefined) return false
  const key = kind === "entry" ? `${at} ${id}` : `${target.targetId} ${at} ${id}`
  const hearing = hearingOf(target, received)[kind] ??= new Map()
  const nth = (hearing.get(key) ?? 0) + 1
  tallied(hearing, key, nth)
  const reported = memory[kind] ??= new Map()
  if (nth <= (reported.get(key) ?? 0)) return true
  tallied(reported, key, nth)
  return false
}

const sum = (counts: ReadonlyMap<number, number>) =>
  Array.from(counts.values()).reduce((total, each) => total + each, 0)

/**
 * {@link reportedBefore} for a console call, which Chromium stores with its execution context, and sends with context 0
 * once that is destroyed. One with a context is a repeat as other messages are. One with context 0 may have been
 * reported under any, so it is new only where the session has now heard more calls of its time than have been
 * reported.
 */
export const callReportedBefore = (
  target: TargetEntry,
  at: number,
  contextId: number,
  received: number
): boolean => {
  const memory = reportedOf(target)
  if (memory === undefined) return false
  const key = `${target.targetId} ${at}`
  const hearing = hearingOf(target, received).console ??= new Map()
  const heard = hearing.get(key) ?? new Map<number, number>()
  const nth = (heard.get(contextId) ?? 0) + 1
  heard.set(contextId, nth)
  tallied(hearing, key, heard)
  const reported = memory.console ??= new Map()
  const counts = reported.get(key) ?? new Map<number, number>()
  const known = counts.get(contextId) ?? 0
  const unreported = contextId === 0 ? sum(heard) - sum(counts) : nth - known
  if (unreported <= 0) return true
  counts.set(contextId, known + unreported)
  tallied(reported, key, counts)
  return false
}

/** Chromium is about to send a session what it keeps from the start, so its copies are counted afresh. */
export const replaying = (target: TargetEntry) => {
  target.hearing = undefined
}

/**
 * A cross-site iframe of a page that may be in the back/forward cache. Chromium detaches the iframe's session as the
 * page is left and auto-attaches a new one on restore, after the iframe's `pageshow` may have run. Where the page has
 * something to keep on it, Strider attaches one of its own at once, which stays through the cache, and elsewhere only
 * remembers the iframe.
 */
export interface KeptFrame {
  readonly page: PageEntry
  readonly targetId: string
  readonly parentFrameId: string | undefined
  /**
   * The frame of the iframe whose session owns that parent, or none where the page's session does. The parent can be
   * a same-site frame, which nothing else records while the page is cached.
   */
  readonly holderFrameId: string | undefined
  /** The same-site frames from the parent up to the holder's frame or the page's, both left out. */
  readonly between: ReadonlyArray<string>
  /** The loader of the page's document the iframe is in. */
  readonly loaderId: string | undefined
  /** That document's URL as it was last left. Unknown where the page showed another by then. */
  url?: string | undefined
  /**
   * The first session attached since, which is set up and becomes the iframe's. For an iframe attached under a kept
   * session (`keepAttached`), the one it already had.
   */
  session?: ProtocolClient.Session | undefined
  target?: TargetEntry | undefined
  /**
   * The session Strider asked for, once the browser has named it, or the one of an iframe attached under a kept session:
   * its detach says that the iframe is gone, not that its page was left.
   */
  explicit?: string | undefined
  /**
   * The other session, left idle: its detach says that the page was left again, or that the iframe moved to its parent's
   * renderer.
   */
  idle?: ProtocolClient.Session | undefined
  /**
   * Whether Strider has asked for a session on it: only where its page has something to keep on it, or an iframe cached
   * with the same document, itself or another, was left with a request in flight, or the page is going back, or
   * forward, to that document. Set too where it has a session without asking, having been attached under a kept one.
   */
  asked?: boolean | undefined
  /** Done once the browser has answered the attach asked for. */
  asking?: Deferred.Deferred<void> | undefined
  /** Done as each attach of a worker, and the frame tree read, is answered after the iframe was cached again. */
  recaching?: ReadonlyArray<Deferred.Deferred<void>> | undefined
  /**
   * The session Chromium attached the iframe with on restore, where Strider hadn't asked. One that ends while its
   * attach is still held leaves the iframe cached again.
   */
  arrived?: ProtocolClient.Session | undefined
  /** Whether the iframe attached anew, held for the debugger, before the session asked for did. */
  superseded?: boolean | undefined
  /**
   * The iframe's frames and their documents as the model had them when it was cached again, which `adopt` lists.
   * Unknown before a first restore, and where the model no longer had the iframe's frame.
   */
  frames?: Page.FrameTree | undefined
  /**
   * The frame tree read while cached. With {@link frames} known, it only says what the frames are now named.
   */
  tree?: { readonly frameTree: Page.FrameTree; readonly received: number } | undefined
  /**
   * Whether the document was restored before the iframe could be listed: before its session attached, or with its parent
   * not listed. It is listed as a session of its attaches.
   */
  restored?: boolean | undefined
}

export interface AttachedReadiness {
  readonly readyState: "loading" | "interactive"
  /** The wire sequence of the answer. */
  readonly received: number
  /**
   * Whether the document was started over for a `documentOpened` no one had folded. One held from before the answer is
   * that reopening, and isn't counted again.
   */
  startedOver?: boolean | undefined
}

export interface TargetEntry {
  /**
   * Whether this iframe or dedicated worker target's document may be in the back/forward cache. The model has no frame
   * for a cached iframe, and no realm for a cached worker.
   */
  cached?: boolean | undefined
  /** For a dedicated worker found running: set until it is known whether its document is the current one. */
  placing?: boolean | undefined
  /** For a session kept through the cache, or one attached under such a session, once its document is cached. */
  readonly kept?: KeptFrame | undefined
  /**
   * The contexts a kept session, or an iframe's session attached under one, reported, which `Runtime.enable` reports only
   * once. One that ends while the iframe is cached moves to {@link heard}.
   */
  readonly contexts?: Map<string, Deferrable> | undefined
  /**
   * The contexts of worlds that aren't this connection's, whose console calls aren't reported, until each is destroyed:
   * each one's unique id by its id.
   */
  leftOut?: Map<number, string | undefined> | undefined
  /** For a dedicated worker's session: the worker's entry in {@link State.workerReports}. */
  reported?: Tally | undefined
  /**
   * For a page's, iframe's, or dedicated worker's session: messages heard since Chromium last began sending what it
   * keeps.
   */
  hearing?: Tally | undefined
  /** The receive sequence after which {@link hearing} starts over, at the first message counted past it. */
  hearAfreshAfter?: number | undefined
  /**
   * Console calls, exceptions, `Log` entries, and frame events of a cached document, and the creation and end of each
   * context that ended meanwhile, to fold once it is restored, in the order received.
   */
  heard?: Array<Deferrable> | undefined
  /**
   * For an out-of-process frame: the loader of the page's document it attached under. For a worker attached while
   * cached: that of the target that attached it.
   */
  readonly under?: string | undefined
  /**
   * What waits to be reported, in the order received. While a restore may be under way, Chromium announces a restored
   * frame only by its contexts, before the restore commits, so what arrives for contexts of frames the model doesn't
   * have is here: their creations, ends, and messages. A page's session also keeps here what its realms not yet
   * reported say, and every console call, exception, and `Log` entry that comes behind a waiting one. It also keeps
   * what an ended session of a cached iframe had logged and thrown, until the restore lists the frames (`left`).
   *
   * An out-of-process frame's session keeps nothing here of its own: what it keeps goes in its page's (`keeper`),
   * marked with the session (`Orphan.of`). It keeps what is of a context whose frame isn't listed, and, while the
   * frame tree is awaited, each message whose own frame isn't listed or that comes behind a waiting one. After that it
   * keeps each that comes behind a waiting one of its own.
   */
  orphans?: Array<Orphan> | undefined
  event: DispatchContext
  /** An out-of-process iframe's, once a button event has gone to it: what {@link loseButton} marks gone. */
  holder?: Gestures.Holder | undefined
  /**
   * The receive sequence number of the last `Network.policyUpdated` on the target's session: the browser process
   * sends it as it takes in a document a frame of the target committed.
   */
  policyUpdated?: number | undefined
  /** Recent network redirects of prefetch requests on this session, by their monotonic request time. */
  prefetchRedirects?:
    | Map<number, {
      readonly url: string
      readonly status: number
      readonly responseTime: number
    }>
    | undefined
  /**
   * For each request paused at the request stage in a context with proxy credentials, or challenged by the proxy, keyed
   * by `Fetch` request id: its `Network` id, and whether the proxy's challenge was answered. Kept until the request
   * finishes or fails, or its target ends; for a request its page has let go of, until Chromium no longer has one whose
   * headers were changed, or the request history drops its key (`dropReleased`).
   */
  proxyAuth?: Map<string, { readonly networkId: string | undefined; attempted: boolean }> | undefined
  readonly kind: TargetKind
  readonly targetId: string
  readonly session: ProtocolClient.Session
  readonly page: PageEntry | undefined
  /** For an out-of-process frame: the frame its session owns. */
  readonly frame: FrameEntry | undefined
  readonly url: string
  /** For a worker: its realm, once its context is created. */
  realm: RealmEntry | undefined
  /** For a dedicated worker: the frame whose document started it, as its target's `parentFrameId` names it. */
  readonly ownerFrameId?: string | undefined
  /**
   * For an out-of-process frame or dedicated worker: the target whose session attached it.
   */
  readonly attachedBy?: TargetEntry | undefined
  /**
   * For a dedicated worker attached already running, or cached: its full setup has finished, or the session has ended.
   * A cached worker's first setup doesn't finish it: the one at the restore does.
   */
  workerReady?: Deferred.Deferred<void> | undefined
  /** For a cached worker: its first setup, which hears its requests, has finished, or the session has ended. */
  listening?: Deferred.Deferred<void> | undefined
  /**
   * A matching request event may have gone unobserved on this session or one of its dedicated workers.
   * The missing IDs are unknown, so this lasts for the target session.
   */
  requestEventGap?: true | undefined
  /**
   * For a page or frame target: done with the crash event's receive sequence once the browser reports its renderer
   * gone, as by a crash. Made on first use, and cleared when a crashed frame reloads (`reloaded` in targets.ts). A
   * sync waiting on the renderer's replies stops then (`snapshot` in targets.ts).
   */
  gone?: Deferred.Deferred<number> | undefined
  /**
   * For a frame target: done once the browser has said whether its renderer is live (and any crash it reported has
   * run `rendererEnded`), or the target has ended. Made on first use. A declaration writes to the frame only after it,
   * unless the renderer is already known gone.
   */
  rendererChecked?: Deferred.Deferred<void> | undefined
  /** Whether `configureTarget` has completed for this target. */
  configured?: boolean | undefined
  /** Whether `folderWatchScript` has been installed on this target's session. */
  folderWatchInstalled?: boolean | undefined
  /** For an out-of-process frame: the origin of the document its session last committed. */
  origin?: string | undefined
  /** How many committed documents may have moved this page or frame to another renderer. */
  moves?: number | undefined
  /** Override kinds this target's session has switched on that Chromium keeps per renderer (`declare.ts`). */
  switchedOn?: Set<Adapter.Override["_tag"]> | undefined
  /** The isolate of the renderer a page or frame runs in, read once a setting that renderers share applies to it. */
  renderer?: string | undefined
  /** Whether `renderer` has been asked for. Without an answer, the target may still hold such a setting. */
  rendererAsked?: boolean | undefined
  /** Override kinds added, updated, or released while this target's renderer was gone. */
  missedOverrides?: Set<Adapter.Override["_tag"]> | undefined
  /** Whether init scripts were added or released while this target's renderer was gone. */
  missedScripts?: boolean | undefined
  /** Whether file chooser interception was added or released while this target's renderer was gone. */
  missedFileChooser?: boolean | undefined
  /** Whether body collection was added or released while this target's renderer was gone. */
  missedBodyCollection?: boolean | undefined
  /**
   * The acknowledged durable response limit, or `undefined` when disabled. An unanswered write or a renderer
   * reload leaves it `"unknown"` until the next successful write.
   */
  durableMessages?: number | "unknown" | undefined
  /** Serializes durable configuration through its reply, including commands staged before a target resumes. */
  bodyCollectionLock?: Semaphore.Semaphore | undefined
  /**
   * From before the write that starts keeping bodies in the browser until the events read before its reply have
   * folded: the limit under which a request that starts is kept by the adapter too (`inFlight.ts`).
   */
  switchingBodies?: { readonly limit: number } | undefined
  /**
   * From the write of a `Network.configureDurableMessages` that stops the renderer's buffer until the reply to one that
   * starts it again.
   */
  unbuffering?: true | undefined
  /**
   * A second session on a page's or out-of-process frame's target, attached while durable messages are on, that
   * keeps the bodies of responses a service worker makes, which durable messages don't keep (`bodyMirror` in
   * `declare.ts`). Its events aren't folded.
   */
  bodyMirror?: ProtocolClient.Session | undefined
  /**
   * The body mirror's attach, done once it has been attached and its `Network.enable` written, or the attach failed.
   * Release waits on it, so a mirror whose declaring fiber was interrupted is still detached.
   */
  mirrorAttach?: Deferred.Deferred<void> | undefined
  /**
   * For a dedicated worker: done once its script has loaded, or it has ended.
   * Evaluations in its realm wait on it (`Evaluation.evaluate`).
   */
  scriptLoaded?: Deferred.Deferred<void> | undefined
  /**
   * For a shared or service worker: done once its gate has had the reply to its `Fetch.enable`, success or error, or
   * had none to send, or the worker has ended. A shared worker's main script request, paused on the session of the
   * frame that made it, waits on it (`Obligations`), and so does a page session's detach of a service worker, which
   * releases the worker's start hold (`attached`).
   */
  interceptsWritten?: Deferred.Deferred<void> | undefined
  /**
   * For a service worker: set once its version turned redundant and Strider detached from it, so Chromium can end
   * it. Its realm then ends when Chromium destroys its target, not when its session ends (`releasedWorkers`).
   */
  released?: boolean | undefined
  /** For a service worker: set once its redundancy watch is installed (`watchRedundant`). */
  watched?: boolean | undefined
  /**
   * For a service worker that existed before Strider connected and didn't wait, which another client may hold: done
   * once Chromium reports its script loaded (`Inspector.workerScriptLoaded`), after its top level has run. Its
   * redundancy watch is armed with no breakpoint and evaluated again then if it found the script not yet started.
   */
  entryLoaded?: Deferred.Deferred<void> | undefined
  /**
   * For a service worker: set when its attach was received before the reply to the browser session's auto-attach
   * (`State.autoAttachReplied`), so it existed before any of Strider's page sessions could hold it, and Strider has
   * no start hold of its own to release.
   */
  existing?: boolean | undefined
  /** The intercept patterns last applied, so a change is applied once. */
  intercepts: string
  /**
   * For a frame's session: whether its patterns pause every `Other` request as it starts, only so a shared worker's
   * main script can be held, while nothing else of its patterns pauses them all.
   */
  holdsWorkerScripts?: boolean | undefined
  /**
   * Whether this target's patterns pause every request as it starts, so a catch-all `Fetch.enable` may be in effect
   * while the last write Chromium acknowledged, or any write still in flight, includes it.
   */
  catchesAllRequests?: boolean | undefined
  /**
   * The `Fetch.enable` / `Fetch.disable` writes that decide `holdsWorkerScripts` and `catchesAllRequests`. Chromium
   * applies a session's writes in the order they are sent, so either pattern may be in effect while the last write it
   * acknowledged, or any write still in flight, includes it; a write that fails changes nothing.
   */
  interceptWrites?: {
    sent: number
    acknowledged: number
    acknowledgedHolds: boolean
    acknowledgedAll: boolean
    readonly inFlightHolds: Set<number>
    readonly inFlightAll: Set<number>
  } | undefined
  /**
   * Requests paused at the request stage on this target only because of a catch-all pattern (`catchesAllRequests`,
   * `holdsWorkerScripts`, proxy credentials, carried header changes, or an active credential hold), keyed by `Fetch`
   * request id to their `Network` id. Kept until the request gets final response headers, pauses at the response
   * stage, finishes, fails, or its target ends, so a late `Fetch.authRequired` after interception narrows still
   * checks website-challenge coverage and preserves `Default` when uncovered. A request its page has let go of reports
   * none of those on this session: its entries stay until Chromium no longer has a request whose headers were changed,
   * or the request history drops its key (`dropReleased`).
   */
  unroutedAuthPauses?: Map<string, string | undefined> | undefined
  /**
   * Whether the HTTP cache was last set off, so a change is sent once; Chromium's default is on, and `"unknown"`
   * after a reply that failed or never came.
   */
  cacheDisabled?: boolean | "unknown" | undefined
  /** The cache command still unanswered, with the value it sets, which a declaration wanting that value awaits. */
  cacheConfirmation?:
    | {
      readonly disabled: boolean
      readonly fiber: Fiber.Fiber<void, Protocol.ProtocolError>
    }
    | undefined
  /** Each init script bundle's identifier in Chromium, by its key, written under `scriptLock`. */
  readonly scripts: Map<string, string>
  /** The registrations whose scripts each of those bundles holds, by its identifier. */
  scriptOwners?: Map<string, ReadonlyArray<Adapter.RegistrationId>> | undefined
  /**
   * The init script identifiers whose removal Chromium never answered, so may still be installed, written under
   * `scriptLock`: each write sends their removal again.
   */
  unconfirmedScripts?: Set<string> | undefined
  ended: boolean
  /** Whether its session ended with the connection or the model lost, which says nothing of the target itself. */
  lost?: boolean | undefined
  /** Original renderer dimensions, retained until restoration completes; null means the original is unknown. */
  viewport?: { readonly width: number; readonly height: number } | null | undefined
  /** For a page: the browser window that holds it, once read. */
  windowId?: number | undefined
  /**
   * For a popup: the size its opener's `window.open` asked for, as its window confirmed it at its gate, which its
   * context's viewport doesn't change.
   */
  windowSize?: WindowSize | undefined
  overrideLock?: Semaphore.Semaphore | undefined
  /**
   * Keeps one awaited `Target.setAutoAttach` at a time on the target: Chromium answers an earlier one as soon as
   * another arrives, on any of the target's sessions. It is held until the answer arrives or its wait is given up,
   * after which an early answer harms nothing. Waiting for it has no bound of its own: what a holder waits on is the
   * renderer's answer, which the next command needs too.
   */
  autoAttachLock?: Semaphore.Semaphore | undefined
  viewportLock?: Semaphore.Semaphore | undefined
  scriptLock?: Semaphore.Semaphore | undefined
}

/** A width and height `window.open` asked for. */
export interface WindowSize {
  readonly width: number
  readonly height: number
}

/** A session pointer input goes on, and the origin of its viewport in the page's coordinates. */
export interface PointerTarget {
  readonly target: TargetEntry
  readonly x: number
  readonly y: number
  /** For a frame that isn't simply translated, the map from the page's coordinates to the session's. */
  readonly into?: Matrix.Matrix | undefined
}

/**
 * Where a page's primary mouse button was pressed, in the page's viewport coordinates, with a monotonic press id,
 * whether closed shadow roots enclosing that point have already been watched for this press, and the hit document
 * discovered by that watch so later held moves of the same press keep checking it while it stays live.
 */
export interface PressedAt {
  readonly x: number
  readonly y: number
  readonly id: number
  watched: boolean
  hitDocument?: DocumentEntry | undefined
}

export interface PageEntry {
  /** Set while a restored document's frames are being read from the browser. */
  restoring?: Restoring | undefined
  /**
   * Set from the moment a traversal's incoming document takes over the session, which its contexts being cleared
   * marks, until the page's commit.
   */
  incoming?: Incoming | undefined
  /**
   * Set when Chromium may begin to cache the document the page shows, and its iframes, whose sessions have had nothing
   * cleared: at the response for the main frame's next document, and once the page's session has had its contexts
   * cleared for one. Unset at the commit, when the main frame stops loading, when no navigation to another document is
   * left, and when a resync reads the page again.
   */
  swapping?: boolean | undefined
  /**
   * What cached iframes' sessions that ended during a traversal had heard, before either record above existed to take
   * it: each hands it to the first one there is (`handOverEnded`). Dropped where the page isn't restored, where its
   * main frame commits another document other than by a restore, as a resync's tree can even of a restored one, and as
   * the page ends.
   */
  endedEarly?: Array<(restore: Restoring) => void> | undefined
  /** Out-of-process frames attached while a restore may be under way, each to be attached once it is over. */
  heldAttaches?: Array<() => void> | undefined
  readonly id: L1Target.NavigableId
  readonly targetId: string
  readonly context: ContextEntry
  readonly target: TargetEntry
  /** For a popup: the target id of the page that opened it, which may not be tracked. */
  readonly openerId?: string | undefined
  /** Attached while already running, so it may be blocked and not answer its setup for as long as that lasts. */
  readonly running?: boolean
  readonly ready: Deferred.Deferred<void, Adapter.AdapterError>
  /**
   * Done once the page's initial sync has the frame tree's reply: events received after it are folded, not
   * discarded, so a declaration may write to the page from then on. The page's end also completes it.
   */
  readonly treeRead: Deferred.Deferred<void>
  /**
   * Done once the browser has said whether the page has a live renderer, and a crash it reported has ended the page:
   * a connection lists the pages it adopts only after this. The page's end also completes it.
   */
  readonly rendererChecked: Deferred.Deferred<void>
  closing: L1Target.CloseReason | undefined
  /** Serializes forced closes so concurrent calls send one close and keep the first reason. */
  closeLock?: Semaphore.Semaphore | undefined
  /** Set once `Target.closeTarget` has answered, while the page's end event is still pending. */
  closeConfirmed?: boolean | undefined
  /**
   * A close that runs `beforeunload` was sent and its prompt, if any, hasn't refused it: the page's end is the
   * command's, with its reason, unless its context was removed, whose end stays its own. Kept apart from `closing`,
   * since the page stays usable until the prompt is answered.
   */
  closeRequested: L1Target.PageClosed | undefined
  /** Active `runBeforeUnload` close requests in arrival order. */
  closeRequests?: Array<PageCloseRequest> | undefined
  ended: boolean
  /** The workers it had as it attached, already running, and has yet to list (`pendingWorkers.ts`). */
  pendingWorkers?: Set<string> | undefined
  /**
   * One screenshot of the page at a time, since Chromium applies a capture's clip to the whole page: taken before its
   * layout metrics, and once sent, held until the capture settles or the page's main document is replaced.
   */
  captureLock?: Semaphore.Semaphore | undefined
  /**
   * One print of the page at a time, since Chromium leaves a print unanswered when another is sent to the page before
   * its answer: taken once its fonts have loaded, and once sent, held until the print settles.
   */
  printLock?: Semaphore.Semaphore | undefined
  /**
   * The width and height each `window.open` called from the page or any of its frames asked for with both given,
   * oldest first. `Page.windowOpen` arrives on the page's session or on an out-of-process iframe's session, names no
   * popup, and arrives for a call the browser blocks too, so the owning `PageEntry` holds the queue for the page and
   * all of its frames, and a popup takes the oldest its window's size confirms, dropping those before it.
   */
  windowOpens?: Array<WindowSize> | undefined
  /**
   * The console calls, exceptions, and `Log` entries reported of the page's and its iframes' sessions, which outlast
   * its documents and iframes.
   */
  reported?: Tally | undefined
}

export interface FrameEntry extends Kit.NavigableNode<FrameEntry> {
  /** Set on a frame the incoming document added before its commit, which that commit keeps. */
  incoming?: boolean | undefined
  readonly frameId: string
  readonly page: PageEntry
  /** The session that owns the frame now: its page's, or its own when out of process. */
  owner: TargetEntry
  /** The target attached while already running whose setup the frame is still pending on. */
  pendingSetup?: TargetEntry | undefined
  /**
   * Set as the frame goes back to its parent's session, when its own session ends or a restored iframe's idle one does.
   * A session that ends while the iframe is cached finds no frame to set it on: {@link State.handedBackUnlisted}
   * records that one. It lasts until the parent's session reports a commit, or `adopt` lists the frame again.
   */
  handedBack?: boolean | undefined
  document: DocumentEntry | undefined
  /** URL expectations for either reload mode, traversal or a Page.navigate whose session detached, oldest first. */
  readonly expected: Kit.Expectations<"reloadBypassingCache">
  /** Same-document Page.navigate replies that precede their event. */
  readonly expectedSameDocument: Kit.Expectations
  /** The events each in-flight Page.navigate can claim, including navigations that already ended. */
  readonly pendingNavigates: Set<Set<NavigationEntry>>
  /** Page.navigate replies whose cross-document navigation the browser has yet to announce. */
  readonly expectedLoaders: Map<string, NavigationEntry["id"]>
  readonly navigations: Map<string, NavigationEntry>
  /** The beforeunload attempt initiated by this frame. The prompt can come from a descendant. */
  beforeUnload?: BeforeUnloadAttempt | undefined
  /**
   * Navigations that failed, by loader id, until the frame's next commit: Chromium commits a failed
   * navigation's error page under its loader id after the failure is reported, with no new navigation.
   */
  readonly failed: Map<string, NavigationEntry>
  /** Main-world realms created during a traversal, for the document it restores. */
  readonly pendingRealms: Array<RealmEntry>
}

export interface DocumentEntry {
  /** Set on a restored document, and done once its frames and workers are listed and interception is sent again. */
  restored?: Deferred.Deferred<void> | undefined
  readonly id: L1Target.DocumentId
  readonly frame: FrameEntry
  /** The session that last committed the document here, or adopted it from its frame tree. */
  reportedBy: TargetEntry | undefined
  /**
   * When the commit, or the frame tree that showed the document, was received. A resync's tree is read ahead of what
   * was held while it was outstanding, which can have been received before it and be about an earlier document.
   */
  shownAt: number | undefined
  loaderId: string | undefined
  url: string
  /** The origin and the frame's name as the document committed. A page can rename its window with no event. */
  readonly origin: string
  readonly name: string | undefined
  /** The URL Chromium retries when reloading this error document. */
  readonly unreachableUrl: string | undefined
  generation: number
  /** How far the document has loaded, as its lifecycle events reported; `document.open()` starts it over. */
  readiness: "interactive" | "complete" | undefined
  /**
   * What `document.readyState` answered as a session attached to the running document. Lifecycle events received before
   * the answer count no further than it, since Chromium repeats a reopened document's earlier `load`.
   */
  attachedReadiness?: AttachedReadiness | undefined
  /** Subresource responses still awaiting headers at each milestone, including descendants for load. */
  pendingReadiness?:
    | Array<{
      readonly readiness: NonNullable<DocumentEntry["readiness"]>
      readonly responses: Set<RequestEntry>
    }>
    | undefined
  /** The frame's initial `about:blank`, which a page opened to load a URL shows until that URL commits. */
  readonly initialBlank: boolean
  readonly realms: Set<RealmEntry>
  /** The main-world context Chromium reannounces if it restores this document. */
  mainContextUniqueId: string | undefined
}

export interface RealmEntry extends Kit.RealmNode {
  readonly uniqueId: string
  readonly contextId: number
  readonly target: TargetEntry
  readonly frame: FrameEntry | undefined
  readonly world: Adapter.World
  readonly origin: string
  /** Whether this realm's `RealmAdded` fact has been delivered to the sink (`FactBuffer.onDelivered`). */
  delivered: boolean
}

/**
 * Why a page is closing, once something closes it: a close command's, or its context's removal. A page that closes
 * itself, by script, has no reason until its session ends.
 */
export const closingReason = (state: State, page: PageEntry): L1Target.CloseReason | undefined =>
  page.closing ?? (page.context.removing
    ? new L1Target.PageClosed({ by: "userContextRemoved" })
    : page.closeRequested ?? state.browserEnd)

/**
 * Why a page whose session ended under a command ends: as its detach ends it (`targets.ts`), if it hasn't yet; else
 * what the session's end says, what is closing the page, or `unknown`.
 */
export const pageEnd = (
  state: State,
  page: PageEntry,
  error?: Protocol.ProtocolError,
  unknown: L1Target.CloseReason = new L1Target.PageClosed({ by: "script" })
): L1Target.CloseReason =>
  state.endedPages.get(page.id) ?? Kit.sessionEndReason(state, error) ?? closingReason(state, page) ?? unknown

/**
 * Why `page` has ended or is certain to close; `undefined` while it is open. Its end and the browser's closing are
 * reasons at once, and so is a confirmed close or context removal. An unconfirmed one is read under its lock, which is
 * held until the browser answers: a mark still set then is the reason, and one taken back means reading every mark
 * again, so one set during the wait is waited for too. A close only asked for, which its prompt can refuse, isn't
 * certain. Neither lock is held while waiting for the other, and nothing holding either may run a command through
 * `reportingGone`.
 */
const certainEnd = (state: State, page: PageEntry): Effect.Effect<L1Target.CloseReason | undefined> =>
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
    return page.context.disposed === true
      ? Effect.succeed(removed)
      : locked(contextLock(page.context), () => page.context.removing ? removed : undefined)
  })

/**
 * Reports a command's failure as `Gone` where its page, or its element's document, went under it. `own` says it was
 * sent to the page's own session, whose end is the page's. A frame may go while the page lives: its session ends, or
 * Chromium knows no such frame, even on the page's own session, where a frame in the page's process lives. That takes
 * `document` alone with it unless the page has ended or its close is certain, as any other refusal does: a close that
 * runs `beforeunload` can still be refused by the page's prompt. A missed deadline stays as it is.
 *
 * A refusal that would be reported as it is may come before anything says the page is going: Chromium 155 can refuse
 * a command while it tears down a page that closed itself, and report the detach after. So the page is asked one
 * question first ({@link askingAfter}).
 */
export const reportingGone =
  (
    state: State,
    page: PageEntry,
    own: boolean,
    document?: L1Target.DocumentId
  ) =>
  <A, R>(effect: Effect.Effect<A, Adapter.AdapterError, R>): Effect.Effect<A, Adapter.AdapterError, R> =>
    Effect.catch(effect, (failure) => {
      if (failure.reason._tag !== "Protocol") return Effect.fail(failure)
      const error = failure.reason.error
      const gone = (reason: L1Target.CloseReason) => Kit.gone({ _tag: "Page", id: page.id }, reason)
      // A frame Chromium doesn't know says nothing of the page, whichever session refused it
      const frame = error.reason._tag === "Rejected" && error.reason.reason === "NoSuchFrame"
      const targetGone = frame || Kit.isTargetGone(error)
      if (!targetGone && error.reason._tag !== "Rejected") return Effect.fail(failure)
      if (targetGone) {
        if (own && !frame) return Effect.fail(gone(pageEnd(state, page, error)))
        // Only the connection's or the model's loss is the page's too: a frame's crash isn't
        if (
          error.reason._tag === "SessionEnded" &&
          (error.reason.why === "connectionLost" || error.reason.why === "modelUnavailable")
        ) {
          return Effect.fail(gone(state.endedPages.get(page.id) ?? Kit.sessionEndReason(state, error)!))
        }
      }
      return Effect.flatMap(certainEnd(state, page), (certain) => {
        if (certain !== undefined) return Effect.fail(gone(certain))
        if (targetGone && document !== undefined) {
          return Effect.fail(Kit.gone({ _tag: "Document", id: document }, new L1Target.DocumentReplaced({})))
        }
        return error.reason._tag === "Rejected" ? askingAfter(state, page, failure) : Effect.fail(failure)
      })
    })

/**
 * Settles a refusal that nothing yet explains, by sending the page one command that runs no script and that Chromium
 * answers while a prompt is up. Its session having ended means the page has. Chromium 155 was seen to answer a command
 * sent once its refusal had arrived only after the teardown, which CDP doesn't promise, so this needs no delay.
 * Otherwise the page may have crashed or begun to close meanwhile, which is read once what the browser had sent is
 * applied. Without a reason there, `refusal` stands, whatever the question's answer.
 */
const askingAfter = (
  state: State,
  page: PageEntry,
  refusal: Adapter.AdapterError
): Effect.Effect<never, Adapter.AdapterError> => {
  const gone = (reason: L1Target.CloseReason) => Effect.fail(Kit.gone({ _tag: "Page", id: page.id }, reason))
  const answered = page.target.session.drainObserved.pipe(
    Effect.andThen(certainEnd(state, page)),
    Effect.flatMap((certain) => certain === undefined ? Effect.fail(refusal) : gone(certain))
  )
  return Page.getNavigationHistory().pipe(
    Protocol.on(page.target.session),
    Effect.matchEffect({
      onFailure: (error) => error.reason._tag === "SessionEnded" ? gone(pageEnd(state, page, error)) : answered,
      onSuccess: () => answered
    })
  )
}

/** Serializes forced closes of `page` so concurrent calls do not clobber `closing` or send duplicate closes. */
export const closeLock = (page: PageEntry) => page.closeLock ??= Semaphore.makeUnsafe(1)

export interface PageCloseRequest {
  readonly reason: L1Target.PageClosed
  readonly refusal?: Deferred.Deferred<void> | undefined
  acknowledged?: number | undefined
}

/** Records an active `runBeforeUnload` close request, keeping the earliest active reason in `closeRequested`. */
export const addCloseRequest = (page: PageEntry, request: PageCloseRequest): void => {
  const requests = page.closeRequests ??= []
  requests.push(request)
  page.closeRequested = requests[0]?.reason
}

/** Removes a failed or interrupted `runBeforeUnload` close request, falling back to the next active one if any. */
export const removeCloseRequest = (page: PageEntry, request: PageCloseRequest): void => {
  const requests = page.closeRequests
  if (requests === undefined) {
    if (page.closeRequested === request.reason) page.closeRequested = undefined
    return
  }
  const index = requests.indexOf(request)
  if (index !== -1) requests.splice(index, 1)
  if (requests.length === 0) page.closeRequests = undefined
  page.closeRequested = requests[0]?.reason
}

/**
 * Why a realm's page is closing, once a close command or its context's removal closes it, or why it ended, as a
 * crashed page ends before the sessions under it do.
 */
export const closingOf = (state: State, realm: RealmEntry) => (): L1Target.CloseReason | undefined => {
  const page = realm.frame?.page ?? realm.target.page
  return page === undefined ? state.browserEnd : closingReason(state, page) ?? state.endedPages.get(page.id)
}

/** Why a realm ends when the browser destroys it: its page's reason while the page closes, else `RealmDestroyed`. */
export const realmEnd = (state: State, realm: RealmEntry): L1Target.CloseReason =>
  closingOf(state, realm)() ?? new L1Target.RealmDestroyed({})

export interface NavigationEntry extends Kit.NavigationNode {
  readonly frame: FrameEntry
  /** A traversal the browser starts again, having given up on a restore, goes on under the new start's loader. */
  loaderId: string
  readonly url: string
  readonly sameDocument: boolean
  readonly started: boolean
  /** A move through history, which may restore a document from the back/forward cache. */
  readonly traversal: boolean
  /**
   * Competing starts observed while a cache restore can still commit. The browser starting this traversal again is
   * not one: that goes on as this navigation.
   */
  replacement: { readonly first: NavigationEntry["id"]; readonly latest: NavigationEntry["id"] } | undefined
  /** Whether the frame has stopped loading since this navigation's latest start. */
  stoppedLoading: boolean
  /** A default context announced after this start, before the browser reports the commit. */
  incomingMainContext: string | undefined
  documentHop: NetworkRequest.HopId | undefined
  status: number | undefined
  /** Whether the document request's latest hop has had its response; a redirect starts a hop with none. */
  responded: boolean
  /** Whether `Network.requestWillBeSent` announced the document request, which a navigation blocked before it has none. */
  announced: boolean
  failed: string | undefined
  /** The prompt's refusal and the frame's loading stop can arrive in either order. */
  beforeUnload: "open" | "stopped" | "dismissed" | undefined
  /** Closes held for the outcome of an accepted prompt this navigation shared. */
  pendingCloses?: ReadonlyArray<PageCloseRequest> | undefined
}

export const canRestore = (navigation: NavigationEntry): boolean =>
  navigation.traversal && !navigation.sameDocument && !navigation.announced && navigation.failed === undefined

/**
 * Whether the page may be restoring a document from the back/forward cache: a traversal to another document is in
 * flight, or one committed as a restore and the restored frames aren't read yet.
 */
export const restorePending = (state: State, page: PageEntry): boolean =>
  page.restoring !== undefined || traversing(state, page)

/** Whether a traversal of the page to another document is in flight. */
export const traversing = (state: State, page: PageEntry): boolean =>
  Array.from(state.navigables.get(page.id)?.navigations.values() ?? []).some((navigation) =>
    navigation.traversal && !navigation.sameDocument && !navigation.ended
  )

/** Whether a navigation of the page's main frame to another document is in flight. */
export const leavingDocument = (state: State, page: PageEntry): boolean =>
  Array.from(state.navigables.get(page.id)?.navigations.values() ?? []).some((navigation) =>
    !navigation.sameDocument && !navigation.ended
  )

/** What events say, while a restored document's frames are read, of frames not yet listed. */
export interface Restoring {
  readonly unlisted: Array<Deferrable>
  /** Set once the tree's frames are listed, as what was kept is folded. */
  listed?: boolean | undefined
}

/** Hands what ended sessions had heard (`PageEntry.endedEarly`) to a record of the restore. */
export const handOverEnded = (page: PageEntry, restore: Restoring): void => {
  for (const hand of page.endedEarly?.splice(0) ?? []) hand(restore)
}

/** What a traversal's incoming document says before the page's commit. */
export interface Incoming extends Restoring {
  /** The page's own events, which are about the incoming document, to fold once it is committed. */
  readonly kept: Array<Deferrable>
}

/** An event kept to be folded once the frames are listed, with its receive sequence. */
export interface Deferrable {
  readonly received: number
  readonly fold: () => void
  /** The frame a kept `Page` event is about. */
  readonly frame?: string | undefined
  /** The loader of the document it committed in that frame. */
  readonly commits?: string | undefined
  /** The loader of the document it starts loading in that frame, other than the one it shows. */
  readonly starts?: string | undefined
  /** Whether it starts that frame's load again. */
  readonly restarts?: boolean | undefined
  /** Whether it attaches that frame. */
  readonly attaches?: boolean | undefined
  /**
   * The session of a cached iframe that heard it and ended before the iframe was listed. Its documents went with it, so
   * the event is folded only if it is the last start of the iframe's load of another document the session heard, as the
   * move that ended it is, and that load hasn't committed (`restoreFrames`). Only frame events carry it: the session's
   * messages are reported through {@link outlived}.
   */
  readonly ended?: TargetEntry | undefined
  /** Of a context's creation: the context, which says whose a message of it is. */
  readonly context?: HeardContext | undefined
  /**
   * Of a console call, exception, or `Log` entry a cached iframe's session heard: reports it once that session has ended
   * before the iframe was listed, with neither its realm nor its arguments, given the contexts by id as it was heard. Of
   * the start of a replay: starts it among them (`afresh`).
   */
  readonly outlived?: ((contexts: ReadonlyMap<number, HeardContext>) => void) | undefined
  /** Whether it says nothing by itself: the start of a replay, which only counts among messages. */
  readonly afresh?: boolean | undefined
}

/** A context as its creation describes it. */
export interface HeardContext {
  readonly id: number
  readonly frame: string | undefined
  /** Whether its world is another connection's, whose console calls aren't reported. */
  readonly leftOut: boolean
}

/**
 * An event of `TargetEntry.orphans`: a message, or the creation or end of a context whose frame the model doesn't have
 * yet.
 */
export interface Orphan extends Deferrable {
  /** The session it was received on, which for an out-of-process frame's isn't the one that keeps it (`keeper`). */
  readonly of: TargetEntry
  /** For the creation of a context: whether its end is kept too. */
  over?: boolean | undefined
  readonly contextId: number | undefined
  readonly uniqueId: string | undefined
  /** For a message: whether what it is reported with is still to come: its realm, or the frame tree. */
  readonly waits?: (() => boolean) | undefined
  /** Whether it is of a cached iframe's session that ended before the iframe was listed (`Deferrable.outlived`). */
  readonly left?: boolean | undefined
  /** For a message of a frame that wasn't listed as it was received: takes its realm, if that exists by now. */
  readonly takeRealm?: (() => void) | undefined
}

/**
 * The session whose `orphans` keep what a session says: an out-of-process frame's page's, so that one list holds them
 * all in the order received.
 */
export const keeper = (target: TargetEntry): TargetEntry =>
  target.kind === "iframe" && target.page !== undefined ? target.page.target : target

/** Whether a restore of the page is yet to list the frames of its tree. */
export const awaitingTree = (state: State, page: PageEntry): boolean =>
  page.restoring?.listed !== true && restorePending(state, page)

/**
 * Reports the kept messages a session's are among, in the order received, up to the first that still waits, or all of
 * them `regardless`. What is kept of contexts stays until the frame tree is read.
 */
export const reportKept = (target: TargetEntry, regardless = false): void => {
  const kept = keeper(target).orphans
  if (kept === undefined) return
  for (let index = 0; index < kept.length;) {
    const each = kept[index]!
    if (each.waits === undefined) {
      index++
      continue
    }
    if (!regardless && each.waits()) return
    kept.splice(index, 1)
    each.fold()
  }
}

/**
 * Folds events kept aside, in the order given. A message that still waits is kept again, and so is every message after
 * it. Each takes its realm here, which may be gone by the time a message kept again is reported.
 */
export const foldKept = (target: TargetEntry, events: ReadonlyArray<Deferrable | Orphan>): void => {
  for (const event of events) {
    if ("waits" in event && event.waits !== undefined) {
      event.takeRealm?.()
      if (target.orphans?.some((orphan) => orphan.waits !== undefined) === true || event.waits()) {
        ;(target.orphans ??= []).push(event)
        continue
      }
    }
    event.fold()
  }
}

/**
 * Drops what is kept of contexts whose frames were never listed, their messages with them, and reports the rest as
 * {@link reportKept} does.
 */
export const dropUnlisted = (target: TargetEntry, regardless = false): void => {
  target.orphans = target.orphans?.filter((each) => each.waits !== undefined)
  reportKept(target, regardless)
}

export interface BeforeUnloadAttempt {
  readonly initiator: FrameEntry | undefined
  readonly source: FrameEntry | undefined
  readonly renderer: TargetEntry | undefined
  readonly confirmation: Deferred.Deferred<void, Adapter.AdapterError>
  /** Closes carried from the previous prompt, or requests dispatched by the time this prompt is dismissed. */
  closes: ReadonlyArray<PageCloseRequest>
  navigation: NavigationEntry | undefined
  dismissedAt: number | undefined
  confirming: boolean
  settled: boolean
  confirmedAt?: number | undefined
}

/**
 * A source removed before its answer lets Chromium continue unloading. A crashed or ended renderer cannot
 * answer, and a new owner of the frame cannot confirm the original renderer's answer.
 */
export const beforeUnloadRendererGone = (source: FrameEntry, renderer: TargetEntry): boolean =>
  source.removed || source.owner !== renderer || renderer.ended || rendererGone(renderer)

/** A hop's headers as the network sent or received them, from an `ExtraInfo` event. */
export interface ExtraInfo {
  readonly statusCode?: number | undefined
  /** The status line's reason phrase, from the raw headers' text, which Chromium gives only for HTTP/1. */
  readonly statusText?: string | undefined
  readonly phase: "request" | "response"
  readonly headers: Network.Headers
  /** The response's status line and header lines as received, over HTTP/1. */
  readonly headersText?: string | undefined
}

/**
 * The status and headers a route gave a response, each `undefined` where it left the response's own. Chromium's
 * `ExtraInfo` gives the network's, and its response event leaves out cookies (QUIRKS.md, Q158).
 */
export interface Answer {
  readonly status: number | undefined
  readonly headers: Readonly<Record<string, string>> | undefined
}

/** Shared by a Fetch pause and its Network hop, even when the pause comes first. */
export interface Attribution {
  readonly target: TargetEntry
  fulfilled: boolean
  /** What a route fulfilled the response with, or changed of it, which its response event reports. */
  answered?: Answer | undefined
  fetchId?: string | undefined
  /** The `Fetch` request id of the hop that redirected to this one, when `Fetch.requestPaused` named it. */
  redirectedFrom?: string | undefined
  /** The URL `Fetch.requestPaused` first saw for this hop, used to match pending pauses to `Network` events. */
  url?: string | undefined
  /** The URL a route's `Continue` override changed this hop to, while the override is in flight or applied. */
  continuedUrl?: string | undefined
  /** The target whose session received the pause with `fetchId`: a dedicated worker's, or its page's. */
  pausedOn?: TargetEntry | undefined
  /**
   * The request id a non-provisional initial pause reserved before its Network event came, which that event's first
   * hop takes so the pause's request and the model's share one request id.
   */
  request?: NetworkRequest.Id | undefined
  /**
   * The hop id a pause announced via `HopIssued` before its Network event came: either the initial hop (`request.0`)
   * or a provisional hop that a redirect's `RequestSent` adopts onto the real hop id.
   */
  hop?: NetworkRequest.HopId | undefined
}

/**
 * The hop a pause named for a request whose Network event hadn't come, which the model is told of. An unredirected
 * initial hop reserves its request id (`request.0`); a provisional hop (for an early-paused redirect) takes its own
 * hop id without reserving `attribution.request`, to be adopted onto the real hop when `Network.requestWillBeSent`
 * arrives or when an unannounced dedicated-worker script redirect is reconstructed.
 */
export const pendingHop = (
  state: State,
  attribution: Attribution,
  provisional = false
): NetworkRequest.HopId => {
  if (attribution.hop === undefined) {
    const id = state.ids.request()
    if (!provisional) attribution.request = id
    attribution.hop = state.ids.hop(id, 0)
    state.buffer.emit({ _tag: "HopIssued", hop: attribution.hop })
  }
  return attribution.hop
}

/** Withdraws the hop a pause named, when its request event won't come for it: closed, when its target ended. */
export const withdrawHop = (state: State, attribution: Attribution | undefined, targetClosed = false) => {
  if (attribution?.hop === undefined) return
  state.buffer.emit({ _tag: "HopWithdrawn", hop: attribution.hop, targetClosed })
  attribution.hop = undefined
  attribution.request = undefined
}

/**
 * Forgets that `key`'s scope lost events while it waited (`State.lostWhilePending`) once nothing waits under it:
 * no CORS preflight, pause attribution or undecided pause.
 */
export const settlePendingLoss = (state: State, key: string) => {
  if (state.awaitingInitiator.has(key) || state.pendingAttribution.has(key) || state.undecidedPauses.has(key)) return
  state.lostWhilePending.delete(key)
}

/** Forgets every pending pause attribution under `key`, withdrawing each hop it named. */
export const dropPending = (state: State, key: string, targetClosed = false) => {
  const queue = state.pendingAttribution.get(key)
  if (queue === undefined) return
  state.pendingAttribution.delete(key)
  settlePendingLoss(state, key)
  for (const attribution of queue) withdrawHop(state, attribution, targetClosed)
}

/** Forgets a single pending pause attribution under `key`, withdrawing its hop and deleting the key if empty. */
export const dropPendingEntry = (
  state: State,
  key: string,
  attribution: Attribution | undefined,
  targetClosed = false
) => {
  if (attribution === undefined) return
  const queue = state.pendingAttribution.get(key)
  if (queue === undefined) return
  const index = queue.indexOf(attribution)
  if (index === -1) return
  queue.splice(index, 1)
  if (queue.length === 0) {
    state.pendingAttribution.delete(key)
    settlePendingLoss(state, key)
  }
  withdrawHop(state, attribution, targetClosed)
}

/** Forgets every pending pause attribution matching `predicate`, withdrawing each hop it named. */
export const dropPendingWhere = (
  state: State,
  predicate: (attribution: Attribution) => boolean,
  targetClosed = false
) => {
  for (const [key, queue] of state.pendingAttribution) {
    let write = 0
    for (let read = 0; read < queue.length; read++) {
      const attribution = queue[read]!
      if (predicate(attribution)) withdrawHop(state, attribution, targetClosed)
      else queue[write++] = attribution
    }
    if (write === 0) {
      state.pendingAttribution.delete(key)
      settlePendingLoss(state, key)
    } else queue.length = write
  }
}

/** A CORS preflight waiting for the request it precedes (`State.awaitingInitiator`). */
export interface AwaitingInitiator {
  readonly target: TargetEntry
  /** The `Network` id of the request it precedes. */
  readonly initiator: string
  /** Its events that came meanwhile, its request event first, to apply in their order once that request comes. */
  readonly events: Array<() => void>
}

/** The body of a request that was under way as Chromium started keeping bodies in the browser (`inFlight.ts`). */
export interface KeptBody {
  /** The largest collection's limit now covering it, past which the bytes are dropped. */
  limit: number
  /** Its stream command was written before the one that stops the renderer's buffer. */
  readonly beforeSwitch: boolean
  /** The bytes reported are every byte of the hop: it was kept before its response came. */
  readonly counted: boolean
  /** The request went to another session, which may report what this one never sees. */
  moved: boolean
  /** The receive sequence number of `Network.streamResourceContent`'s reply, once it came. */
  replyAt: number | undefined
  /** What the reply carried, unless dropped, and how long it was. */
  buffered: Uint8Array | undefined
  bufferedLength: number | undefined
  /** The chunks `Network.dataReceived` has carried since the reply. */
  chunks: Array<Uint8Array>
  /** What `Network.dataReceived` reported before the reply was applied, to be sorted by it. */
  early: Array<{ readonly at: number; readonly length: number; chunk: Uint8Array | undefined }>
  /** Bytes reported before the reply, which its bytes should hold. */
  before: number
  /** Bytes carried by chunks since the reply. */
  carried: number
  /** Bytes reported since the reply without their chunk. */
  lacking: number
  /** Bytes were let go, over the limit or at the body's settling. */
  dropped: boolean
  /** No collection covers it any more. */
  freed: boolean
  /**
   * The load had finished before the renderer got the command, which proves the renderer's copy whole only where the
   * command was written before the switch (`beforeSwitch`).
   */
  finishedBefore: boolean
  readonly replied: Deferred.Deferred<void>
  /** The body, settled from the request's end. */
  read: Deferred.Deferred<WorkerBody> | undefined
}

/** A service worker's response body, as read from a body mirror as its request finished. */
export type WorkerBody =
  | { readonly _tag: "Read"; readonly bytes: Uint8Array }
  | { readonly _tag: "OverLimit"; readonly bytes: number; readonly limit: number }
  | { readonly _tag: "Lost" }

export interface RequestEntry {
  readonly id: NetworkRequest.Id
  /**
   * The target whose session answers for the request's body: the one that sent it or, for a frame's document
   * request, the target that owns the frame now (`handOver`): the out-of-process frame's own once it attaches, and
   * the parent's again if it rejoins the parent's process; or, for a cross-site iframe the back/forward cache keeps or
   * a dedicated worker it restores, the entry it is attached again as. Events of the request on a session it moved
   * from still find it until it ends (`RequestTable`).
   */
  target: TargetEntry
  /**
   * The target whose session its response came on, which keeps its body, where that isn't `target`: a dedicated
   * worker's, for its script (`requestKey`). One the back/forward cache restores is the entry it is attached again as.
   */
  responder?: TargetEntry | undefined
  readonly requestId: string
  redirects: number
  hop: NetworkRequest.HopId
  /** When the browser started the current hop, by its wall clock, in milliseconds since the epoch. */
  wallTime: number
  url: string
  /**
   * The entry of the frame that sent it, as listed when it was sent. The back/forward cache lists a restored frame as a
   * new entry, so what names the frame now looks it up (`senderOf`).
   */
  readonly frame: FrameEntry | undefined
  /** The frame's document that started a subresource request, including a load started before commit. */
  readonly document?: { readonly loaderId: string; readonly generation: number } | undefined
  /**
   * The document a request other than a frame's document request was sent under, whose replacement lets go of it
   * (`letGoOf`). Unlike `document`, which decides what a page's readiness waits for, a CORS preflight, a dedicated
   * worker's script, and a WebSocket's handshake have one; a page's handshake names no frame, so it has the page's main
   * document.
   */
  readonly sentUnder?: { readonly frameId: string; readonly loaderId: string } | undefined
  readonly navigation: NavigationEntry | undefined
  /**
   * The dedicated worker that sent it, when its events come on its page's session instead: Chromium reports a
   * worker's CORS preflight there. One the back/forward cache restores is the entry it is attached again as.
   */
  worker?: TargetEntry | undefined
  /** How its latest hop started, from its `Network.requestWillBeSent`, which a paused hop's snapshot reads. */
  cause?: Option.Option<NetworkRequest.Cause> | undefined
  /** Completes when the last hop finishes loading, or fails with the browser's error text. */
  readonly finished: Deferred.Deferred<void, string>
  /**
   * Where `Network.dataReceived`'s chunks go while its body is streamed (`Network.streamResourceContent`): one
   * listener per reader, each removed when its reader ends.
   */
  chunks?: Set<(data: string) => void> | undefined
  /** Bytes `Network.dataReceived` reported without them, on a page whose bodies are streamed. */
  receivedBytes?: number | undefined
  /** The status of the current hop's response, once `Network.responseReceived` came. */
  responseStatus?: number | undefined
  /**
   * Bytes may have come while the renderer wasn't buffering them: the hop started, or was under way, while durable
   * messages were on.
   */
  unbuffered?: true | undefined
  /** For a request whose body the adapter has kept: completed as the request is forgotten without having ended. */
  keeping?: Deferred.Deferred<void> | undefined
  /** For a request under way as the browser started keeping bodies: its body, kept by the adapter. */
  kept?: KeptBody | undefined
  /**
   * For a response a service worker made on a target with a body mirror (`TargetEntry.bodyMirror`): the bytes
   * `Network.dataReceived` reported, and, from the request's end, the body as read from the mirror.
   */
  workerBody?: { bytes: number; read: Deferred.Deferred<WorkerBody> | undefined } | undefined
  /** `Network.requestServedFromCache` came for the current hop: `responseReceived` doesn't say so. */
  servedFromCache: boolean
  /**
   * Whether the current hop's response came over the network as itself, not from a cache, a service worker or a
   * route, and not a 304's revalidation: only then are its byte counts its own.
   */
  network: boolean
  /** What the current hop's response said of its bytes as it arrived, for the counts at its end. */
  framing?: Sizes.CdpFraming | undefined
  /** The current hop's route attribution, shared with its Fetch pauses. */
  attribution: Attribution
  /** What the `Network` domain calls it: `Fetch` calls a `fetch()` an `XHR`. */
  readonly resourceType: NetworkRequest.ResourceType
  readonly prefetch?: true | undefined
  /** Monotonic start of the document request, before any of its redirects. */
  readonly documentStartedAt?: number | undefined
  /**
   * The script a dedicated worker runs, whose redirects Chromium doesn't announce: each shows only in the `ExtraInfo`
   * of the hop it ends (`unannouncedRedirects`).
   */
  readonly workerScript: boolean
  /** The current hop's headers as received, from `responseReceivedExtraInfo` (QUIRKS.md, Q158). */
  received: ReadonlyArray<NetworkRequest.HeaderField> | undefined
  /**
   * The current hop's status as the server sent it, from `responseReceivedExtraInfo`: a revalidated response's 304,
   * where the response event gives the cached response's status.
   */
  receivedStatus: { readonly code: number; readonly text: string } | undefined
  /** The current hop's headers as the request event gave them, and whether the headers sent were reported. */
  requestHeaders: Network.Headers
  sentReported: boolean
  /**
   * `ExtraInfo` no hop has said it is owed, in the order it came: a hop says whether it gets one only as it ends,
   * by its redirect or its response, and the network's events can overtake the page's, so this can be the
   * current hop's or a later one's.
   */
  readonly ahead: Array<ExtraInfo>
  /**
   * Hops that ended saying `ExtraInfo` would come, before it did: the next of each phase is theirs, oldest first.
   */
  readonly owed: Array<{ readonly hop: NetworkRequest.HopId; readonly phase: ExtraInfo["phase"] }>
  /**
   * The `ExtraInfo` its response says will follow may never come, so its held response waits for it no longer than
   * its load (`mayMissExtraInfo`).
   */
  extraInfoUnsure?: boolean | undefined
  /**
   * For a request of a worker with a listening session (`State.listenedWorkers`), what tells apart the two reports of
   * one message: the redirects folded, how many chunks of data each session reported and how many were counted, and,
   * where the listening session reported the end first, the end of the body's bytes, which only the worker's own
   * session can say: completed as it reports the end too.
   */
  beside?: {
    readonly redirects: Set<string>
    bytes: Deferred.Deferred<void, string> | undefined
    own: number
    listener: number
    counted: number
  } | undefined
  /**
   * Each hop's request body: whether it had one, and its bytes as the event carried them, kept where a body
   * collection covers the page (Q164).
   */
  readonly sentBodies: Array<{ readonly hasBody: boolean; readonly carried: Option.Option<Uint8Array> }>
  /**
   * A response that said `hasExtraInfo`, held until its `ExtraInfo` arrives, with the facts that came after it
   * (QUIRKS.md, Q158). A document's also takes its place before its navigation's commit or end (`place`), where
   * every later fact waits for it, for as long as its frame lasts. `State.held` lists every held response.
   */
  held:
    | {
      readonly response: Network.Response
      readonly after: Array<() => void>
      place: { readonly frame: FrameEntry; readonly fill: (first: () => void) => void } | undefined
    }
    | undefined
}

export type ObligationEntry =
  | {
    readonly _tag: "PausedRequest"
    readonly id: Adapter.ObligationId
    readonly target: TargetEntry
    /** The browser's session, where it paused the request in the target's place (`Moving`). */
    readonly through?: ProtocolClient.Session | undefined
    readonly requestId: string
    readonly phase: "request" | "response" | "auth"
    /** The request's method: a response to a `HEAD` has no body to read. */
    readonly method: string
    /** Whether a `resolve` decision is currently in flight for this obligation. */
    resolving?: boolean | undefined
    /**
     * Terminal network event evidence recorded while `resolving` was in flight, so a failed or interrupted answer
     * ends the obligation as `targetGone` instead of leaving it open.
     */
    endedEvidence?: string | undefined
    /** The hop's attribution, shared with Network even if its request has not arrived yet. */
    readonly attribution: Attribution | undefined
    /** The request's body, as `Fetch.requestPaused` carried it. */
    readonly body: Option.Option<Uint8Array>
    /** The `Network` domain's id for it, which a body too large to carry is read by. */
    readonly networkId: string | undefined
    readonly hasBody: boolean
    /** The headers `Fetch.requestPaused` gave, which a continue's header change is measured from. */
    readonly headers: Readonly<Record<string, string>>
    /** For a later hop of a redirect chain: the header change an earlier hop's continue made, which it carries. */
    readonly carried: Kit.HeaderChange | undefined
    /**
     * At the response phase, the response as `Fetch.requestPaused` gave it, which a continue that changes only
     * its status or only its headers sends the rest of: Chromium takes both or neither.
     */
    readonly response:
      | {
        readonly status: number
        readonly statusText: string
        readonly headers: ReadonlyArray<Fetch.HeaderEntry>
      }
      | undefined
  }
  | {
    readonly _tag: "Prompt"
    readonly id: Adapter.ObligationId
    readonly prompt: Dialog.PromptId
    readonly target: TargetEntry
    readonly beforeUnload: BeforeUnloadAttempt | undefined
    /**
     * The frame whose document opened the prompt, when the adapter knows it. Chromium reports every prompt on the
     * page's session, but the frame's renderer, out of process or not, is the one that answers `beforeunload`.
     */
    readonly frame: FrameEntry | undefined
  }
  | {
    readonly _tag: "FileChooser"
    readonly id: Adapter.ObligationId
    readonly target: TargetEntry
    readonly document: DocumentEntry | undefined
    readonly backendNodeId: number
  }

export interface DownloadEntry {
  readonly id: Download.Id
  readonly guid: string
  readonly directory: Option.Option<string>
  /** The context it was started in, which canceling it names. */
  readonly context: ContextEntry | undefined
  ended: boolean
}

export interface HandleEntry {
  readonly target: TargetEntry
  /** The realm it was made in, which takes it when it ends. */
  readonly realm: RealmEntry
  readonly objectId: string
  /** The object group it was made in (Q132). */
  readonly group: string | undefined
}

/**
 * An HTML drag Chromium started and the adapter intercepted, until its drop is sent, Chromium has answered its
 * cancellation, or its source renderer or the session of its press ends.
 */
export interface DragEntry {
  readonly data: Input.DragData
  /** The target whose document started the drag, once known. */
  source?: TargetEntry | undefined
  /** Where the press of the page's last held move went when Chromium announced it: the press that started it. */
  readonly press?: PointerTarget | undefined
  entered: boolean
  /** Where its last drag event went, on the session it went on, in that session's coordinates. */
  at: { readonly target: TargetEntry; readonly x: number; readonly y: number } | undefined
  /** Announced after the press that started it was released (QUIRKS.md, Q88). */
  readonly stale: boolean
  /**
   * `Escape` is canceling it, or its press is lost while the press's session lives: until Chromium answers its
   * `dragCancel`, it is owed one before the next input.
   */
  canceling?: boolean | undefined
}

/**
 * Whether what sent a request has let go of it, and how that shows: it was reported finished or failed (`"aborted"`,
 * where it's a hop of it that pauses after), or it was left with no report that says so (`"committed"`): its frame was
 * removed, its target or the worker it was sent for ended, or the document it was sent under was replaced. Chromium can
 * go on with such a request, as with a `keepalive` fetch, and may report no end for it.
 *
 * The back/forward cache restores a frame, its document, and a dedicated worker under the ids they had, as new entries,
 * and a request they sent is then no longer let go. The sending document is looked up by Chromium's ids, as they stand
 * now; the unfinished requests of a cross-site iframe or a dedicated worker move to its new entry as it is attached
 * again. Until a restore has listed the frame or attached the worker, its request reads as let go, and so does a request
 * of an incoming document until that document's commit is seen.
 */
export const letGoOf = (state: State, request: RequestEntry): "aborted" | "committed" | undefined => {
  if (Deferred.isDoneUnsafe(request.finished)) return "aborted"
  const { frame, sentUnder, target } = request
  const worker = request.worker ?? (target.kind === "worker" ? target : undefined)
  if (worker?.ended === true) return "committed"
  if (target.kind !== "worker" && target.ended) return "committed"
  if (sentUnder === undefined) return frame?.removed === true ? "committed" : undefined
  const sender = state.frames.get(sentUnder.frameId)
  if (sender === undefined) return "committed"
  const current = sender.document?.loaderId
  return current !== undefined && current !== sentUnder.loaderId ? "committed" : undefined
}

/**
 * Retires the unfinished requests `left` picks, which its caller's event let go of (`letGoOf`): Chromium may report no
 * end that would.
 */
export const retireLeft = (state: State, left: (request: RequestEntry) => boolean) => {
  for (const request of Array.from(state.requests.values())) {
    if (!Deferred.isDoneUnsafe(request.finished) && left(request)) {
      state.retire(requestKey(request.target, request.requestId))
    }
  }
}

/** A WebSocket or EventSource connection, with what opened it. */
export interface ConnectionEntry {
  readonly id: NetworkConnection.Id
  readonly kind: "webSocket" | "eventSource"
  /** The target whose events report it, whose end leaves it. */
  readonly target: TargetEntry
  /** The frame it was opened under, a page's handshake naming none: its main frame. A worker's has none. */
  readonly frameId: string | undefined
  /** That frame's document; while unknown, the next one the frame commits. */
  loaderId: string | undefined
}

/**
 * Ends the connections `left` picks, whose document or target its caller's event left: Chromium reports no
 * `Network.webSocketClosed` for a socket left this way, nor an end for an EventSource's request. With `error`, one
 * ends on it. With `withPage`, as where a target or a request ended, one of a closing page ends for the page's reason;
 * a commit and a frame's removal show the page is alive. `ended` is why the session that ended did: where it lost the
 * model, the connection ends for that, unless its page is closing. An ended page and a lost connection end their own.
 */
export const endConnections = (
  state: State,
  left: (connection: ConnectionEntry) => boolean,
  options?: {
    readonly error?: string | undefined
    readonly withPage?: boolean | undefined
    readonly ended?: Protocol.SessionEnded["why"] | undefined
  }
) => {
  for (const [key, connection] of state.connections) {
    if (!left(connection)) continue
    state.connections.delete(key)
    state.webSocketUrls.delete(key)
    const { target } = connection
    const page = target.page ?? target.frame?.page
    // A page target's session ends only with its page
    if (options?.ended === "connectionLost" || (target.kind === "page" && target.ended) || page?.ended === true) {
      continue
    }
    if (options?.error !== undefined) {
      state.buffer.emit({ _tag: "ConnectionFailed", connection: connection.id, error: options.error })
    }
    state.buffer.emit({
      _tag: "ConnectionClosed",
      connection: connection.id,
      reason: (options?.withPage === true && page !== undefined ? closingReason(state, page) : undefined) ??
        (options?.ended === "modelUnavailable" ? new L1Target.ModelUnavailable({}) : undefined)
    })
  }
}

/** A header change a route made that each later hop of its request's redirects carries. */
export interface CarriedChange {
  readonly target: TargetEntry
  readonly change: Kit.HeaderChange
  /** The current hop's pause: its `Fetch` id, and the session that paused it. */
  pause?: { readonly session: ProtocolClient.Session; readonly requestId: string }
  /**
   * Set where the page may have let go of the request: it reported it aborted, which Chromium can go on with, or it
   * committed another document. Chromium is asked whether it still has one so marked (`carried.ts`).
   */
  letGo?: "aborted" | "committed" | undefined
  /** Set while Chromium is asked whether it still has the request. */
  asking?: boolean
}

/**
 * A held move's drag outcome while a late `Input.dragIntercepted` may still arrive: `dead: false` records a live
 * closed-shadow source that did not wait for the announcement, and `dead: true` records a crashed or ended source
 * whose late announcement must be dropped. It stays armed across subsequent held moves that start no drag, holds
 * announcements arriving while a held move checks `mouseCommand` through `dragStarted`, and clears on a fresh press
 * or when a subsequent held move starts a new drag.
 */
export interface PendingDrag {
  readonly source: TargetEntry
  dead: boolean
  /** Announcements buffered while a later held move checks `mouseCommand` through `dragStarted`. */
  holding?: Array<DragEntry> | undefined
}

// ── The state ─────────────────────────────────────────────────────────────────────────────────────────────

export interface CaptureGuard {
  readonly page: L1Target.NavigableId
  readonly document: L1Target.DocumentId | undefined
  readonly replaced: (document: L1Target.DocumentId, received: number) => void
}

export interface DiscoveredTarget {
  readonly type: string
  /** The target it is under. */
  readonly parent: string | undefined
  /**
   * For a worker, the page and the loader of the document it showed as discovery named the worker, and the frame that
   * started it, where known (`startedIn` in `targets.ts`). The document is the next one where Chromium named the worker
   * late, and is dropped where its script shows that (`disownLateWorker`).
   */
  startedIn:
    | { readonly page: L1Target.NavigableId; readonly loaderId: string; readonly frameId: string }
    | undefined
  /** Whether a session has ever attached to it. A worker that none has may still be held at its start. */
  attached: boolean
  /** Whether it has been warned about as not having started. */
  warned: boolean
}

export interface State extends Kit.Ending {
  readonly handlers: Kit.Handlers<Event>
  /** The model's wait for a release on a closing page (`AdapterConnection.closingPages`). */
  closingWait?: Adapter.ClosingWait | undefined
  readonly cleanupScope: Scope.Scope
  readonly captures: Set<CaptureGuard>
  readonly options: Adapter.ConnectOptions
  readonly ids: Kit.Ids
  /** The names this connection gives its isolated worlds on the wire. */
  readonly worlds: WorldNames.WorldNames
  readonly buffer: Kit.FactBuffer
  readonly control: ProtocolClient.FoldControl
  /** The browser's session, once the client is made: the fold never needs it. */
  readonly root: () => ProtocolClient.Session
  readonly registry: Declarations.Registry
  readonly defaultContext: UserContext.Id
  readonly contexts: Map<UserContext.Id, ContextEntry>
  readonly contextsByCdp: Map<string, ContextEntry>
  readonly targets: Map<ProtocolClient.Session, TargetEntry>
  readonly targetsById: Map<string, TargetEntry>
  /**
   * The page loader and parent target of each direct dedicated worker, until Chromium destroys the target. The loader
   * is unknown for one found running, and for one whose attach was received before the document the page shows when
   * it is handled, until it shows which document it belongs to (`placeWorker`).
   */
  readonly workerOwners: Map<
    Target.TargetID,
    { readonly page: L1Target.NavigableId; readonly loaderId: string | undefined; readonly parentId: string }
  >
  /**
   * What was reported for each dedicated worker, nested ones included, by target id, until Chromium destroys the
   * target: a restored worker's new session is sent what it keeps again. Apart from its page's, so that a worker that
   * logs a lot doesn't make the page forget its own.
   */
  readonly workerReports: Map<string, Tally>
  /**
   * Page ids given out before their page is known: an attached browser can list a popup before its opener, so the
   * popup names the opener by the id its opener then takes.
   */
  readonly reservedIds: Map<
    string,
    { readonly id: L1Target.NavigableId; readonly popups: Set<L1Target.NavigableId> }
  >
  readonly pages: Map<L1Target.NavigableId, PageEntry>
  /** Why each page that ended did, for an operation that names it after. */
  readonly endedPages: Map<L1Target.NavigableId, L1Target.CloseReason>
  /**
   * The page each crashed page's target, and its frames' targets, belonged to, by target id, until the page's context
   * is removed: a popup Chromium attaches after its opener crashed names the opener by its target id, which the
   * crashed session's end took out of `targetsById`.
   */
  readonly crashedTargets: Map<string, PageEntry>
  readonly frames: Map<string, FrameEntry>
  readonly navigables: Map<L1Target.NavigableId, FrameEntry>
  readonly documents: Map<L1Target.DocumentId, DocumentEntry>
  readonly documentsByLoader: Map<string, DocumentEntry>
  readonly realms: Map<L1Target.RealmId, RealmEntry>
  readonly realmsByContext: Map<string, RealmEntry>
  readonly realmsByUnique: Map<string, RealmEntry>
  readonly navigations: Map<string, NavigationEntry>
  readonly requests: RequestTable
  readonly hops: Map<NetworkRequest.HopId, RequestEntry>
  /** The requests whose response is held (`RequestEntry.held`), which `releaseHeld` reports when its wait ends. */
  readonly held: Set<RequestEntry>
  /**
   * Retires a request's key, once it finishes or what sent it lets go of it (`letGoOf`): such requests stay answerable
   * while there is room (Q177). Forgetting a key drops the record, if the request is still let go, with its pending
   * pause attribution and authentication records (`dropReleased`); a live request keeps them all and is retired again
   * when it ends or is left again. A redirect of a released request retires its key too, as its record may be gone. A
   * page the back/forward cache still holds counts as left: if it is restored after the record is forgotten, the end of
   * a request it sent isn't reported.
   */
  readonly retire: (key: string) => void
  /**
   * Fetch pauses preceding their Network hops, queued per request key until their hop arrives or ends. The hops of a
   * request its page has let go of (`letGoOf`) never arrive: they stay until Chromium no longer has a request whose
   * headers were changed, or the request history drops the key (`retire`).
   */
  readonly pendingAttribution: Map<string, Array<Attribution>>
  /**
   * CORS preflights whose request event came before that of the request they precede, by the preflight's request
   * key, each until that request comes or the preflight's target ends.
   */
  readonly awaitingInitiator: Map<string, AwaitingInitiator>
  /** How many bodies each session is streaming, whose `Network.dataReceived` events are kept for them. */
  readonly streaming: Map<ProtocolClient.Session, number>
  /**
   * What fails each body stream reading on a session, run as its target's entry ends: its bytes come on that session
   * alone, so one whose bytes haven't ended by then gets no more.
   */
  readonly streamsCut: Map<ProtocolClient.Session, Set<() => void>>
  /** Commits a frame's document body stream waits for, by loader id, until the document commits or its request ends. */
  readonly commits: Map<string, Deferred.Deferred<void>>
  /**
   * The pages whose response bodies a collection streams, and the contexts whose service and shared workers' it
   * does, whose `Network.dataReceived` events are counted (`streamOwner`).
   */
  readonly bodyStreams: Set<PageEntry | ContextEntry>
  /**
   * The second sessions Strider attaches to a target it already has, whose events don't fold as the target's own: body
   * mirrors (`TargetEntry.bodyMirror`), those an interception write waits through while a navigation is held, and
   * workers' listening sessions (`listenerSessions`), of which only what they hear of requests in flight folds.
   */
  readonly sideSessions: Set<ProtocolClient.Session>
  /**
   * The cross-site iframes of pages left, by target id: attached to again where their page has something to keep on
   * them.
   */
  readonly keptFrames: Map<string, KeptFrame>
  /** The idle second session of each restored iframe (`KeptFrame.idle`). */
  readonly idleSessions: Map<ProtocolClient.Session, KeptFrame>
  /** How many side session attaches each target has whose attach the fold hasn't seen yet, by target id. */
  readonly sidesAttaching: Map<string, number>
  /**
   * The dedicated workers of cross-site iframes given a second, listening session (`listenBeside`), by target id: once
   * each, however often the worker's own session is replaced.
   */
  readonly listenedWorkers: Set<string>
  /**
   * The listening sessions, each with its worker's entry as it was set up, which names its target and page. They are
   * side sessions too (`sideSessions`).
   */
  readonly listenerSessions: Map<ProtocolClient.Session, TargetEntry>
  /**
   * The `Network` ids of request chains credentials were sent for, by `credentialsScope`, each mapped to the target
   * holding interception while the chain can still challenge or redirect, or `undefined` once its response headers
   * have arrived and the hold has been released while attempt bookkeeping stays until completion. A Fetch pause names
   * its chain before Network reports it, so the one attempt is counted from the first pause.
   */
  readonly credentialsAttempted: Map<string, Map<string, TargetEntry | undefined>>
  /**
   * ExtraInfo that came before its request, by request key; a few hundred at most. `unsure` says the session that
   * sent it has lost events since it came, so the request starts marked as possibly missing the rest
   * (`mayMissExtraInfo`).
   */
  readonly earlyHeaders: Map<string, { readonly extras: Array<ExtraInfo>; unsure: boolean }>
  /**
   * The keys of requests known only by id, waiting in `awaitingInitiator`, `pendingAttribution` or `undecidedPauses`,
   * whose scope's session lost events while they waited: each starts marked as possibly missing its `ExtraInfo`
   * when it is registered (`mayMissExtraInfo`). A key goes when its request registers or it leaves all three
   * (`settlePendingLoss`), so it never marks a later request with the same key.
   */
  readonly lostWhilePending: Set<string>
  /**
   * The URLs of WebSockets created whose handshake hasn't been sent, by request key: `webSocketCreated` names it,
   * the handshake's request event doesn't. With each, the request id its handshake will have, which the socket's
   * connection names when it opens. Each stays until its handshake is sent, its socket closes or fails, or its
   * target ends.
   */
  readonly webSocketUrls: Map<
    string,
    { readonly url: string; readonly request: NetworkRequest.Id; readonly target: TargetEntry }
  >
  /**
   * Requests the model doesn't report, by request key, until they end: those the browser answers itself (`data:`,
   * `blob:`) and its own asks for a site's icon (`Urls.siteIcon`). Their ExtraInfo, redirects and pauses are dropped
   * too. Each has the keys of the Fetch pauses continued for it, by `Fetch` id, which an authentication challenge for
   * it names; a few hundred at most.
   */
  readonly unreported: Map<string, Set<string>>
  /** The iframes whose requests the browser's session intercepts while they may move, by frame id (`Moving`). */
  readonly moves: Map<string, Move>
  /**
   * The iframes whose sessions ended while they were cached, by frame id, as by moving to their parent's renderer
   * during a restore (`handedBack`, for a frame not listed then). Each lasts until its parent's or own session reports a
   * commit, or the frame or page goes.
   */
  readonly handedBackUnlisted: Map<string, Unlisted>
  /**
   * The requests of moving frames that a page's or frame's session paused, by network id, each with its frame's id,
   * until the browser's session pauses them too, they are answered or finish, their frame or its move goes, or the
   * request history drops them (`retire`). A failure keeps them: it can be reported before that pause.
   */
  readonly ownPauses: Map<string, string>
  /** The patterns last sent to the browser's session, `""` for none. */
  browserIntercepts: string
  /**
   * Pauses waiting for the matching `Network` event, keyed as that event will be. The event distinguishes the
   * browser's own site icon request and identifies a dedicated worker's request paused on its page or frame.
   * If request end or event loss makes the wait unnecessary, the pause uses the available frame attribution. A
   * redirect of a request its page has let go (`letGoOf`) doesn't wait for a worker's event, and one waiting as the
   * document is replaced resumes.
   * When the last worker detaches, only pauses waiting for worker attribution resume.
   */
  readonly undecidedPauses: Map<
    string,
    {
      readonly target: TargetEntry
      readonly reason: "icon" | "worker"
      readonly resume: () => void
      /** The browser's session, where it paused the request in the target's place (`Moving`). */
      readonly through?: ProtocolClient.Session | undefined
    }
  >
  /** Requests a route failed, by their `Network` key: an abort a route made has nothing after it to end it. */
  readonly routeFailed: Set<string>
  /**
   * The header change a route's continue made to a request, by its Network id, with the target its hops pause on:
   * each later hop of its redirect chain carries it, until the request finishes or fails, the browser no longer has a
   * request the page didn't see end (`carried.ts`), or its target's renderer ends.
   */
  readonly carried: Map<string, CarriedChange>
  readonly obligations: Map<Adapter.ObligationId, ObligationEntry>
  readonly downloads: Map<string, DownloadEntry>
  /**
   * The context of each ended frame, by frame id, of a context that keeps them (`ContextEntry.keepsEndedFrames`),
   * until it stops or is removed: Chromium can announce a download after the frame that started it has gone, and
   * removing the context waits for it before the directory is removed.
   */
  readonly retiredFrames: Map<string, ContextEntry>
  readonly downloadsById: Map<Download.Id, DownloadEntry>
  readonly handles: Map<Adapter.HandleId, HandleEntry>
  readonly groups: Groups.Groups
  /** The connections open, by request key, until they close or what opened them is left (`endConnections`). */
  readonly connections: Map<string, ConnectionEntry>
  /**
   * HTML drags Chromium started and the adapter intercepted, by page, until their drop is sent, Chromium has
   * answered their cancellation, their source renderer or the session of their press ends, or the page ends.
   */
  readonly drags: Map<L1Target.NavigableId, DragEntry>
  /**
   * A held move's drag outcome while a late `Input.dragIntercepted` may still arrive, by page. Stays armed across
   * subsequent held moves that start no drag, holds announcements arriving while a held move checks `mouseCommand`
   * through `dragStarted`, and clears on a fresh press or when a subsequent held move starts a new drag.
   */
  readonly pendingDrag: Map<L1Target.NavigableId, PendingDrag>
  readonly interceptingDrags: Set<L1Target.NavigableId>
  /** The buttons each page's last mouse event left held, until the page ends. */
  readonly heldButtons: Map<L1Target.NavigableId, number>
  /**
   * The session, and its origin in the page's coordinates, that a page's touch input naming no frame went on when
   * the touch started, until it ends, is canceled, or that session ends or its renderer crashes; the touch input
   * between goes there too, while it lasts.
   */
  readonly touchCapture: Map<L1Target.NavigableId, PointerTarget>
  /**
   * The session each page's held press went to, with the origin of its viewport in the page's, until the release
   * of every button is answered or counted as sent, that session ends or its renderer crashes, or that frame
   * detaches or loads another document: the frame the press reached keeps the mouse, as a real mouse's frame does.
   */
  readonly pressedOn: Map<
    L1Target.NavigableId,
    PointerTarget
  >
  /**
   * Where each page's last held move went, and the `pressedAt` id of its press, until the next held move or the page
   * ends. A drag Chromium announces takes it, as only a held move starts one, and its press may be released, and
   * another made, before the announcement comes.
   */
  readonly heldMove: Map<L1Target.NavigableId, PointerTarget & { readonly id: number | undefined }>
  /**
   * Where each page's primary mouse button was pressed, in the page's viewport coordinates, until the primary button
   * is released or the page ends: used once per press to watch closed shadow roots enclosing the press point before
   * a held move starts an HTML drag.
   */
  readonly pressedAt: Map<L1Target.NavigableId, PressedAt>
  /**
   * Where each page's last held move went, at its point in the page's coordinates: the target of the frame below the
   * command's session that it landed in. Kept until the release is written, for a release at that point.
   */
  readonly heldOver: Map<L1Target.NavigableId, { readonly x: number; readonly y: number; readonly target: TargetEntry }>
  /** Monotonic id assigned to each primary-button press so utility-world hit records cannot go stale across presses. */
  pressSequence: number
  /**
   * The session each page's last mouse event went on, until that session ends, its renderer crashes, or the page
   * ends. The next one that goes on another first tells each out-of-process session the pointer leaves that it has
   * left (`leaveSessions`).
   */
  readonly pointerOn: Map<L1Target.NavigableId, TargetEntry>
  /** Pages whose held Escape canceled an intercepted drag: its release is the drag's too, and isn't sent. */
  readonly escapeCanceled: Set<L1Target.NavigableId>
  /**
   * The frames each page's held press landed in, where its gesture named them, until every button is released,
   * its owner ends or crashes, or the frame detaches.
   */
  readonly pressedIn: Map<L1Target.NavigableId, ReadonlyArray<FrameEntry>>
  /** A worker no page owns belongs to the context its target names. */
  readonly workerContexts: Map<TargetEntry, ContextEntry>
  /** Service workers Strider detached from once redundant, by target id, until Chromium destroys them. */
  readonly releasedWorkers: Map<string, TargetEntry>
  /** The per-connection non-identifier binding name a service worker calls once redundant. */
  readonly redundantBinding: string
  /** Targets attached now existed before the connection: they are adopted. */
  attachedAtConnect: boolean
  /**
   * The receive sequence of the reply to the browser session's `setAutoAttach`, once it's received. Chromium sends
   * the attach of every target that existed before that reply, and none of Strider's page sessions sets its own
   * auto-attach until after it, so a worker whose attach was received earlier already existed.
   */
  autoAttachReplied: number | undefined
  /** The service and shared workers attached at connect, whose first syncs the connect waits for. */
  readonly connectWorkers: Array<ProtocolClient.Session>
  /** The workers and iframes discovery has named and not seen destroyed (`DiscoveredTarget`). */
  readonly discovered: Map<string, DiscoveredTarget>
  /** The pages with workers still to be listed (`pendingWorkers.ts`). */
  readonly pendingWorkers: Set<PageEntry>
  /** Who waits for new pages, which their setup waits for. */
  readonly setupWait: SetupWait.SetupWait
  /** Whether a launch gave the whole browser a proxy, which a context created without one must not take. */
  launchProxy: boolean
  /**
   * The measured popup window frame height for the connected headless Chromium build, or undefined when the build is
   * headed or its platform is unmeasured.
   */
  popupWindowFrame: number | undefined
  /** Whether the browser runs on macOS, by its own user agent, so its editing shortcuts need their commands. */
  macOS: boolean
}

/** A connection's empty state, with the release that retiring a request needs (`responses.ts`). */
export const make = (options: {
  readonly cleanupScope: Scope.Scope
  readonly connect: Adapter.ConnectOptions
  readonly handlers: Kit.Handlers<Event>
  readonly ids: Kit.Ids
  readonly buffer: Kit.FactBuffer
  readonly control: ProtocolClient.FoldControl
  readonly root: () => ProtocolClient.Session
  readonly release: (state: State, request: RequestEntry) => void
  /** Drops what only a request's end otherwise would, as the request is forgotten (`network.ts`). */
  readonly forgetting: (state: State, request: RequestEntry) => void
}): State => {
  const requests = new RequestTable()
  const hops = new Map<NetworkRequest.HopId, RequestEntry>()
  const state: State = {
    handlers: options.handlers,
    cleanupScope: options.cleanupScope,
    captures: new Set(),
    options: options.connect,
    ids: options.ids,
    worlds: WorldNames.make(),
    buffer: options.buffer,
    control: options.control,
    root: options.root,
    registry: Declarations.make(),
    defaultContext: options.ids.userContext(),
    contexts: new Map(),
    contextsByCdp: new Map(),
    targets: new Map(),
    targetsById: new Map(),
    workerOwners: new Map(),
    workerReports: new Map(),
    reservedIds: new Map(),
    pages: new Map(),
    endedPages: new Map(),
    crashedTargets: new Map(),
    frames: new Map(),
    navigables: new Map(),
    documents: new Map(),
    documentsByLoader: new Map(),
    realms: new Map(),
    realmsByContext: new Map(),
    realmsByUnique: new Map(),
    navigations: new Map(),
    requests,
    hops,
    held: new Set(),
    retire: Retired.make(function forget(key: string) {
      const request = requests.get(key)
      // A live request keeps what it has: it is retired again when it ends or is left
      if (request !== undefined && letGoOf(state, request) === undefined) return
      // A released request's later hops wait for no event, and nothing else ends what their pauses left
      dropReleased(state, key)
      if (request === undefined) return
      // A response still waiting for its headers goes with the ones it has
      options.release(state, request)
      options.forgetting(state, request)
      dropCollectors(state, request)
      requests.delete(key)
      state.ownPauses.delete(request.requestId)
      for (let hop = 0; hop <= request.redirects; hop++) hops.delete(state.ids.hop(request.id, hop))
    }),
    pendingAttribution: new Map(),
    awaitingInitiator: new Map(),
    streaming: new Map(),
    streamsCut: new Map(),
    commits: new Map(),
    bodyStreams: new Set(),
    sideSessions: new Set(),
    keptFrames: new Map(),
    idleSessions: new Map(),
    sidesAttaching: new Map(),
    listenedWorkers: new Set(),
    listenerSessions: new Map(),
    credentialsAttempted: new Map(),
    earlyHeaders: new Map(),
    lostWhilePending: new Set(),
    webSocketUrls: new Map(),
    unreported: new Map(),
    moves: new Map(),
    ownPauses: new Map(),
    handedBackUnlisted: new Map(),
    browserIntercepts: "",
    undecidedPauses: new Map(),
    routeFailed: new Set(),
    carried: new Map(),
    obligations: new Map(),
    downloads: new Map(),
    retiredFrames: new Map(),
    downloadsById: new Map(),
    handles: new Map(),
    groups: Groups.make(),
    connections: new Map(),
    drags: new Map(),
    pendingDrag: new Map(),
    interceptingDrags: new Set(),
    heldButtons: new Map(),
    touchCapture: new Map(),
    heldOver: new Map(),
    pressedIn: new Map(),
    pressedOn: new Map(),
    heldMove: new Map(),
    pressedAt: new Map(),
    pressSequence: 0,
    pointerOn: new Map(),
    escapeCanceled: new Set(),
    workerContexts: new Map(),
    releasedWorkers: new Map(),
    redundantBinding: `__strider:service-worker-redundant:${crypto.randomUUID()}`,
    attachedAtConnect: true,
    autoAttachReplied: undefined,
    connectWorkers: [],
    discovered: new Map(),
    pendingWorkers: new Set(),
    setupWait: SetupWait.make(),
    launchProxy: false,
    popupWindowFrame: undefined,
    macOS: false
  }
  return state
}

/** What a fold handler gets beside the event's params: the state, and the target whose session sent it. */
export interface Event {
  /** Set where a worker's listening session reports the message (`State.listenerSessions`). */
  readonly listener?: true | undefined
  readonly state: State
  readonly target: TargetEntry | undefined
  /** The receive sequence number of the event. */
  readonly received: number
}

/** The native target's cached dispatch. Ordinary targets share the connection's default table. */
export interface DispatchContext extends Event {
  target: TargetEntry | undefined
  received: number
  handlers: Kit.Handlers<Event>
}
export const dispatchContext = (state: State, target: TargetEntry | undefined): DispatchContext => ({
  state,
  target,
  received: 0,
  handlers: state.handlers
})

// ── Keys ──────────────────────────────────────────────────────────────────────────────────────────────────

export const contextKey = (target: TargetEntry, contextId: number) => `${target.session.key ?? ""}|${contextId}`

/**
 * The target whose session a request `target` sends is keyed by: the target itself; or, for a dedicated worker, the
 * target it was attached through, its page's or an out-of-process frame's (its page's when that is unknown), in
 * turn. A page or frame and its dedicated workers share one space of `Network` ids, and Chromium splits a request's
 * events between their sessions: a dedicated worker's script is sent, with its `ExtraInfo`, on the session it was
 * attached through, and its response, data and end come on the worker's; a request the worker sends itself has its
 * `ExtraInfo` on the scope's session, the page's or out-of-process frame's this walk reaches, a nested worker's too;
 * and Chromium pauses the worker's requests there too (recorded, Chromium 155).
 */
export const requestScope = (target: TargetEntry): TargetEntry => {
  let scope = target
  while (scope.kind === "worker") {
    const opener = scope.attachedBy ?? scope.page?.target
    if (opener === undefined || opener === scope) break
    scope = opener
  }
  return scope
}

/** Whether a live dedicated worker can send a Network event in this page or frame's request scope. */
export const hasDedicatedWorkers = (state: State, scope: TargetEntry): boolean => {
  for (const target of state.targets.values()) {
    if (target.kind === "worker" && !target.ended && requestScope(target) === scope) return true
  }
  return false
}

/** A request's key: its `Network` id, in the space of ids its target shares (`requestScope`). */
export const requestKey = (target: TargetEntry, requestId: string) =>
  `${requestScope(target).session.key ?? ""}|${requestId}`

/**
 * The adapter's requests by key (`requestKey`). A request moved to another session (`move`) keeps the keys it had
 * as aliases, so an event of its on a session it left still finds it: Chromium can report a frame's document
 * request on the parent's session after handing it to the frame's own, as a load the frame's removal aborted. An
 * alias answers while the request is in the table under its key, and goes with it. Iterating the table visits each
 * request once, under its key.
 */
export class RequestTable extends Map<string, RequestEntry> {
  readonly #aliases = new Map<string, RequestEntry>()

  override get(key: string): RequestEntry | undefined {
    const own = super.get(key)
    if (own !== undefined) return own
    const aliased = this.#aliases.get(key)
    if (aliased === undefined) return undefined
    if (super.get(requestKey(aliased.target, aliased.requestId)) === aliased) return aliased
    this.#aliases.delete(key)
    return undefined
  }

  override has(key: string): boolean {
    return this.get(key) !== undefined
  }

  /** Forgets a request by its key or an alias, with every alias it has. */
  override delete(key: string): boolean {
    const request = this.get(key)
    if (request === undefined) return false
    super.delete(requestKey(request.target, request.requestId))
    for (const [alias, each] of this.#aliases) {
      if (each === request) this.#aliases.delete(alias)
    }
    return true
  }

  override clear(): void {
    super.clear()
    this.#aliases.clear()
  }

  /** Moves a request to `target`'s session; the key it had stays an alias of it. */
  move(request: RequestEntry, target: TargetEntry): void {
    const from = requestKey(request.target, request.requestId)
    super.delete(from)
    request.target = target
    super.set(requestKey(target, request.requestId), request)
    this.#aliases.delete(requestKey(target, request.requestId))
    this.#aliases.set(from, request)
  }
}

/**
 * What a request's `Network` id is unique within for credentials: its page, whose own and whose dedicated
 * workers' requests share ids, or the target itself when it has none.
 */
export const credentialsScope = (target: TargetEntry) =>
  target.page !== undefined ? pageCredentialsScope(target.page) : `session|${target.session.key ?? ""}`

export const pageCredentialsScope = (page: PageEntry) => `page|${page.id}`

export const frameOf = (state: State, frameId: string | undefined) =>
  frameId === undefined ? undefined : state.frames.get(frameId)

/**
 * The frame and the dedicated worker that sent a request, as they are listed now, looked up by Chromium's ids: the
 * back/forward cache restores each under the id it had, as a new entry. `gone` says the request's frame or worker is
 * listed no longer, or not yet again.
 */
export const senderOf = (
  state: State,
  request: {
    readonly target?: TargetEntry | undefined
    readonly worker?: TargetEntry | undefined
    readonly frame: FrameEntry | undefined
  }
) => {
  const sentBy = request.worker ?? (request.target?.kind === "worker" ? request.target : undefined)
  const frame = frameOf(state, request.frame?.frameId)
  const worker = sentBy === undefined ? undefined : state.targetsById.get(sentBy.targetId)
  const gone = (request.frame !== undefined && frame === undefined) || (sentBy !== undefined && worker === undefined)
  return { frame, worker, gone }
}

/**
 * What started a request, for its sent event and its paused snapshots alike: the document of the frame that sent it;
 * else the realm of the worker that sent it, or of the target it was sent on, which a pause on its page's session
 * isn't, with the frame that started a dedicated worker; else `fallback`, the frame a pause names before the
 * request's own event has; else nothing. The frame and the worker are the ones listed now (`senderOf`), and a request
 * whose own is listed no longer names nothing.
 */
export const requestInitiator = (
  state: State,
  target: TargetEntry,
  request:
    | {
      readonly target?: TargetEntry | undefined
      readonly worker?: TargetEntry | undefined
      readonly frame: FrameEntry | undefined
      readonly navigation: NavigationEntry | undefined
    }
    | undefined,
  fallback: { readonly id: L1Target.NavigableId } | undefined
): NetworkRequest.Initiator => {
  const sender = request === undefined ? undefined : senderOf(state, request)
  if (sender?.frame !== undefined) {
    const navigation = Option.fromUndefinedOr(request!.navigation?.id)
    return { _tag: "Document", navigable: sender.frame.id, navigation }
  }
  if (sender?.gone === true) return { _tag: "Unattributed" }
  const sentOn = sender?.worker ?? request?.target ?? target
  if (sentOn.realm !== undefined) {
    return {
      _tag: "Worker",
      realm: sentOn.realm.id,
      navigable: Option.fromUndefinedOr(frameOf(state, sentOn.ownerFrameId)?.id)
    }
  }
  return fallback !== undefined
    ? { _tag: "Document", navigable: fallback.id, navigation: Option.none() }
    : { _tag: "Unattributed" }
}

/**
 * The request a pause on `target` names by its `Network` id: the target's own; or, for a pause on a page's or
 * frame's session, one of its dedicated workers' too, as Chromium pauses a worker's request on the session it was
 * attached through, under the worker's `Network` id, which `requestKey` keys alike, and reports a worker's CORS
 * preflight there too, naming the worker's request it precedes. A pause on a worker resolves only on that worker,
 * never on a sibling's request.
 */
export const requestOfPause = (state: State, target: TargetEntry, networkId: string): RequestEntry | undefined => {
  const request = state.requests.get(requestKey(target, networkId))
  return target.kind === "worker" && request?.target !== target ? undefined : request
}

/** The request whose current hop a pause with `Fetch` id `fetchId` on `target` was of. */
export const requestPausedAs = (state: State, target: TargetEntry, fetchId: string): RequestEntry | undefined => {
  for (const request of state.requests.values()) {
    if (request.attribution.fetchId === fetchId && request.attribution.pausedOn === target) return request
  }
  return undefined
}

/**
 * The targets that can hold pause or auth-obligation state for a request: the target reporting the event, its
 * request scope (for dedicated workers paused on their parent), any target the hop's attribution names, and live
 * page/iframe targets when a shared worker's main script completes, fails, or ends on the worker after pausing on
 * its creating page or frame.
 */
export const requestHolders = (
  state: State,
  target: TargetEntry,
  request: RequestEntry | undefined,
  networkId: string
): ReadonlySet<TargetEntry> => {
  const holders = new Set<TargetEntry>([target, requestScope(target)])
  if (request?.attribution.target !== undefined) holders.add(request.attribution.target)
  if (request?.attribution.pausedOn !== undefined) holders.add(request.attribution.pausedOn)
  if (target.kind === "shared_worker" && networkId === target.targetId) {
    for (const candidate of state.targets.values()) {
      if (!candidate.ended && (candidate.kind === "page" || candidate.kind === "iframe")) holders.add(candidate)
    }
  }
  return holders
}

/** Ends every open obligation matching `predicate`, reporting each as gone with `evidence`. */
export const endObligations = (
  state: State,
  predicate: (obligation: ObligationEntry) => boolean,
  evidence: string
) => {
  for (const [id, obligation] of state.obligations) {
    if (!predicate(obligation)) continue
    state.obligations.delete(id)
    state.buffer.emit({ _tag: "ObligationEnded", obligation: id, reason: "targetGone", evidence })
  }
  sync(state)
}

/**
 * Drops unrouted catch-all pause records for a request once it can no longer emit a server challenge.
 */
export const dropUnroutedAuthPauses = (
  state: State,
  target: TargetEntry,
  request: RequestEntry | undefined,
  networkId: string
) => {
  dropUnroutedAuthPausesOn(requestHolders(state, target, request, networkId), networkId)
}

const dropUnroutedAuthPausesOn = (holders: Iterable<TargetEntry>, networkId: string) => {
  for (const holder of holders) {
    for (const [id, pausedNetworkId] of holder.unroutedAuthPauses ?? []) {
      if (pausedNetworkId === networkId) holder.unroutedAuthPauses!.delete(id)
    }
  }
}

/** Drops the proxy-authentication records of a request on each of `holders`. */
export const dropProxyAuthOn = (holders: Iterable<TargetEntry>, networkId: string) => {
  for (const holder of holders) {
    for (const [id, auth] of holder.proxyAuth ?? []) {
      if (auth.networkId === networkId) holder.proxyAuth!.delete(id)
    }
  }
}

/**
 * Forgets what the pauses of a request its page has let go of (`letGoOf`) left, under `key`: their pending attribution,
 * and their authentication records on the targets they paused on. The `Network` events that end these for a live
 * request never come. Its record may be gone already; a queued hop still names the target it paused on.
 */
export const dropReleased = (state: State, key: string) => {
  const attribution = state.requests.get(key)?.attribution
  const holders = new Set<TargetEntry>()
  for (const entry of [attribution, ...state.pendingAttribution.get(key) ?? []]) {
    if (entry?.pausedOn !== undefined) holders.add(entry.pausedOn)
  }
  const networkId = key.slice(key.indexOf("|") + 1)
  dropProxyAuthOn(holders, networkId)
  dropUnroutedAuthPausesOn(holders, networkId)
  dropPending(state, key)
}

/**
 * Resumes a pause that waited for the `Network` event of the request `target` sends with `Network` id `networkId`,
 * now that the event, or the request's end, has come, which for a dedicated worker's request may have paused on the
 * session it was attached through, under the same key (`requestKey`).
 */
export const resumeUndecided = (state: State, target: TargetEntry, networkId: string) => {
  const key = requestKey(target, networkId)
  const undecided = state.undecidedPauses.get(key)
  if (undecided === undefined) return
  state.undecidedPauses.delete(key)
  undecided.resume()
  settlePendingLoss(state, key)
}

/**
 * Records that request events may have gone unobserved, including for pauses that have yet to arrive. A dedicated
 * worker's request can pause on its own session or on the target that owns its request scope. A later event can
 * identify its own request, but cannot establish that another request's event was observed.
 */
export const markRequestEventGap = (state: State, target: TargetEntry) => {
  const scope = requestScope(target)
  target.requestEventGap = true
  scope.requestEventGap = true
  for (const [key, undecided] of state.undecidedPauses) {
    if (undecided.target !== target && undecided.target !== scope) continue
    state.undecidedPauses.delete(key)
    undecided.resume()
    settlePendingLoss(state, key)
  }
}

/** Resumes pauses held for worker attribution when the last worker in their scope detaches. */
export const settleWithoutWorkers = (state: State, worker: TargetEntry) => {
  const scope = requestScope(worker)
  if (
    scope === worker || scope.ended || scope.page?.ended || rendererGone(scope) || hasDedicatedWorkers(state, scope)
  ) {
    return
  }
  for (const [key, undecided] of state.undecidedPauses) {
    if (undecided.target !== scope || undecided.reason !== "worker") continue
    state.undecidedPauses.delete(key)
    undecided.resume()
    settlePendingLoss(state, key)
  }
}

/**
 * Removes and returns the queued pause attribution waiting for a hop of `networkId` on `target` (or, for a
 * dedicated worker, on the session it was attached through, under the same `requestKey`), matching by URL (or a
 * route's continued URL override) and redirect linkage without letting an intermediate hop steal a queued successor.
 */
export const takePendingAttribution = (
  state: State,
  target: TargetEntry,
  networkId: string,
  options: {
    readonly url: string
    readonly redirect: boolean
    readonly previousFetchId?: string | undefined
  }
): Attribution | undefined => {
  const key = requestKey(target, networkId)
  const queue = state.pendingAttribution.get(key)
  if (queue === undefined) return undefined
  const matchesUrl = (entry: Attribution) => entry.url === options.url || entry.continuedUrl === options.url
  let index = -1
  if (!options.redirect) {
    index = queue.findIndex((entry) => entry.redirectedFrom === undefined && matchesUrl(entry))
  } else {
    if (options.previousFetchId !== undefined) {
      index = queue.findIndex((entry) => entry.redirectedFrom === options.previousFetchId && matchesUrl(entry))
    }
    if (index === -1) {
      index = queue.findIndex((entry) =>
        matchesUrl(entry) &&
        (entry.redirectedFrom === undefined ||
          !queue.some((other) => other !== entry && other.fetchId === entry.redirectedFrom))
      )
    }
  }
  if (index === -1) return undefined
  const [attribution] = queue.splice(index, 1)
  if (queue.length === 0) state.pendingAttribution.delete(key)
  return attribution
}

/** Where a page sits, for the declarations registry. */
export const placement = (page: PageEntry): Declarations.Placement => ({ page: page.id, context: page.context.id })

/**
 * Where a target's declarations are read: its page's, or for a service or shared worker, which has no page, its
 * context's. A worker of no context Strider knows has none, and takes no declaration.
 */
export const placementOf = (state: State, target: TargetEntry): Declarations.Placement | undefined => {
  if (target.page !== undefined) return placement(target.page)
  const context = state.workerContexts.get(target)
  return context === undefined ? undefined : { context: context.id }
}

/**
 * Where a request whose initiator names no frame was sent, so its routes and events are decided there: its page, as
 * for a redirect Chromium pauses after the frame that sent it was removed, or for a worker with no page, the worker's
 * context, as for a new service worker's script, requested before the worker has a realm.
 */
export const unattributedIn = (
  state: State,
  initiator: NetworkRequest.Initiator,
  target: TargetEntry
): { readonly page?: L1Target.NavigableId; readonly context?: UserContext.Id } => {
  if (initiator._tag !== "Unattributed") return {}
  const where = placementOf(state, target)
  return where === undefined ? {} : where.page !== undefined ? { page: where.page } : { context: where.context }
}

/**
 * Whose body-stream setting a target's responses follow: its page's, or for a service or shared worker, its
 * context's (`bodyStreams`).
 */
export const streamOwner = (state: State, target: TargetEntry): PageEntry | ContextEntry | undefined =>
  target.page ?? state.workerContexts.get(target)

/** A service or shared worker: a worker with no page, whose declarations are its context's. */
export const pageless = (target: TargetEntry) => target.kind === "service_worker" || target.kind === "shared_worker"

/**
 * The owner a worker's request timing and sizes are kept under in its context, which no navigable id can equal
 * (navigable ids are `N` and a number), so ending the worker drops only its own.
 */
export const workerCollectorOwner = (target: TargetEntry) => `worker:${target.targetId}`

/**
 * The context whose request timing and sizes a request is kept in, with the owner whose end drops them: its frame's
 * page's context, under the navigable the frame is listed as now (`senderOf`), or its page's where it is listed no
 * longer; or for a worker's request, which has no frame, the worker's context,
 * its page's for a dedicated worker and the context it serves for a service or shared worker, under the worker,
 * which for a preflight reported on its page's session is the worker it names (`RequestEntry.worker`).
 */
export const collecting = (
  state: State,
  request: RequestEntry
): { readonly context: ContextEntry; readonly owner: string } | undefined => {
  if (request.frame !== undefined) {
    const { page } = request.frame
    return { context: page.context, owner: senderOf(state, request).frame?.id ?? page.id }
  }
  // A dedicated worker's CORS preflight is reported on its page's session, and is still the worker's
  const worker = request.worker ?? request.target
  const context = workerContext(state, worker)
  return context === undefined ? undefined : { context, owner: workerCollectorOwner(worker) }
}

/** The timing collector of a request's current hop, where its context keeps one. */
export const timingOf = (state: State, request: RequestEntry) =>
  collecting(state, request)?.context.requestTiming?.get(request.hop)

/** The size collector of a request's current hop, where its context keeps one. */
export const sizesOf = (state: State, request: RequestEntry) =>
  collecting(state, request)?.context.requestSizes?.get(request.hop)

/** Stops collecting a request's current hop's timing and sizes. */
export const dropCollectors = (state: State, request: RequestEntry) => {
  const context = collecting(state, request)?.context
  context?.requestTiming?.delete(request.hop)
  context?.requestSizes?.delete(request.hop)
}

/** Drops the timing and size collectors a context keeps under an owner, a frame or a worker that has ended. */
export const dropOwnedCollectors = (context: ContextEntry, owner: string) => {
  for (const [hop, timing] of context.requestTiming ?? []) {
    if (timing.owner === owner) context.requestTiming?.delete(hop)
  }
  for (const [hop, sizes] of context.requestSizes ?? []) {
    if (sizes.owner === owner) context.requestSizes?.delete(hop)
  }
}

/** A worker's context: a dedicated worker's page's, or the context a service or shared worker serves. */
const workerContext = (state: State, target: TargetEntry): ContextEntry | undefined =>
  target.kind === "worker" ? target.page?.context : pageless(target) ? state.workerContexts.get(target) : undefined

/**
 * Forgets an ended worker: the timing and sizes its requests still had kept in its context, and for a service or
 * shared worker, the context itself.
 */
export const forgetWorker = (state: State, target: TargetEntry) => {
  const context = workerContext(state, target)
  if (context !== undefined) dropOwnedCollectors(context, workerCollectorOwner(target))
  state.workerContexts.delete(target)
}

/** Where a context's downloads go, if a declaration allows them to a directory. */
export const downloadDirectory = (state: State, context: UserContext.Id) => {
  const behavior = state.registry.downloads(context)
  return Option.isSome(behavior) && behavior.value._tag === "Allow"
    ? Option.fromUndefinedOr(behavior.value.directory)
    : Option.none<string>()
}

/**
 * Starts keeping a new context's ended frames when a browser-wide declaration in force gives its downloads a
 * directory, as one registered later does for the contexts it finds.
 */
export const keepEndedFramesIfDeclared = (state: State, context: ContextEntry) => {
  if (!context.isDefault && Option.isSome(downloadDirectory(state, context.id))) context.keepsEndedFrames = true
}

/**
 * Keeps which context a frame that ended belonged to, while a declaration has given the context's downloads a
 * directory (`ContextEntry.keepsEndedFrames`), whether registered for it or browser-wide, through the context's
 * retirement: a download Chromium announces after the frame has gone is that context's. Nothing is kept for the
 * default context, which is never removed, or for one already disposed.
 */
export const retireFrame = (state: State, context: ContextEntry, frameId: string) => {
  if (context.isDefault || context.disposed || context.keepsEndedFrames !== true) return
  state.retiredFrames.set(frameId, context)
  ;(context.retiredFrames ??= new Set()).add(frameId)
}

/**
 * Forgets the frames of `context` that ended, and stops keeping them: when the declaration that gave its downloads a
 * directory is released with the context left open, and when the context is removed.
 */
export const forgetRetiredFrames = (state: State, context: ContextEntry) => {
  context.keepsEndedFrames = false
  for (const frameId of context.retiredFrames ?? []) state.retiredFrames.delete(frameId)
  context.retiredFrames = undefined
}

// ── Lookups: an id this connection minted that ended is Gone, any other Foreign ───────────────────────────

const pageGone = (state: State, id: L1Target.NavigableId) =>
  Kit.gone({ _tag: "Page", id }, state.endedPages.get(id) ?? new L1Target.Vanished({}))

/** A page as the model holds it now, even while its initial sync runs: for what must not wait on that sync. */
export const pageNow = (state: State, id: L1Target.NavigableId): Effect.Effect<PageEntry, Adapter.AdapterError> =>
  Kit.lookup(state.ids, state.pages, id, () => pageGone(state, id), (page) => !page.ended)

// A page Strider didn't open (a persistent profile's first tab, a tab open when it attached) is listed as it
// attaches, before its initial sync has applied the frame tree. The sync discards every event received before the
// tree's reply, since the tree stands for them, so a command sent to the page in that window loses the events it
// causes: a navigation's commit, its requests, a paused request no one continues (which also keeps Chromium from
// answering the tree). An operation on a page therefore waits for the sync before it sends anything, as `newPage`
// does, and whatever the page commits before then is the document it opened with, not a navigation after it.
// Nothing the sync runs goes through here. An operation that can cause events waits; a release, such as a forced
// close, or a decision on something already known, such as answering an open prompt, uses `pageNow`, since a sync
// can hang.
const synced = <A>(page: PageEntry, found: Effect.Effect<A, Adapter.AdapterError>) =>
  Deferred.isDoneUnsafe(page.ready) ? found : Effect.andThen(
    page.running
      ? SetupWait.awaitingAttached(Effect.ignore(Deferred.await(page.ready)))
      : Effect.ignore(Deferred.await(page.ready)),
    found
  )

/** A page, once its initial sync is applied. */
export const pageOf = (state: State, id: L1Target.NavigableId): Effect.Effect<PageEntry, Adapter.AdapterError> =>
  Effect.flatMap(pageNow(state, id), (page) => synced(page, pageNow(state, id)))

/** A frame, once its page's initial sync is applied. */
export const frameById = (state: State, id: L1Target.NavigableId): Effect.Effect<FrameEntry, Adapter.AdapterError> =>
  Effect.flatMap(frameNow(state, id), (frame) => synced(frame.page, frameNow(state, id)))

const frameNow = (state: State, id: L1Target.NavigableId): Effect.Effect<FrameEntry, Adapter.AdapterError> =>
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

export const autoAttachLock = (target: TargetEntry) => target.autoAttachLock ??= Semaphore.makeUnsafe(1)

/** Whether the browser has reported a page or frame target's renderer gone, and not yet back. */
export const rendererGone = (target: TargetEntry): boolean =>
  target.gone !== undefined && Deferred.isDoneUnsafe(target.gone)

/**
 * A drag whose press on `target` is lost has no release to finish it, so it is canceled before the next input. Where
 * the session is gone too, the drag is forgotten as the session ends.
 */
export const cancelPressDrag = (state: State, page: L1Target.NavigableId, target: TargetEntry) => {
  const drag = state.drags.get(page)
  if (drag?.press?.target === target) drag.canceling = true
}

/**
 * The document or renderer an out-of-process iframe's target had is gone, and any button pressed in it with it: its
 * release is owed no longer, and the page's next gesture doesn't find it held.
 */
export const loseButton = (state: State, target: TargetEntry) => {
  if (target.page !== undefined) cancelPressDrag(state, target.page.id, target)
  if (target.holder === undefined) return
  target.holder.gone = true
  target.holder = undefined
  const pageId = target.page?.id
  if (pageId === undefined || state.pressedOn.get(pageId)?.target !== target) return
  state.heldButtons.delete(pageId)
  // Nor does later input go where that press went
  state.pressedOn.delete(pageId)
  state.pressedAt.delete(pageId)
  state.heldOver.delete(pageId)
  const pressed = state.pressedIn.get(pageId)
  if (pressed !== undefined) state.pressedIn.set(pageId, pressed.filter((each) => each.owner !== target))
}

/** Folds an event again later, as it was received. */
export const deferred = <P>(
  params: P,
  event: Event,
  handler: (params: P, event: Event) => void,
  about?: Pick<Deferrable, "frame" | "commits" | "restarts" | "attaches" | "context" | "outlived" | "afresh">
): Deferrable => {
  const received = event.received
  return { ...about, received, fold: () => handler(params, { ...event, received }) }
}
