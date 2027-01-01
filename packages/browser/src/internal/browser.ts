/**
 * The `Browser` service and the contexts it creates (API.md, Entry points), and the
 * layer every backend builds: launch, connect the adapter, fold its facts into the model, provide `Browser`.
 *
 * Built: `info`, `capabilities`, `newContext`, `newPage`, and a context's `newPage`, `pages`, `workers`,
 * `closed` and `control`. What a context or page owns is released when the scope that acquired it closes, and
 * a page's popups with it. The other members fail as `NotBuilt`.
 *
 * A context the library creates allows downloads into a temporary directory it owns, made before the context
 * and removed after it, and has its file choosers reported and decided.
 *
 * Each page, download, worker and connection has one handle per connection, made on first use from its model
 * entry (`Runtime`), so `newPage`, a context's `pages` and `Popup` hand out the same `Page`, and every event
 * module the same `Download`, `BrowserWorker` or `NetworkConnection`.
 */
import type * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Equal from "effect/Equal"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as Hash from "effect/Hash"
import * as Inspectable from "effect/Inspectable"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import { pipeArguments } from "effect/Pipeable"
import * as Redacted from "effect/Redacted"
import * as Scope from "effect/Scope"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as Binding from "../Binding.ts"
import * as Browser from "../Browser.ts"
import * as CookieJar from "../CookieJar.ts"
import * as Deadline from "../Deadline.ts"
import * as Declaration from "../Declaration.ts"
import * as Diagnostics from "../Diagnostics.ts"
import * as Ledger from "../Ledger.ts"
import * as Page from "../Page.ts"
import * as PageClock from "../PageClock.ts"
import * as Reason from "../Reason.ts"
import * as Route from "../Route.ts"
import * as StorageState from "../StorageState.ts"
import * as Target from "../Target.ts"
import * as Url from "../Url.ts"
import * as UserContext from "../UserContext.ts"
import * as WebSocketObservation from "../WebSocketObservation.ts"
import * as WebSocketRoute from "../WebSocketRoute.ts"
import * as Access from "./access.ts"
import type * as Adapter from "./adapter.ts"
import * as Bindings from "./bindings.ts"
import * as BoundedAdapter from "./boundedAdapter.ts"
import * as BrowserService from "./browserService.ts"
import * as ClaimHooks from "./claimHooks.ts"
import * as ClientCertificates from "./clientCertificates.ts"
import * as Clock from "./clock.ts"
import * as ConnectionImpl from "./connection.ts"
import * as Cleanup from "./declarationCleanup.ts"
import * as DownloadImpl from "./download.ts"
import * as Emulation from "./emulation.ts"
import * as Evaluation from "./evaluation.ts"
import * as Grants from "./grants.ts"
import * as Guarded from "./guarded.ts"
import * as Handles from "./handles.ts"
import * as Handoff from "./handoff.ts"
import * as InitScripts from "./initScripts.ts"
import * as Launch from "./launch.ts"
import * as Model from "./model.ts"
import * as Navigation from "./navigation.ts"
import * as Operation from "./operation.ts"
import * as PageImpl from "./page.ts"
import * as Paths from "./paths.ts"
import * as Proxy from "./proxy.ts"
import * as Redaction from "./redaction.ts"
import * as Restoration from "./restoration.ts"
import * as Routes from "./routes.ts"
import * as Runtime from "./runtime.ts"
import * as Storage from "./storage.ts"
import * as StorageStates from "./storageState.ts"
import * as UrlPattern from "./urlPattern.ts"
import * as Urls from "./urls.ts"
import * as Watchable from "./watchable.ts"
import * as WebSocketObservations from "./webSocketObservations.ts"
import * as WebSocketRoutes from "./webSocketRoutes.ts"
import * as WorkerImpl from "./worker.ts"

const BrowserTypeId = "~@usestrider/browser/Browser"
const UserContextTypeId = "~@usestrider/browser/UserContext"

const contextError = (operation: string, reason: UserContext.UserContextErrorReason, id: Diagnostics.OperationId) =>
  new UserContext.UserContextError({ operation, reason, diagnostics: Operation.diagnostics(id) })

/**
 * Why a context Strider didn't create can't take `options`: the ones only creating a context sets, which a
 * reclaimed context and a launch's default context refuse. A launch that sets one itself, such as accepting
 * insecure certificates, takes it out of the options first.
 */
export const creationOnly = (
  options: UserContext.Options | undefined,
  backend: string
): Reason.Unsupported | Reason.InvalidInput | undefined =>
  options?.proxy !== undefined
    ? new Reason.Unsupported({
      capability: "userContexts.proxy",
      backend,
      hint: "A proxy can only be set when creating a context"
    })
    : options?.requestTiming
    ? new Reason.Unsupported({
      capability: "network.timing",
      backend,
      hint: "Request timings must be enabled when creating a new context"
    })
    : options?.requestSizes
    ? new Reason.Unsupported({
      capability: "network.sizes",
      backend,
      hint: "Request sizes must be enabled when creating a new context"
    })
    : options?.acceptInsecureCerts !== undefined
    ? new Reason.Unsupported({
      capability: "acceptInsecureCerts",
      backend,
      hint: "Certificate acceptance can only be set when creating a context"
    })
    : options?.clientCertificates !== undefined
    ? new Reason.Unsupported({
      capability: "clientCertificates",
      backend,
      hint: "Client certificates need a context Strider creates and owns"
    })
    : options?.storageStateTracking === true
    ? new Reason.InvalidInput({
      input: "storageStateTracking",
      expected: "false or omitted for a context Strider didn't create",
      hint: "Tracking must be enabled when the context is first created"
    })
    : undefined

/**
 * Whether `name` is an HTML attribute name: one or more characters, none of them whitespace, a control, a
 * noncharacter (U+FDD0 to U+FDEF, and the last two code points of each of the 17 planes), `"`, `'`, `>`, `/`, or `=`.
 */
const isAttributeName = (name: unknown): name is string =>
  typeof name === "string" && /^[^\s"'>/=\p{Cc}\p{Noncharacter_Code_Point}]+$/u.test(name)

/** A declaration's failure, as a context's: the reasons a context has, else a backend failure. */
// A context's own setup failing: a target that went is the setup's failure too, as BackendFailure
const asContextReason = (
  reason: Declaration.DeclarationErrorReason | Target.TargetGone
): UserContext.UserContextErrorReason =>
  reason._tag === "InvalidInput" || reason._tag === "NotPermitted" || reason._tag === "Unsupported" ||
    (reason._tag === "BackendFailure" || reason._tag === "ViewportMismatch")
    ? reason
    : new Reason.BackendFailure({ kind: "Rejected", method: "Browser.newContext", hint: reason.message })

const objectMembers = (name: string, id: string) => ({
  pipe() {
    return pipeArguments(this, arguments)
  },
  toString() {
    return `${name}(${id})`
  },
  toJSON() {
    return { _id: name, id }
  },
  [Inspectable.NodeInspectSymbol]() {
    return { _id: name, id }
  }
})

/** How a context handle reaches its pages and gains control. */
interface ContextAccess {
  /** `None` for a context the connection created, controlled for its whole life. */
  readonly grant: Option.Option<Access.Grant>
  readonly recovered?: boolean | undefined
  /** The handle of one of its pages, under this access. */
  readonly page: (entry: Model.PageEntry) => Page.Page
  /** `control`: the context itself, when it is controlled for life; otherwise a grant for the caller's scope. */
  readonly control: Effect.Effect<UserContext.UserContext, UserContext.UserContextError, Scope.Scope>
}

/** A context the caller controls: one it created, or one it was granted for a scope. */
const makeContext = (
  runtime: Runtime.Runtime,
  entry: Model.ContextEntry,
  access: ContextAccess
): UserContext.UserContext => {
  const adapter = runtime.model.adapter
  /** Where the context's declarations apply. */
  const declared: Adapter.DeclarationScope = { _tag: "UserContext", context: entry.id }
  // A page restored from the back/forward cache is brought to its clock's time, last: the timers that fire then run
  // the page's code, which may use what the other steps restore
  Restoration.addStep(entry, Clock.restoreStep(runtime.timelines), { last: true })
  const context: UserContext.UserContext = {
    [UserContextTypeId]: UserContextTypeId,
    id: entry.id,
    pages: Watchable.make({
      ref: entry.state,
      project: (state) => Option.some(state.pages.map(access.page)),
      ended: (state) => state.closed,
      target: { _tag: "UserContext" },
      operation: "UserContext.pages.waitFor"
    }),
    workers: Watchable.make({
      ref: entry.state,
      project: (state) => Option.some(state.workers.map(runtime.worker)),
      ended: () => Option.none(),
      target: { _tag: "UserContext" },
      operation: "UserContext.workers.waitFor"
    }),
    closed: Deferred.await(entry.closed),
    control: access.control,
    newPage: Effect.gen(function*() {
      const { id } = yield* Operation.record
      const scope = yield* Effect.scope
      yield* runtime.model.closesIn(scope)
      return yield* BoundedAdapter.acquiring(
        adapter.createPage(entry.id).pipe(Effect.mapError((error) => {
          const mapped = Operation.fromViewportAdapter(error, id, runtime.backend)
          return mapped._tag === "Timeout"
            ? mapped.error
            : mapped._tag === "Gone"
            ? new Page.PageError({
              operation: "UserContext.newPage",
              reason: new Page.InitializationFailed({ step: "create the page", hint: mapped.error.message }),
              diagnostics: Operation.diagnostics(id)
            })
            : new Page.PageError({
              operation: "UserContext.newPage",
              reason: mapped.reason,
              diagnostics: Operation.diagnostics(id)
            })
        })),
        yield* runtime.model.creating(scope, "page"),
        Effect.fnUntraced(function*(created) {
          const pageEntry = runtime.model.page(created)
          if (Option.isNone(pageEntry)) return yield* Effect.die(new Error(`${created} was created but never added`))
          // Owned by the caller's scope, which releases its popups too (CONCEPTS.md §3)
          yield* runtime.model.own(pageEntry.value, scope)
          const page = Option.getOrThrow(runtime.page(pageEntry.value))
          // Owned teardown: no beforeunload; a page that already closed, or was transferred, needs nothing. A scope
          // that is closing runs it at once, so the page has its owner first
          yield* Effect.acquireRelease(Effect.succeed(created), (id) => runtime.model.release(id, scope))
          return page
        })
      )
    }).pipe(Operation.named("UserContext.newPage", { attributes: { "browser.context.id": entry.id } })),
    cookies: Storage.cookieJar(runtime, entry.id, StorageStates.cookieRecorder(entry)),
    setStorageState: (state) =>
      StorageStates.replaceState(runtime, context, entry, state, { recovered: access.recovered }),
    exportStorageState: Effect.suspend(() => StorageStates.exportState(runtime, context, entry)),
    clock: Clock.make({
      runtime,
      scope: declared,
      pages: () => entry.state.getUnsafe().pages,
      name: "UserContext.clock",
      // One timeline covers a page
      conflicting: () =>
        entry.state.getUnsafe().pages.some((page) => Clock.isInstalled(runtime.timelines, page))
          ? Option.some("Page.clock")
          : Option.none()
    }, entry),
    route: (<E, R, P extends Route.Phase = "request">(
      pattern: Url.Filter,
      handler: Route.Handler<E, R, P>,
      options?: Route.Options<P>
    ) =>
      Routes.register(
        {
          runtime,
          scope: declared,
          routes: entry,
          context,
          target: { _tag: "UserContext" },
          operation: "UserContext.route"
        },
        pattern,
        handler,
        (options?.phase ?? "request") as P,
        options?.times
      )) as UserContext.UserContext["route"],
    routeWebSocket: (pattern, handler, options) =>
      WebSocketRoutes.register(runtime, entry, undefined, handler, pattern, options),
    observeWebSockets: (options) => WebSocketObservations.register(runtime, entry, undefined, options),
    exposeBinding: (name, schemas, handler) => Bindings.expose(runtime, entry, undefined, name, schemas, handler),
    addInitScript: (script, options) =>
      InitScripts.add({ runtime, scope: declared, operation: "UserContext.addInitScript" }, entry.id, script, options),
    emulate: (settings) => Emulation.emulate({ runtime, scope: declared, operation: "UserContext.emulate" }, settings),
    grant: (permissions, options) => Grants.grant(runtime, entry, "UserContext.grant", "granted", permissions, options),
    deny: (permissions, options) => Grants.grant(runtime, entry, "UserContext.deny", "denied", permissions, options),
    [Equal.symbol](that: unknown) {
      return UserContext.isUserContext(that) && that.id === entry.id
    },
    [Hash.symbol]() {
      return Hash.string(entry.id)
    },
    ...objectMembers("UserContext", entry.id)
  }
  // A context granted for a scope fails above observe once the grant is released, and its declarations go with it
  const handle = Option.isSome(access.grant)
    ? Access.guard(context, access.grant.value, Guarded.context)
    : context
  Handles.registerContext(handle, { runtime, entry, grant: access.grant })
  return handle
}

/** A context the connection observes, such as the default context: its pages, workers and end, and `control`. */
const makeObservedContext = (
  runtime: Runtime.Runtime,
  entry: Model.ContextEntry,
  control: Effect.Effect<UserContext.UserContext, UserContext.UserContextError, Scope.Scope>
): UserContext.ObservedUserContext => {
  const context: UserContext.ObservedUserContext = {
    [UserContextTypeId]: UserContextTypeId,
    id: entry.id,
    pages: Watchable.make({
      ref: entry.state,
      project: (state) => Option.some(state.pages.map(runtime.observed)),
      ended: (state) => state.closed,
      target: { _tag: "UserContext" },
      operation: "UserContext.pages.waitFor"
    }),
    workers: Watchable.make({
      ref: entry.state,
      project: (state) => Option.some(state.workers.map(runtime.worker)),
      ended: () => Option.none(),
      target: { _tag: "UserContext" },
      operation: "UserContext.workers.waitFor"
    }),
    closed: Deferred.await(entry.closed),
    control,
    [Equal.symbol](that: unknown) {
      return UserContext.isUserContext(that) && that.id === entry.id
    },
    [Hash.symbol]() {
      return Hash.string(entry.id)
    },
    ...objectMembers("UserContext", entry.id)
  }
  // Its events are data events, which modules that take an observed context read
  Handles.registerContext(context, { runtime, entry, grant: Option.none() })
  return context
}

/**
 * The context of a page whose context the caller doesn't control: what needs control fails with `NotPermitted`,
 * and `control` gains it.
 */
const makeDeniedContext = (
  runtime: Runtime.Runtime,
  entry: Model.ContextEntry,
  control: Effect.Effect<UserContext.UserContext, UserContext.UserContextError, Scope.Scope>
): UserContext.UserContext => {
  const id = () => Operation.idNow()
  const notPermitted = (member: string) =>
    new Reason.NotPermitted({
      required: "control",
      hint:
        `${member} needs control of the page's context, which this page's access doesn't give; gain it with page.context.control`
    })
  const declaration = (member: string) =>
    Effect.fail(
      new Declaration.DeclarationError({
        declaration: member,
        reason: notPermitted(member),
        diagnostics: Operation.diagnostics(id())
      })
    )
  const cookie = (member: string) =>
    Effect.fail(
      new CookieJar.CookieJarError({
        operation: member,
        reason: notPermitted(member),
        diagnostics: Operation.diagnostics(id())
      })
    )
  const notInstalled = (member: string) =>
    Effect.fail(
      new PageClock.PageClockError({
        operation: member,
        reason: new PageClock.NotInstalled({ hint: "No clock can be installed without control of the context" }),
        diagnostics: Operation.diagnostics(id())
      })
    )
  const observed = makeObservedContext(runtime, entry, control)
  const context = {
    ...observed,
    newPage: Effect.suspend(() =>
      Effect.fail(
        new Page.PageError({
          operation: "UserContext.newPage",
          reason: notPermitted("UserContext.newPage"),
          diagnostics: Operation.diagnostics(id())
        })
      )
    ),
    cookies: {
      list: Effect.suspend(() => cookie("CookieJar.list")),
      listFor: () => cookie("CookieJar.listFor"),
      set: () => cookie("CookieJar.set"),
      remove: () => cookie("CookieJar.remove"),
      clear: Effect.suspend(() => cookie("CookieJar.clear"))
    },
    setStorageState: () =>
      Effect.fail(
        new UserContext.UserContextError({
          operation: "UserContext.setStorageState",
          reason: notPermitted("UserContext.setStorageState"),
          diagnostics: Operation.diagnostics(id())
        })
      ),
    exportStorageState: Effect.suspend(() =>
      Effect.fail(
        new UserContext.UserContextError({
          operation: "UserContext.exportStorageState",
          reason: notPermitted("UserContext.exportStorageState"),
          diagnostics: Operation.diagnostics(id())
        })
      )
    ),
    clock: {
      install: () => declaration("UserContext.clock"),
      adjust: () => notInstalled("PageClock.adjust"),
      setTime: () => notInstalled("PageClock.setTime"),
      resume: Effect.suspend(() => notInstalled("PageClock.resume"))
    },
    route: (pattern: Url.Filter) => {
      const snapshot = UrlPattern.snapshot(pattern)
      const reason = notPermitted("UserContext.route")
      return Effect.flatMap(Diagnostics.CurrentPreset, (preset) => {
        const routeError = new Route.RouteError({
          pattern: Url.Pattern.make(Redaction.routePattern(snapshot, preset)),
          reason,
          diagnostics: Operation.diagnostics(id())
        })
        return Effect.fail(
          Redaction.withErrorMessage(
            routeError,
            (p) => `${Redaction.routePattern(snapshot, p)}: ${reason.message}`,
            preset
          )
        )
      })
    },
    routeWebSocket: () =>
      Effect.fail(
        new WebSocketRoute.WebSocketRouteError({
          reason: notPermitted("UserContext.routeWebSocket"),
          diagnostics: Operation.diagnostics(id())
        })
      ),
    observeWebSockets: () =>
      Effect.fail(
        new WebSocketObservation.WebSocketObservationError({
          reason: notPermitted("UserContext.observeWebSockets"),
          diagnostics: Operation.diagnostics(id())
        })
      ),
    exposeBinding: (name: string) =>
      Effect.fail(
        new Binding.BindingError({
          name,
          reason: notPermitted("UserContext.exposeBinding"),
          diagnostics: Operation.diagnostics(id())
        })
      ),
    addInitScript: () => declaration("UserContext.addInitScript"),
    emulate: () => declaration("UserContext.emulate"),
    grant: () => declaration("UserContext.grant"),
    deny: () => declaration("UserContext.deny")
  } as unknown as UserContext.UserContext
  Handles.registerContext(context, { runtime, entry, grant: Option.none() })
  return context
}

/** The `Browser` service over a model. */
/** One handle per entry, made on first use and kept as long as the entry is. */
const cached = <E extends object, H>(make: (entry: E) => H) => {
  const handles = new WeakMap<E, H>()
  return (entry: E): H => {
    const known = handles.get(entry)
    if (known !== undefined) return known
    const handle = make(entry)
    handles.set(entry, handle)
    return handle
  }
}

/** How a launch configures a browser's default context, for the connection's life (`layerLaunched`). */
const configureDefault = new WeakMap<
  Browser.Browser,
  (
    options: UserContext.Options,
    networkRefusal: "proxy" | "tls" | undefined
  ) => Effect.Effect<unknown, UserContext.UserContextError | Deadline.Timeout, Scope.Scope>
>()

export const make = Effect.fnUntraced(function*(model: Model.Model, launchedNetwork?: Model.LaunchNetworkPolicy) {
  const adapter = model.adapter
  // The contexts this connection created, controlled for their whole lives, with their pages
  const contexts = new Map<UserContext.Id, UserContext.UserContext>()
  // The handle of each page controlled for its life, and of each page only observed
  const handles = new WeakMap<Model.PageEntry, Page.Page>()
  const observedHandles = new WeakMap<Model.PageEntry, Page.ObservedPage>()
  const denied = new WeakMap<Model.ContextEntry, UserContext.UserContext>()
  // The observed handle of each context the connection lists but didn't create
  const observedContexts = new WeakMap<Model.ContextEntry, UserContext.ObservedUserContext>()

  /** Whether the connection controls a page for its whole life: it created the page, or the page's context. */
  const lifelong = (entry: Model.PageEntry) =>
    contexts.has(entry.context) || Option.isSome(entry.state.getUnsafe().owner)

  /** A page's context handle: the context, when the connection created it; otherwise one that refuses control. */
  const contextOf = (entry: Model.PageEntry): UserContext.UserContext => {
    const created = contexts.get(entry.context)
    if (created !== undefined) return created
    const contextEntry = entry.contextEntry
    const known = denied.get(contextEntry)
    if (known !== undefined) return known
    const context = makeDeniedContext(runtime, contextEntry, upgradeContext(contextEntry))
    denied.set(contextEntry, context)
    return context
  }

  /**
   * `inspect` and `control` of a page: the page itself when it is controlled for life, or a handle under a grant
   * for the caller's scope. `inspect` installs the isolated world first, and changes nothing the page shows; where
   * the backend makes no worlds, it waits for the page's own instead.
   */
  const upgradePage = (entry: Model.PageEntry) => (level: "inspect" | "control") =>
    Effect.gen(function*() {
      const known = runtime.page(entry)
      if (Option.isSome(known)) return known.value
      const grant = yield* Access.acquire(level, { _tag: "Page", id: entry.id })
      if (level === "inspect") {
        const id = Operation.idNow()
        const budget = yield* Operation.budget
        yield* Evaluation.pageRealm(
          runtime,
          entry,
          yield* Runtime.ownWorld(runtime, Evaluation.isolatedWorld),
          id,
          budget.at,
          // It only installs the world, which may be there already, or be made under a dialog
          "whenHeld"
        ).pipe(
          Effect.mapError((failure) =>
            new Page.PageError({
              operation: "Page.inspect",
              reason: failure._tag === "Reason" && failure.reason._tag === "PromptBlocking"
                ? failure.reason
                : new Page.InitializationFailed({
                  step: "install the isolated world",
                  hint: failure._tag === "Deadline"
                    ? failure.hint ??
                      "The page had no document to install it in before the deadline; a page attached with a dialog open reports none until it closes"
                    : failure._tag === "Gone"
                    ? failure.error.message
                    : failure.reason.message
                }),
              diagnostics: Operation.diagnostics(id)
            })
          )
        )
      }
      return PageImpl.make({
        runtime,
        entry,
        context: contextOf(entry),
        grant: Option.some(grant),
        upgrade: upgradePage(entry)
      })
    }).pipe(Operation.named(`Page.${level}`, { attributes: { "browser.page.id": entry.id } }))

  /** `control` of a context the connection didn't create: a handle under a grant for the caller's scope. */
  const upgradeContext = (
    entry: Model.ContextEntry
  ): Effect.Effect<UserContext.UserContext, UserContext.UserContextError, Scope.Scope> =>
    Effect.gen(function*() {
      const created = contexts.get(entry.id)
      if (created !== undefined) return created
      const grant = yield* Access.acquire("control", { _tag: "UserContext" })
      // Its storage's history is recorded while any control of it lasts
      yield* StorageStates.track(runtime, entry, { replaceable: false })
      const pages = new WeakMap<Model.PageEntry, Page.Page>()
      const context: UserContext.UserContext = makeContext(runtime, entry, {
        grant: Option.some(grant),
        // Its pages are controlled under the same grant, unless the connection controls them for life
        page: (pageEntry) => {
          const lifelong = runtime.page(pageEntry)
          if (Option.isSome(lifelong)) return lifelong.value
          const known = pages.get(pageEntry)
          if (known !== undefined) return known
          const page = PageImpl.make({
            runtime,
            entry: pageEntry,
            context,
            grant: Option.some(grant),
            upgrade: upgradePage(pageEntry)
          })
          pages.set(pageEntry, page)
          return page
        },
        control: upgradeContext(entry)
      })
      return context
    }).pipe(Operation.named("UserContext.control", { attributes: { "browser.context.id": entry.id } }))

  const runtime: Runtime.Runtime = {
    model,
    backend: adapter.info.product,
    page: (entry) => {
      const known = handles.get(entry)
      if (known !== undefined) return Option.some(known)
      if (!lifelong(entry)) return Option.none()
      const page = PageImpl.make({
        runtime,
        entry,
        context: contextOf(entry),
        grant: Option.none(),
        upgrade: upgradePage(entry)
      })
      handles.set(entry, page)
      return Option.some(page)
    },
    observed: (entry) => {
      const controlled = runtime.page(entry)
      if (Option.isSome(controlled)) return controlled.value
      const known = observedHandles.get(entry)
      if (known !== undefined) return known
      const page = PageImpl.observed({ runtime, entry, upgrade: upgradePage(entry) })
      observedHandles.set(entry, page)
      return page
    },
    download: cached((entry: Model.DownloadEntry) => DownloadImpl.make(runtime, entry)),
    worker: cached((entry: Model.WorkerEntry) => WorkerImpl.make(runtime, entry)),
    connection: cached((entry: Model.ConnectionEntry) => ConnectionImpl.make(entry)),
    // A launched browser's layer has both; one it connects to may not
    fileSystem: yield* Effect.serviceOption(FileSystem.FileSystem),
    path: yield* Effect.serviceOption(Path.Path),
    engineRealms: yield* Runtime.makeEngineRealms(model),
    guardScope: crypto.randomUUID(),
    timelines: Clock.makeTimelines(),
    settle: (operation, navigation, page, frame, url, at, outcome, id) =>
      Navigation.settle(model, operation, navigation, page, frame, url, at, outcome, id)
  }

  /** Ends a context setup: lists the context it made, as its handle or, if setup failed, as observed. */
  const settled = (awaiting: { entry?: Model.ContextEntry }) =>
    Effect.suspend(() => {
      if (awaiting.entry?.awaitingHandle !== true) return Effect.void
      awaiting.entry.awaitingHandle = false
      return model.touchContexts
    })

  /**
   * Sets up a context. One Strider creates has a scope of its own, which the caller's closes (`Model.holdContext`),
   * from a finalizer added once the browser has made the context. For a context acquired while the caller's scope is
   * open, that is the finalizer's place, so what the caller adds to its scope while the context is being made is
   * released after the context is removed. One it recovers, and a launch's default, add their finalizers to the
   * caller's scope as they are.
   */
  const setupContext = (
    options?: UserContext.Options,
    mode?: { readonly reclaimable: true } | {
      readonly context: UserContext.Id
      readonly ownership: { committed: boolean }
      readonly adopt?: boolean
      /** The default context of a launch, configured for the connection's life */
      readonly launch?: true
      readonly networkRefusal?: "proxy" | "tls" | undefined
    }
  ): Effect.Effect<UserContext.UserContext, UserContext.UserContextError | Deadline.Timeout, Scope.Scope> =>
    mode !== undefined && "context" in mode
      ? setUp(options, mode)
      : Effect.gen(function*() {
        const ownerScope = yield* Effect.scope
        const { scope, ...held } = yield* model.holdContext(ownerScope)
        return yield* setUp(options, mode, { ...held, ownerScope }).pipe(Scope.provide(scope))
      })

  /** `setupContext`, adding its finalizers to the scope it runs in. */
  const setUp = (
    options: UserContext.Options | undefined,
    mode: Parameters<typeof setupContext>[1],
    held?: { readonly ownerScope: Scope.Scope; readonly acquired: Effect.Effect<void>; readonly gaveUp: () => void }
  ): Effect.Effect<UserContext.UserContext, UserContext.UserContextError | Deadline.Timeout, Scope.Scope> => {
    const operation = mode === undefined || !("context" in mode)
      ? "Browser.newContext"
      : mode.launch === true
      ? "Browser.launch"
      : "UserContext.reclaim"
    // The context this setup creates: listed once setup ends, as its handle or, if setup failed, as observed
    const awaiting: { entry?: Model.ContextEntry } = {}
    return Effect.gen(function*() {
      const { id } = yield* Operation.record
      // A saved cookie browsers refuse fails the same way on every backend, so it's checked before any option the
      // backend may not support
      if (options?.storageState !== undefined) {
        yield* StorageStates.refuseBrokenCookies(options.storageState, id, operation)
      }
      const proxy = options?.proxy === undefined ? Option.none<Adapter.ProxyOptions>() : Option.some(
        yield* Proxy.normalize(options.proxy, adapter.info.product).pipe(
          Effect.mapError((reason) => contextError(operation, reason, id))
        )
      )
      if (mode !== undefined && "context" in mode) {
        const refused = creationOnly(options, adapter.info.product)
        if (refused !== undefined) return yield* Effect.fail(contextError(operation, refused, id))
      }
      const testIdAttribute = options?.testIdAttribute
      if (testIdAttribute !== undefined && !isAttributeName(testIdAttribute)) {
        return yield* Effect.fail(contextError(
          operation,
          new Reason.InvalidInput({
            input: "testIdAttribute",
            expected: "an HTML attribute name, such as \"data-qa\"",
            hint: "Use a non-empty name without whitespace, quotes, \">\", \"/\", \"=\", or control characters"
          }),
          id
        ))
      }
      const rawBaseURL = options?.baseURL
      const baseURL = rawBaseURL === undefined
        ? undefined
        : typeof rawBaseURL === "string"
        ? URL.parse(rawBaseURL)?.href
        : undefined
      if (rawBaseURL !== undefined && baseURL === undefined) {
        const preset = yield* Diagnostics.CurrentPreset
        const invalid = (p: Diagnostics.Preset) =>
          new Reason.InvalidInput({
            input: "baseURL",
            expected: "an absolute URL, such as \"http://localhost:3000/\"",
            hint: `${Redaction.describeUrl(rawBaseURL, p)} doesn't parse as an absolute URL`
          })
        const reason = Redaction.withErrorMessage(invalid(preset), (p) => invalid(p).message, preset)
        return yield* Effect.fail(
          Redaction.withErrorMessage(
            contextError(operation, reason, id),
            (p) => `${operation}: ${Redaction.errorMessage(reason, reason.message, p)}`,
            preset
          )
        )
      }
      const credentials = options?.httpCredentials
      if (
        credentials !== undefined && (typeof credentials.username !== "string" ||
          !Redacted.isRedacted(credentials.password) || typeof Redacted.value(credentials.password) !== "string")
      ) {
        return yield* Effect.fail(contextError(
          operation,
          new Reason.InvalidInput({
            input: "httpCredentials",
            expected: "a username and a Redacted string password",
            hint: "Supply website credentials separately from proxy credentials"
          }),
          id
        ))
      }
      let credentialOrigin: string | undefined
      if (credentials?.origin !== undefined) {
        const url = URL.parse(credentials.origin)
        if (
          url === null || !["http:", "https:"].includes(url.protocol) || url.username !== "" ||
          url.password !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== ""
        ) {
          return yield* Effect.fail(contextError(
            operation,
            new Reason.InvalidInput({
              input: "httpCredentials.origin",
              expected: "an HTTP(S) origin (scheme://host:port)",
              hint: "Supply an origin without credentials, path, query, or fragment"
            }),
            id
          ))
        }
        credentialOrigin = url.origin
      }
      const certificates = options?.clientCertificates
      let preparedCertificates: ClientCertificates.Prepared | undefined
      if (certificates !== undefined) {
        const refusal = mode !== undefined
          ? "Client certificates need a context Strider creates and owns, which a reclaimable context isn't"
          : options?.proxy !== undefined
          ? "Client certificates can't be combined with proxy yet"
          : undefined
        if (refusal !== undefined) {
          return yield* Effect.fail(contextError(
            operation,
            new Reason.Unsupported({ capability: "clientCertificates", backend: adapter.info.product, hint: refusal }),
            id
          ))
        }
        const prepared = ClientCertificates.prepare(certificates)
        if (prepared instanceof ClientCertificates.Invalid) {
          return yield* Effect.fail(contextError(
            operation,
            new Reason.InvalidInput({ input: "clientCertificates", expected: prepared.expected, hint: prepared.hint }),
            id
          ))
        }
        preparedCertificates = prepared
      }
      const emulationFields = Emulation.fields(options?.emulation ?? {}, !(mode !== undefined && "context" in mode))
      if (emulationFields instanceof Reason.InvalidInput) {
        return yield* Effect.fail(contextError(operation, emulationFields, id))
      }
      // The scope that owns the context: the caller's, not the one a created context's finalizers go to
      const ownerScope = held?.ownerScope ?? (yield* Effect.scope)
      const reclaimable = mode !== undefined
      const adopt = mode !== undefined && "context" in mode && mode.adopt === true
      const ownership = mode !== undefined && "context" in mode ? mode.ownership : undefined
      const committed = () => ownership === undefined || ownership.committed
      // A context Strider creates takes the backend's focus where its options name none; one it adopts keeps its own
      const focus = mode !== undefined && "context" in mode ? options?.focus : options?.focus ?? adapter.defaultFocus
      let handle: UserContext.UserContext | undefined
      let previous: UserContext.UserContext | undefined
      // A partition the backend can't set fails the context before it exists: nothing is applied partly
      if (options?.storageState !== undefined) {
        yield* StorageStates.refuseUnsupportedOpfs(runtime, options.storageState, id, operation)
        yield* StorageStates.refuseNamelessCookies(runtime, options.storageState, id, operation)
        const partitions = yield* StorageStates.unsupportedPartitions(runtime, options.storageState)
        if (partitions.length > 0) {
          return yield* Effect.fail(contextError(
            operation,
            new StorageState.Incompatible({
              partitions,
              hint: `${runtime.backend} can't restore these partitions (cookies.partitioned, ` +
                `cookies.partitioned.crossSiteAncestor for a cookie with a cross-site ancestor, or ` +
                `storageState.partitioned.crossSiteAncestor for an origin partitioned on its own site)`
            }),
            id
          ))
        }
      }
      const failed = (
        error: Adapter.AdapterError | Deadline.Timeout
      ): Effect.Effect<never, UserContext.UserContextError | Deadline.Timeout> => {
        const mapped = Operation.fromAdapter(error, id, runtime.backend)
        // The browser itself ended: every operation on it ends with the connection, a defect here
        return mapped._tag === "Gone"
          ? Effect.die(mapped.error)
          : mapped._tag === "Timeout"
          ? Effect.fail(mapped.error)
          : Effect.fail(contextError(operation, mapped.reason, id))
      }
      // A directory the context owns for its downloads, made first so it is removed after the context;
      // or the caller's, or none
      // A backend that reports no downloads, such as stock WebKit, gets none by default; asked for,
      // they fail as the adapter refuses them (QUIRKS.md, Q220)
      const capabilities = (yield* SubscriptionRef.get(model.adapter.capabilities)).entries
      const reports = (name: string) =>
        capabilities.every((entry) => entry.name !== name || entry.status !== "unsupported")
      if (credentials !== undefined && !reports("interception.auth")) {
        return yield* Effect.fail(contextError(
          operation,
          new Reason.Unsupported({
            capability: "interception.auth",
            backend: runtime.backend,
            hint: "This backend cannot answer website authentication challenges"
          }),
          id
        ))
      }
      // Refused before the context exists, so a backend that can't bypass a policy creates nothing
      if (options?.bypassCSP === true && !reports("bypassCSP")) {
        return yield* Effect.fail(contextError(
          operation,
          new Reason.Unsupported({
            capability: "bypassCSP",
            backend: runtime.backend,
            hint: capabilities.find((entry) => entry.name === "bypassCSP")?.limitations.join("; ") ||
              "This backend can't set a page's Content Security Policy aside"
          }),
          id
        ))
      }
      if (options?.cancelChallenges === true && !reports("network.challenges")) {
        return yield* Effect.fail(contextError(
          operation,
          new Reason.Unsupported({
            capability: "network.challenges",
            backend: runtime.backend,
            hint: "This backend can't pause an authentication challenge"
          }),
          id
        ))
      }
      const reportsDownloads = reports("downloads")
      const asked = options?.downloads ?? (!adopt && reportsDownloads ? "temporary" : "none")
      // The browser runs in a working directory of its own, so a relative directory is resolved here, against the
      // program's, before the browser sees it
      const directory = typeof asked !== "object" || Paths.isAbsolute(asked.directory)
        ? undefined
        : Option.isSome(runtime.path)
        ? runtime.path.value.resolve(asked.directory)
        : yield* Effect.fail(contextError(
          operation,
          new Reason.InvalidInput({
            input: "downloads",
            expected: "an absolute directory, or a relative one with Effect's Path in the browser's layer",
            hint: `${asked.directory} is relative, and the browser's layer was built without Effect's Path`
          }),
          id
        ))
      // A temporary one is in the ledger while it exists, forgotten after it is removed
      const ledger = yield* Ledger.CurrentLedger
      let made: string | undefined
      yield* Effect.addFinalizer(() =>
        made === undefined ? Effect.void : ledger.remove({ _tag: "Directory", path: made })
      )
      const downloads = asked === "deny" || asked === "none"
        ? Option.none<string>()
        : typeof asked === "object"
        ? Option.some(directory ?? asked.directory)
        : Option.isNone(runtime.fileSystem)
        ? Option.none<string>()
        : Option.some(
          yield* runtime.fileSystem.value.makeTempDirectoryScoped({ prefix: "strider-downloads-" }).pipe(
            Effect.mapError((error) =>
              contextError(
                operation,
                new Reason.BackendFailure({
                  kind: "Rejected",
                  method: "FileSystem.makeTempDirectoryScoped",
                  hint: `Couldn't create the context's download directory: ${error.message}`
                }),
                id
              )
            )
          )
        )
      if (asked === "temporary" && Option.isSome(downloads)) {
        made = downloads.value
        yield* ledger.add({ _tag: "Directory", path: downloads.value })
      }
      // A context's client certificate proxy outlives the context, which this scope removes first
      const certificateProxy = preparedCertificates === undefined
        ? Option.none<number>()
        : Option.some(
          (yield* ClientCertificates.serve(preparedCertificates, {
            acceptInsecureCerts: options?.acceptInsecureCerts ?? false
          }).pipe(Effect.mapError((error) =>
            contextError(
              operation,
              new Reason.BackendFailure({
                kind: "Rejected",
                method: "ClientCertificates.serve",
                hint: `Couldn't start the context's client certificate proxy: ${error.message}`
              }),
              id
            )
          ))).port
        )
      // Removed when the scope closes, waiting for its end under a budget of its own (`Model.remove`)
      const entry = yield* BoundedAdapter.acquiring(
        (mode !== undefined && "context" in mode
          ? Effect.succeed(mode.context)
          : adapter.createUserContext({
            proxy,
            certificateProxy,
            acceptInsecureCerts: options?.acceptInsecureCerts ?? false,
            reclaimable,
            focusEmulated: focus === "emulated",
            // A viewport without a scale declares the default of 1; with no viewport, the context takes the scale of a
            // viewport for every context
            deviceScaleFactor: options?.emulation?.viewport === undefined
              ? undefined
              : options.emulation.viewport.deviceScaleFactor ?? 1,
            requestTiming: options?.requestTiming,
            requestSizes: options?.requestSizes,
            downloadsDeclared: asked === "deny" || Option.isSome(downloads)
          })).pipe(
            Effect.catch(failed)
          ),
        yield* model.creating(ownerScope, "context"),
        (made) =>
          Effect.acquireRelease(
            (mode !== undefined && "context" in mode ? model.context(made) : model.createdContext(made)).pipe(
              // Set as the entry is acquired, so setup's end lists it even if setup is interrupted right after
              Effect.tap((entry) => Effect.sync(() => void (awaiting.entry = entry)))
            ),
            (entry) =>
              (!committed() || (reclaimable && Handoff.leavesOpen(ownerScope))
                ? Effect.void
                : model.remove(entry, held?.gaveUp)).pipe(
                  Effect.ensuring(Effect.sync(() => {
                    if (handle === undefined || contexts.get(entry.id) !== handle) return
                    if (!committed() && previous !== undefined) contexts.set(entry.id, previous)
                    else contexts.delete(entry.id)
                  }))
                )
          ).pipe(
            // With the acquisition, so the context never exists without what removes it
            Effect.tap(() => held?.acquired ?? Effect.void)
          )
      )
      // A context this scope created is removed with it, which closes the pages it released in it
      if (mode === undefined || !("context" in mode)) {
        model.removedWith(entry, ownerScope, () => committed() && !(reclaimable && Handoff.leavesOpen(ownerScope)))
      }
      yield* StorageStates.track(runtime, entry, {
        state: options?.storageState,
        replaceable: options?.storageStateTracking === true
      })
      const created = entry.id
      // Owned contexts decide dialogs no handler claims at once, and cancel file choosers no handler answers
      // (CONCEPTS.md §5)
      const settings = (yield* entry.state.get).settings
      if (ownership !== undefined) {
        yield* Effect.addFinalizer(() => committed() ? Effect.void : model.configure(entry, settings))
      }
      yield* model.configure(entry, {
        owned: true,
        reclaimable,
        policy: adopt ? Option.none() : Option.some(options?.dialogs ?? "dismiss"),
        eventLog: options?.eventLog ?? settings.eventLog,
        keyboardLayout: options?.keyboardLayout ?? settings.keyboardLayout,
        testIdAttribute: options?.testIdAttribute ?? settings.testIdAttribute,
        baseURL: baseURL ?? settings.baseURL
      })
      const scope: Adapter.DeclarationScope = { _tag: "UserContext", context: created }
      // Set by the first of this scope's finalizers to run, below the declarations, ahead of their releases: the
      // context is removed when this scope closes unless it is handed off or not yet committed (the release above)
      let retiring = false
      // Where file choosers aren't reported, as on stock WebKit, the browser cancels them itself
      if (!adopt && reports("fileChooser")) {
        yield* adapter.declare(scope, { _tag: "FileChooser", retiring: () => retiring }).pipe(Effect.catch(failed))
      }
      if (credentials !== undefined) {
        yield* model.route(entry, {
          phase: "auth",
          preset: yield* Diagnostics.CurrentPreset,
          // The context's credentials answer every challenge
          pattern: UrlPattern.snapshot("**"),
          matches: () => true,
          ask: (_obligation, paused) =>
            Effect.succeed({
              _tag: "Decided",
              decision: paused.authSource === "server" &&
                  (credentialOrigin === undefined ||
                    URL.parse(Urls.httpScheme(paused.request.url))?.origin === credentialOrigin)
                ? {
                  _tag: "ProvideCredentials",
                  username: credentials.username,
                  password: Redacted.value(credentials.password),
                  once: true
                }
                : { _tag: "CancelAuth" }
            })
        })
        yield* adapter.declare(scope, {
          _tag: "Intercept",
          patterns: ["*"],
          phases: ["auth"],
          retiring: () => retiring
        }).pipe(
          Effect.catch(failed)
        )
      }
      // A challenge no route answers gets the server's response, never the browser's prompt, which nothing answers
      // headless (QUIRKS.md, Q95 and Q252). By default only where pausing challenges pauses nothing else: on
      // Chromium it pauses every document, which keeps request interception on and slows every request
      const fully = capabilities.some((entry) => entry.name === "network.challenges" && entry.status === "supported")
      const cancelsChallenges = reports("network.challenges") && (options?.cancelChallenges ?? fully)
      if (cancelsChallenges && !adopt) {
        yield* adapter.declare(scope, { _tag: "Challenges", retiring: () => retiring }).pipe(Effect.catch(failed))
      }
      if (asked === "deny") {
        yield* adapter.declare(scope, { _tag: "Downloads", behavior: { _tag: "Deny" }, retiring: () => retiring }).pipe(
          Effect.catch(failed)
        )
        yield* Effect.annotateCurrentSpan("browser.context.downloads", "deny")
      } else if (Option.isSome(downloads)) {
        yield* adapter.declare(scope, {
          _tag: "Downloads",
          behavior: { _tag: "Allow", directory: downloads.value },
          retiring: () => retiring
        }).pipe(Effect.catch(failed))
        yield* Effect.annotateCurrentSpan("browser.context.downloads", downloads.value)
      }
      // This setup's directory replaces an earlier setup's, as a reclaim's does; its downloads keep their own.
      // A reclaim that fails before it commits rolls its declarations back, and the earlier directory with them
      const priorDownloads = entry.downloads
      const priorChallenges = entry.cancelsChallenges
      const priorNetworkPolicy = entry.routeFetchPolicy
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (committed()) return
          entry.downloads = priorDownloads
          entry.cancelsChallenges = priorChallenges
          entry.routeFetchPolicy = priorNetworkPolicy
        })
      )
      // An adopted context declares nothing here, but it records what its claim said, so a later claim keeps it
      entry.cancelsChallenges = cancelsChallenges
      const existing = mode !== undefined && "context" in mode
      const inheritedNetwork = existing && mode.launch !== true ? undefined : launchedNetwork
      const networkRefusal = existing ? mode.networkRefusal : undefined
      entry.routeFetchPolicy = networkRefusal ?? (Option.isSome(proxy)
        ? "proxy"
        : options?.acceptInsecureCerts === true || preparedCertificates !== undefined
        ? "tls"
        : inheritedNetwork !== "direct"
        ? inheritedNetwork
        : credentials === undefined
        ? "direct"
        : { username: credentials.username, password: credentials.password, origin: credentialOrigin })
      entry.downloads = asked !== "deny" && Option.isSome(downloads)
        ? { path: downloads.value, temporary: asked === "temporary" }
        : undefined
      // The options that are declarations, held for the context's life, before its first page
      if (options?.emulation !== undefined || focus === "emulated" || options?.bypassCSP === true) {
        yield* Emulation.declare(
          { runtime, scope, operation, retiring: () => retiring },
          [
            ...emulationFields,
            ...(focus === "emulated"
              ? [{ capability: "emulation.focus", override: { _tag: "FocusEmulation", enabled: true } } as const]
              : []),
            ...(options?.bypassCSP === true
              ? [{ capability: "bypassCSP", override: { _tag: "BypassCsp", enabled: true } } as const]
              : [])
          ],
          id
        ).pipe(Effect.mapError((error) =>
          Deadline.isTimeout(error)
            ? error
            : contextError(operation, asContextReason(Target.isTargetGone(error) ? error : error.reason), id)
        ))
      }
      // What a trace's header states of it; a reclaim that fails before it commits restores the earlier setup's
      const priorCreated = entry.created
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (!committed()) entry.created = priorCreated
        })
      )
      entry.created = Emulation.created(options?.emulation)
      // Added after every declaration the context holds for its life, so it runs before their releases
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          retiring = committed() && !(reclaimable && Handoff.leavesOpen(ownerScope))
        })
      )
      if (options?.permissions !== undefined) {
        yield* Grants.grant(runtime, entry, operation, "granted", options.permissions, undefined).pipe(
          Effect.mapError((error) =>
            Deadline.isTimeout(error)
              ? error
              : contextError(
                operation,
                asContextReason(Target.isTargetGone(error) ? error : error.reason),
                id
              )
          )
        )
      }
      const context: UserContext.UserContext = makeContext(runtime, entry, {
        recovered: mode !== undefined && "context" in mode,
        grant: Option.none(),
        page: (pageEntry) => Option.getOrThrow(runtime.page(pageEntry)),
        control: Effect.sync(() => context)
      })
      previous = contexts.get(created)
      handle = context
      contexts.set(created, context)
      // A new context is removed when saved storage fails; a borrowed context must survive failed setup.
      if (options?.storageState !== undefined) {
        yield* StorageStates.applyState(runtime, context, options.storageState, id).pipe(
          Effect.onError(() =>
            ownership === undefined ? adapter.removeUserContext(created).pipe(Effect.ignore) : Effect.void
          )
        )
      }
      if (ownership === undefined) Handoff.ownContext(entry, ownerScope)
      return context
    }).pipe(
      Effect.ensuring(Effect.suspend(() => settled(awaiting))),
      Operation.named(operation)
    )
  }

  // Setup is interruptible; ownership, registrations and delivery share a single commit region.
  const recover = <A>(
    options: UserContext.Options | undefined,
    id: UserContext.Id,
    adopt: boolean,
    complete: (context: UserContext.UserContext, scope: Scope.Scope) => Effect.Effect<A>
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        const scope = yield* Scope.fork(yield* Effect.scope)
        const ownership = { committed: false }
        const context = yield* restore(
          setupContext(options, { context: id, ownership, adopt }).pipe(Scope.provide(scope))
        ).pipe(Effect.onError(() => Scope.close(scope, Exit.void).pipe(Effect.provideService(Cleanup.Confirm, true))))
        const entry = yield* model.context(id)
        // Existing pages need release steps before the context's declarations are torn down, too.
        for (const page of entry.state.getUnsafe().pages) yield* model.transfer(page.id, scope)
        Handoff.ownContext(entry, scope)
        Handoff.allow(scope)
        ownership.committed = true
        return yield* complete(context, scope)
      })
    )
  const newContext = Effect.fnUntraced(function*(
    options?: UserContext.Options,
    mode?: { readonly reclaimable: true } | { readonly context: UserContext.Id }
  ) {
    if (mode !== undefined && "context" in mode) {
      return yield* recover(options, mode.context, false, (context) => Effect.succeed(context))
    }
    const context = yield* setupContext(options, mode)
    if (mode !== undefined) Handoff.allow(yield* Effect.scope)
    return context
  })

  const defaultEntry = yield* model.context(adapter.defaultContext)
  defaultEntry.routeFetchPolicy = launchedNetwork
  const defaultContext = makeObservedContext(runtime, defaultEntry, upgradeContext(defaultEntry))
  const browser: Browser.Browser = {
    [BrowserTypeId]: BrowserTypeId,
    info: adapter.info,
    capabilities: Watchable.make({
      ref: adapter.capabilities,
      project: Option.some,
      ended: () => Option.none(),
      target: { _tag: "Browser" },
      operation: "Browser.capabilities.waitFor"
    }),
    newContext,
    newPage: Operation.fn("Browser.newPage")(function*(options?: UserContext.Options) {
      const context = yield* newContext(options).pipe(
        Effect.mapError((error) => {
          if (Deadline.isTimeout(error)) return error
          const pageError = new Page.PageError({
            operation: "Browser.newPage",
            reason: error.reason._tag === "Incompatible" || error.reason._tag === "PartiallyApplied"
              ? new Page.InitializationFailed({ step: "create the context", hint: error.reason.message })
              : error.reason,
            diagnostics: error.diagnostics
          })
          return Redaction.hasErrorMessage(error.reason)
            ? Redaction.withErrorMessage(
              pageError,
              (p) => `Browser.newPage: ${Redaction.errorMessage(error.reason, error.reason.message, p)}`
            )
            : pageError
        })
      )
      return yield* context.newPage
    }),
    pages: Watchable.make({
      ref: model.pages,
      project: (pages) => Option.some(pages.map(runtime.observed)),
      ended: () => Option.none(),
      target: { _tag: "Browser" },
      operation: "Browser.pages.waitFor"
    }),
    defaultContext,
    closed: model.ended,
    isConnected: model.isConnected,
    close: Effect.gen(function*() {
      const { id } = yield* Operation.record
      yield* model.closeBrowser.pipe(
        Effect.catch((error): Effect.Effect<void, Browser.BrowserError | Deadline.Timeout> => {
          const mapped = Operation.fromAdapter(error, id, runtime.backend)
          if (mapped._tag === "Gone") return Effect.void
          if (mapped._tag === "Timeout") return Effect.fail(mapped.error)
          return Effect.fail(
            new Browser.BrowserError({
              reason: mapped.reason._tag === "Unsupported" ? mapped.reason : new Reason.BackendFailure({
                kind: "Rejected",
                method: "browser.close",
                hint: mapped.reason.message
              }),
              diagnostics: Operation.diagnostics(id)
            })
          )
        })
      )
    }).pipe(Operation.named("Browser.close")),
    contexts: Watchable.make({
      ref: model.contexts,
      project: (entries) => {
        const listed: Array<UserContext.ObservedUserContext> = [defaultContext]
        for (const entry of entries) {
          if (entry === defaultEntry) continue
          const created = contexts.get(entry.id)
          if (created !== undefined) {
            listed.push(created)
            continue
          }
          const known = observedContexts.get(entry)
          if (known !== undefined) {
            listed.push(known)
            continue
          }
          // One this connection is creating is listed once `newContext` has its handle
          if (entry.awaitingHandle === true) continue
          const context = makeObservedContext(runtime, entry, upgradeContext(entry))
          observedContexts.set(entry, context)
          listed.push(context)
        }
        return Option.some(listed)
      },
      ended: () => Option.none(),
      target: { _tag: "Browser" },
      operation: "Browser.contexts.waitFor"
    })
  }
  ClaimHooks.register(browser, { runtime, context: newContext, recover })
  // A launch's default context options, for the connection's life: the context is borrowed, never owned, so its
  // declarations are released when the connection's scope closes and the context itself is never removed
  configureDefault.set(browser, (options, networkRefusal) =>
    setupContext(options, {
      context: adapter.defaultContext,
      ownership: { committed: false },
      launch: true,
      networkRefusal
    }))
  return browser
})

/**
 * The layer a backend builds: `connect` launches its browser and connects its adapter with the model's sink,
 * for the layer's scope.
 */
export const layer = <E, R>(
  connect: (sink: Adapter.Sink) => Effect.Effect<Adapter.AdapterConnection, E, R>,
  launchedNetwork?: true
): Layer.Layer<Browser.Browser, E, Exclude<R, Scope.Scope>> =>
  Layer.effect(BrowserService.Browser)(
    Effect.map(build(connect, undefined, launchedNetwork === true ? "direct" : undefined), ({ browser }) => browser)
  )

/**
 * The layer a backend's launch builds: `layer`, whose default context takes `defaultContext` for the connection's
 * life. An option only creating a context sets is refused before the browser starts, unless the launch has set it
 * and taken it out. A proxy is the launch's to set: it's validated, checked against what the backend's launch can
 * apply (`refuseProxy`), and handed to `connect`. What else the backend's launch can't apply to the default context is
 * refused before the browser starts too (`refuseDefault`).
 */
export const layerLaunched = <E, R>(
  backend: string,
  defaultContext: UserContext.Options | undefined,
  refuseProxy: (proxy: Adapter.ProxyOptions) => Reason.Unsupported | undefined,
  connect: (sink: Adapter.Sink, proxy: Adapter.ProxyOptions | undefined) => Effect.Effect<
    Adapter.AdapterConnection,
    E,
    R
  >,
  refuseDefault?: (options: UserContext.Options) => Reason.Unsupported | undefined,
  networkPolicy?: () => Model.LaunchNetworkPolicy
): Layer.Layer<
  Browser.Browser,
  E | Browser.BrowserError | UserContext.UserContextError | Deadline.Timeout,
  Exclude<R, Scope.Scope>
> =>
  Layer.effect(BrowserService.Browser)(Effect.gen(function*() {
    const { proxy: requested, acceptInsecureCerts, ...rest } = defaultContext ?? {}
    const refuse = (reason: UserContext.UserContextErrorReason) =>
      Effect.flatMap(Operation.record, ({ id }) => Effect.fail(contextError("Browser.launch", reason, id)))
        .pipe(Operation.named("Browser.launch"))
    const refused = creationOnly(rest, backend) ?? refuseDefault?.(rest)
    if (refused !== undefined) return yield* refuse(refused)
    let proxy: Adapter.ProxyOptions | undefined
    if (requested !== undefined) {
      proxy = yield* Proxy.normalize(requested, backend).pipe(Effect.catch(refuse))
      const unsupported = refuseProxy(proxy)
      if (unsupported !== undefined) return yield* refuse(unsupported)
    }
    // What the layer runs in, before the launch's operation and span, for the model, which outlives the launch
    const outside = yield* Effect.context<never>()
    // The whole launch is one operation, under the deadline in force: the process's start, its readiness, the
    // connection, and the default context's configuration. A launch that fails closes the browser it started
    return yield* Effect.gen(function*() {
      const record = yield* Operation.record
      return yield* Launch.bound(
        record,
        Effect.gen(function*() {
          const { browser, scope } = yield* build(
            (sink) => connect(sink, proxy),
            outside,
            networkPolicy?.() ?? "direct"
          )
          if (defaultContext !== undefined) {
            yield* Launch.waiting("the default context's configuration")
            // In the browser's scope, which closes as the layer's does
            yield* configureDefault.get(browser)!(
              rest,
              proxy !== undefined ? "proxy" : acceptInsecureCerts === true ? "tls" : undefined
            ).pipe(
              Scope.provide(scope),
              Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))
            )
          }
          return browser
        })
      )
    }).pipe(Operation.named("Browser.launch"))
  }))

const build = Effect.fnUntraced(function*<E, R>(
  connect: (sink: Adapter.Sink) => Effect.Effect<Adapter.AdapterConnection, E, R>,
  outside?: Context.Context<never>,
  launchedNetwork?: Model.LaunchNetworkPolicy
) {
  // The browser lives in a scope of its own, and the closing mark is the outer scope's last finalizer, so it runs
  // before anything the browser's scope gained, such as a context's process or a page, closes
  const outer = yield* Effect.scope
  const inner = yield* Scope.fork(outer)
  return yield* Effect.gen(function*() {
    // The model outlives a launch: its fold keeps the context it's made in for every step it applies and the handlers
    // those run, so it's made in the layer's in place of the launch's, with none of its operation, deadline or span
    const made = Model.make().pipe(Scope.provide(inner))
    const { sink, attach, closing } =
      yield* (outside === undefined ? made : Effect.updateContext(made, (_: Context.Context<never>) => outside))
    yield* Effect.addFinalizer(() => closing)
    const adapter = yield* connect(sink).pipe(Scope.provide(inner))
    const model = yield* attach(adapter).pipe(Scope.provide(inner))
    return { browser: yield* make(model, launchedNetwork).pipe(Scope.provide(inner)), scope: inner }
  }).pipe(
    // A build that fails or is interrupted, as at a launch's deadline, closes what it started, such as the browser
    Effect.onExit((exit) => Exit.isFailure(exit) ? Scope.close(inner, exit) : Effect.void)
  )
})
