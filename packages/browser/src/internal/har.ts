/**
 * HAR recordings: a page's or context's requests from the event model, one entry per
 * hop, written as HAR 1.2.
 *
 * - **What is recorded.** Each request the target's channel delivers while the recording lives, with the
 *   response its hop got and how the hop ended; as the hop finishes, the body its request sent is read, and its
 *   response's unless `content` is `omit`. A recording keeps every entry: its subscription has no bound.
 * - **Pages.** With `pageRef: "document"` (HARs, the default) and `detail: "full"`, one page per top-level document
 *   committed while the recording lived, keyed by `Target.DocumentId`, whether or not the browser reported a request
 *   for it (a `data:` document has none) and whatever the URL filter, which chooses entries; plus fallback pages for
 *   entries belonging to a pre-existing document or top-level navigable. An entry's `pageref` names its top-level
 *   document (matching top-level document navigation requests by navigation id or response request prefix, then the
 *   active top-level document captured when the request was published, then the latest load on its top-level
 *   navigable), so iframe and dedicated-worker requests share their top-level document's `pageref` while keeping
 *   their own `_frameref`; shared/service worker and unattributed context requests have neither. When `readTitles` is
 *   true (`Har.record` at `detail: "full"`), the first top-level `Loaded` event of each recorded load queues one
 *   detached, best-effort `Runtime.readTitle` read (ignoring later `document.open()`/`setContent` loads and iframes;
 *   on a cold document this may first create the isolated world/sandbox on Chromium and Firefox, or install the query
 *   engine in the page's world on stock WebKit, reinstalling if missing); an empty `<title>` stays `""`, and failures
 *   or navigations away fall back to the document's redacted URL. `pageTimings.onContentLoad` and `onLoad` are
 *   measured from the page's start when first reached. Traces pass `readTitles: false` and `pageRef: "page"` so
 *   `trace.network` keeps the top-level `NavigableId` as `pageref` (matching `pageId` in `trace.trace`, including for
 *   iframe requests) with zero title reads.
 * - **Order.** A request, a load, a lifecycle timestamp, a connection or a frame is recorded as the event is
 *   published, inside the fold (`Events.observe`), so entries, loads and frames are in the order they were published,
 *   and an event published before stopping or an export, such as a navigation's before `goto` returns, is in the HAR.
 *   Nothing published after stopping is. Reading a hop's bodies and a document's title is left to fibers. Exporting
 *   drains queued hops and title reads, snapshots the entries and loads at that cutoff, awaits the cutoff's pending
 *   body and title reads (and in-flight hops under `inFlightAtStop: "wait"`) under `Operation.budget`, and writes
 *   frozen copies of those cutoff items so later loads, lifecycle updates, or frames don't leak into the export.
 *   Stopping (`remove` or scope close) may interrupt in-flight title reads under `"markIncomplete"`, and drains them
 *   under `"wait"`.
 * - **Times.** An entry's `startedDateTime`, and a page's when it starts with a request, is when the browser started
 *   the hop, by the browser's wall clock (`NetworkRequest`'s `wallTime`), so a busy host doesn't date it late; a
 *   page that starts with a load uses wall time anchored as the recording starts (`Recordings.wallTime`). Timings
 *   come from the library's clock, so they mean the same on every backend: `send` is 0, `wait` runs from the request
 *   to its response, and `receive` from the response to the hop's end. The phases no backend reports alike
 *   (`blocked`, `dns`, `connect`, `ssl`) are -1.
 * - **Redaction.** Cookie values, a nameless cookie's whole pair among them, `Authorization` and
 *   `Proxy-Authorization`, and a URL's credentials (including a page's URL fallback title) are `REDACTED` unless the
 *   export includes their class; a request's body is left out unless it includes `requestBodies`.
 * - **Fields.** A `mimeType` is the `Content-Type` with its parameters; a body is text only where its type is
 *   textual and its bytes are valid UTF-8, and base64 otherwise. A request's `bodySize` is 0 where it sent no
 *   body and -1 where its body wasn't read. A `Set-Cookie`'s `Max-Age` gives its `expires`, ahead of `Expires`,
 *   and a cookie with no `=` has the name `""`. A response's `bodySize` is its body as sent, content-coded,
 *   without transfer framing, `_transferSize` the whole response as received, and each `headersSize` its
 *   header block as sent or received: the hop's end's counts, by
 *   `requestSizes.ts`'s rules, and -1 where the backend has none; `compression` follows from the body's. The creator's version is the package's, generated into `version.ts`.
 * - **Minimal detail** keeps what a timeline needs: it leaves out headers, cookies, `postData`, timings, `pages`
 *   (and `pageref` on entries, making no title reads), the server's address and TLS details, and sizes: both
 *   `bodySize`s are -1, and neither `_transferSize` nor `compression` is written. A body's `content.size` stays.
 * - **Files.** With `content: "attach"`, a body that isn't embedded, and a WebSocket's frames, one message a line
 *   of a `.jsonl` file, are files an entry names by `_file`: in the zip beside `har.har`, or in `resourcesDir`,
 *   named relative to the HAR's directory, `/`-separated.
 * - **The format** is `harLog.ts`'s schema, which replay reads with: HAR 1.2, Playwright's extensions, which its
 *   trace viewer reads, and ours.
 */
import * as ByteSize from "effect/ByteSize"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Encoding from "effect/encoding/Base64"
import * as Exit from "effect/Exit"
import * as FiberSet from "effect/FiberSet"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Scope from "effect/Scope"
import * as SubscriptionRef from "effect/SubscriptionRef"
import type * as Types from "effect/Types"
import type * as Deadline from "../Deadline.ts"
import type * as Diagnostics from "../Diagnostics.ts"
import type * as Har from "../Har.ts"
import type * as MonotonicInstant from "../MonotonicInstant.ts"
import type * as NetworkConnection from "../NetworkConnection.ts"
import * as NetworkRequest from "../NetworkRequest.ts"
import * as NetworkResponse from "../NetworkResponse.ts"
import type * as PageNavigation from "../PageNavigation.ts"
import type * as Reason from "../Reason.ts"
import type * as Target from "../Target.ts"
import type * as Adapter from "./adapter.ts"
import * as BrowserClock from "./browserClock.ts"
import * as Events from "./events.ts"
import type * as Handles from "./handles.ts"
import type * as HarLog from "./harLog.ts"
import * as HeaderFields from "./headerFields.ts"
import type * as Model from "./model.ts"
import { sizeBeforeRead } from "./networkResponse.ts"
import * as Operation from "./operation.ts"
import * as Recordings from "./recordings.ts"
import * as Runtime from "./runtime.ts"
import * as SentHeaders from "./sentHeaders.ts"
import * as Version from "./version.ts"
import * as WebSocketObservations from "./webSocketObservations.ts"

/** The page's active top-level document at the time a request was published. */
export interface RecordedDocument {
  readonly id: Target.DocumentId
  readonly url: string
}

/** One hop, as recorded: its request, the model's hop, and what the recording read as it ended. */
export interface Recorded {
  readonly request: NetworkRequest.NetworkRequest
  readonly hop: Option.Option<Model.HopEntry>
  /** Snapshot of `hop.state` captured for an export; absent on live entries and direct `entryOf` callers. */
  readonly hopState?: Option.Option<Model.HopState> | undefined
  /** The page's active top-level document when the request was published, when known. */
  readonly document?: Option.Option<RecordedDocument> | undefined
  end: Option.Option<Model.HopEnd>
  body: Option.Option<Uint8Array>
  /** The body the hop's request sent (Q164): `None` until it is read, and `Some(None)` where it sent none. */
  requestBody: Option.Option<Option.Option<Uint8Array>>
  /** A WebSocket's frames, on its handshake's entry. */
  readonly frames: Array<NetworkConnection.Frame>
  /** Which source reported the frames: none until a connection is matched to the handshake. */
  observedBy: Option.Option<NetworkConnection.ObservedBy>
  /** Done once the hop has ended and its bodies, if any, were read. */
  readonly done: Deferred.Deferred<void>
}

/** A document a page's top-level navigable committed while the recording lived, which its HAR writes a page for. */
export interface Load {
  readonly navigable: Target.NavigableId
  readonly document: Target.DocumentId
  /** The document's URL as committed, updated when it first reaches `Loaded`. */
  url: string
  /** The navigation that committed this document, when recorded live. */
  readonly navigation?: PageNavigation.Id | undefined
  /** The response hop that committed this document, where the browser reported one. */
  readonly response?: Option.Option<NetworkRequest.HopId> | undefined
  /** When the recording saw it commit. */
  readonly at: MonotonicInstant.MonotonicInstant
  /** When the document first reached `DomContentLoaded`. */
  domContentLoadedAt?: MonotonicInstant.MonotonicInstant | undefined
  /** When the document first reached `Loaded`. */
  loadedAt?: MonotonicInstant.MonotonicInstant | undefined
  /** The document's `<title>` as read on load, or `None` when not read or unavailable. */
  title?: Option.Option<string> | undefined
}

/** What a recording asks for. */
export interface Settings {
  readonly content: "embed" | "attach" | "omit"
  readonly responseBodyLimit: ByteSize.ByteSize
  /** Whether requests' bodies are read, which only an export that can include them needs. */
  readonly requestBodies: boolean
  /** Whether each top-level document's title is read once it finishes loading. */
  readonly readTitles: boolean
  /** Requests whose response bodies aren't read, by resource type, such as a trace's scripts. */
  readonly skipResponses?: ReadonlyArray<NetworkRequest.ResourceType> | undefined
  readonly matches: (url: string) => boolean
  /** Whose WebSocket frames are recorded, the browser's or the page script's, or none. */
  readonly webSocketFrames: NetworkConnection.ObservedBy | undefined
  readonly inFlightAtStop: "wait" | "markIncomplete"
}

/** A frozen snapshot of the entries and loads present at a flush or settle cutoff. */
export interface Snapshot {
  readonly entries: ReadonlyArray<Recorded>
  readonly loads: ReadonlyArray<Load>
}

/** A recording's entries, as they are while it lives and as it left them when it stopped. */
export interface Recorder {
  readonly clock: Recordings.Clock
  readonly entries: ReadonlyArray<Recorded>
  /** The top-level document loads it saw, whether or not the browser reported a request for them. */
  readonly loads: ReadonlyArray<Load>
  readonly count: SubscriptionRef.SubscriptionRef<number>
  /**
   * Drains queued hops and title reads, waits within the deadline in force for in-flight hops, their bodies, and
   * pending title reads present at the cutoff, and returns a frozen snapshot of those entries and loads.
   */
  readonly settle: Effect.Effect<Snapshot>
  /**
   * Drains queued hops and title reads, waits within the deadline in force for the bodies of hops already ended and
   * pending title reads present at the cutoff, and returns a frozen snapshot of those entries and loads.
   */
  readonly flush: Effect.Effect<Snapshot>
}

/** Declares body collection for a page or context in the caller's scope, as a recording needs before requests. */
export const collect = (
  runtime: Runtime.Runtime,
  found: ReturnType<typeof Handles.target>,
  bodies: ReadonlyArray<"request" | "response">,
  limit: ByteSize.ByteSize,
  id: Diagnostics.OperationId,
  skipResponses?: ReadonlyArray<NetworkRequest.ResourceType> | undefined
): Effect.Effect<
  void,
  Reason.BackendFailure | Reason.Unsupported | Target.TargetGone | Deadline.Timeout,
  Scope.Scope
> => {
  const scope: Adapter.DeclarationScope = found._tag === "Page"
    ? { _tag: "Page", page: (found.behind.entry as Model.PageEntry).id }
    : { _tag: "UserContext", context: (found.behind.entry as Model.ContextEntry).id }
  return runtime.model.adapter.declare(scope, {
    _tag: "BodyCollection",
    bodies,
    maxBytes: ByteSize.toNumberUnsafe(limit),
    ...(skipResponses === undefined || skipResponses.length === 0 ? {} : { skipResponses })
  })
    .pipe(
      Effect.asVoid,
      Effect.mapError((error) => {
        const mapped = Operation.fromAdapter(error, id, runtime.backend)
        return mapped._tag === "Timeout" || mapped._tag === "Gone" ? mapped.error : mapped.reason
      })
    )
}

/** Whether a response has a body to read: not a redirect, and not one of the statuses that have none. */
const hasBody = (status: number) =>
  !(status >= 300 && status < 400) && status !== 204 && status !== 205 && status !== 101

/**
 * The top-level page a recorded hop belongs to: the page the model folded the hop under (always the top-level page,
 * even for iframe, dedicated-worker, and page-bound WebSocket requests), falling back to the request's frame when
 * the hop is absent (as in unit tests without a model).
 */
const navigableOf = (recorded: Recorded): Option.Option<Target.NavigableId> =>
  Option.orElse(
    Option.map(Option.flatMap(recorded.hop, (hop) => hop.page), (page) => page.id),
    () => NetworkRequest.frame(recorded.request)
  )

/** The request id prefix of a hop id (`Q12.1` -> `Q12`), shared by every hop in a redirect chain. */
const requestPrefix = (hop: NetworkRequest.HopId): string => {
  const dot = hop.lastIndexOf(".")
  return dot < 0 ? hop : hop.slice(0, dot)
}

/** A hop's current state, or `None` when absent (including stubbed hops in unit tests without a `state` ref). */
const hopStateOf = (hop: Option.Option<Model.HopEntry>): Option.Option<Model.HopState> =>
  Option.flatMap(hop, (entry) => entry.state === undefined ? Option.none() : Option.some(entry.state.getUnsafe()))

/** A WebSocket's URL with the scheme its handshake request would have, so either form compares equal. */
const socketUrl = (url: string): string => url.replace(/^ws(s?):/, "http$1:")

/** Starts recording a page's or context's requests for the scope: a child scope of it, which `stop` closes. */
export const start = (
  runtime: Runtime.Runtime,
  target: Model.PageEntry | Model.ContextEntry,
  settings: Settings,
  scope: Scope.Scope
): Effect.Effect<{ readonly recorder: Recorder; readonly stop: Effect.Effect<void> }> =>
  Effect.gen(function*() {
    const own = yield* Scope.fork(scope)
    const entries: Array<Recorded> = []
    const loads: Array<Load> = []
    const loadsByDocument = new Map<Target.DocumentId, Load>()
    const count = yield* SubscriptionRef.make(0)
    const titleReads = new Set<Deferred.Deferred<void>>()
    const titleDone = new WeakMap<Load, Deferred.Deferred<void>>()
    let closed = false
    // Runs after `hops` shuts down so `exportHar` after `remove` never hangs waiting on interrupted fibers.
    yield* Scope.addFinalizer(
      own,
      Effect.sync(() => {
        closed = true
        for (const done of titleReads) Deferred.doneUnsafe(done, Exit.void)
        titleReads.clear()
        for (const recorded of entries) Deferred.doneUnsafe(recorded.done, Exit.void)
      })
    )
    const hops = yield* FiberSet.make<void>().pipe(Scope.provide(own))
    let stopped = false
    const responseBodyLimit = ByteSize.toNumberUnsafe(settings.responseBodyLimit)
    // Bodies are read as each hop ends, while the browser still has them
    const follow = (recorded: Recorded) => Effect.ensuring(read(recorded), Deferred.done(recorded.done, Exit.void))
    const read = Effect.fnUntraced(function*(recorded: Recorded) {
      if (Option.isNone(recorded.hop)) return
      const hop = recorded.hop.value
      const end = yield* Deferred.await(hop.end)
      recorded.end = Option.some(end)
      // A body the browser didn't keep is left out, as a response's is
      if (settings.requestBodies) {
        // A body a route sent is its own: the browser gives back the one the page made
        const given = Option.flatMap((yield* hop.state.get).continued, (continued) => continued.body)
        recorded.requestBody = Option.isSome(given)
          ? Option.some(Option.filter(given, (body) => body.length > 0))
          : yield* runtime.model.adapter.requestBody(recorded.request.hop).pipe(Effect.option)
      }
      const response = (yield* hop.state.get).response
      if (
        settings.content !== "omit" && Option.isSome(response) && hasBody(response.value.status) &&
        settings.skipResponses?.includes(recorded.request.resourceType) !== true
      ) {
        // A route's content, however the hop ended: the browser doesn't always keep it, and the page cancels some loads
        const given = Option.flatMap(hop.fulfilled, runtime.model.adapter.fulfilledContent)
        if (Option.isSome(given)) {
          if (given.value.length <= responseBodyLimit) recorded.body = given
          return
        }
        if (end._tag !== "Finished") return
        const size = sizeBeforeRead(hop, end)
        if (Option.isSome(size) && size.value > responseBodyLimit) return
        recorded.body = yield* runtime.model.adapter.responseBody(recorded.request.hop).pipe(
          Effect.option,
          Effect.map(Option.filter((bytes) => Option.isSome(size) || bytes.length <= responseBodyLimit))
        )
      }
    })
    interface QueuedTitle {
      readonly load: Load
      readonly done: Deferred.Deferred<void>
    }
    const pendingTitles = yield* Queue.unbounded<QueuedTitle>()
    const readTitle = ({ done, load }: QueuedTitle) =>
      Effect.gen(function*() {
        const page = runtime.model.page(load.navigable)
        if (Option.isNone(page)) return
        const title = yield* Runtime.readTitle(runtime, page.value, load.document, Operation.idNow()).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.succeed(Option.none<string>())
          )
        )
        if (Option.isSome(title)) load.title = title
      }).pipe(
        Operation.detached,
        Effect.ensuring(
          Effect.sync(() => {
            Deferred.doneUnsafe(done, Exit.void)
            titleReads.delete(done)
          })
        )
      )
    const beginTitle = Effect.fnUntraced(function*(queued: QueuedTitle) {
      if (closed) {
        Deferred.doneUnsafe(queued.done, Exit.void)
        titleReads.delete(queued.done)
        return
      }
      const fiber = yield* FiberSet.run(hops, readTitle(queued))
      if (closed || fiber.pollUnsafe() !== undefined) {
        Deferred.doneUnsafe(queued.done, Exit.void)
        titleReads.delete(queued.done)
      }
    })
    // The entries recorded but not yet followed, and how many have been
    const unfollowed = yield* Queue.unbounded<Recorded>()
    let followed = 0
    // Followed before it is counted, so a wait woken by the count finds it in flight
    const begin = Effect.fnUntraced(function*(recorded: Recorded) {
      yield* FiberSet.run(hops, follow(recorded))
      followed++
      yield* SubscriptionRef.set(count, followed)
    })
    interface Observed {
      readonly connection: Model.ConnectionEntry
      readonly url: string
      readonly frames: Array<NetworkConnection.Frame>
      readonly release: () => void
      handshake: Recorded | undefined
      ambiguous: boolean
    }
    const handshakes: Array<Recorded> = []
    const observed: Array<Observed> = []
    // A handshake is the connection's when the browser named its hop directly, or when it has its URL and came from
    // its page, and its frame where both know it: Chromium's and WebKit's handshakes in a page's own process name no
    // frame
    const matches = (item: Observed, each: Recorded): boolean => {
      // The browser's own connection names its handshake
      if (item.connection.handshake !== undefined) return each.request.hop === item.connection.handshake
      if (socketUrl(each.request.url) !== item.url) return false
      const frame = NetworkRequest.frame(each.request)
      const sameFrame = item.connection.frame !== undefined && Option.contains(frame, item.connection.frame)
      if (item.connection.frame !== undefined && Option.isSome(frame) && !sameFrame) return false
      // A handshake whose hop names no page belongs to the page of its frame, the page's own for a main frame
      const page = Option.flatMap(each.hop, (hop) => hop.page).pipe(
        Option.map((page) => page.id),
        Option.orElse(() => sameFrame ? Option.some(item.connection.page.id) : frame)
      )
      return Option.contains(page, item.connection.page.id)
    }
    const detach = (item: Observed) => {
      if (item.handshake !== undefined) {
        item.handshake.frames.length = 0
        item.handshake.observedBy = Option.none()
        item.handshake = undefined
      }
      item.frames.length = 0
      item.ambiguous = true
      item.release()
    }
    // Attach frames only when one connection and one handshake match each other uniquely; a second matching
    // connection or handshake detaches any earlier frames so a HAR never attributes one socket's messages to another
    const reconcile = () => {
      for (const item of observed) {
        if (item.ambiguous) continue
        const candidates = handshakes.filter((each) => matches(item, each))
        if (candidates.length === 0) continue
        if (candidates.length > 1) {
          detach(item)
          continue
        }
        const handshake = candidates[0]!
        const claimants = observed.filter((other) => matches(other, handshake))
        if (claimants.length > 1) {
          for (const other of claimants) detach(other)
          continue
        }
        if (item.handshake !== handshake) {
          item.handshake = handshake
          handshake.observedBy = Option.some(item.connection.observedBy)
          if (item.frames.length > 0) {
            for (const frame of item.frames) handshake.frames.push(frame)
            item.frames.length = 0
          }
        }
      }
    }
    // Each subscription below records an event as the fold publishes it, so the entries, the loads and a
    // handshake's frames are in the order the events were published, and nothing published before stopping or an
    // export is still on its way to them. Only following a hop takes an effect, which a fiber starts after.
    yield* Events.observe(target.events.request, (entry) => settings.matches(entry.value.url), (entry) => {
      if (stopped) return
      const hop = runtime.model.hop(entry.value.hop)
      const page = Option.flatMap(hop, (each) => each.page)
      const status = Option.isSome(page) ? page.value.state?.getUnsafe().status : undefined
      const document = status !== undefined && status._tag === "Open"
        ? Option.some<RecordedDocument>({ id: status.document.id, url: status.url })
        : Option.none<RecordedDocument>()
      const recorded: Recorded = {
        request: entry.value,
        hop,
        document,
        end: Option.none(),
        body: Option.none(),
        requestBody: Option.none(),
        frames: [],
        observedBy: Option.none(),
        done: Deferred.makeUnsafe<void>()
      }
      entries.push(recorded)
      if (settings.webSocketFrames !== undefined && recorded.request.resourceType === "webSocket") {
        handshakes.push(recorded)
        reconcile()
      }
      Queue.offerUnsafe(unfollowed, recorded)
    }).pipe(Scope.provide(own))
    // A load has a page whatever its URL, as the filter chooses entries, not pages; a frame's load has none
    yield* Events.observe(
      target.events.navigation,
      (entry) => entry.value.frame === entry.value.page && entry.value.outcome._tag === "Committed",
      (entry) => {
        if (stopped || entry.value.outcome._tag !== "Committed") return
        const load: Load = {
          navigable: entry.value.page,
          document: entry.value.outcome.document,
          url: entry.value.url,
          navigation: entry.value.navigation,
          response: entry.value.outcome.response,
          at: entry.at,
          title: Option.none()
        }
        loads.push(load)
        loadsByDocument.set(load.document, load)
      }
    ).pipe(Scope.provide(own))
    yield* Events.observe(
      target.events.lifecycle,
      (entry) =>
        entry.value.frame === entry.value.page &&
        (entry.value._tag === "DomContentLoaded" || entry.value._tag === "Loaded"),
      (entry) => {
        if (stopped) return
        const event = entry.value
        if (event._tag !== "DomContentLoaded" && event._tag !== "Loaded") return
        const load = loadsByDocument.get(event.document)
        if (load === undefined) return
        if (event._tag === "DomContentLoaded") {
          if (load.domContentLoadedAt === undefined) load.domContentLoadedAt = entry.at
          return
        }
        if (load.loadedAt !== undefined) return
        load.loadedAt = entry.at
        load.url = event.url
        if (settings.readTitles) {
          const done = Deferred.makeUnsafe<void>()
          titleReads.add(done)
          titleDone.set(load, done)
          Queue.offerUnsafe(pendingTitles, { load, done })
        }
      }
    ).pipe(Scope.provide(own))
    // A hop taken off the queue is followed and counted whole, so stopping finds it either queued or followed
    yield* Effect.forever(
      Effect.uninterruptibleMask((restore) => Effect.flatMap(restore(Queue.take(unfollowed)), begin))
    ).pipe(Operation.detached, Effect.forkIn(own))
    yield* Effect.forever(
      Effect.uninterruptibleMask((restore) => Effect.flatMap(restore(Queue.take(pendingTitles)), beginTitle))
    ).pipe(Operation.detached, Effect.forkIn(own))
    if (settings.webSocketFrames !== undefined) {
      // The frames subscriptions are made as connections are published, so they end with the recording
      const removals = new Set<() => void>()
      yield* Scope.addFinalizer(own, Effect.sync(() => removals.forEach((remove) => remove())))
      // One source only, so where both report a socket its frames are recorded once
      yield* Events.observe(
        target.events.connection,
        (entry) =>
          entry.value.kind === "webSocket" && entry.value.observedBy === settings.webSocketFrames &&
          (WebSocketObservations.isLost(entry.value) || settings.matches(entry.value.url) ||
            settings.matches(socketUrl(entry.value.url))),
        (entry) => {
          const connection = entry.value
          if (stopped || WebSocketObservations.isLost(connection)) return
          // A page script reports its socket as it is created, before the browser reports the handshake's request
          let remove: (() => void) | undefined
          let released = false
          const release = () => {
            if (released) return
            released = true
            const stop = remove
            remove = undefined
            removals.delete(release)
            stop?.()
          }
          const item: Observed = {
            connection,
            url: socketUrl(connection.url),
            frames: [],
            release,
            handshake: undefined,
            ambiguous: false
          }
          observed.push(item)
          reconcile()
          if (!item.ambiguous) {
            remove = Events.observeUnsafe(connection.frames, () => true, (frame) => {
              if (stopped || item.ambiguous) return
              if (item.handshake !== undefined) item.handshake.frames.push(frame.value)
              else item.frames.push(frame.value)
            })
            removals.add(release)
          }
        }
      ).pipe(Scope.provide(own))
    }
    // Every hop recorded has been taken off the queue to be followed, or is taken here
    const followAll = Effect.flatMap(Queue.clear(unfollowed), (rest) => Effect.forEach(rest, begin, { discard: true }))
      .pipe(Effect.uninterruptible)
    const readAllTitles = Effect.flatMap(
      Queue.clear(pendingTitles),
      (rest) => Effect.forEach(rest, beginTitle, { discard: true })
    ).pipe(Effect.uninterruptible)
    const drainPending = Effect.suspend(() => (stopped ? Effect.void : Effect.andThen(followAll, readAllTitles)))
    // Snapshot the entries and loads present at the cutoff, await only their pending body/title reads (plus in-flight
    // hops for `settle`) under the operation budget, and return frozen copies so later responses, loads, lifecycle
    // updates, or frames don't leak into the written HAR.
    const snapshot = (mode: "flush" | "settle"): Effect.Effect<Snapshot> =>
      Effect.gen(function*() {
        const { at } = yield* Operation.budget
        yield* drainPending
        const cutoffEntries = entries.slice()
        const cutoffLoads = loads.slice()
        const waiting: Array<Deferred.Deferred<void>> = []
        const entryStates = cutoffEntries.map((recorded) => {
          const frames = recorded.frames.slice()
          const observedBy = recorded.observedBy
          const awaited = mode === "settle" || Option.exists(recorded.hop, (hop) => Deferred.isDoneUnsafe(hop.end))
          if (awaited) {
            if (!Deferred.isDoneUnsafe(recorded.done)) waiting.push(recorded.done)
            return { recorded, frames, observedBy, cutoff: undefined }
          }
          return {
            recorded,
            frames,
            observedBy,
            cutoff: {
              hopState: hopStateOf(recorded.hop),
              end: recorded.end,
              body: recorded.body,
              requestBody: recorded.requestBody
            }
          }
        })
        const loadStates = cutoffLoads.map((load) => {
          const read = titleDone.get(load)
          if (read !== undefined && !Deferred.isDoneUnsafe(read)) waiting.push(read)
          return {
            load,
            url: load.url,
            domContentLoadedAt: load.domContentLoadedAt,
            loadedAt: load.loadedAt,
            hasTitleRead: read !== undefined
          }
        })
        if (waiting.length > 0) {
          yield* Effect.forEach(waiting, Deferred.await, { discard: true }).pipe(
            BrowserClock.until(at),
            Effect.asVoid
          )
        }
        return {
          entries: entryStates.map(({ cutoff, frames, observedBy, recorded }): Recorded =>
            cutoff === undefined
              ? {
                ...recorded,
                hopState: hopStateOf(recorded.hop),
                frames,
                observedBy
              }
              : { ...recorded, ...cutoff, frames, observedBy }
          ),
          loads: loadStates.map(({ domContentLoadedAt, hasTitleRead, load, loadedAt, url }): Load => ({
            ...load,
            url,
            domContentLoadedAt,
            loadedAt,
            title: hasTitleRead ? load.title : Option.none()
          }))
        }
      })
    const settle = snapshot("settle")
    const flush = snapshot("flush")
    // Stopping records nothing published after it, follows every hop recorded before it, and waits for those in
    // flight and pending title reads only when asked
    yield* Scope.addFinalizer(
      own,
      Effect.suspend(() => {
        stopped = true
        return Effect.andThen(
          followAll,
          settings.inFlightAtStop === "wait" ? Effect.andThen(readAllTitles, Effect.asVoid(settle)) : Effect.void
        )
      })
    )
    return {
      recorder: { clock: Recordings.anchor(), entries, loads, count, settle, flush },
      stop: Scope.close(own, Exit.void)
    }
  })

// ── HAR 1.2 ──

/** How an export writes entries. */
export interface Writing {
  readonly detail: "full" | "minimal"
  readonly include: ReadonlySet<Har.SecretClass>
  /** Where a body goes: in the entry, in a file beside it at `prefix`, or nowhere. */
  readonly bodies: { readonly _tag: "Embed" } | { readonly _tag: "File"; readonly prefix: string } | {
    readonly _tag: "Omit"
  }
  /** What `pageref` names: the top-level document (default, for HARs), or the top-level page (for traces). */
  readonly pageRef?: "document" | "page" | undefined
}

const redacted = "REDACTED"

/** A URL with its credentials redacted, unless they are included. */
const urlOf = (url: string, writing: Writing): string => {
  if (writing.include.has("credentials")) return url
  const parsed = URL.parse(url)
  if (parsed === null || (parsed.username === "" && parsed.password === "")) return url
  parsed.username = redacted
  parsed.password = ""
  return parsed.href
}

const isAuthorization = (name: string) => name === "authorization" || name === "proxy-authorization"

/**
 * One `name=value` pair of a cookie header, its value redacted unless cookies are included. A pair with no `=`
 * is a cookie with no name, all value, so all of it is redacted.
 */
const cookiePair = (pair: string, writing: Writing): string => {
  if (writing.include.has("cookies")) return pair
  const at = pair.indexOf("=")
  return at < 0 ? redacted : `${pair.slice(0, at)}=${redacted}`
}

/** A cookie's name and value from its `name=value` pair; a pair with no `=` is a value with no name. */
const nameAndValue = (pair: string): { readonly name: string; readonly value: string } => {
  const at = pair.indexOf("=")
  return at < 0 ? { name: "", value: pair } : { name: pair.slice(0, at), value: pair.slice(at + 1) }
}

/** Header fields as HAR lists them, in order, names lower case, a repeated one once per value, secrets redacted. */
const headersOf = (
  fields: ReadonlyArray<HeaderFields.Field>,
  writing: Writing
): Array<typeof HarLog.NameValue.Type> =>
  fields.map(({ name, value }) => {
    const lower = name.toLowerCase()
    return {
      name: lower,
      value: isAuthorization(lower) && !writing.include.has("authorizationHeaders")
        ? redacted
        : lower === "cookie"
        ? value.split(/;\s*/).map((pair) => cookiePair(pair, writing)).join("; ")
        : lower === "set-cookie"
        ? [cookiePair(value.split(";")[0]!, writing), ...value.split(";").slice(1)].join(";")
        : value
    }
  })

/** The cookies a request sent, from its `Cookie` header. */
const requestCookies = (
  headers: Readonly<Record<string, string | undefined>>,
  writing: Writing
): Array<typeof HarLog.Cookie.Type> =>
  (headers.cookie ?? "").split(/;\s*/).filter((pair) => pair !== "").map((pair) => {
    const { name, value } = nameAndValue(pair)
    return { name, value: writing.include.has("cookies") ? value : redacted }
  })

/** The latest time a `Date` holds, in milliseconds since the epoch. */
const latestDate = 8.64e15

/**
 * The cookies a response set, from its `Set-Cookie` headers, as the response wrote them. Effect's
 * `Cookies.fromSetCookie` isn't used: it reads a cookie for a jar, so it drops a cookie whose name isn't a token
 * and a path that doesn't start with `/`, takes the leading `.` off a domain and lowercases `SameSite`, where a HAR
 * records what the server sent. A `Max-Age` is counted from `receivedAt`, the response's wall time in
 * milliseconds, and wins over an `Expires`, as RFC 6265 has it; one of 0 or less is the earliest time there is.
 */
const responseCookies = (
  fields: ReadonlyArray<HeaderFields.Field>,
  writing: Writing,
  receivedAt: number
): Array<typeof HarLog.Cookie.Type> =>
  fields.filter((field) => field.name.toLowerCase() === "set-cookie" && field.value.trim() !== "").map(({
    value: line
  }) => {
    const [pair, ...attributes] = line.split(";").map((part) => part.trim())
    const { name, value } = nameAndValue(pair!)
    const cookie: Types.Mutable<typeof HarLog.Cookie.Type> = {
      name,
      value: writing.include.has("cookies") ? value : redacted
    }
    let maxAge = false
    for (const attribute of attributes) {
      // An attribute's value runs to the end, `=` and all
      const equals = attribute.indexOf("=")
      const key = equals < 0 ? attribute : attribute.slice(0, equals).trim()
      const value = equals < 0 ? "" : attribute.slice(equals + 1).trim()
      switch (key.toLowerCase()) {
        case "path":
          cookie.path = value
          break
        case "domain":
          cookie.domain = value
          break
        case "expires": {
          // HAR writes a cookie's expiry in ISO 8601; a date that doesn't parse is left out
          const date = new Date(value)
          if (!maxAge && !Number.isNaN(date.getTime())) cookie.expires = date.toISOString()
          break
        }
        case "max-age": {
          // Only digits, with an optional leading `-`, are a Max-Age; anything else is ignored
          if (!/^-?\d+$/.test(value)) break
          const seconds = Number(value)
          maxAge = true
          // One past the latest date there is gives that date, as RFC 6265 has it
          cookie.expires = new Date(seconds <= 0 ? 0 : Math.min(receivedAt + seconds * 1000, latestDate))
            .toISOString()
          break
        }
        case "httponly":
          cookie.httpOnly = true
          break
        case "secure":
          cookie.secure = true
          break
        case "samesite":
          cookie.sameSite = value
          break
      }
    }
    return cookie
  })

const queryOf = (url: string) => {
  const query: Array<typeof HarLog.NameValue.Type> = []
  URL.parse(url)?.searchParams.forEach((value, name) => query.push({ name, value }))
  return query
}

const textual = (mimeType: string) =>
  /^text\/|[+/](json|xml|javascript|ecmascript)\b|^application\/(x-www-form-urlencoded|graphql)/i.test(mimeType)

/** A MIME type without its parameters, as `textual` and a file's extension read it. */
const essence = (mimeType: string) => mimeType.split(";")[0]!.trim().toLowerCase()

/** A body as text, where its MIME type is textual and its bytes are valid UTF-8, a leading BOM kept. */
const textOf = (mimeType: string, body: Uint8Array): Option.Option<string> => {
  if (!textual(essence(mimeType))) return Option.none()
  try {
    return Option.some(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body))
  } catch {
    return Option.none()
  }
}

/**
 * A request's body as HAR's `postData` (Q164), its MIME type with its parameters: text where its type is textual
 * and it is valid UTF-8, with a form's `params`; otherwise base64 with `_encoding` where bodies are embedded, or a file beside the HAR where they are attached.
 * HAR's `postData` has no `encoding`, as a response's `content` has, so the flag is an extension.
 */
const postDataOf = (
  request: NetworkRequest.NetworkRequest,
  body: Uint8Array,
  headers: Readonly<Record<string, string | undefined>>,
  writing: Writing
): {
  readonly postData: typeof HarLog.PostData.Type
  readonly file: Option.Option<{ path: string; content: Uint8Array }>
} => {
  const mimeType = (headers["content-type"] ?? "application/octet-stream").trim()
  const text = textOf(mimeType, body)
  if (Option.isSome(text)) {
    return {
      postData: {
        mimeType,
        text: text.value,
        ...(essence(mimeType) === "application/x-www-form-urlencoded"
          ? { params: [...new URLSearchParams(text.value)].map(([name, value]) => ({ name, value })) }
          : {})
      },
      file: Option.none()
    }
  }
  if (writing.bodies._tag === "File") {
    const path = `${writing.bodies.prefix}${request.hop}-request.${Recordings.extension(essence(mimeType))}`
    return { postData: { mimeType, text: "", _file: path }, file: Option.some({ path, content: body }) }
  }
  return { postData: { mimeType, text: Encoding.encode(body), _encoding: "base64" }, file: Option.none() }
}

/** HAR's `_securityDetails`, leaving out what the browser didn't report. */
const securityDetailsOf = (details: NetworkResponse.SecurityDetails): typeof HarLog.SecurityDetails.Type => {
  const known: Types.Mutable<typeof HarLog.SecurityDetails.Type> = {}
  if (Option.isSome(details.protocol)) known.protocol = details.protocol.value
  if (Option.isSome(details.subjectName)) known.subjectName = details.subjectName.value
  if (Option.isSome(details.issuer)) known.issuer = details.issuer.value
  if (Option.isSome(details.validFrom)) known.validFrom = details.validFrom.value
  if (Option.isSome(details.validTo)) known.validTo = details.validTo.value
  return known
}

/** A HAR entry for one recorded hop, and the body files it names. */
export const entryOf = (
  recorded: Recorded,
  clock: Recordings.Clock,
  writing: Writing,
  pageRef?: Option.Option<string>
): {
  readonly entry: HarLog.Entry
  readonly files: ReadonlyArray<{ path: string; content: Uint8Array }>
} => {
  const { request } = recorded
  // A worker's request belongs to the frame that started it, where the browser says
  const frame = NetworkRequest.frame(request)
  // What the hop received, frozen at the export snapshot when present or read live otherwise
  const received_ = recorded.hopState ?? hopStateOf(recorded.hop)
  const response = Option.flatMap(received_, (state) => state.response)
  const end = recorded.end
  const minimal = writing.detail === "minimal"
  // The headers as the network sent and received them, where the backend reports them apart (CDP's ExtraInfo)
  const sent = Option.flatMap(received_, (state) => state.sent)
  const received = Option.flatMap(received_, (state) => state.received)
  const requestFields = Option.isSome(recorded.hop) && Option.isSome(received_)
    ? SentHeaders.of(recorded.hop.value, received_.value)
    : Option.getOrElse(sent, () => request.headerFields)
  // The URL and method as sent, which a route's changes can make other than the page's
  const continued = Option.flatMap(received_, (state) => state.continued)
  const url = Option.match(continued, { onNone: () => request.url, onSome: (continued) => continued.url })
  const method = Option.match(continued, { onNone: () => request.method, onSome: (continued) => continued.method })
  const responseFields = Option.match(response, {
    onNone: () => [],
    onSome: (response) => Option.getOrElse(received, () => response.headerFields)
  })
  const requestHeaders = HeaderFields.headersOf(requestFields) as Readonly<Record<string, string>>
  const responseHeaders: Readonly<Record<string, string | undefined>> = HeaderFields.headersOf(responseFields)
  const finished = Option.flatMap(end, (end) => end._tag === "Finished" ? Option.some(end) : Option.none())
  // A failed hop keeps the header blocks counted before it failed, but no body or transfer total
  const headerBytes = Option.flatMap(
    end,
    (end) => end._tag === "Finished" || end._tag === "Failed" ? Option.some(end) : Option.none()
  )
  const bodyBytes = Option.flatMap(finished, (end) => end.bodyBytes)
  const endedAt = Option.flatMap(end, (end) => end._tag === "Forgotten" ? Option.none() : Option.some(end.at))
  const wait = Option.match(response, {
    onNone: () => -1,
    onSome: (response) => Recordings.between(request.at, response.at)
  })
  const receive = Option.isSome(response) && Option.isSome(endedAt)
    ? Recordings.between(response.value.at, endedAt.value)
    : -1
  const timings = minimal
    ? { send: -1, wait: -1, receive: -1 }
    : { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait, receive }
  const time = minimal ? -1 : [0, wait, receive].filter((each) => each >= 0).reduce((sum, each) => sum + each, 0)
  // HAR's `mimeType` is the Content-Type, its parameters and all
  const mimeType = (responseHeaders["content-type"] ?? "x-unknown").trim()
  const httpVersion = Option.getOrElse(
    Option.orElse(
      Option.flatMap(response, (response) => response.httpVersion),
      () => Option.flatMap(end, (end) => end._tag === "Finished" ? end.httpVersion : Option.none())
    ),
    () => ""
  )
  const serverAddress = Option.orElse(
    Option.flatMap(response, (response) => response.serverAddress),
    () => Option.flatMap(finished, (end) => end.serverAddress)
  )
  // WebKit says the TLS version only as the response ends
  const securityDetails = Option.map(
    Option.flatMap(response, (response) => response.securityDetails),
    (details) =>
      Option.isSome(details.protocol) ? details : new NetworkResponse.SecurityDetails({
        ...details,
        protocol: Option.flatMap(finished, (end) => end.securityProtocol)
      })
  )
  const content: Types.Mutable<typeof HarLog.Content.Type> = {
    size: Option.match(recorded.body, { onNone: () => -1, onSome: (body) => body.length }),
    mimeType
  }
  // HAR's `compression` is the bytes decoding saved, known where the body and its transferred size both are
  if (
    !minimal && Option.isSome(recorded.body) && Option.isSome(bodyBytes) &&
    recorded.body.value.length >= bodyBytes.value
  ) {
    content.compression = recorded.body.value.length - bodyBytes.value
  }
  let file = Option.none<{ path: string; content: Uint8Array }>()
  if (Option.isSome(recorded.body)) {
    const body = recorded.body.value
    switch (writing.bodies._tag) {
      case "Embed": {
        const text = textOf(mimeType, body)
        if (Option.isSome(text)) content.text = text.value
        else {
          content.text = Encoding.encode(body)
          content.encoding = "base64"
        }
        break
      }
      case "File": {
        const name = `${request.hop}.${Recordings.extension(essence(mimeType))}`
        content._file = `${writing.bodies.prefix}${name}`
        file = Option.some({ path: `${writing.bodies.prefix}${name}`, content: body })
        break
      }
    }
  }
  const requestBody = Option.flatten(recorded.requestBody)
  const sentBody = !minimal && writing.include.has("requestBodies") && Option.isSome(requestBody)
    ? Option.some(postDataOf(request, requestBody.value, requestHeaders, writing))
    : Option.none()
  const status = Option.match(response, { onNone: () => -1, onSome: (response) => response.status })
  // A message reported by its size alone has no data to write
  const messages = recorded.frames.flatMap((frame) =>
    frame.payload._tag === "Omitted" ? [] : [{
      type: frame.direction === "sent" ? "send" as const : "receive" as const,
      time: (clock.wall + (frame.at - clock.monotonic) / 1e6) / 1e3,
      opcode: frame.payload._tag === "Text" ? 1 : 2,
      data: frame.payload._tag === "Text" ? frame.payload.text : Encoding.encode(frame.payload.bytes)
    }]
  )
  // Where bodies are files, a WebSocket's frames are too: one message a line, named by its handshake's `_file`
  if (messages.length > 0 && writing.bodies._tag === "File") {
    content._file = `${writing.bodies.prefix}${request.hop}.jsonl`
    file = Option.some({
      path: content._file,
      content: new TextEncoder().encode(messages.map((message) => `${JSON.stringify(message)}\n`).join(""))
    })
  }
  const resolvedPageRef = pageRef !== undefined
    ? pageRef
    : (writing.pageRef ?? "document") === "page"
    ? navigableOf(recorded)
    : minimal
    ? Option.none<string>()
    : Option.orElse(
      Option.map(recorded.document ?? Option.none(), (doc) => doc.id),
      () => navigableOf(recorded)
    )
  const entry: HarLog.Entry = {
    ...Option.match(resolvedPageRef, { onNone: () => ({}), onSome: (page) => ({ pageref: page }) }),
    startedDateTime: new Date(request.wallTime).toISOString(),
    time,
    request: {
      method,
      url: urlOf(url, writing),
      httpVersion,
      cookies: minimal ? [] : requestCookies(requestHeaders, writing),
      headers: minimal ? [] : headersOf(requestFields, writing),
      queryString: queryOf(url),
      ...(Option.isSome(sentBody) ? { postData: sentBody.value.postData } : {}),
      headersSize: minimal
        ? -1
        : Option.getOrElse(Option.flatMap(headerBytes, (end) => end.requestHeadersBytes), () => -1),
      // 0 for a request that sent no body, and -1 where its body wasn't read or the HAR is minimal
      bodySize: minimal ? -1 : Option.match(recorded.requestBody, {
        onNone: () => -1,
        onSome: (body) => Option.match(body, { onNone: () => 0, onSome: (body) => body.length })
      })
    },
    response: {
      status,
      statusText: Option.match(response, { onNone: () => "", onSome: (response) => response.statusText }),
      httpVersion,
      cookies: minimal ? [] : responseCookies(
        responseFields,
        writing,
        clock.wall + ((Option.isSome(response) ? response.value.at : request.at) - clock.monotonic) / 1e6
      ),
      headers: minimal ? [] : headersOf(responseFields, writing),
      content,
      redirectURL: status >= 300 && status < 400 ? (responseHeaders.location ?? "") : "",
      headersSize: minimal
        ? -1
        : Option.getOrElse(Option.flatMap(headerBytes, (end) => end.responseHeadersBytes), () => -1),
      bodySize: minimal ? -1 : Option.getOrElse(bodyBytes, () => -1),
      ...(minimal ? {} : {
        _transferSize: Option.getOrElse(
          Option.flatMap(finished, (end) => end.transferBytes),
          () => -1
        )
      }),
      ...(Option.isSome(end) && end.value._tag === "Failed" ? { _failureText: end.value.error } : {})
    },
    cache: {},
    timings,
    ...(!minimal && Option.isSome(serverAddress)
      ? { serverIPAddress: serverAddress.value.ip, _serverPort: serverAddress.value.port }
      : {}),
    ...(!minimal && Option.isSome(securityDetails)
      ? { _securityDetails: securityDetailsOf(securityDetails.value) }
      : {}),
    _monotonicTime: Recordings.millis(request.at),
    _resourceType: request.resourceType,
    ...Option.match(frame, { onNone: () => ({}), onSome: (frame) => ({ _frameref: frame }) }),
    ...(Option.isSome(response) ? { _servedBy: response.value.servedBy } : {}),
    ...(Option.isNone(end) ? { _incomplete: true } : {}),
    ...(messages.length === 0 || writing.bodies._tag === "File" ? {} : { _webSocketMessages: messages }),
    // Only the page script's reports are marked, so a browser's recording reads as it always has
    ...(Option.contains(recorded.observedBy, "script") ? { _observedBy: "script" as const } : {})
  }
  return {
    entry,
    files: [
      ...Option.toArray(file),
      ...Option.toArray(Option.flatMap(sentBody, (sent) => sent.file))
    ]
  }
}

/**
 * A HAR 1.2 log of entries, and the body files they name, its creator Strider at the package's version. With
 * `pageRef: "document"` (the default) and `detail: "full"`, it writes one page per recorded top-level document load
 * (and fallback pages for entries belonging to a pre-existing document or top-level navigable), titled with the
 * document's `<title>` or redacted URL and timed from its earliest event. With `detail: "minimal"`, `pages` is empty
 * and entries omit `pageref`. With `pageRef: "page"` (traces), `pageref` names the top-level navigable.
 */
export const logOf = (
  entries: ReadonlyArray<Recorded>,
  loads: ReadonlyArray<Load>,
  clock: Recordings.Clock,
  writing: Writing,
  browser: { readonly name: string; readonly version: string }
): { readonly log: HarLog.Log; readonly files: ReadonlyArray<{ path: string; content: Uint8Array }> } => {
  const mode = writing.pageRef ?? "document"
  const minimal = writing.detail === "minimal"
  const files: Array<{ path: string; content: Uint8Array }> = []

  if (mode === "document" && minimal) {
    const written = entries.map((recorded) => {
      const { entry, files: named } = entryOf(recorded, clock, writing, Option.none())
      files.push(...named)
      return entry
    })
    return {
      log: {
        log: {
          version: "1.2",
          creator: { name: "Strider", version: Version.version },
          browser,
          pages: [],
          entries: written
        }
      },
      files
    }
  }

  if (mode === "page") {
    const started = new Map<
      Target.NavigableId,
      { readonly at: MonotonicInstant.MonotonicInstant; readonly wallTime: number | undefined }
    >()
    const see = (id: Target.NavigableId, at: MonotonicInstant.MonotonicInstant, wallTime?: number) => {
      const first = started.get(id)
      if (
        first === undefined || at < first.at ||
        (at === first.at && first.wallTime === undefined && wallTime !== undefined)
      ) started.set(id, { at, wallTime })
    }
    for (const load of loads) see(load.navigable, load.at)
    const written = entries.map((recorded) => {
      const page = navigableOf(recorded)
      if (Option.isSome(page)) see(page.value, recorded.request.at, recorded.request.wallTime)
      const { entry, files: named } = entryOf(recorded, clock, writing, minimal ? Option.none() : page)
      files.push(...named)
      return entry
    })
    const pages = [...started].sort(([, a], [, b]) => a.at - b.at)
    return {
      log: {
        log: {
          version: "1.2",
          creator: { name: "Strider", version: Version.version },
          browser,
          pages: minimal ? [] : pages.map(([id, { at, wallTime }]) => ({
            startedDateTime: wallTime !== undefined ? new Date(wallTime).toISOString() : Recordings.wallTime(clock, at),
            id,
            title: id,
            pageTimings: {}
          })),
          entries: written
        }
      },
      files
    }
  }

  interface PageRecord {
    readonly id: string
    readonly title: string
    at: MonotonicInstant.MonotonicInstant
    wallTime: number | undefined
    readonly domContentLoadedAt?: MonotonicInstant.MonotonicInstant | undefined
    readonly loadedAt?: MonotonicInstant.MonotonicInstant | undefined
  }
  const titleOfLoad = (load: Load): string =>
    Option.getOrElse(load.title ?? Option.none(), () => urlOf(load.url, writing))
  const loadsByDocument = new Map<Target.DocumentId, Load>()
  const loadByNavigation = new Map<string, Load>()
  const loadByResponse = new Map<string, Load>()
  const loadsByNavigable = new Map<Target.NavigableId, Array<Load>>()
  const pageEntries = new Map<string, PageRecord>()

  for (const load of loads) {
    loadsByDocument.set(load.document, load)
    if (load.navigation !== undefined) {
      loadByNavigation.set(`${load.navigable}\0${load.navigation}`, load)
    }
    if (load.response !== undefined && Option.isSome(load.response)) {
      loadByResponse.set(`${load.navigable}\0${requestPrefix(load.response.value)}`, load)
    }
    const list = loadsByNavigable.get(load.navigable) ?? []
    list.push(load)
    loadsByNavigable.set(load.navigable, list)
    const existing = pageEntries.get(load.document)
    if (existing === undefined) {
      pageEntries.set(load.document, {
        id: load.document,
        title: titleOfLoad(load),
        at: load.at,
        wallTime: undefined,
        domContentLoadedAt: load.domContentLoadedAt,
        loadedAt: load.loadedAt
      })
    } else if (load.at < existing.at) {
      existing.at = load.at
      existing.wallTime = undefined
    }
  }

  const seeEntry = (id: string, title: string, at: MonotonicInstant.MonotonicInstant, wallTime: number) => {
    const existing = pageEntries.get(id)
    if (existing === undefined) {
      pageEntries.set(id, { id, title, at, wallTime })
      return
    }
    if (at < existing.at || (at === existing.at && existing.wallTime === undefined)) {
      existing.at = at
      existing.wallTime = wallTime
    }
  }

  const attribute = (recorded: Recorded): Option.Option<string> => {
    const { request } = recorded
    // (a) Top-level document navigation request: match by navigation id or response request prefix
    if (
      request.initiator._tag === "Document" &&
      (Option.isSome(request.initiator.navigation) || request.resourceType === "document")
    ) {
      const byNav = Option.isSome(request.initiator.navigation)
        ? loadByNavigation.get(`${request.initiator.navigable}\0${request.initiator.navigation.value}`)
        : undefined
      const matched = byNav ?? loadByResponse.get(`${request.initiator.navigable}\0${requestPrefix(request.hop)}`)
      if (matched !== undefined) {
        seeEntry(matched.document, titleOfLoad(matched), request.at, request.wallTime)
        return Option.some(matched.document)
      }
    }
    // (b) Captured active top-level document at request publication time
    const doc = recorded.document ?? Option.none()
    if (Option.isSome(doc)) {
      const load = loadsByDocument.get(doc.value.id)
      if (load !== undefined) {
        seeEntry(load.document, titleOfLoad(load), request.at, request.wallTime)
        return Option.some(load.document)
      }
      seeEntry(doc.value.id, urlOf(doc.value.url, writing), request.at, request.wallTime)
      return Option.some(doc.value.id)
    }
    // (c) Top-level navigable, matching latest load at or before the request, else a fallback page for the navigable
    const navigable = navigableOf(recorded)
    if (Option.isSome(navigable)) {
      const list = loadsByNavigable.get(navigable.value)
      let latest: Load | undefined
      if (list !== undefined) {
        for (const load of list) {
          if (load.at <= request.at && (latest === undefined || load.at >= latest.at)) {
            latest = load
          }
        }
      }
      if (latest !== undefined) {
        seeEntry(latest.document, titleOfLoad(latest), request.at, request.wallTime)
        return Option.some(latest.document)
      }
      seeEntry(navigable.value, navigable.value, request.at, request.wallTime)
      return Option.some(navigable.value)
    }
    // (d) Shared/service worker or unattributed context request
    return Option.none<string>()
  }

  const written = entries.map((recorded) => {
    const pageRef = attribute(recorded)
    const { entry, files: named } = entryOf(recorded, clock, writing, pageRef)
    files.push(...named)
    return entry
  })

  const pages: Array<typeof HarLog.Page.Type> = [...pageEntries.values()]
    .sort((a, b) => a.at - b.at)
    .map((page) => {
      const pageTimings: Types.Mutable<(typeof HarLog.Page.Type)["pageTimings"]> = {}
      if (page.domContentLoadedAt !== undefined) {
        pageTimings.onContentLoad = Recordings.between(page.at, page.domContentLoadedAt)
      }
      if (page.loadedAt !== undefined) {
        pageTimings.onLoad = Recordings.between(page.at, page.loadedAt)
      }
      return {
        startedDateTime: page.wallTime !== undefined
          ? new Date(page.wallTime).toISOString()
          : Recordings.wallTime(clock, page.at),
        id: page.id,
        title: page.title,
        pageTimings
      }
    })

  return {
    log: {
      log: {
        version: "1.2",
        creator: { name: "Strider", version: Version.version },
        browser,
        pages,
        entries: written
      }
    },
    files
  }
}
