/**
 * Watching a context's or a page's WebSockets through the page script (`webSocketShim.ts`), whose reports become
 * the model's connections, as a browser's own reports do.
 */
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Encoding from "effect/encoding/Base64"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as Deadline from "../Deadline.ts"
import * as NetworkConnection from "../NetworkConnection.ts"
import * as Reason from "../Reason.ts"
import type * as Target from "../Target.ts"
import * as Url from "../Url.ts"
import * as WebSocketObservation from "../WebSocketObservation.ts"
import * as Adapter from "./adapter.ts"
import * as BoundedAdapter from "./boundedAdapter.ts"
import * as BrowserClock from "./browserClock.ts"
import * as DeclarationCleanup from "./declarationCleanup.ts"
import * as Events from "./events.ts"
import * as Handlers from "./handlers.ts"
import * as InitScripts from "./initScripts.ts"
import type * as Model from "./model.ts"
import * as Operation from "./operation.ts"
import * as Runtime from "./runtime.ts"
import * as Routes from "./webSocketRoutes.ts"
import * as Shim from "./webSocketShim.ts"

export interface Options {
  /** Whether dedicated workers' sockets are watched too. */
  readonly workers?: boolean | undefined
  /** Whether a document is watched before its own scripts run, or as soon as it can be. */
  readonly timing?: "beforeAuthorScript" | "bestEffort" | undefined
}

/** What a connection whose `error` event fired fails with: the event carries no reason. */
export const errorMessage = "The WebSocket fired an error event, which carries no reason"

/** A report the script sends, as `webSocketShim.ts` writes it. */
export const Report = Schema.Struct({
  type: Schema.String,
  id: Schema.String,
  url: Schema.optional(Schema.String),
  direction: Schema.optional(Schema.Literals(["page", "server"])),
  message: Schema.optional(Schema.Union([
    Schema.TaggedStruct("Text", { data: Schema.String }),
    Schema.TaggedStruct("Binary", { data: Schema.String }),
    Schema.TaggedStruct("Omitted", { size: Schema.Number })
  ]))
})
export type Report = typeof Report.Type

/** A connection's id: unique to the observation and the realm, since each realm's script numbers its own sockets. */
export const connectionId = (token: string, realm: Target.RealmId, id: string): NetworkConnection.Id =>
  NetworkConnection.Id.make(`${token}:${realm}:${id}`)

/** The model's fact for one report, or none for a report with nothing to fold, as an open or a malformed one. */
export const toFact = (
  token: string,
  realm: Target.RealmId,
  report: Report
): Option.Option<Model.ScriptConnectionFact> => {
  const connection = connectionId(token, realm, report.id)
  switch (report.type) {
    case "socketCreated":
      return report.url === undefined
        ? Option.none()
        : Option.some({ _tag: "ConnectionOpened", connection, kind: "webSocket", url: Url.Url.make(report.url) })
    case "socketMessage": {
      const message = report.message
      if (message === undefined || report.direction === undefined) return Option.none()
      let payload: NetworkConnection.Frame["payload"]
      if (message._tag === "Text") payload = { _tag: "Text", text: message.data }
      else if (message._tag === "Omitted") payload = message
      else {
        const bytes = Encoding.decode(message.data)
        if (Result.isFailure(bytes)) return Option.none()
        payload = { _tag: "Binary", bytes: bytes.success }
      }
      return Option.some({
        _tag: "ConnectionFrame",
        connection,
        frame: new NetworkConnection.Frame({
          direction: report.direction === "page" ? "sent" : "received",
          payload,
          at: Adapter.now()
        })
      })
    }
    case "socketError":
      return Option.some({ _tag: "ConnectionFailed", connection, error: errorMessage })
    case "socketOverflow":
      return Option.some({ _tag: "ConnectionOverflowed", connection })
    case "socketClosed":
      return Option.some({ _tag: "ConnectionClosed", connection })
    default:
      return Option.none()
  }
}

/**
 * A stand-in for a connection a page script lost, which a subscription that could have taken it accepts: a WebSocket
 * the script reported. Its URL, page and frame are unknown, so filters take it whatever URL they match (`isLost`),
 * and read nothing else of it.
 */
const lostConnection = { kind: "webSocket", observedBy: "script" } as unknown as Model.ConnectionEntry

/** Whether a connection is the stand-in for one a page script lost, which a filter takes whatever its URL. */
export const isLost = (connection: Model.ConnectionEntry): boolean => connection === lostConnection

/** How many message reports of a socket the host takes before it acknowledges them, well inside the script's 256. */
const acknowledgeEvery = 64
/** The reports of a socket's creation, open, error and close, which the script bounds by their own credit. */
const lifecycleTypes = new Set(["socketCreated", "socketOpened", "socketError", "socketClosed"])
/** The most reports waiting to be folded at once; past it, a realm's connections overflow. */
const capacity = 4096

type Item =
  | {
    readonly _tag: "Report"
    readonly realm: Target.RealmId
    readonly payload: Effect.Effect<string, Adapter.AdapterError>
    readonly alive: () => boolean
    readonly release: Effect.Effect<void>
  }
  /** The host refused one of the realm's reports, or couldn't read it. */
  | { readonly _tag: "Failed"; readonly realm: Target.RealmId }
  | { readonly _tag: "Ended"; readonly realm: Target.RealmId }

/**
 * Watches the WebSockets of a context's pages, or of one page, for the scope: each socket no route answers becomes
 * a connection of its page and context, reported by the script. A connection the script stops reporting, past its
 * bound, fails its `frames` with `EventOverflow`; one still open when the scope closes ends as unobserved.
 */
export const observe = (
  runtime: Runtime.Runtime,
  entry: Model.ContextEntry,
  /** The page to watch, or none for the whole context. */
  page: Model.PageEntry | undefined,
  options: Options
): Effect.Effect<
  { readonly remove: Effect.Effect<void> },
  Adapter.AdapterError | Deadline.Timeout | Reason.Unsupported | Target.TargetGone,
  Scope.Scope
> =>
  Effect.gen(function*() {
    const adapter = runtime.model.adapter
    if (options.workers) yield* InitScripts.inWorkers(runtime)
    const environment = yield* Effect.context<never>()
    const budget = yield* Deadline.DefaultBudget
    const clock = yield* BrowserClock.CurrentClock
    const scope = yield* Scope.fork(yield* Effect.scope)
    const bridgeScope = yield* Scope.fork(scope)
    // The init script's registration, which removal ends while the bridge still listens
    const registration = yield* Scope.fork(scope)
    const token = crypto.randomUUID()
    // Unrelated to the token: the page can see the binding's name until the script captures it.
    const name = `__strider_ws_${crypto.randomUUID().replaceAll("-", "")}`
    const transport = adapter.info.protocol === "webkit" ? "console" : "binding"
    const restoring = Routes.restoresOf(runtime, entry)
    const source = Shim.observeSource(name, token, transport, restoring.secret, adapter.info.protocol === "bidi")
    let live = true
    // Whether a realm's reference to its script is kept: past `live`, so that removal gets those still arriving
    let accepting = true
    /** The realms whose shim this observation uses. */
    const realms = new Set<Target.RealmId>()
    const shims = Routes.realmShims(runtime, entry)
    const captured = new Map<Target.RealmId, Deferred.Deferred<void>>()
    const reference = (realm: Target.RealmId) => {
      let ready = captured.get(realm)
      if (ready === undefined) {
        ready = Deferred.makeUnsafe<void>()
        captured.set(realm, ready)
      }
      return ready
    }
    /** Each realm's connections still open, by the script's id, with their message reports not yet acknowledged. */
    const open = new Map<Target.RealmId, Map<string, { unacknowledged: number }>>()
    const items = yield* Queue.unbounded<Item>()
    let waiting = 0
    /** The release of each payload received and not yet released, so removal releases the ones it leaves queued. */
    const owned = new Set<Effect.Effect<void>>()
    const release = (realm: Target.RealmId) => {
      captured.delete(realm)
      realms.delete(realm)
      return shims.leave(realm, token, Option.getOrUndefined(runtime.model.realmPage(realm))).pipe(Effect.ignore)
    }
    const command = (realm: Target.RealmId, value: Record<string, unknown>) =>
      Effect.suspend(() => {
        const handle = realms.has(realm) ? shims.get(realm)?.handle : undefined
        return handle === undefined ? Effect.void : adapter.evaluate(realm, {
          functionDeclaration: Shim.command(token, value),
          arguments: [{ _tag: "Handle", handle }],
          awaitPromise: true,
          result: "value",
          userActivation: false
        }).pipe(Effect.asVoid)
      })
    const report = (realm: Target.RealmId, fact: Model.ScriptConnectionFact) =>
      runtime.model.reportConnection(realm, fact)
    /** The channels each realm's lost observer stands lost on, until the realm ends or the observation is removed. */
    const losses = new Map<Target.RealmId, Array<Events.Channel<Model.ConnectionEntry>>>()
    const regain = (realm: Target.RealmId) => {
      for (const channel of losses.get(realm) ?? []) Events.regain(channel, `${token}:${realm}`)
      losses.delete(realm)
    }
    /**
     * Ends what the script can no longer report of a realm's connections: their frames fail, and their ends come only
     * when the realm ends. A report the observer stopped with, or one the host refused or couldn't read, which may have
     * been that notice, may also have been a socket's creation, so the subscriptions of the realm's page and context
     * that could have taken it fail too, rather than miss a connection unseen. Since the observer may report nothing
     * more of the realm, those subscribed later fail too, until the realm ends or the observation is removed.
     */
    const overflow = (realm: Target.RealmId) =>
      Effect.sync(() => {
        const owner = runtime.model.realmPage(realm)
        const pages = Option.isSome(owner)
          ? [owner.value]
          : page === undefined
          ? entry.state.getUnsafe().pages
          : [page]
        const channels = [entry.events.connection, ...pages.map((each) => each.events.connection)]
        regain(realm)
        losses.set(realm, channels)
        for (const channel of channels) Events.lose(channel, `${token}:${realm}`, lostConnection)
      }).pipe(Effect.andThen(Effect.forEach(
        [...(open.get(realm)?.keys() ?? [])],
        (id) => report(realm, { _tag: "ConnectionOverflowed", connection: connectionId(token, realm, id) }),
        { discard: true }
      )))
    /** Each realm's lifecycle reports taken and not yet acknowledged. */
    const lifecycles = new Map<Target.RealmId, number>()
    /**
     * The sockets each realm's script has reported creating. A restored document's script still reports those it was
     * left with, which this realm has no connection for.
     */
    const creations = new Map<Target.RealmId, Set<string>>()
    const fold = Effect.fnUntraced(function*(realm: Target.RealmId, value: Report) {
      if (value.type === "observerOverflow") return yield* overflow(realm)
      if (lifecycleTypes.has(value.type)) {
        const taken = (lifecycles.get(realm) ?? 0) + 1
        lifecycles.set(realm, taken >= acknowledgeEvery ? 0 : taken)
        if (taken >= acknowledgeEvery) {
          yield* command(realm, { type: "observedLifecycle", count: taken }).pipe(Effect.ignore)
        }
      }
      const fact = toFact(token, realm, value)
      if (Option.isNone(fact)) return
      let created = creations.get(realm)
      if (value.type === "socketCreated") {
        if (created === undefined) creations.set(realm, created = new Set())
        created.add(value.id)
      } else if (created?.has(value.id) !== true) return
      else if (value.type === "socketClosed") created.delete(value.id)
      let sockets = open.get(realm)
      if (sockets === undefined) {
        sockets = new Map()
        open.set(realm, sockets)
      }
      if (fact.value._tag === "ConnectionOpened") sockets.set(value.id, { unacknowledged: 0 })
      else if (fact.value._tag === "ConnectionClosed") sockets.delete(value.id)
      yield* report(realm, fact.value)
      const socket = sockets.get(value.id)
      if (fact.value._tag !== "ConnectionFrame" || socket === undefined) return
      if (++socket.unacknowledged < acknowledgeEvery) return
      const count = socket.unacknowledged
      socket.unacknowledged = 0
      yield* command(realm, { type: "observed", id: value.id, count }).pipe(Effect.ignore)
    })
    const take = (item: Item): Effect.Effect<void> => {
      switch (item._tag) {
        case "Failed":
          return overflow(item.realm)
        case "Ended": {
          // A document that ends takes its sockets with it, whether or not its script could still report their close
          const sockets = [...(open.get(item.realm)?.keys() ?? [])]
          open.delete(item.realm)
          lifecycles.delete(item.realm)
          creations.delete(item.realm)
          regain(item.realm)
          return Effect.forEach(
            sockets,
            (id) => report(item.realm, { _tag: "ConnectionClosed", connection: connectionId(token, item.realm, id) }),
            { discard: true }
          ).pipe(Effect.andThen(release(item.realm)))
        }
        case "Report":
          return Deferred.await(reference(item.realm)).pipe(
            Effect.andThen(item.payload),
            Effect.interruptible,
            BrowserClock.timeoutOn(clock, Duration.toMillis(budget)),
            Effect.flatMap((payload) =>
              Option.isNone(payload) || !item.alive() || !live
                ? Option.isNone(payload) && item.alive() ? overflow(item.realm) : Effect.void
                : Schema.decodeUnknownEffect(Report)(JSON.parse(payload.value)).pipe(
                  Effect.flatMap((value) => fold(item.realm, value))
                )
            ),
            Effect.catchCause((cause) =>
              !item.alive() || !live
                ? Effect.void
                : Handlers.report("WebSocket observation report failed", cause).pipe(
                  Effect.andThen(overflow(item.realm))
                )
            ),
            Effect.ensuring(Effect.sync(() => waiting--)),
            Effect.ensuring(item.release)
          )
      }
    }
    yield* Stream.fromQueue(items).pipe(
      Stream.runForEach(take),
      Operation.detached,
      Effect.provideContext(environment),
      Effect.forkIn(scope)
    )
    const bridge: Adapter.HostBridge = {
      name,
      token,
      scope: bridgeScope,
      // The shim takes the channel off `window`, and the restore step hands it the new one
      reconnects: true,
      captured: (realm, handle, isAlive) =>
        Effect.suspend(() => {
          if (!accepting || isAlive?.() === false) return adapter.releaseHandles([handle])
          const joined = shims.join(realm, token, handle)
          realms.add(realm)
          Deferred.doneUnsafe(reference(realm), Effect.void)
          return joined
        }),
      receive: (realm, payload, _origin, ownership) => {
        if (!live || !ownership.isAlive()) return false
        if (waiting >= capacity) {
          Queue.offerUnsafe(items, { _tag: "Failed", realm })
          return false
        }
        waiting++
        let released = false
        const release: Effect.Effect<void> = Effect.suspend(() => {
          if (released) return Effect.void
          released = true
          owned.delete(release)
          return (ownership.release ?? Effect.void).pipe(Effect.ignore)
        }).pipe(Effect.uninterruptible)
        owned.add(release)
        Queue.offerUnsafe(items, { _tag: "Report", realm, payload, alive: ownership.isAlive, release })
        return true
      },
      failed: (realm) => void Queue.offerUnsafe(items, { _tag: "Failed", realm }),
      ended: (realm) => {
        Deferred.doneUnsafe(reference(realm), Effect.void)
        Queue.offerUnsafe(items, { _tag: "Ended", realm })
      }
    }
    const unregister = Effect.suspend(() => Scope.close(registration, Exit.void)).pipe(
      Effect.catchCause((cause) => Handlers.report("WebSocket observation unregistration failed", cause))
    )
    /** Releases what the registration holds, once, whether or not its removal ran. */
    let tornDown: Deferred.Deferred<void> | undefined
    const teardown = Effect.suspend(() => {
      if (tornDown !== undefined) return Deferred.await(tornDown)
      const done = tornDown = Deferred.makeUnsafe<void>()
      live = false
      return unregister.pipe(
        Effect.ensuring(Effect.suspend(() => {
          accepting = false
          return Scope.close(bridgeScope, Exit.void)
        })),
        Effect.ensuring(Effect.suspend(() => Effect.forEach([...realms], release, { discard: true }))),
        Effect.ensuring(Scope.close(scope, Exit.void)),
        Effect.ensuring(Effect.suspend(() => Effect.forEach([...owned], (release) => release, { discard: true }))),
        Effect.ensuring(Deferred.succeed(done, undefined)),
        Operation.detached,
        Effect.uninterruptible
      )
    })
    const declarationScope: Adapter.DeclarationScope = page === undefined
      ? { _tag: "UserContext", context: entry.id }
      : { _tag: "Page", page: page.id }
    const installing = Routes.installation(runtime, {
      inForce: () => live,
      token,
      failure: "WebSocket observation installation failed",
      budget: Duration.toMillis(budget)
    })
    const cleanup = Effect.suspend(() => {
      live = false
      restoring.live.delete(restorable)
      const removalFailed = "WebSocket observation removal failed"
      const removal = Routes.realmRemoval(runtime, {
        realms: () => realms,
        pageOf: (realm) => Option.getOrUndefined(runtime.model.realmPage(realm)),
        remove: (realm) => {
          const owner = Option.getOrUndefined(runtime.model.realmPage(realm))
          const removing = command(realm, { type: "remove" })
          return owner === undefined
            ? removing
            : Effect.asVoid(runtime.model.inPage(owner, removing, "removal", removalFailed))
        },
        failure: removalFailed,
        budget: Duration.toMillis(budget)
      })
      const pagesNow = page === undefined
        ? Effect.map(entry.state.get, (state) => state.pages)
        : Effect.succeed([page])
      // First from the documents noticed so far, as unregistering waits for every page, one with a dialog open included
      return pagesNow.pipe(
        Effect.flatMap(removal.known),
        // What was still open is reported no further: it ends as unobserved, not as closed
        Effect.andThen(Effect.suspend(() =>
          Effect.forEach(
            [...open.entries()],
            ([realm, sockets]) =>
              Effect.forEach(
                [...sockets.keys()],
                (id) => report(realm, { _tag: "ConnectionUnobserved", connection: connectionId(token, realm, id) }),
                { discard: true }
              ),
            { discard: true }
          )
        )),
        Effect.ensuring(Effect.sync(() => [...losses.keys()].forEach(regain))),
        // Then so that no document opened from here on runs the script, and out of those that did meanwhile. The pages
        // are listed after unregistering, so that a popup opened until then is among them.
        Effect.andThen(unregister),
        Effect.andThen(installing.settled),
        Effect.tap((stuck) => Effect.sync(() => stuck.forEach(removal.gaveUp))),
        Effect.andThen(Runtime.announcedPages(runtime, declarationScope)),
        Effect.andThen(pagesNow),
        Effect.flatMap(removal.since)
      )
    }).pipe(Effect.ensuring(teardown), Operation.detached)
    // Runs apart from its callers, so that interrupting one neither cuts it short nor lets another return early
    const remove = DeclarationCleanup.once(cleanup, teardown, runtime.model.scope)
    yield* Effect.addFinalizer(() => remove)
    const declaring = (restored: boolean) => () =>
      `(old) => {
                  const holder = old ?? ${Shim.join(restoring.secret)};
                  ${restored ? `holder.reconnect(${JSON.stringify(token)}, ${JSON.stringify(name)});` : ""}
                  holder.observe(${JSON.stringify(name)}, ${JSON.stringify(token)}, ${JSON.stringify(transport)});
                  return holder;
                }`
    const installInto = (
      each: Model.PageEntry,
      found: ReturnType<typeof adapter.realm>,
      declare: (realm: Target.RealmId) => string,
      /** Whether the realm may have nothing of the observation to hand back. */
      optional = false
    ) =>
      found.pipe(
        Effect.flatMap((realm) => {
          const evaluation = Effect.suspend(() => {
            // The shim already in the document is joined: a route's, so that routed sockets stay unobserved
            const old = shims.get(realm)
            return adapter.evaluate(realm, {
              functionDeclaration: declare(realm),
              arguments: old === undefined ? [] : [{ _tag: "Handle", handle: old.handle }],
              awaitPromise: false,
              result: "handle",
              userActivation: false
            })
          }).pipe(
            Effect.flatMap((result) =>
              result._tag === "Value" && "handle" in result.value && result.value.handle !== undefined
                ? installing.keep(realm, result.value.handle, bridge.captured(realm, result.value.handle))
                : optional
                ? Effect.void
                : Effect.die("Watching a loaded document's WebSockets returned no handle")
            )
          )
          return BoundedAdapter.following(
            installing.step(evaluation, each).pipe(Routes.inTurnIn(entry, realm)),
            "the call into the page",
            runtime.model.scope
          )
        }),
        Effect.catchIf(
          (error): error is Adapter.AdapterError =>
            error instanceof Adapter.AdapterError && error.reason._tag === "Gone",
          () => Effect.void
        )
      )
    const restorable: Routes.Restorable = {
      token,
      page,
      install: (each, document) => installInto(each, adapter.realm(document, { _tag: "Main" }), declaring(true)),
      reconnect: (each, realm) =>
        installInto(
          each,
          Effect.succeed(realm),
          () => Shim.reconnectWorker(restoring.secret, token, name, []),
          true
        )
    }
    restoring.live.add(restorable)
    yield* Effect.gen(function*() {
      yield* installing.step(
        adapter.declare(declarationScope, {
          _tag: "InitScript",
          source,
          world: { _tag: "Main" },
          phase: "environment",
          workers: options.workers ?? false,
          timing: options.timing ?? "beforeAuthorScript",
          after: [],
          hostBridge: bridge
        }).pipe(Scope.provide(registration))
      )
      yield* Runtime.announcedPages(runtime, declarationScope)
      // Documents already loaded are watched too, from now on: their sockets already open are not.
      const current = yield* entry.state.get
      for (const each of current.pages) {
        if (page !== undefined && each.id !== page.id) continue
        const state = yield* each.state.get
        const documents = [
          ...(state.status._tag === "Open" ? [state.status.document.id] : []),
          ...state.frames.flatMap((frame) => Option.toArray(frame.document))
        ]
        for (const document of documents) {
          if (!live) return
          yield* installInto(each, adapter.realm(document, { _tag: "Main" }), declaring(false))
        }
      }
    }).pipe(Effect.onError(() => remove))
    return { remove }
  })

/** How many registrations watch each context and page, so a subscription knows the script reports its sockets. */
const watching = new WeakMap<Model.ContextEntry | Model.PageEntry, number>()

/** Whether a script watches a page's sockets, or every page's of a context. */
export const watched = (target: Model.ContextEntry | Model.PageEntry): boolean =>
  (watching.get(target) ?? 0) > 0 || ("contextEntry" in target && (watching.get(target.contextEntry) ?? 0) > 0)

/** `Page.observeWebSockets` and `UserContext.observeWebSockets`: `observe`, with its options checked. */
export const register = (
  runtime: Runtime.Runtime,
  entry: Model.ContextEntry,
  page: Model.PageEntry | undefined,
  options: WebSocketObservation.Options
): Effect.Effect<
  WebSocketObservation.Registration,
  WebSocketObservation.WebSocketObservationError | Target.TargetGone | Deadline.Timeout,
  Scope.Scope
> =>
  Effect.gen(function*() {
    const record = yield* Operation.record
    const adapter = runtime.model.adapter
    const fail = (reason: WebSocketObservation.WebSocketObservationErrorReason) =>
      new WebSocketObservation.WebSocketObservationError({ reason, diagnostics: Operation.diagnosticsNow() })
    if (options?.implementation !== "script") {
      return yield* Effect.fail(fail(
        new Reason.InvalidInput({
          input: "implementation",
          expected: "\"script\"",
          hint: "Explicit consent to a main-world constructor shim is required"
        })
      ))
    }
    // A page's registration reaches no popup, and its page's later documents are watched before their scripts
    if (
      page === undefined &&
      (adapter.info.protocol === "webkit" || (adapter.info.protocol === "cdp" && adapter.ownership === "attached")) &&
      options.timing !== "bestEffort"
    ) {
      return yield* Effect.fail(fail(
        new Reason.Unsupported({
          capability: "networkConnections.script",
          backend: runtime.backend,
          hint: "New popups cannot be watched before their first script; choose timing: bestEffort explicitly"
        })
      ))
    }
    const owner = page ?? entry
    const { remove } = yield* observe(runtime, entry, page, options).pipe(
      Effect.mapError((error) => {
        if (error._tag === "TargetGone" || error._tag === "Timeout") return error
        if (error._tag === "Unsupported") return fail(error)
        const failure = Operation.fromAdapter(error, record.id, runtime.backend)
        return failure._tag === "Reason"
          ? fail(failure.reason as WebSocketObservation.WebSocketObservationErrorReason)
          : failure.error
      })
    )
    watching.set(owner, (watching.get(owner) ?? 0) + 1)
    let removed = false
    const release = Effect.suspend(() => {
      // Counted out once; every caller waits for the removal
      if (!removed) {
        removed = true
        watching.set(owner, (watching.get(owner) ?? 1) - 1)
      }
      return remove
    })
    yield* Effect.addFinalizer(() => release)
    return { remove: release }
  }).pipe(
    page === undefined
      ? Operation.named("UserContext.observeWebSockets", { attributes: { "browser.context.id": entry.id } })
      : Operation.named("Page.observeWebSockets", { attributes: { "browser.page.id": page.id } })
  )
