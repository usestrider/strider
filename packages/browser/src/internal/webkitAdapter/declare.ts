/**
 * Declarations on stock WebKit: overrides, init scripts and intercepts, applied to each target as its gate runs and
 * to every target in scope as they change. What stock WebKit can't apply, the capability table says, and it's
 * refused as it's declared, never ignored.
 */
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as Protocol from "../../protocol/Protocol.ts"
import type * as Automation from "../../webkit-automation-protocol/Automation.ts"
import * as Network from "../../webkit-stock-protocol/Network.ts"
import * as Page from "../../webkit-stock-protocol/Page.ts"
import type * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as DeclarationCleanup from "../declarationCleanup.ts"
import * as Declarations from "../declarations.ts"
import * as Engine from "../engine.ts"
import { refuseWebKitMedia, webKitPreferences } from "../mediaEmulation.ts"
import * as Operation from "../operation.ts"
import * as WebKitAutomation from "../webkitAutomation.ts"
import {
  activateWindow,
  confirmFocus,
  focusedPages,
  focusEmulated,
  pageHandleOf,
  processOfContext,
  resizeWindow,
  scaleOfContext,
  withFocusPermit
} from "./automation.ts"
import { noChallenges, overrideCapability } from "./capabilities.ts"
import * as FileChooser from "./fileChooser.ts"
import * as HostBridge from "./hostBridge.ts"
import {
  type ContextEntry,
  contextOf,
  livePageOf,
  type PageEntry,
  placement,
  reportingGone,
  type State,
  type TargetEntry,
  targetOf
} from "./state.ts"
import * as Viewport from "./viewport.ts"

// ── Applying ──────────────────────────────────────────────────────────────────────────────────────────────

// Where each kind of override is applied: the page, or its targets. Stock WebKit has no Emulation domain: the
// viewport is the window's size, launched, and JavaScript a setting of each target's page, sent as the target is
// configured, so a target that attaches later, as after a process swap, has it too; any other the table says
// stock WebKit can't apply is refused as it's declared. Focus is the system's, given to each page's window
const pageKinds = new Set<Adapter.Override["_tag"]>(["Viewport", "FocusEmulation"])

const applyPageOverride = (
  state: State,
  page: PageEntry,
  kind: Adapter.Override["_tag"],
  override: Adapter.Override | undefined
): Effect.Effect<void, Protocol.ProtocolError | Adapter.AdapterError> => {
  switch (kind) {
    case "Viewport":
      return Effect.gen(function*() {
        const handle = yield* pageHandleOf(state, page)
        const process = yield* processOfContext(state, page.context)
        yield* resizeWindow(state, page, override)
        if (page.ended || page.closing !== undefined) return
        if (override?._tag === "Viewport") yield* Viewport.confirm(process, handle, override)
        else {
          // Restoration without an override uses the saved original viewport.
          const natural = state.naturalViewports.get(page)
          if (natural !== undefined) yield* Viewport.confirm(process, handle, natural)
        }
      })
    default:
      return Effect.void
  }
}

type Sender = <M extends string, P>(
  command: Protocol.Command<M, P, void>,
  refused?: () => void
) => Effect.Effect<void, Protocol.ProtocolError>

/**
 * Writes a group of commands and awaits their replies, during setup later, with the rest of the target's snapshot.
 * Its sender returns once a command is written, and runs `refused` if WebKit answers that command with an error.
 */
export type Stage = (
  write: (send: Sender) => Effect.Effect<void, Protocol.ProtocolError | Adapter.AdapterError>
) => Effect.Effect<void, Protocol.ProtocolError | Adapter.AdapterError>

/** A command's reply, running `refused` if it is WebKit's error. One that never comes leaves the command sent. */
export const unlessRefused = <A>(reply: Effect.Effect<A, Protocol.ProtocolError>, refused?: () => void) =>
  reply.pipe(
    Effect.tapError((error) =>
      error.reason._tag === "Rejected" && refused !== undefined ? Effect.sync(refused) : Effect.void
    )
  )

const sendImmediately = (target: TargetEntry): Stage => (write) =>
  Effect.scoped(Effect.gen(function*() {
    const scope = yield* Effect.scope
    const replies: Array<Effect.Effect<unknown, Protocol.ProtocolError>> = []
    yield* write((command, refused) =>
      Effect.map(target.session.start(command, scope), (reply) => {
        replies.push(unlessRefused(reply, refused))
      })
    )
    const exits = yield* Effect.forEach(replies, Effect.exit, { concurrency: "unbounded" })
    yield* Exit.asVoidAll(exits)
  }))

const applyTargetOverride = (
  target: TargetEntry,
  kind: Adapter.Override["_tag"],
  override: Adapter.Override | undefined,
  on: Sender = Protocol.on(target.session)
): Effect.Effect<void, Protocol.ProtocolError | Adapter.AdapterError> => {
  switch (kind) {
    case "Media": {
      const media = override?._tag === "Media" ? override : undefined
      return Effect.gen(function*() {
        yield* Page.setEmulatedMedia({ media: media === undefined ? "" : Option.getOrElse(media.media, () => "") })
          .pipe(on)
        for (const [feature, preference] of Object.entries(webKitPreferences)) {
          const value = media?.features[feature]
          const mapped = value === undefined ? undefined : preference.values[value]
          yield* Page.overrideUserPreference({
            name: preference.name,
            ...(mapped === undefined ? {} : { value: mapped })
          }).pipe(on)
        }
      })
    }
    case "ExtraHeaders":
      return Network.setExtraHTTPHeaders({
        headers: (override?._tag === "ExtraHeaders" ? override.headers : {}) as Network.Headers
      }).pipe(on)
    case "CacheDisabled":
      return Network.setResourceCachingDisabled({
        disabled: override?._tag === "CacheDisabled" && override.disabled
      }).pipe(on)
    case "JavaScriptEnabled":
      return Page.overrideSetting(
        override?._tag === "JavaScriptEnabled"
          ? { setting: "ScriptEnabled", value: override.enabled }
          : { setting: "ScriptEnabled" }
      ).pipe(on)
    default:
      return Effect.void
  }
}

// One application at a time per target reads the registry and sends its bundle, so an older bundle never lands
// after a newer one
const applyBootstrap = (state: State, target: TargetEntry, on: Sender = Protocol.on(target.session)) =>
  (target.bootstrapLock ??= Semaphore.makeUnsafe(1)).withPermits(1)(writeBootstrap(state, target, on))

const writeBootstrap = Effect.fnUntraced(function*(state: State, target: TargetEntry, on: Sender) {
  const bundles = state.registry.bundles(placement(target.page))
  const main = bundles.get(Declarations.worldKey({ _tag: "Main" }))
  if (main?.hostBridges !== undefined) {
    yield* HostBridge.prepare(state, target, main.hostBridges)
  }
  // In every bootstrapped document of a launched browser's pages, before any script of the page's runs: the
  // constructors and window hooks the engine uses are kept for it, and the inputs whose choosers the browser cancels
  // are queued
  const source =
    (state.automation === undefined ? "" : Engine.keepConstructors + Engine.keepWindow(true) + FileChooser.source) +
    (main?.source ?? "")
  return yield* Page.setBootstrapScript(source === "" ? {} : { source }).pipe(on)
})

// One reconciliation at a time per target reads the registry and what the target has been sent, and writes the
// difference. The permit covers the writes alone, so nothing waits on it for a page to answer
const applyIntercepts = Effect.fnUntraced(function*(
  state: State,
  target: TargetEntry,
  stage: Stage = sendImmediately(target)
) {
  const reconcile = (write: (send: Sender) => Effect.Effect<void, Protocol.ProtocolError>) =>
    stage((send) =>
      (target.interceptLock ??= Semaphore.makeUnsafe(1)).withPermits(1)(
        // A command is recorded as it's written, with nothing between the two
        Effect.uninterruptible(write(send))
      )
    )
  const removal = {}
  yield* reconcile((send) => writeIntercepts(state, target, send, removal))
  // Disabling makes WebKit continue the requests it has paused and forget them, so it's decided once the removals are
  // answered, when every request paused before them has been counted. Only the last to remove a pattern decides: the
  // others' replies say nothing of its removal
  if (target.lastRemoval !== removal) return
  yield* reconcile((send) => disableUnused(state, target, send, removal))
})

const wantedIntercepts = (state: State, target: TargetEntry) => {
  const intercepts = state.registry.intercepts(placement(target.page))
  return new Map(
    [
      ...intercepts.request.map((glob) => ({ url: Declarations.globSource(glob), stage: "request" as const })),
      ...intercepts.response.map((glob) => ({ url: Declarations.globSource(glob), stage: "response" as const }))
    ].map((entry) => [`${entry.stage} ${entry.url}`, entry])
  )
}

const writeIntercepts = Effect.fnUntraced(function*(
  state: State,
  target: TargetEntry,
  send: Sender,
  removal: object
) {
  const wanted = wantedIntercepts(state, target)
  const sent = target.intercepts
  if (sent.size === wanted.size && [...wanted.keys()].every((each) => sent.has(each))) return
  for (const [each, entry] of sent) {
    if (wanted.has(each)) continue
    yield* send(
      Network.removeInterception({ url: entry.url, stage: entry.stage, isRegex: true }),
      () => sent.set(each, entry)
    )
    sent.delete(each)
    target.lastRemoval = removal
  }
  if (wanted.size > 0 && !target.interceptionEnabled) {
    yield* send(Network.setInterceptionEnabled({ enabled: true }), () => {
      target.interceptionEnabled = false
    })
    target.interceptionEnabled = true
  }
  for (const [each, entry] of wanted) {
    if (sent.has(each)) continue
    yield* send(
      Network.addInterception({ url: entry.url, stage: entry.stage, isRegex: true }),
      () => sent.delete(each)
    )
    sent.set(each, entry)
  }
})

/** Stops a target intercepting, if it has no pattern left, none is wanted, and no request is paused. */
const disableUnused = Effect.fnUntraced(function*(state: State, target: TargetEntry, send: Sender, removal: object) {
  if (
    target.lastRemoval !== removal || !target.interceptionEnabled || target.intercepts.size > 0 ||
    wantedIntercepts(state, target).size > 0 || (state.pausedRequests.get(target) ?? 0) > 0
  ) return
  yield* send(Network.setInterceptionEnabled({ enabled: false }), () => {
    target.interceptionEnabled = true
  })
  target.interceptionEnabled = false
})

export const configureTarget = Effect.fnUntraced(function*(
  state: State,
  target: TargetEntry,
  stage: Stage = sendImmediately(target)
) {
  const overrides = state.registry.overrides(placement(target.page))
  yield* stage((on) =>
    Effect.forEach(
      [...overrides].filter(([kind]) => !pageKinds.has(kind)),
      ([kind, override]) => applyTargetOverride(target, kind, override, on),
      { concurrency: "unbounded", discard: true }
    )
  )
  yield* stage((on) => applyBootstrap(state, target, on))
  yield* applyIntercepts(state, target, stage)
})

const pagesInScope = (state: State, scope: Adapter.DeclarationScope) =>
  [...state.pages.values()].filter((page) => !page.ended && Declarations.covers(scope, placement(page)))

const specificity = (scope: Adapter.DeclarationScope) =>
  scope._tag === "Page" ? 2 : scope._tag === "UserContext" ? 1 : 0

/**
 * The contexts whose process a viewport declared in a scope would apply to, under Page > UserContext > Browser
 * precedence: each context's future pages, and each page, the declaration reaches and no narrower viewport holds.
 */
const viewportReaches = (state: State, scope: Adapter.DeclarationScope): ReadonlyArray<ContextEntry> => {
  const narrower = state.registry.all().filter((each) =>
    each.declaration._tag === "Override" && each.declaration.override._tag === "Viewport" &&
    specificity(each.scope) > specificity(scope)
  )
  const reached = (where: Declarations.Placement) =>
    Declarations.covers(scope, where) && !narrower.some((each) => Declarations.covers(each.scope, where))
  return [
    ...(scope._tag === "Page"
      ? []
      : [...state.contexts.values()].filter((context) => reached({ context: context.id }))),
    ...pagesInScope(state, scope).filter((page) => reached(placement(page))).map((page) => page.context)
  ]
}

const targetsOf = (page: PageEntry) =>
  [page.target, page.provisional].filter((target): target is TargetEntry => target !== undefined && !target.ended)

// Every page the scope's emulated focus covers is given focus, and then every emulated page of the browser given
// focus, in every context, is checked, under the browser's focus permit: every context's windows share one display,
// so no page's activation, in any context, falls between another's and the check, and a page that appeared meanwhile
// is checked too. The handles are found first, outside the permit, since a page's setup, which finding its handle
// may wait on, takes the permit itself. Released, a page keeps the focus it was given: there's no taking it back
// short of focusing another
const applyFocus = Effect.fnUntraced(function*(
  state: State,
  scope: Adapter.DeclarationScope,
  written: Written
) {
  const pages = pagesInScope(state, scope).filter((page) => focusEmulated(state, page))
  const handles = new Map<PageEntry, Automation.BrowsingContextHandle>()
  for (const page of pages) {
    yield* written(page, Effect.map(pageHandleOf(state, page), (handle) => void handles.set(page, handle)))
  }
  if (pages.length === 0) return
  yield* withFocusPermit(
    state,
    Effect.gen(function*() {
      for (const [page, handle] of handles) {
        if (page.ended || page.closing !== undefined) continue
        yield* written(
          page,
          Effect.gen(function*() {
            yield* activateWindow(handle, yield* processOfContext(state, page.context))
            page.focusGiven = true
          })
        )
      }
      yield* confirmFocus(state, focusedPages(state))
    })
  )
})

/** The page or context a declaration names, which fails as `Gone` where it has ended. Never waits on a page's setup. */
const liveScope = (state: State, scope: Adapter.DeclarationScope): Effect.Effect<unknown, Adapter.AdapterError> =>
  scope._tag === "Page"
    ? Effect.flatMap(livePageOf(state, scope.page), (page) =>
      // A committed target that ended with no other loading, as a crash leaves it, takes nothing more
      page.target?.ended === true && (page.provisional === undefined || page.provisional.ended)
        ? targetOf(page)
        : Effect.void)
    : scope._tag === "UserContext"
    ? contextOf(state, scope.context)
    : Effect.void

/** Runs a declaration's write to a page, or to one of its targets. */
type Written = (
  page: PageEntry,
  write: Effect.Effect<void, Protocol.ProtocolError | Adapter.AdapterError>,
  target?: TargetEntry
) => Effect.Effect<void, Adapter.AdapterError>

/** Whether a failure says the connection or the model was lost, which is never one page's own end. */
const isLost = (failure: Adapter.AdapterError): boolean =>
  failure.reason._tag === "Protocol"
    ? Kit.isLost(failure.reason.error)
    : failure.reason._tag === "Gone" &&
      (failure.reason.reason._tag === "ConnectionLost" || failure.reason.reason._tag === "ModelUnavailable")

/**
 * A target or page that ended takes nothing more, so it's skipped, unless it's the current target of the page the
 * declaration names, or the connection or the model was lost.
 */
const writing =
  (state: State, scope: Adapter.DeclarationScope, skip: Effect.Effect<void>): Written => (page, write, target) =>
    write.pipe(
      Effect.catch((error) => {
        const failure = error._tag === "AdapterError" ? error : Kit.protocolError(error)
        const refused = failure.reason._tag === "Protocol" ? failure.reason.error : undefined
        const own = scope._tag === "Page" && (target === undefined || target === page.target)
        if (!own && refused !== undefined && Kit.endedAlone(refused)) return skip
        return Effect.fail(failure).pipe(
          reportingGone(state, page),
          Effect.catch((reported) =>
            // Another page's end leaves a context's or the browser's declaration to the rest
            scope._tag !== "Page" && page.ended && !isLost(failure) && !isLost(reported) ? skip : Effect.fail(reported)
          )
        )
      })
    )

/**
 * Whether a dialog is open that may hold the page's replies: on the page, or on another page of its context that may
 * share its web process, as a popup shares its opener's. Stock WebKit names no page's opener, but two pages Strider
 * opened itself don't share one. A page of another context never does, since each context is a process of its own.
 */
const dialogHolds = (state: State, page: PageEntry) =>
  [...state.obligations.values()].some((each) =>
    each._tag === "Prompt" && each.page.context === page.context &&
    (each.page === page || each.page.openedByStrider !== true || page.openedByStrider !== true)
  )

/**
 * Sends a release's commands for a page and waits for their replies. On a page that is closing, only until a dialog
 * is open that may hold them: the page answers nothing while it is, and its close comes after the releases. The
 * commands run on in the connection's scope.
 */
const releaseOn = <E extends Protocol.ProtocolError | Adapter.AdapterError>(
  state: State,
  page: PageEntry,
  release: Effect.Effect<void, E>
): Effect.Effect<void, E> =>
  Effect.suspend(() => {
    if (state.pageClosing?.(page.id) !== true || state.cleanupScope.state._tag === "Closed") return release
    // Once no one waits for it, the release reports its own failure
    let abandoned = false
    const running = release.pipe(
      Effect.tapError((error) =>
        abandoned && !Viewport.isGone(error) ? Effect.logWarning(releaseFailed, error) : Effect.void
      )
    )
    return Effect.flatMap(Effect.forkIn(running, state.cleanupScope), (fiber) =>
      Effect.raceFirst(
        Fiber.join(fiber),
        state.buffer.waitFor(() => dialogHolds(state, page) || undefined).pipe(
          Effect.map(() => {
            abandoned = true
          })
        )
      ))
  })

const releaseFailed = "A stock WebKit declaration release failed"

const applyDeclaration = (
  state: State,
  declaration: Adapter.Declaration,
  scope: Adapter.DeclarationScope,
  restoring = false
): Effect.Effect<void, Protocol.ProtocolError | Adapter.AdapterError> =>
  Effect.suspend(() => {
    let skipped = false
    const written = writing(
      state,
      scope,
      Effect.sync(() => {
        skipped = true
      })
    )
    const targets = (
      write: (target: TargetEntry) => Effect.Effect<void, Protocol.ProtocolError | Adapter.AdapterError>
    ) =>
      Effect.forEach(
        pagesInScope(state, scope),
        (page) => {
          const writes = Effect.forEach(targetsOf(page), (target) => written(page, write(target), target), {
            concurrency: "unbounded",
            discard: true
          })
          return restoring ? releaseOn(state, page, writes) : writes
        },
        { concurrency: "unbounded", discard: true }
      )
    const apply = (): Effect.Effect<void, Protocol.ProtocolError | Adapter.AdapterError> => {
      switch (declaration._tag) {
        case "Override": {
          const kind = declaration.override._tag
          if (kind === "FocusEmulation") return applyFocus(state, scope, written)
          return Effect.forEach(pagesInScope(state, scope), (page) => {
            const override = state.registry.overrides(placement(page)).get(kind)
            const applying = pageKinds.has(kind)
              ? written(page, applyPageOverride(state, page, kind, override))
              : Effect.forEach(
                targetsOf(page),
                (target) => written(page, applyTargetOverride(target, kind, override), target),
                { discard: true }
              )
            return restoring ?
              releaseOn(state, page, applying).pipe(
                Effect.catch((error) => page.ended || Viewport.isGone(error) ? Effect.void : Effect.fail(error))
              ) :
              applying
          }, { concurrency: "unbounded", discard: true })
        }
        case "InitScript":
          return targets((target) => applyBootstrap(state, target))
        case "Intercept":
          return targets((target) => applyIntercepts(state, target))
        // Documents loaded before their page's script was set queue nothing until it's run in them. Released, there's
        // nothing to run: a chooser is reported only while the registry holds a request for it, and a page with a
        // dialog open would hold the release
        case "FileChooser":
          return restoring
            ? Effect.void
            : Effect.forEach(
              pagesInScope(state, scope),
              (page) => written(page, FileChooser.install(state, page)),
              { discard: true }
            )
        // Refused as they're declared: stock WebKit reports no download, and pauses no challenge
        case "Downloads":
        case "Challenges":
        case "ConsoleArguments":
        // WebKit keeps response bodies on its own, so there is nothing to collect
        case "BodyCollection":
          return Effect.void
      }
    }
    return apply().pipe(
      // What was skipped may have been the page or context the declaration names; a release has none to report
      Effect.andThen(
        Effect.suspend(() => skipped && !restoring ? Effect.asVoid(liveScope(state, scope)) : Effect.void)
      )
    )
  })

// ── Declaring ─────────────────────────────────────────────────────────────────────────────────────────────

export const declare = Effect.fnUntraced(
  function*(state: State, scope: Adapter.DeclarationScope, declaration: Adapter.Declaration) {
    if (declaration._tag === "FileChooser" && state.automation === undefined) {
      return yield* Effect.fail(Kit.unsupported("fileChooser", "stock WebKit's inspector reports no file chooser"))
    }
    if (declaration._tag === "Downloads") {
      return yield* Effect.fail(Kit.unsupported("downloads", "stock WebKit reports no downloads"))
    }
    if (declaration._tag === "Override") {
      // Refused, under its capability, where the table says stock WebKit can't apply it, never ignored
      const override = declaration.override
      const capability = overrideCapability(override)
      const entry = capability === undefined
        ? undefined
        : (yield* SubscriptionRef.get(state.capabilities)).entries.find((each) => each.name === capability)
      if (capability !== undefined && entry?.status === "unsupported") {
        return yield* Effect.fail(Kit.unsupported(capability, entry.limitations.join("; ")))
      }
      if (override._tag === "Media") {
        const refused = refuseWebKitMedia(override)
        if (refused !== undefined) return yield* Effect.fail(Kit.unsupported(refused.capability, refused.hint))
      }
      // A context's scale is its process's, fixed at launch: a viewport that would be in force at another is refused
      if (override._tag === "Viewport") {
        const fixed = viewportReaches(state, scope).find((context) =>
          scaleOfContext(state, context) !== override.deviceScaleFactor
        )
        if (fixed !== undefined) {
          return yield* Effect.fail(
            Kit.unsupported(
              "emulation.viewport.deviceScaleFactor",
              `${WebKitAutomation.wholeScales}; this context's is ${scaleOfContext(state, fixed)}`
            )
          )
        }
      }
    }
    if (declaration._tag === "InitScript" && declaration.world._tag === "Isolated") {
      return yield* Effect.fail(
        Kit.unsupported("initScript.isolatedWorld", "WebKit runs init scripts in the main world only")
      )
    }
    if (declaration._tag === "Intercept" && declaration.phases.includes("auth")) {
      return yield* Effect.fail(
        Kit.unsupported("interception.auth", "WebKit answers challenges from credentials set in advance")
      )
    }
    if (declaration._tag === "Challenges") {
      return yield* Effect.fail(Kit.unsupported("network.challenges", noChallenges))
    }
    // Pair before registering a page override, so afterPairing cannot apply this new setting twice.
    if (declaration._tag === "Override" && pageKinds.has(declaration.override._tag)) {
      const written = writing(state, scope, Effect.void)
      yield* Effect.forEach(
        pagesInScope(state, scope),
        (page) => written(page, Effect.asVoid(pageHandleOf(state, page))),
        { discard: true }
      )
    }
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        // Looked up in the same step that registers it, so nothing is registered for what has ended
        yield* liveScope(state, scope)
        const id = state.ids.registration()
        state.registry.add(scope, declaration, id)
        const remove = Effect.suspend(() => {
          if (Option.isNone(state.registry.remove(id))) return Effect.void
          return declaration._tag === "BodyCollection"
            ? state.buffer.run(() => {})
            : applyDeclaration(state, declaration, scope, true)
        })
        const viewport = declaration._tag === "Override" && declaration.override._tag === "Viewport"
        // The release runs apart from the declaring operation, whose command deadline has passed by the time a scope
        // held longer than it closes. It's owned by the connection, so the operation closing the scope waits for it only
        // within its own deadline; a viewport's has a budget of its own
        yield* Scope.addFinalizer(
          yield* Effect.scope,
          viewport
            ? Viewport.reportCleanup(Viewport.cleanup(remove), "WebKit viewport release could not confirm restoration")
            : DeclarationCleanup.owned(
              Viewport.reportCleanup(Operation.detached(remove), releaseFailed),
              state.cleanupScope
            )
        )
        yield* applyDeclaration(state, declaration, scope).pipe(
          restore,
          Effect.mapError((error) => error._tag === "AdapterError" ? error : Kit.protocolError(error)),
          // A page or context that went while being written to is why it failed
          Effect.catch((error) => liveScope(state, scope).pipe(Effect.andThen(Effect.fail(error)))),
          Effect.onError(() =>
            viewport
              ? Viewport.cleanup(remove).pipe(
                Effect.catch((error) => Effect.die(new Error("WebKit viewport restoration failed", { cause: error })))
              )
              : Effect.void
          )
        )
        return id
      })
    )
  }
)

// The viewport's or the page's size, from the page itself.
