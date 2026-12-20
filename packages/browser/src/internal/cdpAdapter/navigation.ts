/**
 * Frames, documents and navigations on CDP: the `Page` domain's events, and the commands that navigate.
 *
 * Outcomes are reported only on affirmative evidence (PROTOCOL.md, CDP specifics): a navigation's id is reserved by
 * its `Page.frameStartedNavigating`, which matches a command's navigation by URL, and keyed by that event's loader
 * id. `Page.navigate`'s reply isn't bound to it: its loader id is read only to tell a command that never started a
 * navigation from one whose error page commits. A same-document navigation is correlated by frame and order.
 */
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Page from "../../cdp/Page.ts"
import type * as L2Page from "../../Page.ts"
import type * as PageNavigation from "../../PageNavigation.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as Reason from "../../Reason.ts"
import * as L1Target from "../../Target.ts"
import * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as Urls from "../urls.ts"
import { frameUrl, initiatedAs, isSameDocument } from "./mapping.ts"
import { emptyErrorStatus, endLeftDocument } from "./network.ts"
import { reportReadiness } from "./responses.ts"
import { canRestore, type Event, frameById, type FrameEntry, frameOf, pageOf, placement, type State } from "./state.ts"
import { restoreWorkers } from "./targets.ts"
import { addFrame, commit, endNavigation, removeFrame, startNavigation } from "./tree.ts"

// ── Events ────────────────────────────────────────────────────────────────────────────────────────────────

const restoredTraversal = (frame: FrameEntry, url: string, mainContextUniqueId: string | undefined) => {
  const traversals = Array.from(frame.navigations.values()).filter(canRestore)
  const normalized = Kit.normalize(url)
  // A context can be reported after a competing start, so it can only distinguish traversals to the restored URL.
  // A sole traversal that never had a competitor may have started at a different URL.
  const candidates = traversals.length === 1 && traversals[0]?.replacement === undefined
    ? traversals
    : traversals.filter((pending) => Kit.normalize(pending.url) === normalized)
  const observed = mainContextUniqueId === undefined
    ? []
    : candidates.filter((pending) => pending.incomingMainContext === mainContextUniqueId)
  if (observed.length > 0) return observed.length === 1 ? observed[0] : undefined

  // A session can lack the old document or the context announcement. A URL can then identify only a unique match.
  const [fallback] = candidates
  return candidates.length === 1 && (mainContextUniqueId === undefined || fallback?.incomingMainContext === undefined)
    ? fallback
    : undefined
}

export const register = (handlers: Kit.Handlers<Event>) =>
  handlers
    .on(Page.frameAttached, (params, { state, target }) => {
      if (target === undefined || state.frames.has(params.frameId)) return
      const parent = state.frames.get(params.parentFrameId)
      if (parent === undefined) return
      const frame = addFrame(state, params.frameId, parent, target)
      commit(
        state,
        frame,
        { loaderId: `initial:${frame.frameId}`, url: "about:blank", origin: "null" },
        () => ({ _tag: "InitialBlank" }),
        undefined,
        "cdp:Page.frameAttached"
      )
    })
    .on(Page.frameDetached, (params, { state }) => {
      const frame = state.frames.get(params.frameId)
      if (frame === undefined || params.reason === "swap") return
      removeFrame(state, frame, new L1Target.FrameDetached({}), "cdp:Page.frameDetached")
    })
    .on(Page.frameStartedNavigating, (params, { state }) => {
      const frame = state.frames.get(params.frameId)
      if (frame === undefined) return
      startNavigation(
        state,
        frame,
        params.loaderId,
        params.url,
        initiatedAs(params.navigationType),
        isSameDocument(params.navigationType)
      )
    })
    .on(Page.frameStoppedLoading, (params, { state }) => {
      const frame = state.frames.get(params.frameId)
      if (frame === undefined) return
      // A frame stops loading once no navigation request is left on it, so one a newer navigation replaced has
      // already ended. A document request aborted before any response, as for a URL whose scheme the browser
      // won't load, then ended its navigation. A download is decided from a response, so it isn't one of these.
      // An error status with no body whose error page never committed ended its navigation too
      for (const navigation of Array.from(frame.navigations.values())) {
        if (navigation.sameDocument || navigation.failed === undefined) continue
        if (navigation.failed === "net::ERR_ABORTED" && navigation.responded) continue
        endNavigation(
          state,
          navigation,
          { _tag: "Failed", error: navigation.failed, errorDocument: Option.none() },
          "cdp:Page.frameStoppedLoading"
        )
      }
    })
    .on(Page.frameNavigated, (params, { state, target }) => {
      if (target === undefined) return
      const f = params.frame
      const url = frameUrl(f)
      let frame = state.frames.get(f.id)
      if (frame === undefined) {
        const parent = frameOf(state, f.parentId)
        if (parent === undefined) return
        frame = addFrame(state, f.id, parent, target)
      }
      // The document the frame leaves takes its unfinished load with it
      const left = frame.document?.loaderId
      if (left !== undefined && left !== f.loaderId) endLeftDocument(state, frame, left)
      const errorPage = f.url.startsWith("chrome-error://")
      // The error page of a navigation that already failed: its document, not a navigation of its own, which
      // would replace one started since
      const failed = errorPage ? frame.failed.get(f.loaderId) : undefined
      frame.failed.clear()
      if (failed !== undefined) {
        commit(
          state,
          frame,
          { loaderId: f.loaderId, url, origin: f.securityOrigin, name: f.name },
          () => ({ _tag: "ErrorPage", navigation: failed.id }),
          failed,
          "cdp:Page.frameNavigated"
        )
        return
      }
      const restored = params.type === "BackForwardCacheRestore"
      const previous = state.documentsByLoader.get(f.loaderId)
      const mainContextUniqueId = previous?.frame === frame ? previous.mainContextUniqueId : undefined
      // A restore commits under the restored document's loader id, not the traversal's. A commit with no start
      // seen, such as a tab's startup navigation that started before the frame tree was read, is no evidence that it
      // replaced the navigations in flight, nor that it is a command's
      const navigation = state.navigations.get(f.loaderId) ??
        (restored ? restoredTraversal(frame, url, mainContextUniqueId) : undefined) ??
        startNavigation(state, frame, f.loaderId, url, "crossDocument", false, false)
      // Chromium shows an error status with no body as an error page, where Firefox and WebKit commit the empty
      // body: it is the response's document. It keeps the error page's URL, whose opaque origin is the one the
      // document has, so nothing reads the response's origin's storage in it
      const emptyStatus = errorPage && emptyErrorStatus(navigation)
      const document = commit(
        state,
        frame,
        { loaderId: f.loaderId, url, origin: f.securityOrigin, name: f.name },
        (navigation) =>
          restored && previous !== undefined
            ? { _tag: "Restored", navigation: navigation!.id, from: previous.id }
            : errorPage && !emptyStatus
            ? { _tag: "ErrorPage", navigation: navigation!.id }
            : { _tag: "Navigation", navigation: navigation!.id },
        navigation,
        "cdp:Page.frameNavigated"
      )
      endNavigation(
        state,
        navigation,
        errorPage && !emptyStatus
          ? { _tag: "Failed", error: navigation.failed ?? "error page", errorDocument: Option.some(document.id) }
          : restored
          ? { _tag: "Restored", document: document.id }
          : { _tag: "Committed", document: document.id, response: Option.fromUndefinedOr(navigation.documentHop) },
        "cdp:Page.frameNavigated",
        restored ? restoreWorkers(state, target, document) : undefined
      )
    })
    .on(Page.navigatedWithinDocument, (params, { state }) => {
      const frame = state.frames.get(params.frameId)
      const document = frame?.document
      if (frame === undefined || document === undefined) return
      const via = params.navigationType === "fragment" ? "fragment" : "historyApi"
      let navigation = [...frame.navigations.values()].find((navigation) =>
        navigation.sameDocument && Kit.normalize(navigation.url) === Kit.normalize(params.url)
      )
      if (navigation === undefined) {
        navigation = startNavigation(
          state,
          frame,
          `same:${frame.frameId}:${params.url}:${Math.random()}`,
          params.url,
          via,
          true
        )
      }
      document.url = params.url
      state.buffer.emit({
        _tag: "DocumentUrlChanged",
        document: document.id,
        url: Urls.reported(params.url),
        navigation: navigation.id,
        via
      })
      endNavigation(
        state,
        navigation,
        { _tag: "SameDocument", document: document.id, via },
        "cdp:Page.navigatedWithinDocument"
      )
    })
    .on(Page.documentOpened, (params, { state }) => {
      const document = state.frames.get(params.frame.id)?.document
      if (document === undefined) return
      document.generation++
      // `document.open()` starts the document loading again, and it reports its lifecycle anew
      document.readiness = undefined
      document.pendingReadiness = undefined
      state.buffer.emit({ _tag: "DocumentOpened", document: document.id, generation: document.generation })
    })
    .on(Page.lifecycleEvent, (params, { state }) => {
      const frame = state.frames.get(params.frameId)
      const document = frame?.document
      if (document === undefined) return
      if (document.loaderId?.startsWith("initial:") && params.name === "init") {
        state.documentsByLoader.delete(document.loaderId)
        document.loaderId = params.loaderId
        state.documentsByLoader.set(params.loaderId, document)
      }
      if (document.loaderId !== params.loaderId) return
      const readiness = params.name === "DOMContentLoaded"
        ? "interactive"
        : params.name === "load"
        ? "complete"
        : undefined
      // `Page.setLifecycleEventsEnabled` replays the events a document already had, so a resync reports a loaded
      // document's `DOMContentLoaded` again: a fact that doesn't move the document forward is dropped
      if (readiness === undefined || document.readiness === "complete" || document.readiness === readiness) return
      document.readiness = readiness
      reportReadiness(state, document, readiness)
    })

// ── Operations ────────────────────────────────────────────────────────────────────────────────────────────

// Chromium says a page isn't attached for a moment while it swaps documents, as just after a navigation commits
// (recorded 2026-10-20); a command refused for that never ran, so it is sent again as the refusal comes back, with
// no delay of ours: the browser's answers pace it. After a commit the moment is a fraction of a millisecond; a
// back/forward-cache restore's is longer (QUIRKS.md, Q6)
export const whileSwapping = <A>(effect: Effect.Effect<A, Protocol.ProtocolError>) =>
  effect.pipe(Effect.retry({
    while: (error) =>
      error.reason._tag === "Rejected" && error.reason.reason === "Unrecognized" &&
      error.reason.description === "Not attached to an active page",
    times: 10_000
  }))

/** CDP's names for the `Referrer-Policy` header's policies. */
const referrerPolicies: Record<L2Page.ReferrerPolicy, Page.ReferrerPolicy> = {
  "no-referrer": "noReferrer",
  "no-referrer-when-downgrade": "noReferrerWhenDowngrade",
  origin: "origin",
  "origin-when-cross-origin": "originWhenCrossOrigin",
  "same-origin": "sameOrigin",
  "strict-origin": "strictOrigin",
  "strict-origin-when-cross-origin": "strictOriginWhenCrossOrigin",
  "unsafe-url": "unsafeUrl"
}

/**
 * The WebUI pages that take Chromium down when a context the browser created over CDP navigates to them, the list
 * Playwright keeps for the same crash (microsoft/playwright#41935). An off-the-record profile disallows them, so
 * Chromium sends the navigation to the original profile, and when the profile was created by
 * `Target.createBrowserContext` the browser segfaults before it replies.
 */
const crashingWebUiHosts = new Set(["apps", "extensions", "help", "history", "password-manager", "settings"])

/**
 * The crashing WebUI host `url` names, in any spelling Chromium reads as one: any case, `chrome:` with any number
 * of slashes or backslashes, one `view-source:` prefix, tabs and newlines anywhere, surrounding spaces or controls,
 * userinfo, a single trailing port, valid or not, and a host that maps to one of them, as fullwidth or escaped
 * letters and soft hyphens do. A nested `view-source:` isn't one (Chromium opens `about:blank`), nor is an
 * authority whose host still holds a colon or brackets after stripping that port (Chromium rejects it as invalid).
 */
export const crashingWebUiHost = (url: string): string | undefined => {
  // The URL parser removes tabs and newlines anywhere, and trims controls and spaces at either end, of the URL and
  // of the one a `view-source:` URL shows
  // oxlint-disable-next-line no-control-regex -- URL parsing trims leading and trailing C0 controls and spaces
  const trim = (text: string) => text.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "")
  let rest = trim(url.replace(/[\t\n\r]/g, "")).toLowerCase()
  if (rest.startsWith("view-source:")) rest = trim(rest.slice("view-source:".length))
  const authority = /^chrome:[/\\]*([^/\\?#]*)/.exec(rest)?.[1]
  if (authority === undefined) return undefined
  // Chromium splits a port at the last `:` after any `]` and drops it on `chrome:`, even when it isn't a number,
  // then maps the remaining host as an HTTP URL's host: colons or brackets reject it, escapes decode, and IDNA
  // folds fullwidth letters and removes soft hyphens
  const hostport = authority.slice(authority.lastIndexOf("@") + 1)
  const colon = hostport.lastIndexOf(":")
  const named = colon > hostport.lastIndexOf("]") ? hostport.slice(0, colon) : hostport
  if (/[:[\]]/.test(named)) return undefined
  let host: string
  try {
    host = new URL(`http://${named}/`).hostname
  } catch {
    return undefined
  }
  return crashingWebUiHosts.has(host) ? host : undefined
}

export const navigate = Effect.fnUntraced(function*(
  state: State,
  navigable: L1Target.NavigableId,
  url: string,
  options: Adapter.NavigateOptions
) {
  const frame = yield* frameById(state, navigable)
  // Extra headers that set `Referer` own it: Chromium would send theirs beside a referrer, and send it untrimmed
  // against a policy, cancelling the navigation, so either option is refused before anything is sent
  const headers = state.registry.overrides(placement(frame.page)).get("ExtraHeaders")
  const given = Option.isSome(options.referrer)
    ? "referer"
    : Option.isSome(options.referrerPolicy)
    ? "referrerPolicy"
    : undefined
  if (given !== undefined && headers?._tag === "ExtraHeaders" && "referer" in headers.headers) {
    return yield* Effect.fail(
      new Adapter.AdapterError({
        reason: new Reason.InvalidInput({
          input: given,
          expected: `no ${given} while the page's extra headers set Referer`,
          hint: `the page's extra headers set Referer; remove it from them, or leave out ${given}`
        })
      })
    )
  }
  const webUiHost = frame.page.context.isDefault ? undefined : crashingWebUiHost(url)
  if (webUiHost !== undefined) {
    return yield* Effect.fail(
      new Adapter.AdapterError({
        reason: new Reason.Unsupported({
          capability: `navigation to chrome://${webUiHost}`,
          backend: "Chromium",
          hint: "Chromium exits when a context it created over the protocol opens this page; " +
            "open it in the browser's default context"
        })
      })
    )
  }
  const id = Kit.expect(state.ids, frame.expected, url)
  const reply = yield* Kit.protocol(
    Page.navigate({
      url,
      frameId: frame.frameId as Page.FrameId,
      ...(Option.isSome(options.referrer) ? { referrer: options.referrer.value } : {}),
      ...(Option.isSome(options.referrerPolicy)
        ? { referrerPolicy: referrerPolicies[options.referrerPolicy.value] }
        : {})
    }).pipe(
      Protocol.on(frame.owner.session),
      Effect.map(Option.some),
      // An out-of-process frame navigated back into its parent's process detaches its session before the reply
      // comes: the navigation started, and its events, on the parent's session, report the rest
      Effect.catchIf(
        (error) => error.reason._tag === "SessionEnded" && error.reason.why === "detached",
        () => Effect.succeedNone
      )
    )
  ).pipe(Effect.tapError(() => Effect.sync(() => Kit.unexpect(frame.expected, id))))
  if (Option.isNone(reply)) return id
  if (reply.value.errorText !== undefined && reply.value.loaderId === undefined) {
    // A command that never started a navigation: its id ends at once, with the browser's reason
    yield* Kit.neverStarted(state.buffer, {
      drained: frame.owner.session.drainObserved,
      expectations: frame.expected,
      navigable: frame.id,
      navigation: id,
      url,
      error: reply.value.errorText,
      evidence: "cdp:Page.navigate"
    })
  }
  return id
})

export const reload = Effect.fnUntraced(
  function*(state: State, id: L1Target.NavigableId, options: { readonly ignoreCache: boolean }) {
    const page = yield* pageOf(state, id)
    const frame = state.navigables.get(page.id)!
    const navigation = Kit.expect(state.ids, frame.expected, frame.document?.url ?? "")
    yield* Kit.protocol(
      whileSwapping(Page.reload({ ignoreCache: options.ignoreCache }).pipe(Protocol.on(page.target.session)))
    )
    return navigation
  }
)

export const traverse = Effect.fnUntraced(function*(state: State, id: L1Target.NavigableId, delta: number) {
  const page = yield* pageOf(state, id)
  const frame = state.navigables.get(page.id)!
  const history = yield* Kit.protocol(
    whileSwapping(Page.getNavigationHistory().pipe(Protocol.on(page.target.session)))
  )
  const entry = history.entries[history.currentIndex + delta]
  if (entry === undefined) return Option.none<PageNavigation.Id>()
  const navigation = Kit.expect(state.ids, frame.expected, entry.url)
  yield* Kit.protocol(
    whileSwapping(Page.navigateToHistoryEntry({ entryId: entry.id }).pipe(Protocol.on(page.target.session)))
  )
  return Option.some(navigation)
})
