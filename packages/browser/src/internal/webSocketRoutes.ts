/** Context- and page-owned WebSocket declarations, detached handlers and conservative cross-realm credit leases. */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Encoding from "effect/encoding/Base64"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as Deadline from "../Deadline.ts"
import * as Diagnostics from "../Diagnostics.ts"
import * as Protocol from "../protocol/Protocol.ts"
import * as Reason from "../Reason.ts"
import * as Target from "../Target.ts"
import * as Url from "../Url.ts"
import * as WebSocketRoute from "../WebSocketRoute.ts"
import * as Adapter from "./adapter.ts"
import * as BaseUrl from "./baseUrl.ts"
import * as BoundedAdapter from "./boundedAdapter.ts"
import * as BrowserClock from "./browserClock.ts"
import * as DeclarationCleanup from "./declarationCleanup.ts"
import * as Events from "./events.ts"
import * as Handlers from "./handlers.ts"
import * as InitScripts from "./initScripts.ts"
import type * as Model from "./model.ts"
import * as Operation from "./operation.ts"
import * as Redaction from "./redaction.ts"
import * as Restoration from "./restoration.ts"
import * as Runtime from "./runtime.ts"
import * as UrlPattern from "./urlPattern.ts"
import * as Watchable from "./watchable.ts"
import * as Admission from "./webSocketAdmission.ts"
import * as Allocation from "./webSocketAllocation.ts"
import * as WebSocketDecision from "./webSocketDecision.ts"
import * as Shim from "./webSocketShim.ts"

/**
 * A realm has one constructor shim, whichever kind of registration made it, so those installing in a realm take turns:
 * each is given the shim the one before it made.
 */
const installationLocks = new WeakMap<
  Model.ContextEntry,
  Map<Target.RealmId, { readonly semaphore: Semaphore.Semaphore; users: number }>
>()
export const inTurnIn =
  (entry: Model.ContextEntry, realm: Target.RealmId) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      let locks = installationLocks.get(entry)
      if (locks === undefined) installationLocks.set(entry, locks = new Map())
      let lock = locks.get(realm)
      if (lock === undefined) locks.set(realm, lock = { semaphore: Semaphore.makeUnsafe(1), users: 0 })
      lock.users++
      return lock.semaphore.withPermits(1)(self).pipe(
        Effect.ensuring(Effect.sync(() => {
          if (--lock.users === 0) locks.delete(realm)
        }))
      )
    })
/** Each realm's shim as its context's registrations hold it: one reference, and the tokens of those that use it. */
const installations = new WeakMap<
  Model.ContextEntry,
  Map<Target.RealmId, { readonly handle: Adapter.HandleId; readonly users: Set<string> }>
>()

/** Whether a command to the page got no reply, as it came from the adapter or as a route reports it. */
const gotNoReply = (error: unknown): boolean =>
  BoundedAdapter.noReply(error) || (WebSocketRoute.isWebSocketRouteError(error) &&
    error.reason._tag === "BackendFailure" && Protocol.isProtocolError(error.reason.cause) &&
    error.reason.cause.reason._tag === "NoReply")

/** Whether the realm, or what holds it, is gone, which takes its script with it. */
const gone = (error: unknown): boolean =>
  Target.isTargetGone(error) || (error instanceof Adapter.AdapterError && error.reason._tag === "Gone")

/**
 * Takes a script out of the realms noticed of it, page by page, in two passes around the end of its registration:
 * `known` visits those noticed before, so that no page keeps the script while the registration ends, which waits for
 * every page; `since` visits those noticed after, once the adapter has delivered what the browser sent. A page that
 * doesn't answer a command is given up at its first such realm and isn't asked for what the browser has sent, and
 * those with a dialog open come last and together, so that several cost one wait. Any other failure leaves the walk
 * going on.
 */
export const realmRemoval = (runtime: Runtime.Runtime, options: {
  /** The realms noticed, read again on each pass. */
  readonly realms: () => Iterable<Target.RealmId>
  readonly pageOf: (realm: Target.RealmId) => Model.PageEntry | undefined
  /** Takes the script out of one realm. */
  readonly remove: (realm: Target.RealmId) => Effect.Effect<void, unknown>
  /** What a failed removal is reported as. */
  readonly failure: string
  /** How long, in milliseconds, a page still opening is waited for. */
  readonly budget: number
}) => {
  const visited = new Set<Target.RealmId>()
  const unanswered = new Set<Model.PageEntry>()
  const visit = Effect.fnUntraced(function*(
    realms: () => Iterable<Target.RealmId>,
    owns: (page: Model.PageEntry | undefined) => boolean
  ) {
    for (const realm of realms()) {
      if (visited.has(realm) || !owns(options.pageOf(realm))) continue
      visited.add(realm)
      const result = yield* options.remove(realm).pipe(Effect.exit)
      if (Exit.isSuccess(result)) continue
      if (Cause.hasInterruptsOnly(result.cause)) return yield* Effect.interrupt
      const error = Option.getOrUndefined(Exit.findErrorOption(result))
      if (gone(error)) continue
      yield* Handlers.report(options.failure, result.cause)
      if (gotNoReply(error)) return false
    }
    return true
  })
  const visitPage = Effect.fnUntraced(function*(realms: () => Iterable<Target.RealmId>, owner: Model.PageEntry) {
    if (yield* visit(realms, (page) => page === owner)) return true
    unanswered.add(owner)
    // What it has sent so far isn't tried again
    for (const realm of realms()) {
      if (options.pageOf(realm) === owner) visited.add(realm)
    }
    return false
  })
  const inTurn = Effect.fnUntraced(function*(
    realms: () => Iterable<Target.RealmId>,
    pages: ReadonlyArray<Model.PageEntry>,
    removeFrom: (owner: Model.PageEntry) => Effect.Effect<unknown>
  ) {
    const blocked: Array<Model.PageEntry> = []
    for (const each of pages) {
      if (Option.isSome((yield* each.state.get).dialog)) blocked.push(each)
      else yield* removeFrom(each)
    }
    yield* Effect.forEach(blocked, removeFrom, { concurrency: "unbounded", discard: true })
    // What no listed page holds, such as a shared worker's realm
    yield* visit(realms, (page) => page === undefined || !pages.includes(page))
  })
  return {
    /** Takes a page as one that doesn't answer, which isn't asked for what the browser has sent. */
    gaveUp: (page: Model.PageEntry) => void unanswered.add(page),
    known: (pages: ReadonlyArray<Model.PageEntry>) =>
      Effect.suspend(() => {
        // Those noticed by now: documents go on getting the script until it is unregistered
        const noticed = [...options.realms()]
        return inTurn(() => noticed, pages, (owner) => visitPage(() => noticed, owner))
      }),
    since: Effect.fnUntraced(function*(pages: ReadonlyArray<Model.PageEntry>) {
      const clock = yield* BrowserClock.CurrentClock
      // Those noticed are read as they arrive, since no new document runs the script
      yield* inTurn(
        options.realms,
        pages,
        Effect.fnUntraced(function*(owner: Model.PageEntry) {
          // A page still opening, such as a popup, has documents the model doesn't hold yet
          yield* Runtime.openState(owner, Operation.idNow()).pipe(
            BrowserClock.timeoutOn(clock, options.budget),
            Effect.ignore
          )
          // A document can have run the script before the adapter has reported it: bring in what the browser has sent
          const settling = "WebSocket removal could not bring in new documents"
          if (!unanswered.has(owner)) {
            yield* runtime.model.inPage(
              owner,
              runtime.model.adapter.settled(owner.id, Option.none()),
              "removal",
              settling
            ).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Handlers.report(settling, cause)
              )
            )
          }
          yield* visitPage(options.realms, owner)
        })
      )
    })
  }
}

/**
 * The steps that put a registration's script in place, one at a time: its declaration, then each document already
 * loaded. None is sent once the registration's removal has begun. The removal waits for the one under way, so that it
 * visits the document that one installs in, and a document that answers after it stopped waiting has its script taken
 * out by the step itself.
 */
export const installation = (runtime: Runtime.Runtime, options: {
  readonly inForce: () => boolean
  readonly token: string
  /** What a failure is reported as, once nothing else hears of it. */
  readonly failure: string
  /** How long, in milliseconds, the removal waits for the step under way. */
  readonly budget: number
}) => {
  type Step = { readonly done: Deferred.Deferred<void>; readonly page: Model.PageEntry | undefined }
  // Several where a page is restored while the registration's other documents are still being installed in
  const underWay = new Set<Step>()
  let passed = false
  const report = (cause: Cause.Cause<unknown>) =>
    gone(Option.getOrUndefined(Cause.findErrorOption(cause)))
      ? Effect.void
      : Handlers.report(options.failure, cause)
  return {
    /** Sends a step, to `page` where it installs in one of its documents, unless the registration is no longer in force. */
    step: <A, E, R>(
      send: Effect.Effect<A, E, R>,
      page?: Model.PageEntry
    ): Effect.Effect<Option.Option<A>, E, R> =>
      Effect.suspend((): Effect.Effect<Option.Option<A>, E, R> => {
        if (!options.inForce()) return Effect.succeedNone
        const done = Deferred.makeUnsafe<void>()
        const step = { done, page }
        underWay.add(step)
        return send.pipe(
          Effect.asSome,
          Effect.tapCause((cause) => passed ? report(cause) : Effect.void),
          Effect.ensuring(Effect.suspend(() => {
            underWay.delete(step)
            return Deferred.succeed(done, undefined)
          }))
        )
      }),
    /**
     * Keeps the reference to a document's script, or takes the script out where the removal has gone past it. It is
     * bounded as cleanup is, unlike the installation it runs after, so a release the page doesn't answer doesn't keep
     * the realm's turn.
     */
    keep: <E, R>(
      realm: Target.RealmId,
      handle: Adapter.HandleId,
      capture: Effect.Effect<void, E, R>
    ): Effect.Effect<void, E, R> =>
      Effect.suspend((): Effect.Effect<void, E, R> => {
        if (!passed) return capture
        const adapter = runtime.model.adapter
        const removal = adapter.evaluate(realm, {
          functionDeclaration: Shim.command(options.token, { type: "remove" }),
          arguments: [{ _tag: "Handle", handle }],
          awaitPromise: true,
          result: "value",
          userActivation: false
        })
        const owner = Option.getOrUndefined(runtime.model.realmPage(realm))
        return (owner === undefined
          ? Effect.asVoid(removal)
          : Effect.asVoid(runtime.model.inPage(owner, removal, "removal", options.failure)))
          .pipe(
            Effect.catchCause(report),
            // Built only once the removal has run: an adapter may drop the handle as the release is made
            Effect.ensuring(Effect.suspend(() => Effect.ignore(adapter.releaseHandles([handle]))))
          )
      }).pipe(Operation.detached),
    /**
     * Waits, for the removal, for each step under way, as long as for the reply to a command and no longer than
     * `budget`, and not at all for a document with a dialog open, which can't answer under it. Gives the pages of
     * those that haven't answered by then.
     */
    settled: Effect.gen(function*() {
      const stuck: Array<Model.PageEntry> = []
      const clock = yield* BrowserClock.CurrentClock
      yield* Effect.forEach([...underWay], (step) =>
        Effect.gen(function*() {
          const blocked = step.page !== undefined && Option.isSome((yield* step.page.state.get).dialog)
          const millis = blocked ? 0 : Math.min(options.budget, Duration.toMillis(yield* Protocol.CommandTimeout))
          const answered = yield* Deferred.await(step.done).pipe(BrowserClock.timeoutOn(clock, millis))
          if (Option.isNone(answered) && step.page !== undefined) stuck.push(step.page)
        }), { concurrency: "unbounded", discard: true })
      passed = true
      return stuck
    })
  }
}

/** What a registration has in a context's documents, which a page restored from the back/forward cache catches up on. */
export interface Restorable {
  readonly token: string
  /** The page the registration is for, or none for the whole context. */
  readonly page: Model.PageEntry | undefined
  /** Puts the registration in place in a restored document of `page`, over whatever the document still has of it. */
  readonly install: (page: Model.PageEntry, document: Target.DocumentId) => Effect.Effect<void, unknown>
  /** Reconnects what a worker of `page` already has of the registration, in the realm it is in now. */
  readonly reconnect: (page: Model.PageEntry, realm: Target.RealmId) => Effect.Effect<void, unknown>
}

interface Restores {
  /** What the shims of this context's documents answer to, so that one is found in a restored document. */
  readonly secret: string
  /** The registrations in force, in the order they were made. */
  readonly live: Set<Restorable>
}

const restores = new WeakMap<Model.ContextEntry, Restores>()

/**
 * Brings a restored page's documents up to the routes and observations registered now: those registered are put in
 * place with a new reference and channel, in the order they were made, and then the others are removed.
 */
const catchUp = (runtime: Runtime.Runtime, { live, secret }: Restores) => (page: Model.PageEntry) =>
  Effect.flatMap(page.state.get, (state) => {
    const documents = [
      ...(state.status._tag === "Open" ? [state.status.document.id] : []),
      ...state.frames.flatMap((frame) => Option.toArray(frame.document))
    ]
    const report = (cause: Cause.Cause<unknown>) =>
      gone(Option.getOrUndefined(Cause.findErrorOption(cause)))
        ? Effect.void
        : Handlers.report("Bringing a restored document's WebSockets up to date failed", cause)
    const adapter = runtime.model.adapter
    // Read as it is sent, so that a removal made since the restore began is in it
    const sweep = <E, R>(realm: Effect.Effect<Target.RealmId, E, R>) =>
      runtime.model.inPage(
        page,
        realm.pipe(
          Effect.flatMap((realm) =>
            adapter.evaluate(realm, {
              functionDeclaration: `() => { ${Shim.find(secret)}?.retain(${
                JSON.stringify(Array.from(live, (each) => each.token))
              }) }`,
              arguments: [],
              awaitPromise: false,
              result: "value",
              userActivation: false
            })
          )
        )
      ).pipe(Effect.catchCause(report))
    // A dedicated worker lasts through the restore, in a new realm on Chromium, and its init script doesn't run in it
    // again
    const workers = Effect.forEach(
      state.workers,
      (worker) =>
        Effect.gen(function*() {
          for (const each of live) {
            if (each.page === undefined || each.page.id === page.id) {
              yield* each.reconnect(page, worker.realm).pipe(Effect.catchCause(report))
            }
          }
          yield* sweep(Effect.succeed(worker.realm))
        }),
      { concurrency: "unbounded", discard: true }
    )
    return Effect.forEach(documents, (document) =>
      Effect.gen(function*() {
        for (const each of live) {
          if (each.page === undefined || each.page.id === page.id) {
            yield* each.install(page, document).pipe(Effect.catchCause(report))
          }
        }
        // After the installations, so that it takes out what they put in for a registration removed meanwhile
        yield* sweep(adapter.realm(document, { _tag: "Main" }))
      }), { concurrency: "unbounded", discard: true }).pipe(Effect.andThen(workers))
  })

/** The context's restore registry, made with its restore step the first time. */
export const restoresOf = (runtime: Runtime.Runtime, entry: Model.ContextEntry): Restores => {
  let found = restores.get(entry)
  if (found === undefined) {
    restores.set(entry, found = { secret: `strider-routing:${crypto.randomUUID()}`, live: new Set() })
    Restoration.addStep(entry, catchUp(runtime, found))
  }
  return found
}

/**
 * The shims of a context's realms, which its routes and observations share: each uses the reference the first to hold
 * one was given, and the last to leave releases it.
 */
export const realmShims = (runtime: Runtime.Runtime, entry: Model.ContextEntry) => {
  let held = installations.get(entry)
  if (held === undefined) installations.set(entry, held = new Map())
  const shims = held
  const adapter = runtime.model.adapter
  return {
    get: (realm: Target.RealmId) => shims.get(realm),
    /** Counts `token` as using the realm's shim, which `handle` refers to; a second reference is released. */
    join: (realm: Target.RealmId, token: string, handle: Adapter.HandleId): Effect.Effect<void> => {
      const shim = shims.get(realm)
      if (shim === undefined) {
        shims.set(realm, { handle, users: new Set([token]) })
        return Effect.void
      }
      shim.users.add(token)
      return shim.handle === handle ? Effect.void : adapter.releaseHandles([handle])
    },
    /** Stops counting `token`, releasing the reference in `page` once nothing uses it. */
    leave: (realm: Target.RealmId, token: string, page: Model.PageEntry | undefined) =>
      Effect.suspend(() => {
        const shim = shims.get(realm)
        if (shim === undefined) return Effect.void
        shim.users.delete(token)
        if (shim.users.size > 0) return Effect.void
        shims.delete(realm)
        const releasing = adapter.releaseHandles([shim.handle])
        return page === undefined ? releasing : Effect.asVoid(runtime.model.inPage(page, releasing, "removal"))
      })
  }
}

const MiB = Allocation.messageBytes
const overflowHints: Record<WebSocketRoute.Overflow["limit"], string> = {
  "1 MiB message": "Send messages of at most 1 MiB; the connection was closed",
  "2 MiB or 256 pending host sends": "Wait for earlier sends to finish before sending more; the connection was closed",
  "14 MiB browser reservations":
    "Proxied connections already hold the browser's reservations; mock this one, or close others"
}

const overflow = (limit: WebSocketRoute.Overflow["limit"]) =>
  new WebSocketRoute.Overflow({ limit, hint: overflowHints[limit] })

const invalidStateHints: Record<WebSocketRoute.InvalidState["state"], string> = {
  connecting: "Choose mock or proxy for the connection before sending on it",
  open: "The connection is already open",
  closed: "The connection closed, so nothing more can be sent or chosen on it",
  "already opened": "The connection was already decided; choose mock, proxy, or fail once"
}

const invalidState = (state: WebSocketRoute.InvalidState["state"]) =>
  new WebSocketRoute.InvalidState({ state, hint: invalidStateHints[state] })

const WireMessage = Schema.Union([
  Schema.TaggedStruct("Text", { data: Schema.String }),
  Schema.TaggedStruct("Binary", { data: Schema.String })
])
const Envelope = Schema.Struct({
  token: Schema.String,
  type: Schema.Literals(["ready", "create", "message", "opened", "closed", "close", "fault", "error"]),
  id: Schema.String,
  sequence: Schema.optional(Schema.Number),
  url: Schema.optional(Schema.String),
  protocols: Schema.optional(Schema.Array(Schema.String)),
  direction: Schema.optional(Schema.Literals(["page", "server"])),
  bytes: Schema.optional(Schema.Number),
  message: Schema.optional(WireMessage),
  protocol: Schema.optional(Schema.String),
  code: Schema.optional(Schema.Number),
  reason: Schema.optional(Schema.String),
  wasClean: Schema.optional(Schema.Boolean),
  provenance: Schema.optional(Schema.Literals(["native", "synthetic"]))
})
type Envelope = typeof Envelope.Type

type State = "connecting" | "open" | "closed"
interface RealmState {
  retired: boolean
  reason?: Target.CloseReason | undefined
  page?: Model.PageEntry | undefined
}
interface Connection {
  readonly id: string
  readonly realm: Target.RealmId
  readonly realmState: RealmState
  readonly alive: () => boolean
  readonly lease: Admission.Lease
  readonly scope: Scope.Closeable
  readonly status: SubscriptionRef.SubscriptionRef<State>
  readonly events: Events.Channel<WebSocketRoute.Event>
  readonly lock: Semaphore.Semaphore
  released: boolean
  readonly opened: Deferred.Deferred<string, WebSocketRoute.WebSocketRouteError | Target.TargetGone>
  fromPage?: ((message: WebSocketRoute.Message) => Effect.Effect<void, unknown>) | undefined
  fromServer?: ((message: WebSocketRoute.Message) => Effect.Effect<void, unknown>) | undefined
  mode?: "mock" | "proxy" | "failed" | undefined
}

export const register = <E, R>(
  runtime: Runtime.Runtime,
  entry: Model.ContextEntry,
  /** The page the routes are for, or none for the whole context. */
  page: Model.PageEntry | undefined,
  handler: (connection: WebSocketRoute.Connection) => Effect.Effect<WebSocketRoute.Decision, E, R>,
  given: Url.Pattern | string,
  options: WebSocketRoute.Options
): Effect.Effect<
  WebSocketRoute.Registration,
  WebSocketRoute.WebSocketRouteError | Target.TargetGone | Deadline.Timeout,
  Scope.Scope | R
> =>
  Effect.gen(function*() {
    const fail = (reason: typeof WebSocketRoute.WebSocketRouteErrorReason.Type) =>
      new WebSocketRoute.WebSocketRouteError({ reason, diagnostics: Operation.diagnosticsNow() })
    const adapter = runtime.model.adapter
    // A relative pattern resolves against the context's base URL, with its scheme made a WebSocket one
    // A value that isn't a string reaches here only from untyped code, and fails to compile
    const resolved = typeof given === "string" ? BaseUrl.webSocketPattern(given, BaseUrl.of(entry)) : undefined
    const pattern = resolved === undefined ? given : resolved.text
    if (options?.implementation !== "script") {
      return yield* Effect.fail(
        fail(
          new Reason.InvalidInput({
            input: "implementation",
            expected: "\"script\"",
            hint: "Explicit consent to a main-world constructor shim is required"
          })
        )
      )
    }
    // A page's route reaches no popup, and its page's later documents are armed before their scripts
    if (
      page === undefined &&
      (adapter.info.protocol === "webkit" || (adapter.info.protocol === "cdp" && adapter.ownership === "attached")) &&
      options.timing !== "bestEffort"
    ) {
      return yield* Effect.fail(
        fail(
          new Reason.Unsupported({
            capability: "webSocketRouting.beforeAuthorScript",
            backend: runtime.backend,
            hint: "New popups cannot be armed before their first script; choose timing: bestEffort explicitly"
          })
        )
      )
    }
    if (options.workers) yield* InitScripts.inWorkers(runtime).pipe(Effect.mapError(fail))
    const preset = yield* Diagnostics.CurrentPreset
    const { matcher, matches } = yield* Effect.try({
      try: () => {
        // Compiling a value that isn't a string throws
        const matcher = resolved?.matcher ?? UrlPattern.matcherOf("", UrlPattern.expectString(pattern))
        return { matcher, matches: UrlPattern.compileMatcher(matcher) }
      },
      catch: (error) => {
        const snapshot = UrlPattern.snapshot(pattern)
        const make = (p: Diagnostics.Preset) =>
          fail(
            new Reason.InvalidInput({
              input: "pattern",
              expected: "a valid URL pattern",
              hint: UrlPattern.compileHint(snapshot, error, p)
            })
          )
        return Redaction.withErrorMessage(make(preset), (p) => make(p).message, preset)
      }
    })
    const context = yield* Effect.context<R>()
    const environment = yield* Effect.context<never>()
    const budget = yield* Deadline.DefaultBudget
    const clock = yield* BrowserClock.CurrentClock
    // Not the caller's child: closing that must not wait for a handler where one of them is what closes it
    const scope = yield* Scope.make()
    const bridgeScope = yield* Scope.fork(scope)
    // The init script's registration, which removal ends while the bridge still listens
    const declarationScope = yield* Scope.fork(scope)
    const token = crypto.randomUUID()
    // Unrelated to the token: the page can see the binding's name until the shim captures it.
    const name = `__strider_ws_${crypto.randomUUID().replaceAll("-", "")}`
    const transport = adapter.info.protocol === "webkit" ? "console" : "binding"
    // The shim matches as the route does, so it gets the same matcher
    const shimPattern = matcher
    const rank: Shim.Rank = page === undefined ? 0 : 1
    const restoring = restoresOf(runtime, entry)
    const source = Shim.source(
      name,
      token,
      shimPattern,
      transport,
      rank,
      restoring.secret,
      adapter.info.protocol === "bidi"
    )
    const allocation = Allocation.make()
    const accounting = allocation.budget
    const connections = new Map<string, Connection>()
    const realms = new Set<Target.RealmId>()
    const realmStates = new Map<Target.RealmId, RealmState>()
    const ownerPage = (realm: Target.RealmId): Model.PageEntry | undefined =>
      page ?? Option.getOrUndefined(runtime.model.realmPage(realm))
    const realmState = (realm: Target.RealmId): RealmState => {
      let state = realmStates.get(realm)
      if (state === undefined) {
        state = { retired: false, page: ownerPage(realm) }
        realmStates.set(realm, state)
      } else {
        state.page ??= ownerPage(realm)
      }
      return state
    }
    const realmGone = (realm: Target.RealmId, reason?: Target.CloseReason | undefined) =>
      new Target.TargetGone({
        target: { _tag: "Realm", id: realm },
        reason: reason ?? new Target.RealmDestroyed({}),
        diagnostics: Operation.diagnosticsNow()
      })
    const shims = realmShims(runtime, entry)
    const captured = new Map<Target.RealmId, Deferred.Deferred<void>>()
    const reference = (realm: Target.RealmId) => {
      let ready = captured.get(realm)
      if (ready === undefined) {
        ready = Deferred.makeUnsafe<void>()
        captured.set(realm, ready)
      }
      return ready
    }
    const release = (realm: Target.RealmId) => {
      captured.delete(realm)
      return shims.leave(realm, token, ownerPage(realm))
    }
    const unconfirmed = new Map<Target.RealmId, Array<Admission.Lease>>()
    type Incoming = {
      realm: Target.RealmId
      realmState: RealmState
      payload: Effect.Effect<string, Adapter.AdapterError>
      origin: WebSocketRoute.Initiator
      destroyed: boolean
      alive: () => boolean
      release: Effect.Effect<void>
    }
    const owned = new Set<Incoming>()
    const incoming = yield* Queue.make<Incoming>({ capacity: 4096 })
    let live = true
    // Whether a realm's reference to its script is kept: past `live`, so that removal gets those still arriving
    let accepting = true
    const blocked = new Set<Target.RealmId>()
    const destroying = new Set<Target.RealmId>()
    const ownerClosedReason = (state?: RealmState | undefined): Target.CloseReason | undefined => {
      const owner = state?.page ?? page
      if (owner !== undefined) {
        const status = owner.state.getUnsafe().status
        if (status._tag === "Closed") return status.reason
      }
      const contextClosed = entry.state.getUnsafe().closed
      if (Option.isSome(contextClosed)) return contextClosed.value
      return undefined
    }
    const ownerEnded = (state?: RealmState | undefined) =>
      runtime.model.scope.state._tag === "Closed" ||
      Deferred.isDoneUnsafe(runtime.model.lost) ||
      ownerClosedReason(state) !== undefined
    const isRealmRetired = (realm: Target.RealmId, state?: RealmState | undefined) => {
      const current = state ?? realmStates.get(realm)
      return Boolean(current?.retired) || destroying.has(realm) || ownerEnded(current)
    }
    /**
     * Why a realm ended: the reason already announced for it, then a reply's where it says more than that the realm was
     * destroyed, then its closed page's or context's.
     */
    const endReason = (
      state?: RealmState | undefined,
      reply?: Target.CloseReason | undefined
    ): Target.CloseReason => {
      const announced = state?.retired ? state.reason : undefined
      const specific = reply?._tag === "RealmDestroyed" ? undefined : reply
      if (announced !== undefined && (announced._tag !== "RealmDestroyed" || specific === undefined)) return announced
      return specific ?? ownerClosedReason(state) ?? new Target.RealmDestroyed({})
    }
    const faults = yield* Queue.unbounded<
      { realm: Target.RealmId; destroyed: boolean; reason?: Target.CloseReason | undefined }
    >()
    const fault = (realm: Target.RealmId) => {
      if (blocked.has(realm)) return
      blocked.add(realm)
      Queue.offerUnsafe(faults, { realm, destroyed: false })
    }
    /** A realm that ended: its payloads stop, and its connections and installation are released. */
    const retire = (realm: Target.RealmId, reason?: Target.CloseReason | undefined) => {
      if (destroying.has(realm)) return
      const state = realmStates.get(realm)
      let known = realms.has(realm) || unconfirmed.has(realm) || state !== undefined
      for (const item of owned) {
        if (item.realm !== realm || item.destroyed) continue
        item.destroyed = true
        known = true
      }
      if (!known) return
      // Mark retirement synchronously on the realm's state so connections, queued payloads, and in-flight
      // commands observe TargetGone with its CloseReason even after faults clears the active map and holder.
      if (state !== undefined) {
        state.retired = true
        state.reason = reason
      }
      destroying.add(realm)
      Deferred.doneUnsafe(reference(realm), Effect.void)
      realms.delete(realm)
      // Why it ended, where its adapter said, goes with its cleanup: its page's or the browser's reason
      Queue.offerUnsafe(faults, { realm, destroyed: true, reason })
    }
    const mapped = (error: Adapter.AdapterError | Deadline.Timeout) => {
      const failure = Operation.fromAdapter(error, Operation.idNow(), runtime.backend)
      return failure._tag === "Reason"
        ? fail(failure.reason as typeof WebSocketRoute.WebSocketRouteErrorReason.Type)
        : failure.error
    }
    /**
     * Runs a shim command in a realm. With `dispatch`, the command is the running operation's own action (a send, a
     * close, an open, or a connect), and the operation records whether it reached the page; preparatory and
     * bookkeeping commands record nothing.
     */
    const evaluate = (
      realm: Target.RealmId,
      functionDeclaration: string,
      state?: RealmState | undefined,
      dispatch = false
    ) =>
      Effect.suspend(() => {
        const current = state ?? realmStates.get(realm)
        if (isRealmRetired(realm, current)) {
          return Effect.fail(realmGone(realm, endReason(current)))
        }
        const holder = shims.get(realm)
        return holder === undefined || !holder.users.has(token)
          ? Effect.fail(
            fail(
              new Reason.BackendFailure({
                kind: "Rejected",
                method: "WebSocketRoute.dispatch",
                hint: "Installation reference is unavailable"
              })
            )
          )
          : Effect.flatMap(dispatch ? Operation.current : Effect.succeed(Option.none()), (running) => {
            const call = adapter.evaluate(realm, {
              functionDeclaration,
              arguments: [{ _tag: "Handle", handle: holder.handle }],
              awaitPromise: true,
              result: "value",
              userActivation: false
            })
            return Option.isNone(running)
              ? call
              : Effect.andThen(Operation.sending(running.value), Operation.answered(running.value, call))
          }).pipe(
            Effect.mapError((error) => {
              const failure = mapped(error)
              if (Target.isTargetGone(failure) && failure.target._tag === "Realm" && failure.target.id === realm) {
                return new Target.TargetGone({
                  target: failure.target,
                  reason: endReason(current ?? realmStates.get(realm), failure.reason),
                  diagnostics: failure.diagnostics
                })
              }
              return failure
            })
          )
      }).pipe(
        Effect.flatMap((result) =>
          result._tag === "Exception"
            ? Effect.fail(
              fail(
                new Reason.BackendFailure({ kind: "Rejected", method: "WebSocketRoute.dispatch", hint: result.text })
              )
            ) :
            Effect.void
        )
      )
    /**
     * A failure naming a connection's own realm or page says its realm ended, which the browser may report only later:
     * retire it now, so what reads the realm's state next finds it gone. Returns whether it named either. A failure
     * naming another target says nothing of the realm.
     */
    const retireIfGone = (connection: Pick<Connection, "realm" | "realmState">, error: Target.TargetGone) => {
      const { target } = error
      // A released access says nothing of the page, which may well be open
      const own = (target._tag === "Realm" && target.id === connection.realm) ||
        (target._tag === "Page" && target.id === connection.realmState.page?.id &&
          error.reason._tag !== "AccessReleased")
      if (own) retire(connection.realm, endReason(connection.realmState, error.reason))
      return own
    }
    const command = (
      connection: Pick<Connection, "id" | "realm" | "realmState">,
      value: Record<string, unknown>,
      dispatch = false
    ) =>
      evaluate(
        connection.realm,
        Shim.command(token, { id: connection.id, ...value }),
        connection.realmState,
        dispatch
      ).pipe(
        Effect.tapError((error) =>
          Effect.suspend(() => {
            if (Target.isTargetGone(error)) retireIfGone(connection, error)
            const current = connections.get(`${connection.realm}:${connection.id}`)
            if (current !== undefined && !current.alive()) {
              bridge.ended(
                current.realm,
                endReason(current.realmState, Target.isTargetGone(error) ? error.reason : undefined)
              )
            }
            return Effect.void
          })
        )
      )
    const forget = Effect.fnUntraced(function*(
      connection: Connection,
      destroyed: boolean,
      uncertain = false,
      ended?: Target.CloseReason | undefined
    ) {
      if (connection.released) return
      connection.released = true
      const reason = endReason(connection.realmState, ended)
      if (destroyed) {
        connection.realmState.retired = true
        connection.realmState.reason ??= reason
      }
      yield* SubscriptionRef.set(connection.status, "closed")
      connections.delete(`${connection.realm}:${connection.id}`)
      if (uncertain) {
        const held = unconfirmed.get(connection.realm) ?? []
        held.push(connection.lease)
        unconfirmed.set(connection.realm, held)
      } else if (destroyed) accounting.destroy(connection.lease.owner, connection.lease.generation)
      else accounting.leave(connection.lease)
      yield* Deferred.fail(
        connection.opened,
        new Target.TargetGone({
          target: { _tag: "Realm", id: connection.realm },
          reason,
          diagnostics: Operation.diagnosticsNow()
        })
      )
      Events.end(connection.events, { normal: !destroyed, reason })
      // Marked, as what the handler added to the connection's scope runs as it closes
      yield* registration.handler(Scope.close(connection.scope, Exit.void)).pipe(Effect.forkIn(scope))
    }, Effect.uninterruptible)
    const terminate = Effect.fnUntraced(function*(connection: Connection, reason: string) {
      yield* SubscriptionRef.set(connection.status, "closed")
      Events.publish(connection.events, { _tag: "Error", message: reason })
      yield* command(connection, { type: "fail", reason }).pipe(Effect.ignore)
      // Reclaim only after the realm has stopped accepting and conversion chains have acknowledged draining.
      const drained = yield* command(connection, { type: "drain" }).pipe(Effect.exit)
      if (Exit.isSuccess(drained)) yield* forget(connection, false)
      else {
        const gone = Option.filter(Exit.findErrorOption(drained), Target.isTargetGone)
        const ended = Option.isSome(gone) ? gone.value.reason : undefined
        if (!connection.alive()) yield* forget(connection, true, false, ended)
        else yield* forget(connection, false, true, ended)
      }
    })
    const run = (connection: Connection, effect: Effect.Effect<void, unknown>, bounded = true) =>
      effect.pipe(
        // The handler's own work has no deadline once it has decided: only a message handler's turn is bounded.
        bounded ? Operation.apart("WebSocketRoute.handler", budget) : Operation.detached,
        bounded ?
          (self) =>
            self.pipe(
              BrowserClock.timeoutOn(clock, Duration.toMillis(budget)),
              Effect.flatMap((result) =>
                Option.isNone(result) ? terminate(connection, "routing handler deadline") : Effect.void
              )
            ) :
          (self) => self,
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.void
          const gone = Option.filter(Cause.findErrorOption(cause), Target.isTargetGone)
          if (Option.isSome(gone)) {
            // Only a failure naming its own realm or page says why the connection ended
            const own = retireIfGone(connection, gone.value)
            if (!connection.alive()) return forget(connection, true, false, own ? gone.value.reason : undefined)
          }
          return Handlers.report("WebSocket routing handler failed; closing the connection", cause).pipe(
            Effect.andThen(terminate(connection, "routing handler failed"))
          )
        }),
        Scope.provide(connection.scope),
        Effect.provideContext(environment),
        Effect.forkIn(connection.scope),
        // Also the registration's, whose removal interrupts them all at once
        Effect.map((fiber) => Fiber.runIn(fiber, registration.handlers)),
        Effect.asVoid
      )
    const encode = (message: WebSocketRoute.Message) =>
      message._tag === "Text" ? message : { _tag: "Binary", data: Encoding.encode(message.data) }
    const writable = (connection: Connection, direction: "page" | "server"): WebSocketRoute.Writable => ({
      send: Effect.fnUntraced(function*(message: WebSocketRoute.Message) {
        if (isRealmRetired(connection.realm, connection.realmState)) {
          return yield* Effect.fail(realmGone(connection.realm, endReason(connection.realmState)))
        }
        if (SubscriptionRef.getUnsafe(connection.status) !== "open") {
          return yield* Effect.fail(
            fail(invalidState(SubscriptionRef.getUnsafe(connection.status)))
          )
        }
        const bytes = message._tag === "Binary" ? message.data.byteLength : Admission.textBytes(message.data)
        const sequence = allocation.reserveHost(bytes)
        if (sequence === undefined) {
          yield* terminate(connection, "routing overflow")
          return yield* Effect.fail(
            fail(
              overflow(bytes > MiB ? "1 MiB message" : "2 MiB or 256 pending host sends")
            )
          )
        }
        yield* command(connection, { type: "send", direction, message: encode(message) }, true).pipe(
          Effect.ensuring(Effect.sync(() => {
            allocation.completeHost(sequence)
          }))
        )
      }, Operation.named("WebSocketRoute.send", { attributes: { "browser.realm.id": connection.realm } })),
      close: Effect.fnUntraced(
        function*(options?: { readonly code?: number | undefined; readonly reason?: string | undefined } | undefined) {
          const code = options?.code
          const reason = options?.reason ?? ""
          if (
            (code !== undefined && (!Number.isInteger(code) || (code !== 1000 && (code < 3000 || code > 4999)))) ||
            Admission.textBytes(reason, 123) > 123
          ) {
            return yield* Effect.fail(
              fail(
                new Reason.InvalidInput({
                  input: "close",
                  expected: "code 1000 or 3000–4999 and a reason of at most 123 UTF-8 bytes",
                  hint: "Reserved protocol codes cannot be sent by browser WebSocket.close"
                })
              )
            )
          }
          if (isRealmRetired(connection.realm, connection.realmState)) {
            return yield* Effect.fail(realmGone(connection.realm, endReason(connection.realmState)))
          }
          if (SubscriptionRef.getUnsafe(connection.status) === "closed") return
          yield* command(connection, { type: "close", direction, code, reason }, true)
        },
        Operation.named("WebSocketRoute.close", { attributes: { "browser.realm.id": connection.realm } })
      )
    })
    const create = Effect.fnUntraced(
      function*(
        realm: Target.RealmId,
        state: RealmState,
        message: Envelope,
        origin: WebSocketRoute.Initiator,
        alive: () => boolean
      ) {
        if (!alive() || !live) return
        const owner = `${realm}:${message.id}`
        if (connections.has(owner)) return
        // The page sends the URL: check it against this route's pattern as the shim did.
        if (!matches(message.url ?? "")) {
          return yield* command(
            { realm, realmState: state, id: message.id },
            { type: "fail", reason: "constructor url" }
          ).pipe(
            Effect.andThen(command({ realm, realmState: state, id: message.id }, { type: "drain" }))
          )
        }
        const lease = allocation.admit(owner, 1)
        const reject = () =>
          command({ realm, realmState: state, id: message.id }, { type: "fail", reason: "constructor admission" }).pipe(
            Effect.andThen(command({ realm, realmState: state, id: message.id }, { type: "drain" }))
          )
        if (lease === undefined) return yield* reject()
        const child = yield* Scope.fork(scope)
        const status = yield* SubscriptionRef.make<State>("connecting")
        const events = Events.make<WebSocketRoute.Event>({ _tag: "Realm", id: realm }, () => 0)
        const opened = yield* Deferred.make<string, WebSocketRoute.WebSocketRouteError | Target.TargetGone>()
        const lock = yield* Semaphore.make(1)
        const decided = yield* Deferred.make<void>()
        const connection: Connection = {
          id: message.id,
          realm,
          realmState: state,
          alive,
          lease,
          scope: child,
          status,
          events,
          opened,
          released: false,
          lock
        }
        const page = writable(connection, "page"), server = writable(connection, "server")
        const choose = Effect.fnUntraced(
          function*<E2, R2>(
            mode: "mock" | "proxy",
            handlers: WebSocketRoute.MockHandlers<E2, R2> | WebSocketRoute.ProxyHandlers<E2, R2>,
            protocol?: string
          ) {
            if (isRealmRetired(connection.realm, connection.realmState)) {
              return yield* Effect.fail(realmGone(connection.realm, endReason(connection.realmState)))
            }
            if (SubscriptionRef.getUnsafe(status) === "closed") {
              return yield* Effect.fail(fail(invalidState("closed")))
            }
            if (connection.mode !== undefined) {
              return yield* Effect.fail(fail(invalidState("already opened")))
            }
            if (protocol !== undefined && !(message.protocols ?? []).includes(protocol)) {
              return yield* Effect.fail(
                fail(
                  new Reason.InvalidInput({
                    input: "protocol",
                    expected: "one of the requested subprotocols",
                    hint: protocol
                  })
                )
              )
            }
            if (mode === "proxy" && !allocation.proxy(lease)) {
              return yield* Effect.fail(fail(overflow("14 MiB browser reservations")))
            }
            const services = yield* Effect.context<R2>()
            connection.mode = mode
            Deferred.doneUnsafe(decided, Effect.void)
            if (mode === "mock") {
              const fromPage = (handlers as WebSocketRoute.MockHandlers<E2, R2>).fromPage
              connection.fromPage = fromPage === undefined
                ? undefined
                : (message) =>
                  Effect.provideContext(
                    fromPage(message, page).pipe(
                      registration.handler,
                      Operation.apart("WebSocketRoute.fromPage", budget),
                      Scope.provide(child)
                    ),
                    services
                  )
            } else {
              const proxy = handlers as WebSocketRoute.ProxyHandlers<E2, R2>
              connection.fromPage = proxy.fromPage === undefined
                ? undefined
                : (message) =>
                  Effect.provideContext(
                    proxy.fromPage!(message, { page, server }).pipe(
                      registration.handler,
                      Operation.apart("WebSocketRoute.fromPage", budget),
                      Scope.provide(child)
                    ),
                    services
                  )
              connection.fromServer = proxy.fromServer === undefined
                ? undefined
                : (message) =>
                  Effect.provideContext(
                    proxy.fromServer!(message, { page, server }).pipe(
                      registration.handler,
                      Operation.apart("WebSocketRoute.fromServer", budget),
                      Scope.provide(child)
                    ),
                    services
                  )
            }
            // Both grants must reach the realm before author code can see open.
            yield* command(connection, { type: "grant", direction: "page", bytes: MiB, serial: 1 })
            if (mode === "proxy") {
              yield* command(connection, { type: "grant", direction: "server", bytes: MiB, serial: 1 })
            }
            if (mode === "mock") yield* SubscriptionRef.set(status, "open")
            yield* command(connection, { type: mode === "mock" ? "open" : "connect", protocol }, true)
            if (mode === "mock") return ""
            // The cleanup that fails `opened` runs apart from this operation: its error takes this one's diagnostics
            return yield* Deferred.await(opened).pipe(
              Effect.mapError((error) =>
                Target.isTargetGone(error)
                  ? new Target.TargetGone({
                    target: error.target,
                    reason: error.reason,
                    diagnostics: Operation.diagnosticsNow()
                  })
                  : error
              )
            )
          }
        )
        // Failing is a decision too: it is recorded before the page is told, and the page is told apart from the
        // handler, since closing the connection ends the scope the handler runs in. It is also told apart from the
        // operation, whose deadline would otherwise cut the refusal short after the decision has returned.
        const refuse = Effect.suspend(
          (): Effect.Effect<WebSocketRoute.Decision, WebSocketRoute.WebSocketRouteError | Target.TargetGone> => {
            if (isRealmRetired(connection.realm, connection.realmState)) {
              return Effect.fail(realmGone(connection.realm, endReason(connection.realmState)))
            }
            if (SubscriptionRef.getUnsafe(status) === "closed") {
              return Effect.fail(fail(invalidState("closed")))
            }
            if (connection.mode !== undefined) {
              return Effect.fail(fail(invalidState("already opened")))
            }
            connection.mode = "failed"
            Deferred.doneUnsafe(decided, Effect.void)
            return terminate(connection, "routing handler failed the connection").pipe(
              Operation.detached,
              Effect.forkIn(scope),
              Effect.as(WebSocketDecision.decision)
            )
          }
        )
        const handle: WebSocketRoute.Connection = {
          id: WebSocketRoute.Id.make(`${token}:${realm}:${message.id}`),
          realm,
          initiator: origin,
          url: Url.Url.make(message.url ?? ""),
          protocols: message.protocols ?? [],
          page,
          status: Watchable.make({
            ref: status,
            project: Option.some,
            ended: () => Option.none(),
            final: (state) => state === "closed",
            target: { _tag: "Realm", id: realm },
            operation: "WebSocketRoute.status"
          }),
          events: Events.stream(
            {
              operation: "WebSocketRoute.events",
              noun: "a WebSocket event",
              deliver: (event: WebSocketRoute.Event) => event
            },
            events,
            () => true,
            undefined
          ),
          open: (handlers, options) =>
            choose("mock", handlers, options?.protocol).pipe(
              Effect.as(WebSocketDecision.decision),
              Operation.named("WebSocketRoute.open")
            ),
          connectToServer: (handlers) =>
            choose("proxy", handlers).pipe(
              Effect.map((protocol) => ({ ...server, protocol, ...WebSocketDecision.decision })),
              Operation.named("WebSocketRoute.connectToServer")
            ),
          fail: refuse.pipe(Operation.named("WebSocketRoute.fail"))
        }
        if (!alive() || !live) {
          accounting.destroy(lease.owner, lease.generation)
          yield* Scope.close(child, Exit.void)
          return
        }
        connections.set(owner, connection)
        realms.add(realm)
        // The deadline covers the decision only: until the handler opens, connects or returns. What it does
        // afterwards runs in the connection's scope until the connection closes.
        yield* run(
          connection,
          Effect.provideContext(
            handler(handle).pipe(registration.handler, Operation.detached, Scope.provide(child)),
            context
          ).pipe(
            // The type requires a decision, but one made for another connection, or a value cast to one, leaves
            // this connection undecided.
            Effect.flatMap((returned) =>
              Effect.suspend(() =>
                connection.mode === undefined && !connection.released
                  ? terminate(
                    connection,
                    WebSocketRoute.isDecision(returned)
                      ? "routing handler returned a decision it did not make for this connection"
                      : "routing handler returned without deciding the connection"
                  )
                  : Effect.void
              )
            ),
            Effect.ensuring(Effect.sync(() => Deferred.doneUnsafe(decided, Effect.void)))
          ),
          false
        )
        yield* Deferred.await(decided).pipe(
          BrowserClock.timeoutOn(clock, Duration.toMillis(budget)),
          Effect.flatMap((result) =>
            Option.isNone(result) && connection.mode === undefined && !connection.released
              ? terminate(connection, "routing handler deadline")
              : Effect.void
          ),
          Effect.catchCause(() => Effect.void),
          Effect.forkIn(child),
          Effect.asVoid
        )
      }
    )
    const process = Effect.fnUntraced(
      function*(
        realm: Target.RealmId,
        state: RealmState,
        envelope: Envelope,
        origin: WebSocketRoute.Initiator,
        alive: () => boolean
      ) {
        if (envelope.token !== token || !live || !alive() || blocked.has(realm)) return
        if (envelope.type === "ready") {
          realms.add(realm)
          return
        }
        if (envelope.type === "create") return yield* create(realm, state, envelope, origin, alive)
        const connection = connections.get(`${realm}:${envelope.id}`)
        if (connection === undefined) return
        if (envelope.type === "error") {
          Events.publish(connection.events, { _tag: "Error", message: "Native WebSocket error" })
          return
        }
        if (envelope.type === "opened") {
          yield* SubscriptionRef.set(connection.status, "open")
          yield* Deferred.succeed(connection.opened, envelope.protocol ?? "")
          return
        }
        if (envelope.type === "message") {
          const direction = envelope.direction
          if (
            direction === undefined || envelope.bytes === undefined || envelope.sequence === undefined ||
            envelope.message === undefined ||
            !accounting.consume(connection.lease, direction, envelope.sequence, envelope.bytes)
          ) return yield* terminate(connection, "invalid routing reservation")
          const wire = envelope.message
          const message = wire._tag === "Text"
            ? wire
            : {
              _tag: "Binary" as const,
              data: yield* Effect.fromResult(Encoding.decode(wire.data)).pipe(
                Effect.mapError(() =>
                  fail(
                    new Reason.InvalidInput({ input: "binary", expected: "base64", hint: "Malformed bridge payload" })
                  )
                )
              )
            }
          const actualBytes = message._tag === "Text" ? Admission.textBytes(message.data) : message.data.byteLength
          if (actualBytes !== envelope.bytes || actualBytes > MiB) {
            return yield* terminate(connection, "invalid message reservation")
          }
          Events.publish(connection.events, { _tag: "Message", direction, message })
          const callback = direction === "page" ? connection.fromPage : connection.fromServer
          yield* run(
            connection,
            connection.lock.withPermits(1)(
              Effect.suspend(() => {
                if (connection.released || !connection.alive() || !live) return Effect.void
                const deliver = callback === undefined
                  ? (connection.mode === "proxy"
                    ? writable(connection, direction === "page" ? "server" : "page").send(message)
                    : Effect.void)
                  : callback(message)
                return deliver.pipe(
                  Effect.andThen(command(connection, { type: "ack", direction, sequence: envelope.sequence })),
                  Effect.andThen(
                    Effect.sync(() => accounting.complete(connection.lease, direction, envelope.sequence!))
                  )
                )
              })
            )
          )
        } else if (envelope.type === "close") {
          yield* run(
            connection,
            connection.lock.withPermits(1)(
              Effect.suspend(() =>
                connection.released || !connection.alive() || !live
                  ? Effect.void
                  : command(connection, {
                    type: "close",
                    direction: "server",
                    code: envelope.code,
                    reason: envelope.reason
                  }).pipe(
                    Effect.andThen(
                      command(connection, {
                        type: "close",
                        direction: "page",
                        code: envelope.code,
                        reason: envelope.reason
                      })
                    )
                  )
              )
            )
          )
        } else if (envelope.type === "closed") {
          yield* SubscriptionRef.set(connection.status, "closed")
          Events.publish(connection.events, {
            _tag: "Closed",
            direction: envelope.direction ?? "page",
            code: envelope.code ?? 1006,
            reason: envelope.reason ?? "",
            wasClean: envelope.wasClean ?? false,
            provenance: envelope.provenance ?? "synthetic"
          })
          yield* run(
            connection,
            connection.lock.withPermits(1)(
              Effect.suspend(() =>
                connection.released || !connection.alive() || !live
                  ? Effect.void
                  : command(connection, { type: "drain" }).pipe(Effect.andThen(forget(connection, false)))
              )
            )
          )
        } else if (envelope.type === "fault") yield* terminate(connection, envelope.reason ?? "routing failed")
      }
    )
    const bridge: Adapter.HostBridge = {
      name,
      token,
      scope: bridgeScope,
      // The shim takes the channel off `window`, and the restore step hands it the new one
      reconnects: true,
      captured: (realm, handle, isAlive) =>
        Effect.suspend(() => {
          if (!accepting || destroying.has(realm) || isAlive?.() === false) {
            return adapter.releaseHandles([handle])
          }
          realmState(realm)
          const joined = shims.join(realm, token, handle)
          realms.add(realm)
          Deferred.doneUnsafe(reference(realm), Effect.void)
          return joined
        }),
      receive: (realm, payload, origin, ownership) => {
        if (!live || blocked.has(realm) || destroying.has(realm) || !ownership.isAlive()) return false
        // Include objects already pulled into a Stream chunk in the admission bound.
        if (owned.size >= 4096) {
          fault(realm)
          return false
        }
        const existing = realmStates.get(realm)
        const state = existing ?? { retired: false, page: ownerPage(realm) }
        if (existing !== undefined) state.page ??= ownerPage(realm)
        let released = false
        const item: Incoming = {
          realm,
          realmState: state,
          payload: Deferred.await(reference(realm)).pipe(Effect.andThen(payload)),
          origin,
          destroyed: false,
          alive: () => !item.destroyed && !state.retired && !ownerEnded(state) && ownership.isAlive(),
          release: Effect.suspend(() => {
            if (released) return Effect.void
            released = true
            owned.delete(item)
            const releasing = ownership.release ?? Effect.void
            const owner = state.page
            return (owner === undefined ? releasing : Effect.asVoid(runtime.model.inPage(owner, releasing))).pipe(
              Effect.interruptible,
              BrowserClock.timeoutOn(clock, Duration.toMillis(budget)),
              Effect.flatMap((result) =>
                Option.isSome(result) ?
                  Effect.void :
                  Handlers.report("WebSocket payload release deadline", Cause.die("release did not complete"))
              ),
              Effect.catchCause((cause) => Handlers.report("WebSocket payload release failed", cause))
            )
          }).pipe(Effect.uninterruptible)
        }
        if (Queue.offerUnsafe(incoming, item)) {
          if (existing === undefined) realmStates.set(realm, state)
          owned.add(item)
          return true
        }
        fault(realm)
        return false
      },
      failed: fault,
      ended: retire
    }
    /** A payload fetch or constructor rejection whose realm is already gone: an end its event may announce only later. */
    const goneRealm = (cause: Cause.Cause<unknown>, realm: Target.RealmId): Option.Option<Target.CloseReason> =>
      Option.flatMap(Cause.findErrorOption(cause), (error) => {
        if (
          error instanceof Adapter.AdapterError && error.reason._tag === "Gone" &&
          error.reason.target._tag === "Realm" && error.reason.target.id === realm
        ) {
          return Option.some(error.reason.reason)
        }
        if (Target.isTargetGone(error) && error.target._tag === "Realm" && error.target.id === realm) {
          return Option.some(error.reason)
        }
        return Option.none()
      })
    const intake = Stream.fromQueue(incoming).pipe(
      Stream.runForEach((incoming) =>
        incoming.payload.pipe(
          Effect.interruptible,
          BrowserClock.timeoutOn(clock, Duration.toMillis(budget)),
          Effect.flatMap((result) => {
            if (Option.isNone(result)) {
              if (incoming.alive() && live) fault(incoming.realm)
              return Handlers.report("WebSocket payload fetch deadline", Cause.die("payload fetch did not complete"))
            }
            const payload = result.value
            if (!incoming.alive() || !live) return Effect.void
            return Admission.textBytes(payload, 7 * MiB) > 7 * MiB
              ? Effect.sync(() => fault(incoming.realm))
              : Schema.decodeUnknownEffect(Envelope)(JSON.parse(payload)).pipe(
                Effect.flatMap((message) =>
                  incoming.alive()
                    ? process(incoming.realm, incoming.realmState, message, incoming.origin, incoming.alive)
                    : Effect.void
                )
              )
          }),
          Effect.catchCause((cause) => {
            if (!incoming.alive() || !live) return Effect.void
            const gone = goneRealm(cause, incoming.realm)
            if (Option.isSome(gone)) {
              return Effect.sync(() => retire(incoming.realm, endReason(incoming.realmState, gone.value)))
            }
            return Handlers.report("WebSocket bridge failed", cause).pipe(
              Effect.andThen(Effect.sync(() => fault(incoming.realm)))
            )
          }),
          Effect.ensuring(incoming.release)
        )
      ),
      Operation.detached,
      Effect.provideContext(environment),
      Effect.forkIn(scope)
    )
    const faultIntake = Stream.fromQueue(faults).pipe(
      Stream.runForEach((event) =>
        Effect.gen(function*() {
          if (!event.destroyed) {
            yield* evaluate(event.realm, Shim.command(token, { type: "faultRealm" }), realmStates.get(event.realm))
              .pipe(Effect.ignore)
          }
          for (const connection of connections.values()) {
            if (connection.realm !== event.realm) continue
            if (event.destroyed) yield* forget(connection, true, false, event.reason)
            else yield* terminate(connection, "bridge overflow")
          }
          if (event.destroyed) {
            for (const lease of unconfirmed.get(event.realm) ?? []) {
              accounting.destroy(lease.owner, lease.generation)
            }
            unconfirmed.delete(event.realm)
            blocked.delete(event.realm)
            destroying.delete(event.realm)
            realms.delete(event.realm)
            realmStates.delete(event.realm)
            yield* release(event.realm)
          }
        })
      ),
      Operation.detached,
      Effect.provideContext(environment),
      Effect.forkIn(scope)
    )
    let detached: Deferred.Deferred<void> | undefined
    let retireOnTeardown = false
    const unregister = Effect.suspend(() => Scope.close(declarationScope, Exit.void)).pipe(
      Effect.catchCause((cause) => Handlers.report("WebSocket routing unregistration failed", cause))
    )
    const retireTrackedRealms = () => {
      for (const state of realmStates.values()) {
        state.retired = true
        state.reason ??= ownerClosedReason(state)
      }
    }
    // Single-flight: stops taking calls and settles any remaining open connections. It waits for no handler.
    const detach = (retireRealms: boolean) =>
      Effect.suspend(() => {
        if (retireRealms) retireOnTeardown = true
        if (detached !== undefined) {
          if (retireOnTeardown || ownerEnded()) retireTrackedRealms()
          return Deferred.await(detached)
        }
        const done = Deferred.makeUnsafe<void>()
        detached = done
        live = false
        return unregister.pipe(
          Effect.ensuring(Effect.suspend(() => {
            accepting = false
            return Scope.close(bridgeScope, Exit.void).pipe(
              Effect.catchCause((cause) => Handlers.report("WebSocket bridge teardown failed", cause))
            )
          })),
          Effect.ensuring(
            Effect.gen(function*() {
              if (retireOnTeardown || ownerEnded()) retireTrackedRealms()
              for (const connection of connections.values()) {
                yield* forget(connection, true, false, endReason(connection.realmState))
              }
              yield* Queue.clear(incoming)
            })
          ),
          Effect.ensuring(Effect.sync(() => Deferred.doneUnsafe(done, Effect.void))),
          Operation.detached,
          Effect.uninterruptible
        )
      })
    // Once the handlers have ended: clears realm maps, and releases shared installation handles and accepted payloads.
    const teardown = Effect.suspend(() =>
      // Stop incoming and fault fibers before releasing shared installation handles.
      Scope.close(scope, Exit.void).pipe(
        Effect.catchCause((cause) => Handlers.report("WebSocket consumer teardown failed", cause)),
        Effect.ensuring(Effect.sync(() => {
          if (retireOnTeardown || ownerEnded()) retireTrackedRealms()
          realmStates.clear()
          realms.clear()
        })),
        Effect.ensuring(Effect.suspend(() => Effect.forEach([...captured.keys()], release, { discard: true }))),
        // Intake bounds this set; start every discard even if another release stalls.
        Effect.ensuring(Effect.suspend(() =>
          Effect.forEach(
            [...owned],
            (item) => item.release,
            { concurrency: "unbounded", discard: true }
          )
        )),
        Operation.detached,
        Effect.uninterruptible
      )
    )
    const declarationTarget: Adapter.DeclarationScope = page === undefined
      ? { _tag: "UserContext", context: entry.id }
      : { _tag: "Page", page: page.id }
    const installing = installation(runtime, {
      inForce: () => live,
      token,
      failure: "WebSocket routing installation failed",
      budget: Duration.toMillis(budget)
    })
    const drainFailed = "WebSocket routing cleanup could not confirm draining"
    const cleanup = Effect.gen(function*() {
      if (!live) return
      live = false
      restoring.live.delete(restorable)
      const acknowledged = new Set<Target.RealmId>()
      const goneRealms = new Map<Target.RealmId, Target.CloseReason>()
      const removeFrom = Effect.fnUntraced(function*(realm: Target.RealmId) {
        const state = realmStates.get(realm)
        const removal = evaluate(realm, Shim.command(token, { type: "remove" }), state)
        const owner = state?.page ?? ownerPage(realm)
        const result = yield* (owner === undefined
          ? Effect.as(removal, false)
          : runtime.model.inPage(owner, removal, "removal", drainFailed)).pipe(Effect.exit)
        // Held by a closing page, or by one that stays open and hasn't answered, the removal stays unconfirmed
        if (Exit.isSuccess(result)) {
          if (!result.value) acknowledged.add(realm)
          return
        }
        const error = Option.getOrUndefined(Exit.findErrorOption(result))
        if (Target.isTargetGone(error) && error.target._tag === "Realm" && error.target.id === realm) {
          goneRealms.set(realm, error.reason)
          if (state !== undefined) {
            state.reason ??= endReason(state, error.reason)
            state.retired = true
          }
        }
        return yield* Effect.failCause(result.cause)
      })
      const removal = realmRemoval(runtime, {
        realms: () => realms,
        pageOf: (realm) => realmStates.get(realm)?.page ?? ownerPage(realm),
        remove: removeFrom,
        failure: drainFailed,
        budget: Duration.toMillis(budget)
      })
      const pagesNow = page === undefined
        ? Effect.map(entry.state.get, (state) => state.pages)
        : Effect.succeed([page])
      // First from the documents noticed so far, as unregistering waits for every page, one with a dialog open included
      yield* removal.known(yield* pagesNow)
      for (const connection of connections.values()) {
        const gone = goneRealms.get(connection.realm)
        if (isRealmRetired(connection.realm, connection.realmState) || gone !== undefined) {
          yield* forget(connection, true, false, gone)
        } else if (acknowledged.has(connection.realm)) yield* forget(connection, false)
        else yield* forget(connection, false, true)
      }
      yield* Queue.clear(incoming)
      // Then so that no document opened from here on runs the script, and out of those that did meanwhile
      yield* unregister
      for (const stuck of yield* installing.settled) removal.gaveUp(stuck)
      // Listed after unregistering, so that a popup opened until then is among them
      yield* Runtime.announcedPages(runtime, declarationTarget)
      yield* removal.since(yield* pagesNow)
    }).pipe(
      Effect.onExit((exit) => detach(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))),
      Operation.detached
    )
    const registration = DeclarationCleanup.registration(cleanup, detach(true), teardown, runtime.model.scope)
    const remove = registration.remove
    yield* registration.addFinalizer
    yield* intake
    yield* faultIntake
    /** The ids of the sockets this route has in a realm. */
    const held = (realm: Target.RealmId) =>
      Array.from(connections.values()).flatMap((each) => each.realm === realm ? [each.id] : [])
    const declaring = (restored: boolean) => (realm: Target.RealmId) => `(old) => {
                  const holder = old ?? ${Shim.join(restoring.secret)};
                  ${
                    restored
                      ? `holder.reconnect(${JSON.stringify(token)}, ${JSON.stringify(name)}, ${
                        JSON.stringify(held(realm))
                      });`
                      : ""
                  }
                  holder.add(${JSON.stringify(name)}, ${JSON.stringify(token)}, ${JSON.stringify(shimPattern)}, ${
                    JSON.stringify(transport)
                  }, ${rank});
                  return holder;
                }`
    const installInto = (
      each: Model.PageEntry,
      found: ReturnType<typeof adapter.realm>,
      declare: (realm: Target.RealmId) => string,
      /** Whether the realm may have nothing of the route to hand back. */
      optional = false
    ) =>
      found.pipe(
        Effect.flatMap((realm) => {
          const evaluation = Effect.suspend(() => {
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
                ? Effect.as(
                  installing.keep(realm, result.value.handle, bridge.captured(realm, result.value.handle)),
                  true
                )
                : Effect.succeed(false)
            )
          )
          return BoundedAdapter.following(
            installing.step(evaluation, each).pipe(inTurnIn(entry, realm)),
            "the call into the page",
            runtime.model.scope
          )
        }),
        Effect.mapError(mapped),
        Effect.flatMap((installed) =>
          Option.isNone(installed) || installed.value || optional ? Effect.void : Effect.fail(
            fail(
              new Reason.BackendFailure({
                kind: "Rejected",
                method: "WebSocketRoute.install",
                hint: "Installation did not return a handle"
              })
            )
          )
        ),
        Effect.catch((error) => error._tag === "TargetGone" ? Effect.void : Effect.fail(error))
      )
    const restorable: Restorable = {
      token,
      page,
      install: (each, document) => installInto(each, adapter.realm(document, { _tag: "Main" }), declaring(true)),
      reconnect: (each, realm) =>
        installInto(
          each,
          Effect.succeed(realm),
          (realm) => Shim.reconnectWorker(restoring.secret, token, name, held(realm)),
          true
        )
    }
    restoring.live.add(restorable)
    yield* Effect.gen(function*() {
      yield* installing.step(
        adapter.declare(declarationTarget, {
          _tag: "InitScript",
          source,
          world: { _tag: "Main" },
          phase: "environment",
          workers: options.workers ?? false,
          timing: options.timing ?? "beforeAuthorScript",
          after: [],
          hostBridge: bridge
        }).pipe(Scope.provide(declarationScope), Effect.mapError(mapped))
      )
      yield* Runtime.announcedPages(runtime, declarationTarget)
      // Install into already loaded documents as well as future ones. Existing sockets remain native.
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
  }).pipe(
    page === undefined
      ? Operation.named("UserContext.routeWebSocket", { attributes: { "browser.context.id": entry.id } })
      : Operation.named("Page.routeWebSocket", { attributes: { "browser.page.id": page.id } })
  )
