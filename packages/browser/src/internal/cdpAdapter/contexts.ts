/**
 * Contexts, pages and downloads on CDP: `Target.createBrowserContext` (with `disposeOnDetach`),
 * `Target.createTarget`, which waits for the page's gate, `Target.closeTarget` or `Page.close` (to run
 * `beforeunload`), and the `Browser` domain's downloads.
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as BrowserCdp from "../../cdp/Browser.ts"
import * as HeapProfiler from "../../cdp/HeapProfiler.ts"
import * as Page from "../../cdp/Page.ts"
import * as Target from "../../cdp/Target.ts"
import type * as Download from "../../Download.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as L1Target from "../../Target.ts"
import type * as UserContext from "../../UserContext.ts"
import type * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as BrowserClock from "../browserClock.ts"
import * as ChromiumLauncher from "../chromiumLauncher.ts"
import * as Operation from "../operation.ts"
import * as ProtocolClient from "../protocolClient.ts"
import * as Proxy from "../proxy.ts"
import * as Urls from "../urls.ts"
import { applyDownloads, restoreContext } from "./declare.ts"
import * as Responses from "./responses.ts"
import {
  addCloseRequest,
  closeLock,
  ContextEntry,
  contextLock,
  contextOf,
  downloadDirectory,
  type DownloadEntry,
  type Event,
  forgetRetiredFrames,
  type FrameEntry,
  frameOf,
  keepEndedFramesIfDeclared,
  type PageCloseRequest,
  pageEnd,
  type PageEntry,
  pageNow,
  pageOf,
  removeCloseRequest,
  rendererGone,
  reportingGone,
  type State,
  type TargetEntry
} from "./state.ts"
import { whileSwapping } from "./swapping.ts"
import { endNavigation } from "./tree.ts"

// ── Events ────────────────────────────────────────────────────────────────────────────────────────────────

export const register = (handlers: Kit.Handlers<Event>) =>
  handlers
    .on(BrowserCdp.downloadWillBegin, (params, { state, received }) => {
      const frame = frameOf(state, params.frameId)
      // A frame that has ended still names its context, which the download's end is waited for by
      const context = frame?.page.context ?? state.retiredFrames.get(params.frameId)
      const download: DownloadEntry = {
        id: state.ids.download(),
        guid: params.guid,
        directory: context === undefined ? Option.none() : downloadDirectory(state, context.id),
        context,
        ended: false
      }
      state.downloads.set(params.guid, download)
      state.downloadsById.set(download.id, download)
      if (frame === undefined) return
      state.buffer.emit({
        _tag: "DownloadStarted",
        download: download.id,
        page: downloadingPage(state, frame).id,
        url: Urls.reported(params.url),
        suggestedFilename: params.suggestedFilename
      })
      // A navigation in flight on that frame, to that URL, became this download
      for (const navigation of frame.navigations.values()) {
        if (
          !navigation.sameDocument && navigation.replacement === undefined &&
          Kit.normalize(navigation.url) === Kit.normalize(params.url)
        ) {
          endNavigation(
            state,
            navigation,
            { _tag: "Download", download: Option.some(download.id) },
            "cdp:Browser.downloadWillBegin",
            received
          )
        }
      }
    })
    .on(BrowserCdp.downloadProgress, (params, { state }) => {
      const download = state.downloads.get(params.guid)
      if (download === undefined || download.ended) return
      if (params.state === "inProgress") {
        state.buffer.emit({
          _tag: "DownloadProgress",
          download: download.id,
          receivedBytes: params.receivedBytes,
          totalBytes: params.totalBytes > 0 ? Option.some(params.totalBytes) : Option.none()
        })
        return
      }
      download.ended = true
      state.buffer.emit({
        _tag: "DownloadEnded",
        download: download.id,
        outcome: params.state === "completed"
          ? {
            _tag: "Completed",
            path: Option.fromUndefinedOr(params.filePath).pipe(
              Option.orElse(() => Option.map(download.directory, (directory) => `${directory}/${download.guid}`))
            )
          }
          : { _tag: "Canceled" }
      })
    })

/**
 * The page a download belongs to: its frame's, unless that frame is the main frame of a popup still on its initial
 * `about:blank`, as one a `target=_blank` link or `window.open` opens to load an attachment, which Chromium closes
 * once the download starts. That download is its opener's, as BiDi reports it. An opener not yet attached, or
 * already ended, leaves it on the popup, the one page of the two a subscription can reach.
 */
const downloadingPage = (state: State, frame: FrameEntry): PageEntry => {
  const page = frame.page
  if (frame.parent !== undefined || page.openerId === undefined) return page
  if (frame.document !== undefined && !frame.document.initialBlank) return page
  const opener = state.targetsById.get(page.openerId)?.page
  return opener === undefined || opener.ended ? page : opener
}

// ── Contexts and pages ────────────────────────────────────────────────────────────────────────────────────

export const createUserContext = Effect.fnUntraced(function*(state: State, options: Adapter.UserContextOptions) {
  const certificateProxy = Option.getOrUndefined(options.certificateProxy ?? Option.none())
  if ((options.acceptInsecureCerts || certificateProxy !== undefined) && options.reclaimable) {
    return yield* Effect.fail(
      Kit.unsupported(
        certificateProxy === undefined ? "acceptInsecureCerts" : "clientCertificates",
        "Each page's certificate override ends with the connection, which a reclaimable context outlives"
      )
    )
  }
  const refused = Option.isSome(options.proxy) ? ChromiumLauncher.refuseProxy(options.proxy.value) : undefined
  if (refused !== undefined) return yield* Effect.fail(Kit.unsupported(refused.capability, refused.hint))
  const { browserContextId } = yield* Kit.protocol(
    Target.createBrowserContext({
      disposeOnDetach: !options.reclaimable,
      ...(Option.isSome(options.proxy)
        ? {
          proxyServer: Proxy.endpoint(options.proxy.value),
          proxyBypassList: ChromiumLauncher.proxyBypass(options.proxy.value).join(",")
        }
        : certificateProxy !== undefined
        // HTTPS and WebSocket over TLS only, loopback included, so local sites get the certificate too
        ? { proxyServer: `https=127.0.0.1:${certificateProxy}`, proxyBypassList: "<-loopback>" }
        // A context without a proxy would take the one a launch gave the browser
        : state.launchProxy
        ? { proxyServer: "direct://" }
        : {})
    }).pipe(Protocol.on(state.root()))
  )
  // From the reply on, every failure, including interruption, removes the context under a fresh budget
  const id = yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      const created = yield* initializeContext(state, browserContextId, options)
      yield* waitCreationDelivered(state, "Target.createBrowserContext", rollback(state, created), restore)
      return created
    })
  )
  yield* contextOf(state, id)
  return id
})

/** Seeds a context Chromium just created, and removes it if that fails; its id, once it is ready. */
const initializeContext = Effect.fnUntraced(function*(
  state: State,
  browserContextId: string,
  options: Adapter.UserContextOptions
) {
  const entry = new ContextEntry(state.ids.userContext(), browserContextId, false)
  if (options.focusEmulated) entry.focusEmulated = true
  if (options.acceptInsecureCerts || Option.isSome(options.certificateProxy ?? Option.none())) {
    entry.ignoreCertificateErrors = true
  }
  if (options.requestSizes) entry.requestSizes = new Map()
  if (options.requestTiming) entry.requestTiming = new Map()
  entry.proxy = Option.getOrUndefined(options.proxy)
  state.contexts.set(entry.id, entry)
  state.contextsByCdp.set(browserContextId, entry)
  keepEndedFramesIfDeclared(state, entry)
  yield* state.buffer.run(() =>
    state.buffer.emit({
      _tag: "UserContextAdded",
      context: entry.id,
      isDefault: false,
      created: true,
      ...(options.requestTiming ? { requestTiming: true } : {}),
      ...(options.requestSizes ? { requestSizes: true } : {})
    })
  )
  // A declaration that follows sets the behavior itself; a second command here would only add a round trip
  if (options.downloadsDeclared === true) return entry.id
  yield* Kit.protocol(applyDownloads(state, entry)).pipe(
    Effect.interruptible,
    Effect.onError(() => rollback(state, entry.id))
  )
  return entry.id
})

/** The rollback's budget, fresh: the creation's own may have passed. */
const rollbackMillis = 5000

const abandonedFailure = Effect.fnUntraced(function*(method: string) {
  const deadline = yield* ProtocolClient.CommandDeadline
  const timeout = Option.isSome(deadline)
    ? Duration.millis(yield* BrowserClock.left(deadline.value))
    : yield* Protocol.CommandTimeout
  return yield* Effect.fail(Kit.protocolError(
    new Protocol.ProtocolError({ reason: new Protocol.NoReply({ method, timeout }) })
  ))
})

/**
 * Waits for held facts to reach the model after a creation has acquired its browser resource, racing the wait
 * against `ProtocolClient.CreationAbandoned`. On timeout, interruption, or abandonment, runs `cleanup` immediately
 * so the resource does not outlive its caller behind an unrelated hold.
 */
const waitCreationDelivered = Effect.fnUntraced(function*(
  state: State,
  method: string,
  cleanup: Effect.Effect<void>,
  restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
) {
  if (!state.buffer.hasPending()) return
  yield* untilAbandoned(Responses.waitDelivered(state, method), method, cleanup, restore)
})

/** `wait`, for a resource a creation has acquired, with `cleanup` if it fails or the creation is abandoned. */
const untilAbandoned = Effect.fnUntraced(function*<A, E, R>(
  waited: Effect.Effect<A, E, R>,
  method: string,
  cleanup: Effect.Effect<void>,
  restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
) {
  const abandoned = yield* ProtocolClient.CreationAbandoned
  const wait = Option.isNone(abandoned)
    ? waited
    : Effect.suspend(() =>
      Deferred.isDoneUnsafe(abandoned.value)
        ? abandonedFailure(method)
        : Effect.raceFirst(
          waited,
          Deferred.await(abandoned.value).pipe(Effect.andThen(abandonedFailure(method)))
        )
    )
  yield* restore(wait).pipe(Effect.onExit((exit) => Exit.isFailure(exit) ? cleanup : Effect.void))
})

/**
 * Removes a context whose initialization failed. When the removal can't be confirmed, the context is released: the
 * connection no longer creates it, so it is listed as one it observes.
 */
const rollback = (state: State, id: UserContext.Id) =>
  Operation.detached(Effect.gen(function*() {
    const at = yield* BrowserClock.after(rollbackMillis)
    const removed = yield* removeUserContext(state, id).pipe(
      Effect.provideService(ProtocolClient.CommandDeadline, Option.some(at)),
      BrowserClock.until(at),
      Effect.map(Option.isSome),
      Effect.catch(() => Effect.succeed(false))
    )
    if (removed) return
    yield* Effect.logWarning(`CDP context ${id} initialization rollback could not confirm removal`)
    // Delivered in the connection's scope, so the rollback's budget doesn't wait on the fold
    state.buffer.start(state.buffer.run(() => state.buffer.emit({ _tag: "UserContextReleased", context: id })))
  }))

/** Removes a page whose creation's wait, for its setup or its delivery, failed, was interrupted, or was abandoned. */
const rollbackPage = (state: State, id: L1Target.NavigableId) =>
  Operation.detached(Effect.gen(function*() {
    const at = yield* BrowserClock.after(rollbackMillis)
    const closed = yield* closePage(state, id, { runBeforeUnload: false }).pipe(
      Effect.provideService(ProtocolClient.CommandDeadline, Option.some(at)),
      BrowserClock.until(at),
      Effect.map(Option.isSome),
      Effect.catchIf(
        (error) => error.reason._tag === "Gone",
        () => Effect.succeed(true)
      ),
      Effect.catch(() => Effect.succeed(false))
    )
    if (!closed) yield* Effect.logWarning(`CDP page ${id} creation rollback could not confirm close`)
  }))

/** Whether a removal ended with no answer: interrupted, or no reply in time. */
const unanswered = (cause: Cause.Cause<Adapter.AdapterError>) =>
  Cause.hasInterrupts(cause) ||
  Option.exists(
    Cause.findErrorOption(cause),
    (error) => error.reason._tag === "Protocol" && error.reason.error.reason._tag === "NoReply"
  )

export const removeUserContext = Effect.fnUntraced(function*(state: State, id: UserContext.Id) {
  const context = yield* contextOf(state, id)
  if (context.isDefault || context.browserContextId === undefined) {
    return yield* Effect.fail(
      Kit.unsupported("removeDefaultContext", "The default context exists for the whole connection")
    )
  }
  const browserContextId = context.browserContextId
  const removal = contextLock(context).withPermits(1)(Effect.gen(function*() {
    // A successful disposal is final even while page-session shutdown is still pending.
    if (context.disposed) return
    context.removing = true
    const inContext = [...state.pages.values()].filter((page) => page.context === context)
    const behavior = state.registry.downloads(context.id)
    // A retiring context's downloads declaration is released before this, but Chromium keeps its behavior until the
    // disposal
    const allowed = context.keepsEndedFrames === true || (Option.isSome(behavior) && behavior.value._tag === "Allow")
    yield* Effect.gen(function*() {
      // While the context has pages or frames that ended, Chromium can still start a download in it, during the
      // disposal too; denied, none starts. A refused disposal applies the declarations' behavior again
      if (allowed && (inContext.length > 0 || (context.retiredFrames?.size ?? 0) > 0)) {
        yield* Kit.protocol(
          BrowserCdp.setDownloadBehavior({
            behavior: "deny",
            browserContextId: browserContextId as BrowserCdp.BrowserContextID,
            eventsEnabled: true
          }).pipe(Protocol.on(state.root()))
        )
      }
      yield* Kit.protocol(
        Target.disposeBrowserContext({ browserContextId: browserContextId as BrowserCdp.BrowserContextID }).pipe(
          Protocol.on(state.root())
        )
      )
    }).pipe(Effect.onExit((exit) =>
      Effect.sync(() => {
        if (Exit.isFailure(exit)) context.removing = false
      })
    ))
    context.disposed = true
    context.requestSizes?.clear()
    // Chromium may answer before its pages' sessions end, and before it cancels the context's downloads, which it
    // reports after the reply, a download that was completing having moved its file into the context's directory
    // meanwhile. The context ends after both. Its pages' sessions end with the connection at the latest; a download
    // Chromium never reports ended keeps this wait until the connection's scope closes. L1 waits for the context's
    // end under a budget of its own (`Model.remove`), which also ends when the connection is lost
    state.buffer.start(Effect.gen(function*() {
      let downloads: Array<DownloadEntry> = []
      yield* state.buffer.run(() => {
        downloads = [...state.downloads.values()].filter((download) => download.context === context && !download.ended)
      })
      yield* Effect.all([
        Effect.forEach(inContext, (page) => page.target.session.ended, { discard: true }),
        state.buffer.waitFor(() => downloads.every((download) => download.ended) ? true : undefined)
      ], { concurrency: "unbounded", discard: true })
      context.proxy = undefined
      forgetRetiredFrames(state, context)
      for (const [targetId, page] of state.crashedTargets) {
        if (page.context === context) state.crashedTargets.delete(targetId)
      }
      for (const [session, tab] of state.openTabs) {
        if (tab === context) state.openTabs.delete(session)
      }
      state.contexts.delete(id)
      state.contextsByCdp.delete(browserContextId)
      yield* state.buffer.run(() => state.buffer.emit({ _tag: "UserContextRemoved", context: id }))
    }))
  }))
  // A removal the browser refused leaves the context in place: what its declarations' releases left alone because
  // this removal was to follow is applied again: its download behavior (no declaration in force says "default"),
  // its interception and its file chooser dialog
  yield* removal.pipe(
    Effect.onError((cause) =>
      Effect.suspend(() =>
        // As the connection closes, a removal interrupted or never answered is of a browser that answers nothing,
        // and each reset would hold the teardown. One Chromium refused is recovered from: it is answering, and a
        // context created to be reclaimed outlives the connection
        state.cleanupScope.state._tag === "Closed" && unanswered(cause)
          ? Effect.void
          // Independent resets: one that fails doesn't skip the others
          : Effect.all([applyDownloads(state, context).pipe(Effect.ignore), restoreContext(state, context)], {
            discard: true
          })
      )
    )
  )
})

export const createPage = Effect.fnUntraced(function*(state: State, id: UserContext.Id) {
  const context = yield* contextOf(state, id)
  // Where focus is emulated for the context's life, every page reports it, so a tab behind another still renders.
  // A declaration that can be released or overridden later doesn't last as long as the tab, so it doesn't decide.
  const { targetId } = yield* state.setupWait.creating(context.id)(Effect.gen(function*() {
    const created = yield* Kit.protocol(
      Target.createTarget({
        url: "about:blank",
        // Otherwise a window of its own, so a page opened after it doesn't put it in the background, where headless
        // Chromium renders nothing
        ...(context.focusEmulated ? {} : { newWindow: true }),
        ...(context.isDefault || context.browserContextId === undefined
          ? {}
          : { browserContextId: context.browserContextId as BrowserCdp.BrowserContextID })
      }).pipe(Protocol.on(state.root()))
    )
    // The target attached before the reply; its attach is folded once this returns
    yield* state.root().drainObserved
    return created
  }))
  const page = state.targetsById.get(targetId)?.page
  if (page === undefined) {
    return yield* Effect.fail(Kit.gone({ _tag: "Browser" }, new L1Target.Vanished({})))
  }
  // The tab is closed if `newPage` stops waiting for its setup, which may never finish
  yield* Effect.uninterruptibleMask((restore) =>
    untilAbandoned(Deferred.await(page.ready), "Target.createTarget", rollbackPage(state, page.id), restore)
  )
  yield* Effect.uninterruptibleMask((restore) =>
    waitCreationDelivered(state, "Target.createTarget", rollbackPage(state, page.id), restore)
  )
  yield* pageNow(state, page.id)
  return page.id
})

const closeGone = (state: State, page: PageEntry, error?: Protocol.ProtocolError): Adapter.AdapterError =>
  Kit.gone({ _tag: "Page", id: page.id }, pageEnd(state, page, error, new L1Target.Vanished({})))

const closeProtocol = <A>(
  state: State,
  page: PageEntry,
  effect: Effect.Effect<A, Protocol.ProtocolError>
): Effect.Effect<A, Adapter.AdapterError> =>
  Effect.mapError(effect, (error) => Kit.isTargetGone(error) ? closeGone(state, page, error) : Kit.protocolError(error))

export const closePage = Effect.fnUntraced(
  function*(state: State, id: L1Target.NavigableId, options: Adapter.ClosePage) {
    // A close that runs `beforeunload` can open a prompt, an event the page's initial sync would hold while Chromium
    // withholds the frame tree, so it waits for the sync. A forced close causes nothing the model needs, and must
    // not wait on a sync a paused request or an open prompt holds up. Once a forced close is already confirmed, a
    // late `runBeforeUnload` call returns at once without waiting on initial sync.
    const initial = yield* pageNow(state, id)
    if (options.runBeforeUnload) {
      if (initial.closeConfirmed) return
      const page = yield* pageOf(state, id)
      yield* closeProtocol(
        state,
        page,
        whileSwapping(Effect.gen(function*() {
          // A close dispatched after the dialog closes starts a fresh attempt. Let Chromium finish processing the
          // first refusal before dispatching it. Apply the same boundary if Chromium asks us to retry the command.
          let attempt = state.navigables.get(id)?.beforeUnload
          while (attempt?.dismissedAt !== undefined) {
            yield* Effect.ignore(Deferred.await(attempt.confirmation))
            attempt = state.navigables.get(id)?.beforeUnload
          }
          if (page.closeConfirmed || page.ended) return
          const requested: PageCloseRequest = {
            reason: new L1Target.PageClosed({ by: "command", reason: options.reason }),
            refusal: options.refusal
          }
          addCloseRequest(page, requested)
          let received: number | undefined
          yield* Page.close().pipe(
            Protocol.on(page.target.session),
            Effect.provideService(ProtocolClient.ReplyReceived, (sequence) => {
              received = sequence
            }),
            Effect.provideService(ProtocolClient.ReplyOutcome, (outcome) => {
              // Record the acknowledgement at receipt. The renderer barrier can finish before this fiber resumes.
              if (outcome === "success") requested.acknowledged = received
            }),
            Effect.onError(() => Effect.sync(() => removeCloseRequest(page, requested)))
          )
        }))
      )
      return
    }
    yield* closeLock(initial).withPermits(1)(Effect.gen(function*() {
      if (initial.closeConfirmed) return
      const live = yield* pageNow(state, id)
      // Chromium answers a close sent while the page swaps documents, then drops it (QUIRKS.md, Q149). A page command
      // it accepts says the swap is over; this one is the browser's, so it is answered with a dialog open or the
      // page's script stuck
      yield* closeProtocol(
        state,
        live,
        whileSwapping(Page.getNavigationHistory().pipe(Protocol.on(live.target.session)))
      )
      yield* pageNow(state, id)
      const closing = new L1Target.PageClosed({ by: "command", reason: options.reason })
      live.closing = closing
      yield* closeProtocol(
        state,
        live,
        Target.closeTarget({ targetId: live.targetId as Target.TargetID }).pipe(
          Protocol.on(state.root()),
          Effect.onError(() =>
            Effect.sync(() => {
              if (live.closing === closing) live.closing = undefined
            })
          )
        )
      )
      live.closeConfirmed = true
    }))
  }
)

export const activatePage = Effect.fnUntraced(function*(state: State, id: L1Target.NavigableId) {
  const page = yield* pageOf(state, id)
  yield* Kit.protocol(Page.bringToFront().pipe(Protocol.on(page.target.session))).pipe(
    reportingGone(state, page, true)
  )
  yield* Responses.waitDelivered(state, "Page.bringToFront")
})

/**
 * Collects garbage on the page's session and on each of its out-of-process frames' sessions, since a frame out of
 * process has a heap of its own. A frame whose target ends or whose renderer crashes before or while it collects has
 * no heap left to collect.
 */
export const collectGarbage = (state: State, id: L1Target.NavigableId) =>
  Effect.flatMap(pageOf(state, id), (page) => {
    const frames = Array.from(state.targets.values()).filter((target) =>
      target.page === page && target.kind === "iframe" && !target.ended && !rendererGone(target)
    )
    const collect = (target: TargetEntry) =>
      Kit.protocol(HeapProfiler.collectGarbage().pipe(Protocol.on(target.session))).pipe(
        reportingGone(state, page, target === page.target)
      )
    return Effect.all(
      [
        collect(page.target),
        ...frames.map((frame) =>
          collect(frame).pipe(
            Effect.catch((error) => frame.ended || rendererGone(frame) ? Effect.void : Effect.fail(error))
          )
        )
      ],
      { concurrency: "unbounded", discard: true }
    )
  })

// ── Downloads ─────────────────────────────────────────────────────────────────────────────────────────────

const downloadOf = (state: State, id: Download.Id) =>
  Kit.lookup(state.ids, state.downloadsById, id, () => Kit.ended({ _tag: "Download", id }))

export const downloadPath = (state: State, id: Download.Id) =>
  Effect.map(
    downloadOf(state, id),
    (download) => Option.map(download.directory, (directory) => `${directory}/${download.guid}`)
  )

export const cancelDownload = (state: State, id: Download.Id) =>
  Effect.flatMap(downloadOf(state, id), (download) =>
    download.ended
      ? Effect.void
      : Kit.protocol(
        BrowserCdp.cancelDownload({
          guid: download.guid,
          ...(download.context?.browserContextId === undefined
            ? {}
            : { browserContextId: download.context.browserContextId as BrowserCdp.BrowserContextID })
        }).pipe(Protocol.on(state.root()))
      ))
