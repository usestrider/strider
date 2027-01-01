/**
 * User contexts, pages and downloads on BiDi. Preload scripts and native user-context settings cover future
 * pages. A new user context receives its effective viewport default without rewriting existing contexts;
 * viewport precedence for existing pages is resolved by the declaration registry.
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as BrowserBidi from "../../bidi-protocol/Browser.ts"
import * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Network from "../../bidi-protocol/Network.ts"
import * as Script from "../../bidi-protocol/Script.ts"
import type * as Download from "../../Download.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as Reason from "../../Reason.ts"
import * as L1Target from "../../Target.ts"
import type * as UserContext from "../../UserContext.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as BrowserClock from "../browserClock.ts"
import * as FirefoxLauncher from "../firefoxLauncher.ts"
import * as ProtocolClient from "../protocolClient.ts"
import * as Proxy from "../proxy.ts"
import * as Urls from "../urls.ts"
import * as WorldNames from "../worldNames.ts"
import * as Capture from "./capture.ts"
import * as Cleanup from "./cleanup.ts"
import { applyCache, applyKind, recoverScripts, recoverViewport } from "./declare.ts"
import * as Preloads from "./preloads.ts"
import * as RestoredEvents from "./restoredEvents.ts"
import {
  addCloseRequest,
  closeLock,
  closingReason,
  type ContextEntry,
  contextLock,
  contextOf,
  type DownloadEntry,
  type Event,
  navigableById,
  type NavigableEntry,
  navigableOf,
  removeCloseRequest,
  reportingGone,
  type State
} from "./state.ts"
import * as SystemAccess from "./systemAccess.ts"
import { addNavigable, addTree, endNavigation, removeNavigable } from "./tree.ts"
import * as Windows from "./windows.ts"

// ── Events ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Settles the held contexts that may be preloads by a tree, once the fold has folded or recorded every event received
 * before it (`preloads.ts`).
 */
const settlePreloads = (state: State): Effect.Effect<BrowsingContext.GetTreeResult | undefined> => {
  const token = Preloads.trackSettle(state)
  return Effect.suspend(() => {
    const session = state.root()
    if (typeof session.sendSequenced !== "function") {
      Preloads.finishSettle(state, token)
      return Effect.succeed(undefined)
    }
    return session.sendSequenced(BrowsingContext.getTree({ maxDepth: 0 })).pipe(
      Effect.flatMap(({ received, result }) =>
        state.buffer.run(() => {
          Preloads.finishSettle(state, token)
          Preloads.settle(state, result, received)
        }).pipe(Effect.as(result))
      ),
      Effect.catch(() => state.buffer.run(() => Preloads.settleFailed(state, token)).pipe(Effect.as(undefined)))
    )
  }).pipe(
    Effect.onInterrupt(() => Effect.sync(() => Preloads.finishSettle(state, token)))
  )
}

/**
 * How long, in milliseconds, a tab a tree lists is waited for before it is taken as one Firefox never announces: it
 * looks for a new tab's first document for 100 ms, and this adds a margin.
 */
const announcementWait = 200

/**
 * Waits for the tabs of a user context that Firefox has but hasn't announced. It can run a context's preload scripts
 * in a new tab's first document, and answer a change to them, before it sends the tab's `contextCreated`, though a
 * tree already lists the tab. Blank tabs of Strider's own, one whose creation hasn't answered included, aren't waited
 * for, and a tree lists no hidden preload.
 *
 * Firefox never announces a tab whose first document takes it over 100 ms to find. So a tab with no `contextCreated`
 * is given up on after a short wait and one more tree, with a warning, and isn't waited for again. A tab that was
 * announced and is held back, behind a blank tab's creation or as a possible preload, is waited for until the command
 * timeout or the operation's deadline, whichever is sooner. A wait those end is left with a warning, and the next
 * change waits for the tab again. One Firefox refused to describe, as a tree listed it, is
 * left with a warning, as only another tree tries again: the next change's does.
 */
export const announced = (state: State, id: UserContext.Id): Effect.Effect<void> =>
  Effect.suspend(() => {
    const context = state.contexts.get(id)
    if (context === undefined) return Effect.void
    // Followed from before the tree is asked for, so that no end of a tab it lists is missed
    const destroyed = new Set<string>()
    const follow = (ended: string) => void destroyed.add(ended)
    state.contextDestructions.add(follow)
    return Effect.gen(function*() {
      const tree = yield* settlePreloads(state)
      if (tree === undefined) return
      const listed = tree.contexts.filter((info) => info.userContext === context.bidi).map((info) => info.context)
      // Given up on by this wait alone
      const skipped = new Set<string>()
      const absent = () =>
        listed.filter((tab) =>
          !state.navigables.has(tab) && !destroyed.has(tab) && !state.unannounced.has(tab) && !skipped.has(tab) &&
          !Windows.hidden(state, tab)
        )
      // Listed by a tree and hidden, adding it failed: nothing tries again during this wait
      const missing = () => absent().filter((tab) => !Preloads.isHidden(state, tab))
      // Neither in the model nor held back: no `contextCreated` of it has come
      const unannounced = () => missing().filter((tab) => !Preloads.isHeld(state, tab) && !Windows.tracks(state, tab))
      const over = () =>
        context.removing || state.contexts.get(id) !== context || state.browserEnd !== undefined || state.sessionEnded
      const done = () => missing().length === 0 || over() ? true : undefined
      const warn = (tabs: ReadonlyArray<string>) =>
        Effect.logWarning(
          `Stopped waiting for ${tabs.length === 1 ? "a tab" : `${tabs.length} tabs`} Firefox lists and hasn't ` +
            "reported in full, so what the context's change adds or removes may not reach it",
          tabs
        )
      // Remembered, so that no later change waits for it, only for a tab that had the whole check: a deadline that
      // cuts a wait short says nothing about the tab
      const giveUp = (tabs: ReadonlyArray<string>, remember = false) =>
        Effect.suspend(() => {
          if (tabs.length === 0 || done() === true) return Effect.void
          for (const tab of tabs) (remember ? state.unannounced : skipped).add(tab)
          return warn(tabs)
        })
      const clock = yield* BrowserClock.CurrentClock
      const deadline = yield* ProtocolClient.CommandDeadline
      const left = () => Option.isSome(deadline) ? BrowserClock.millisLeft(clock, deadline.value) : Infinity
      const timeout = Duration.toMillis(yield* Protocol.CommandTimeout)
      const bound = Math.min(timeout, left())
      const until = clock.now() + bound * 1e6
      const waitFor = (millis: number) =>
        state.buffer.waitFor(done).pipe(
          BrowserClock.timeoutOn(clock, Math.min(millis, Math.max(0, (until - clock.now()) / 1e6)))
        )
      yield* Effect.gen(function*() {
        if (Option.isSome(yield* waitFor(announcementWait))) return
        if (bound > announcementWait && unannounced().length > 0) {
          // What Firefox sent before this tree's reply is folded, should its parent process have stalled
          const again = yield* settlePreloads(state)
          if (again !== undefined) {
            const still = new Set<string>(again.contexts.map((info) => info.context))
            for (const tab of unannounced()) if (!still.has(tab)) destroyed.add(tab)
          }
          yield* giveUp(unannounced(), again !== undefined)
          if (done() === true) return
        }
        if (Option.isNone(yield* waitFor(Infinity))) yield* giveUp(missing())
      }).pipe(
        // The operation's own wait for its deadline may end this one first
        Effect.onInterrupt(() => left() <= 0 ? giveUp(missing()) : Effect.void)
      )
      // Not remembered, so the next change's tree tries to add it again
      const failed = absent().filter((tab) => Preloads.isHidden(state, tab))
      if (failed.length > 0 && !over()) yield* warn(failed)
    }).pipe(Effect.ensuring(Effect.sync(() => void state.contextDestructions.delete(follow))))
  })

export const register = (handlers: Kit.Handlers<Event>) => {
  RestoredEvents.register((state, method, params, received) => handlers.apply(method, params, { state, received }))
  Preloads.register(
    (state, method, params, received) => handlers.apply(method, params, { state, received }),
    (state, frame) => {
      const known = state.navigables.has(frame.context)
      const navigable = addNavigable(state, frame, true)
      if (!known && navigable !== undefined && navigable.parent === undefined) {
        state.buffer.later(applyCache(state))
      }
      return navigable
    }
  )
  return handlers
    // A context that may be Firefox's hidden new-tab preload is held, its events recorded, until a tree settles it,
    // as only the tree tells a preload from a tab (`preloads.ts`). Strider's own blank tabs are held first
    .guard((method, params, { received, state }) => {
      // What an ended restoration held goes first
      RestoredEvents.drain(state)
      // Before a held context takes it, so a held context's destructions are seen too
      if (method === "script.realmDestroyed") {
        const { realm } = params as Script.RealmDestroyedParameters
        for (const destroyed of state.realmDestructions) destroyed(realm)
      }
      if (method === "browsingContext.contextDestroyed") {
        const { context } = params as BrowsingContext.Info
        state.unannounced.delete(context)
        for (const destroyed of state.contextDestructions) destroyed(context)
      }
      return !(method === "browsingContext.contextCreated" &&
            Windows.hidden(state, (params as BrowsingContext.Info).context)) &&
          !(method === "browsingContext.contextCreated" && Windows.holds(state, params as BrowsingContext.Info)) &&
          Preloads.claim(state, method, params, received, () => state.buffer.later(settlePreloads(state))) ||
        RestoredEvents.hold(state, method, params, received)
    })
    .on(BrowsingContext.contextCreated, (params, { received, state }) => {
      if (Windows.hidden(state, params.context)) return
      // It may be a blank tab whose creation hasn't answered: held until it does
      if (Windows.hold(state, params, state.adopting, false, received ?? 0)) {
        Preloads.holdParked(state, params, received ?? 0)
        return
      }
      const known = state.navigables.has(params.context)
      const navigable = addNavigable(state, params, state.adopting)
      if (!known && navigable !== undefined) RestoredEvents.frameAdded(navigable)
      // A page the session's cache setting doesn't suit, as one in a context without routes while another
      // context's bypass the cache, gets its own once the fold has delivered it
      if (!known && navigable !== undefined && navigable.parent === undefined) {
        state.buffer.later(applyCache(state))
      }
    })
    .on(BrowsingContext.contextDestroyed, (params, { state }) => {
      const windows = Windows.of(state)
      if (windows.blanks.has(params.context)) {
        Windows.ended(state, params.context)
        return
      }
      const navigable = state.navigables.get(params.context)
      if (navigable === undefined) {
        Windows.unpark(state, params.context)
        return
      }
      if (navigable.parent !== undefined) RestoredEvents.frameEnded(navigable)
      // A recording of the page is stopped, which still finishes its file once the page is gone
      if (navigable.parent === undefined) Capture.pageEnded(state, params.context)
      removeNavigable(
        state,
        navigable,
        navigable.parent !== undefined
          ? new L1Target.FrameDetached({})
          : closingReason(state, navigable) ?? new L1Target.PageClosed({ by: "script" }),
        "bidi:browsingContext.contextDestroyed"
      )
    })
    .on(BrowsingContext.downloadWillBegin, (params, { state }) => {
      const navigable = navigableOf(state, params.context)
      const behavior = navigable === undefined ? Option.none() : state.registry.downloads(navigable.context.id)
      const download: DownloadEntry = {
        id: state.ids.download(),
        path: undefined,
        ended: false,
        context: params.context,
        url: params.url,
        timestamp: params.timestamp,
        folder: Option.isSome(behavior) && behavior.value._tag === "Allow" ? behavior.value.directory : undefined
      }
      state.downloads.set(params.download, download)
      state.downloadsById.set(download.id, download)
      if (navigable !== undefined) {
        state.buffer.emit({
          _tag: "DownloadStarted",
          download: download.id,
          page: navigable.page.id,
          url: Urls.reported(params.url),
          suggestedFilename: params.suggestedFilename
        })
      }
      const navigation = params.navigation === null ? undefined : state.navigations.get(params.navigation)
      if (navigation !== undefined) {
        endNavigation(
          state,
          navigation,
          { _tag: "Download", download: Option.some(download.id) },
          "bidi:browsingContext.downloadWillBegin"
        )
      }
    })
    .on(BrowsingContext.downloadEnd, (params, { state }) => {
      const download = state.downloads.get(params.download)
      if (download === undefined) return
      state.downloads.delete(params.download)
      download.ended = true
      if (params.status === "complete") {
        download.path = "filepath" in params && params.filepath !== null ? params.filepath : undefined
        state.buffer.emit({
          _tag: "DownloadEnded",
          download: download.id,
          outcome: { _tag: "Completed", path: Option.fromUndefinedOr(download.path) }
        })
      } else {
        state.buffer.emit({ _tag: "DownloadEnded", download: download.id, outcome: { _tag: "Canceled" } })
      }
    })
}

/**
 * Ends a child frame that Firefox no longer lists under its parent, asked in an order that sees a removal already made.
 * Two processes report a frame: its own ends its realms, and its parent's discards it. A tree read is answered without
 * either, so it can still list a removed frame. The parent's process sends the discard on the same channel as its
 * reply to a command, so what it discarded before that reply has been received once the reply has.
 *
 * The round trip through the parent, and applying what came before its reply, is for that order, and stays. The tree
 * read and the removal it ends in stand in for the `browsingContext.contextDestroyed` that Firefox 158 loses when a
 * removed cross-site iframe's process is gone before its discard handler reads the process's type; they come out once
 * the pinned Firefox has Mozilla's fix.
 *
 * `asks` says whether the answer still matters. A failure, such as a parent frame that is gone and whose end covers
 * this one, keeps the frame, as does a tree that still lists it.
 */
export const endUnlisted = Effect.fnUntraced(function*(
  state: State,
  navigable: NavigableEntry,
  parent: NavigableEntry,
  asks: () => boolean
) {
  yield* state.send(Script.evaluate({
    expression: "0",
    target: { context: parent.bidi, sandbox: WorldNames.wire(state.worlds, "__strider_utility__") },
    awaitPromise: false,
    resultOwnership: "none"
  }))
  yield* state.root().drainObserved
  if (!asks()) return
  const tree = yield* state.send(BrowsingContext.getTree({ root: parent.bidi, maxDepth: 1 }))
  const listed = tree.contexts.some((info) => (info.children ?? []).some((child) => child.context === navigable.bidi))
  if (listed) return
  yield* state.buffer.run(() => {
    if (asks()) {
      removeNavigable(state, navigable, new L1Target.FrameDetached({}), "bidi:browsingContext.getTree")
    }
  })
})

/**
 * Ends a child frame whose window realm ended with no new one, if Firefox no longer lists it: the event that says so
 * can be lost, and nothing else would end the frame. This whole check is for that lost event, and comes out with it;
 * what it shares with `settled` (`endUnlisted`) stays.
 */
export const confirmFrameRemoval = (state: State, navigable: NavigableEntry) => {
  const parent = navigable.parent
  // A page that starts closing meanwhile ends the frame with its own reason
  const awaitsRealm = () =>
    !navigable.removed && closingReason(state, navigable.page) === undefined &&
    !Array.from(navigable.document?.realms ?? []).some((realm) => realm.world._tag === "Main" && !realm.ended) &&
    !navigable.pendingRealms.some((realm) => realm.world._tag === "Main" && !realm.ended)
  if (parent === undefined || !awaitsRealm()) return Effect.void
  return endUnlisted(state, navigable, parent, awaitsRealm)
}

// ── Operations ────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A proxy as BiDi configures one, for a context or a session. Only the bypass list goes direct: a profile Strider
 * launched lets the proxy carry loopback too, and an attached Firefox's own profile decides whether it does.
 */
export const bidiProxy = (proxy: Adapter.ProxyOptions) =>
  proxy.scheme === "http"
    ? {
      proxyType: "manual" as const,
      httpProxy: proxy.server,
      sslProxy: proxy.server,
      noProxy: [...proxy.bypass]
    }
    : {
      // Firefox's SOCKS4 sends names for the proxy to resolve (SOCKS4a)
      proxyType: "manual" as const,
      socksProxy: proxy.server,
      socksVersion: proxy.scheme === "socks4" ? 4 : 5,
      noProxy: [...proxy.bypass]
    }

/** A proxy a launch can't give Firefox, as a context created with it can't have it either. */
export const refuseProxy = (proxy: Adapter.ProxyOptions): Reason.Unsupported | undefined =>
  proxy.scheme === "https"
    ? new Reason.Unsupported({
      capability: "userContexts.proxy.https",
      backend: "Firefox",
      hint: "Firefox's BiDi proxy settings have no TLS connection to the proxy"
    })
    : undefined

export const createUserContext = Effect.fnUntraced(function*(state: State, options: Adapter.UserContextOptions) {
  let settle = (_retain: boolean): void => {}
  const certificateProxy = Option.getOrUndefined(options.certificateProxy ?? Option.none())
  if (certificateProxy !== undefined && state.options.ownership !== "launched") {
    return yield* Effect.fail(
      Kit.unsupported(
        "clientCertificates",
        "Client certificates need a Firefox Strider launched, whose profile lets a context's proxy carry loopback"
      )
    )
  }
  if (Option.isSome(options.proxy)) {
    const { credentials } = options.proxy.value
    const refused = refuseProxy(options.proxy.value)
    if (refused !== undefined) return yield* Effect.fail(Kit.unsupported(refused.capability, refused.hint))
    // socks5://h:p and http://h:p are different endpoints, with different credentials
    const server = Proxy.endpoint(options.proxy.value)
    if (credentials !== undefined && state.options.ownership !== "launched") {
      return yield* Effect.fail(
        Kit.unsupported(
          "userContexts.proxy.credentials",
          "Firefox proxy credentials require a freshly launched browser with an owned authentication cache"
        )
      )
    }
    const binding = state.proxyBindings.get(server)
    const previous = binding?.credentials
    if (
      binding !== undefined && (previous?.username !== credentials?.username ||
        (previous !== undefined && credentials !== undefined &&
          Redacted.value(previous.password) !== Redacted.value(credentials.password)))
    ) {
      return yield* Effect.fail(
        Kit.unsupported(
          "userContexts.proxy.credentials.isolation",
          "Firefox shares cached proxy credentials between contexts; use one credential pair per proxy endpoint for the browser's lifetime"
        )
      )
    }
    // Reserve before yielding. Each creation owns one share; another pending or successful creation
    // must survive this one's confirmed rejection or unused rollback.
    const reservation = binding ?? { credentials, pending: 0, retained: false }
    reservation.pending++
    state.proxyBindings.set(server, reservation)
    let pending = true
    settle = (retain) => {
      if (!pending) return
      pending = false
      reservation.pending--
      reservation.retained ||= retain
      if (!reservation.retained && reservation.pending === 0 && state.proxyBindings.get(server) === reservation) {
        state.proxyBindings.delete(server)
      }
    }
  }
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function*() {
      // Keep ownership of a successful create reply until setup has installed its rollback path.
      const { userContext } = yield* Kit.protocol(
        state.send(BrowserBidi.createUserContext({
          // A client certificate context accepts its proxy's own certificate; the proxy checks the site's
          ...(options.acceptInsecureCerts || certificateProxy !== undefined
            ? { acceptInsecureCerts: true }
            // A context inherits the session's setting unless it states one, and a launch may have set the session's
            : state.options.acceptInsecureCerts === true
            ? { acceptInsecureCerts: false }
            : {}),
          ...(Option.isSome(options.proxy)
            ? { proxy: bidiProxy(options.proxy.value) }
            : certificateProxy !== undefined
            ? {
              // Firefox refuses a PAC proxy for a user context, and sends TLS straight to an sslProxy given alone,
              // so all of the context's traffic goes to the certificate proxy, which forwards plain HTTP as it is
              proxy: {
                proxyType: "manual",
                httpProxy: `127.0.0.1:${certificateProxy}`,
                sslProxy: `127.0.0.1:${certificateProxy}`,
                noProxy: []
              }
            }
            // A context without a proxy would take the one a launch gave the session
            : state.options.proxy !== undefined
            ? { proxy: { proxyType: "direct" as const } }
            : {})
        })).pipe(Effect.onError((cause) =>
          Effect.sync(() => {
            const error = Option.getOrUndefined(Cause.findErrorOption(cause))
            // Only local encode failure or a definite pre-creation refusal proves no context exists.
            // A lost/undecodable reply, interruption or unknown remote error may follow successful creation.
            if (
              error instanceof Protocol.ProtocolError &&
              (error.reason._tag === "Encode" || error.reason._tag === "Unsupported" ||
                (error.reason._tag === "Rejected" && error.reason.reason === "InvalidArgument"))
            ) settle(false)
          })
        ))
      )
      const entry: ContextEntry = {
        ...(options.requestTiming ? { requestTiming: true } : {}),
        ...(options.requestSizes ? { requestSizes: true } : {}),
        id: state.ids.userContext(),
        bidi: userContext,
        removing: false,
        proxyUsed: state.contextsByBidi.get(userContext)?.proxyUsed ?? false,
        proxy: Option.getOrUndefined(options.proxy)
      }
      state.contexts.set(entry.id, entry)
      state.contextsByBidi.set(userContext, entry)
      // Announce before setup: any pages observed during setup must have a known parent context.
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
      // Seed only this context; every failure, including interruption, attempts rollback under a fresh budget.
      yield* Effect.gen(function*() {
        if (entry.proxy?.credentials !== undefined) {
          const { intercept } = yield* Kit.protocol(
            state.send(Network.addIntercept({ phases: ["authRequired"] }))
          )
          entry.proxyIntercept = intercept
          entry.proxyAttempts = new Set()
        }
        yield* Kit.protocol(applyKind(state, "Viewport", { _tag: "UserContext", context: entry.id }))
      }).pipe(
        restore,
        Effect.onError(() =>
          Cleanup.report(
            Cleanup.bounded(removeUserContext(state, entry.id)).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  settle(entry.proxyUsed === true || state.contexts.has(entry.id))
                })
              ),
              // Unremoved, the context is released: listed as one the connection observes, delivered in the
              // connection's scope so the rollback's budget doesn't wait on the fold
              Effect.tapError(() =>
                Effect.sync(() =>
                  state.buffer.start(
                    state.buffer.run(() => state.buffer.emit({ _tag: "UserContextReleased", context: entry.id }))
                  )
                )
              )
            ),
            `BiDi context ${entry.id} initialization rollback could not confirm removal`
          )
        )
      )
      settle(true)
      return entry.id
    })
  ).pipe(Effect.onError(() => Effect.sync(() => settle(true))))
})

/** Whether a removal ended with no answer: interrupted, or no reply in time. */
const unanswered = (cause: Cause.Cause<unknown>) =>
  Cause.hasInterrupts(cause) || Option.exists(Cause.findErrorOption(cause), Cleanup.noReply)

export const removeUserContext = Effect.fnUntraced(function*(state: State, id: UserContext.Id) {
  const context = yield* contextOf(state, id)
  if (context.bidi === "default") {
    return yield* Effect.fail(
      Kit.unsupported("removeDefaultContext", "The default context exists for the whole connection")
    )
  }
  // A removal under way reports the context's end
  if (context.removing) return
  return yield* Effect.gen(function*() {
    if (context.removing) return
    context.removing = true
    // Its observer, which turns scripts off in its new tabs, goes with it
    if (state.systemAccess._tag === "Present") {
      yield* Cleanup.report(
        Cleanup.bounded(Kit.protocol(SystemAccess.observe(state, state.systemAccess.chrome, context.bidi, false))),
        "Firefox's scripts-off observer for a removed context could not be removed"
      )
    }
    yield* Kit.protocol(state.send(BrowserBidi.removeUserContext({ userContext: context.bidi })))
    // Firefox answers once the context's tabs are gone, but a page that takes its window with it reports its
    // `contextDestroyed` only after the reply, once the window has closed. The events observed so far are folded,
    // and the context's pages still open in the model are ended below
    yield* state.root().drainObserved
    context.proxyAttempts?.clear()
    context.proxy = undefined
    if (context.proxyIntercept !== undefined) {
      yield* Cleanup.report(
        Cleanup.bounded(Kit.protocol(state.send(Network.removeIntercept({ intercept: context.proxyIntercept })))),
        "Proxy authentication interceptor removal could not be confirmed"
      )
      context.proxyIntercept = undefined
    }
    yield* state.buffer.run(() => {
      // A successful removal confirms every page ended, even if no separate destruction event was observed.
      for (const page of Array.from(state.navigables.values())) {
        if (page.context === context && page.parent === undefined) {
          // Its recordings are stopped too, which Firefox still finishes after the page is gone
          Capture.pageEnded(state, page.bidi)
          removeNavigable(
            state,
            page,
            new L1Target.PageClosed({ by: "userContextRemoved" }),
            "bidi:browser.removeUserContext"
          )
        }
      }
      state.contexts.delete(id)
      state.contextsByBidi.delete(context.bidi)
      state.buffer.emit({ _tag: "UserContextRemoved", context: id })
    })
  }).pipe(
    // Taken back before the lock is released, for the commands waiting to learn whether the context goes
    Effect.onError(() => Effect.sync(() => void (context.removing = false))),
    contextLock(context).withPermits(1),
    Effect.onError((cause) =>
      Effect.gen(function*() {
        // As the connection closes, a removal interrupted or never answered is of a browser that answers nothing,
        // and recovering would hold the teardown for it. One Firefox refused is recovered from: it is answering,
        // and an attached one keeps the context, where a viewport released during the removal would stay
        if (state.cleanupScope.state._tag === "Closed" && unanswered(cause)) return
        if (Option.exists(Cause.findErrorOption(cause), Cleanup.sessionEnded)) return
        if (state.contexts.get(id) === context) {
          const scope: Adapter.DeclarationScope = { _tag: "UserContext", context: id }
          yield* recoverViewport(state, scope)
          yield* recoverScripts(state, scope)
        }
      })
    )
  )
})

/**
 * Opens a blank tab, in the default user context, in the window of `page`, so the window outlives the page and its
 * user context. The blank tab is dropped if held back once its own creation answers; other contexts held back are
 * folded once no creation is unanswered. To run uninterruptibly, `restore` letting the command be interrupted, so
 * what it counts is always uncounted.
 */
const openBlank = (state: State, page: BrowsingContext.BrowsingContext, restore: Restore) =>
  Effect.suspend(() => {
    const windows = Windows.of(state)
    windows.pending++
    const answered = Deferred.makeUnsafe<void>()
    windows.creating.add(answered)
    return restore(state.send(
      BrowsingContext.create({
        type: "tab",
        referenceContext: page,
        background: true,
        // Firefox puts a tab in its reference context's user context unless told otherwise
        userContext: Windows.blankUserContext as BrowserBidi.UserContext
      })
    )).pipe(
      // It is known at once, and dropped if held back: other creations may still be unanswered when it ends
      Effect.tap((created) =>
        state.buffer.run(() => {
          windows.blanks.add(created.context)
          const at = windows.parked.findIndex((parked) => parked.info.context === created.context)
          if (at === -1) return
          windows.parked.splice(at, 1)
          Preloads.forget(state, created.context)
        })
      ),
      Effect.ensuring(
        Effect.suspend(() => {
          windows.creating.delete(answered)
          Deferred.doneUnsafe(answered, Effect.void)
          windows.pending--
          if (windows.pending > 0) return Effect.void
          return state.buffer.run(() => {
            for (const { adopted, at, info, listed } of windows.parked.splice(0)) {
              const add = () => {
                const navigable = addTree(state, info, adopted)
                if (navigable !== undefined && navigable.parent === undefined) state.buffer.later(applyCache(state))
              }
              // Not the blank tab, and listed by no tree, it may be a preload: a tree settles it, as one held by its own
              // announcement is
              if (listed) {
                Preloads.releaseParked(state, info.context, add)
              } else if (!Preloads.park(state, info, at, add, () => state.buffer.later(settlePreloads(state)))) {
                Preloads.releaseParked(state, info.context, add)
              }
            }
          })
        })
      )
    )
  })

export const createPage = (state: State, id: UserContext.Id) => state.setupWait.creating(id)(newPage(state, id))

const newPage = Effect.fnUntraced(function*(state: State, id: UserContext.Id) {
  const context = yield* contextOf(state, id)
  // A window of its own, as Chromium's pages are (QUIRKS.md, Q70): a tab behind another renders about once a
  // second, too seldom to act on, and a window keeps rendering whichever page came last (Q71). An idle window,
  // whose page closed, in any user context, is reused: the page opens as a tab in front of its blank tab, alone there but for it
  const windows = Windows.of(state)
  const blank = Windows.take(state)
  const created = yield* Kit.protocol(
    state.send(
      blank === undefined
        ? BrowsingContext.create({ type: "window", userContext: context.bidi })
        : BrowsingContext.create({
          type: "tab",
          userContext: context.bidi,
          referenceContext: blank as BrowsingContext.BrowsingContext,
          background: false
        })
    )
  )
  windows.pages.set(created.context, blank)
  // The context was announced before the reply; it is folded once this returns
  yield* state.root().drainObserved
  // Held back as a possible blank tab of a close under way, it is the page's: the reply says so
  yield* state.buffer.run(() => {
    const at = windows.parked.findIndex((parked) => parked.info.context === created.context)
    if (at !== -1) {
      const { adopted, info } = windows.parked.splice(at, 1)[0]!
      Preloads.releaseParked(state, info.context, () => {
        addTree(state, info, adopted)
      })
    }
  })
  // Held back as a possible preload, it is a tab: the reply says so. Its recorded events are folded in the worker,
  // or its adopting snapshot completes before returning
  yield* Preloads.listed(state, created.context)
  const navigable = state.navigables.get(created.context)
  if (navigable === undefined) {
    return yield* Effect.fail(Kit.gone({ _tag: "Browser" }, new L1Target.Vanished({})))
  }
  // Its cache setting is in place before the caller's first navigation. Firefox answers a page's own setting sent
  // while the create command runs, and then gives a new tab the session's as its top-level browsing context attaches
  // again before the command answers, so a setting of its own is sent again now
  state.cache.pages.delete(created.context)
  yield* Kit.protocol(applyCache(state))
  // In a user context with scripts off, the page is returned once Firefox's switch is confirmed off on it, and a
  // switch found on is the defect naming it
  if (navigable.confirmation !== undefined) {
    yield* Deferred.await(navigable.confirmation)
    if (navigable.removed) return yield* Effect.fail(Kit.gone({ _tag: "Browser" }, new L1Target.Vanished({})))
  }
  return navigable.id
})

/**
 * Whether closing `page` would leave the browser without a tab, by a tree's `contexts`: every top-level context in
 * every window and user context counts, the ones Strider never adopted included, but those whose close is under way.
 * A closing page whose window keeps a tab counts, since that tab takes its place, one created since the tree was read
 * included.
 */
const lastTab = (
  state: State,
  page: BrowsingContext.BrowsingContext,
  contexts: ReadonlyArray<BrowsingContext.Info>
): boolean =>
  contexts.every((info) => {
    if (info.context === page) return true
    if (Windows.leavesTab(state, info.context)) return false
    const other = state.navigables.get(info.context)
    return other !== undefined && (
      other.closing !== undefined ||
      other.closePreparing === true ||
      (other.promptPreparing ?? 0) > 0 ||
      other.closeRequested !== undefined
    )
  })

const isFrameGone = (error: unknown): boolean =>
  Cleanup.sessionEnded(error) || (
    error instanceof Protocol.ProtocolError &&
    error.reason._tag === "Rejected" &&
    error.reason.reason === "NoSuchFrame"
  )

const closeGone = (state: State, navigable: NavigableEntry, error?: Protocol.ProtocolError): Adapter.AdapterError =>
  Kit.gone(
    { _tag: "Page", id: navigable.id },
    state.endedPages.get(navigable.id) ??
      Kit.sessionEndReason(state, error) ??
      closingReason(state, navigable) ??
      new L1Target.Vanished({})
  )

const closeProtocol = <A>(
  state: State,
  navigable: NavigableEntry,
  effect: Effect.Effect<A, Protocol.ProtocolError>
): Effect.Effect<A, Adapter.AdapterError> =>
  Effect.mapError(effect, (error) => isFrameGone(error) ? closeGone(state, navigable, error) : Kit.protocolError(error))

const hasCloseActivity = (navigable: NavigableEntry): boolean =>
  navigable.closeRequested !== undefined ||
  navigable.closing !== undefined ||
  navigable.closePreparing === true ||
  navigable.closeConfirmed === true ||
  (navigable.promptPreparing ?? 0) > 0

type Restore = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>

const reclaimBlank = (state: State, navigable: NavigableEntry): Effect.Effect<void> => {
  const blank = Windows.refused(state, navigable.bidi)
  return blank === undefined ? Effect.void : Effect.ignore(Cleanup.bounded(Windows.close(state, blank)))
}

const prepareClose = (
  state: State,
  navigable: NavigableEntry
): Effect.Effect<void, Protocol.ProtocolError> =>
  // Uninterruptible but for the browser's commands and the wait for another close's mark: what a close marks or
  // counts is cleared however it ends, and an answered blank tab is always entered
  Effect.uninterruptibleMask((restore) => prepareBlank(state, navigable, restore))

const prepareBlank = (
  state: State,
  navigable: NavigableEntry,
  restore: Restore
): Effect.Effect<void, Protocol.ProtocolError> => {
  const windows = Windows.of(state)
  // Marks the page as adding its tab as it is called, so the decision and the mark are one step
  const addBlank = (last: boolean) => {
    const added = Deferred.makeUnsafe<void>()
    windows.adding.set(navigable.bidi, added)
    const done = () => {
      if (windows.adding.get(navigable.bidi) === added) windows.adding.delete(navigable.bidi)
      Deferred.doneUnsafe(added, Effect.void)
    }
    return openBlank(state, navigable.bidi, restore).pipe(
      Effect.flatMap((created) => {
        if (navigable.removed) {
          done()
          if (windows.ending) return restore(Windows.close(state, created.context))
          const excess = Windows.idle(state, created.context)
          return restore(Effect.forEach(excess, (blank) => Windows.close(state, blank), {
            concurrency: "unbounded",
            discard: true
          }))
        }
        windows.pages.set(navigable.bidi, created.context)
        windows.added.add(navigable.bidi)
        if (last) windows.last.add(navigable.bidi)
        done()
        return Effect.void
      }),
      Effect.ensuring(Effect.sync(done))
    )
  }
  // A page alone in a window Strider opened leaves the window idle for the next page, kept by a blank tab, unless
  // Strider is disconnecting. Any other page, as a launched browser's first tab or an attached browser's, gets a
  // blank tab too when it is the browser's last tab: Firefox answers the close of its last tab with success and
  // keeps the tab, so its end would never come (the case is unspecified, w3c/webdriver-bidi#187). Its window is
  // then idle, like one Strider opened. No close waits for another page's: a close decides and marks its page as
  // adding a tab in one step (`adding`), so a page and a popup in its window closing together add one between them,
  // since each sees the other's close or its mark (`lastTab`). The page's own close is sent once its tab exists. A
  // count or a blank tab that fails fails the close, which isn't sent
  const decide = (
    count: ReadonlyArray<BrowsingContext.Info> | undefined
  ): Effect.Effect<void, Protocol.ProtocolError> => {
    if (navigable.removed || windows.ending) return Effect.void
    // Another close of the page is adding its tab: once it has, or has failed to, decide again
    const adding = windows.adding.get(navigable.bidi)
    if (adding !== undefined) return Effect.andThen(restore(Deferred.await(adding)), prepare)
    if (Windows.owes(state, navigable.bidi)) return addBlank(false)
    if (windows.pages.has(navigable.bidi)) return Effect.void
    if (count === undefined) {
      return Effect.flatMap(
        restore(state.send(BrowsingContext.getTree({ maxDepth: 0 }))),
        ({ contexts }) => decide(contexts)
      )
    }
    return lastTab(state, navigable.bidi, count) ? addBlank(true) : Effect.void
  }
  const prepare: Effect.Effect<void, Protocol.ProtocolError> = Effect.suspend(() => decide(undefined))
  return prepare
}

export const closePage = Effect.fnUntraced(
  function*(state: State, id: L1Target.NavigableId, options: Adapter.ClosePage) {
    const navigable = yield* navigableById(state, id)
    if (options.runBeforeUnload) {
      if (navigable.closeConfirmed) return
      const requested = new L1Target.PageClosed({ by: "command", reason: options.reason })
      const reclaimIfIdle = (cause: Cause.Cause<Protocol.ProtocolError>) =>
        Effect.suspend(() =>
          navigable.removed ||
            Option.exists(Cause.findErrorOption(cause), isFrameGone) ||
            hasCloseActivity(navigable)
            ? Effect.void
            : reclaimBlank(state, navigable)
        )
      navigable.promptPreparing = (navigable.promptPreparing ?? 0) + 1
      let preparing = true
      const finishPreparing = () => {
        if (!preparing) return
        preparing = false
        const remaining = (navigable.promptPreparing ?? 1) - 1
        navigable.promptPreparing = remaining > 0 ? remaining : undefined
      }
      yield* closeProtocol(
        state,
        navigable,
        prepareClose(state, navigable).pipe(
          Effect.ensuring(Effect.sync(finishPreparing)),
          Effect.onError(reclaimIfIdle)
        )
      )
      if (navigable.closeConfirmed) return
      if (navigable.removed) return yield* Effect.fail(closeGone(state, navigable))
      addCloseRequest(navigable, requested)
      const close = state.send(
        BrowsingContext.close({ context: navigable.bidi, promptUnload: true })
      ).pipe(
        Effect.onError((cause) =>
          Effect.suspend(() => {
            removeCloseRequest(navigable, requested)
            return reclaimIfIdle(cause)
          })
        )
      )
      // With a beforeunload prompt, the reply waits on the prompt's decision, so the close is started apart and the
      // context's end reports it
      state.buffer.start(close)
      return
    }
    yield* closeLock(navigable).withPermits(1)(Effect.gen(function*() {
      if (navigable.closeConfirmed) return
      const live = yield* navigableById(state, id)
      const closing = new L1Target.PageClosed({ by: "command", reason: options.reason })
      live.closePreparing = true
      const undo = Effect.fnUntraced(function*(cause: Cause.Cause<unknown>) {
        live.closePreparing = undefined
        if (live.closing === closing) live.closing = undefined
        if (Option.exists(Cause.findErrorOption(cause), isFrameGone)) return
        if (!live.removed && !hasCloseActivity(live)) yield* reclaimBlank(state, live)
        if (!live.removed) {
          const scope: Adapter.DeclarationScope = { _tag: "Page", page: live.id }
          yield* recoverViewport(state, scope)
          yield* recoverScripts(state, scope)
        }
      })
      yield* closeProtocol(
        state,
        live,
        prepareClose(state, live).pipe(Effect.onError((cause) => Effect.ignore(undo(cause))))
      )
      if (live.removed) {
        live.closePreparing = undefined
        return yield* Effect.fail(closeGone(state, live))
      }
      live.closing = closing
      live.closePreparing = undefined
      // A forced close has no prompt to wait on, and returns once Firefox answers it
      yield* closeProtocol(
        state,
        live,
        state.send(BrowsingContext.close({ context: live.bidi, promptUnload: false })).pipe(
          Effect.onError((cause) => undo(cause))
        )
      )
      live.closeConfirmed = true
    }))
  }
)

export const activatePage = (state: State, id: L1Target.NavigableId) =>
  navigableById(state, id).pipe(
    Effect.flatMap((navigable) =>
      Kit.protocol(state.send(BrowsingContext.activate({ context: navigable.bidi }))).pipe(
        reportingGone(state, navigable.page, true)
      )
    )
  )

/**
 * Collects garbage through `TestUtils.gc()` in every frame of the page, since a frame of another origin runs in a
 * process, and a heap, of its own: WebDriver BiDi has no command for it. A frame without `TestUtils`, in a Firefox
 * started without the pref or where the page's script removed it, fails the call, unless it ended meanwhile.
 */
export const collectGarbage = Effect.fnUntraced(function*(state: State, id: L1Target.NavigableId) {
  const page = yield* navigableById(state, id)
  const frames: Array<NavigableEntry> = []
  const visit = (navigable: NavigableEntry) => {
    if (navigable.removed) return
    frames.push(navigable)
    navigable.children.forEach(visit)
  }
  visit(page)
  for (const frame of frames) {
    const reply = yield* Kit.protocol(state.send(Script.evaluate({
      expression: "typeof TestUtils === 'object' && TestUtils !== null ? TestUtils.gc().then(() => true) : false",
      target: { context: frame.bidi },
      awaitPromise: true,
      resultOwnership: "none"
    }))).pipe(
      reportingGone(state, page, frame === page),
      Effect.catch((error) => frame === page || !frame.removed ? Effect.fail(error) : Effect.succeed(undefined))
    )
    // A frame that ended meanwhile has no heap left to collect; every other frame's answer counts
    if (reply === undefined || (frame !== page && frame.removed)) continue
    if (reply.type === "exception") {
      return yield* Effect.fail(
        new Adapter.AdapterError({
          reason: new Reason.BackendFailure({
            kind: "Rejected",
            method: "TestUtils.gc",
            hint: `a frame's TestUtils.gc() threw: ${reply.exceptionDetails.text}`
          })
        })
      )
    }
    if (reply.result.type !== "boolean" || !reply.result.value) {
      return yield* Effect.fail(Kit.unsupported(
        "page.collectGarbage",
        `a frame of the page has no TestUtils global to collect garbage with: Firefox gives it to windows only with the pref ${
          Object.keys(FirefoxLauncher.testUtilsPrefs)[0]
        }, which Strider's launches set, and a page's script can remove it`
      ))
    }
  }
})

const downloadOf = (state: State, id: Download.Id) =>
  Kit.lookup(state.ids, state.downloadsById, id, () => Kit.ended({ _tag: "Download", id }))

export const downloadPath = (state: State, id: Download.Id) =>
  Effect.map(downloadOf(state, id), (download) => Option.fromUndefinedOr(download.path))

/**
 * Cancels a download through Firefox's privileged channel, where the launch opened it: one already ended stays as
 * it ended, and BiDi's `downloadEnd` reports the cancel. A download Firefox doesn't list exactly once, by its tab,
 * URL, start time and the folder Strider set, fails as `BackendFailure` and nothing is canceled.
 */
export const cancelDownload = (state: State, id: Download.Id) =>
  Effect.flatMap(downloadOf(state, id), (download) => {
    const access = state.downloadAccess
    if (access._tag !== "Present") {
      return Effect.fail(Kit.unsupported("downloads.cancel", SystemAccess.cancelHint(access)))
    }
    if (download.ended) return Effect.void
    const refused = (hint: string) =>
      Effect.fail(
        new Adapter.AdapterError({
          reason: new Reason.BackendFailure({ kind: "Rejected", method: "Download.finalize", hint })
        })
      )
    if (download.folder === undefined) {
      return refused(
        "the download has no folder Strider set, so Firefox's download list can't tell it from another; nothing was canceled"
      )
    }
    return Kit.protocol(
      SystemAccess.cancelDownload(state, access.chrome, {
        context: download.context,
        url: download.url,
        timestamp: download.timestamp,
        folder: download.folder
      })
    ).pipe(Effect.flatMap((result) => {
      if (result.type === "exception") {
        return Effect.die(new Error(`Firefox's Download.finalize threw ${result.exceptionDetails.text}`))
      }
      const answer = result.result.type === "string" ? result.result.value : result.result.type
      return answer === "canceled" || answer === "ended"
        ? Effect.void
        : refused(
          `${answer} downloads in Firefox's download list match its tab, URL, folder and start time, where one should; nothing was canceled`
        )
    }))
  })
