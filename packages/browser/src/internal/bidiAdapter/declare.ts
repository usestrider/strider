/**
 * Declarations on BiDi: native scopes for preload scripts, emulation, intercepts, data collectors and downloads.
 * Viewport precedence is resolved through the declaration registry rather than native scope layering.
 * What Firefox cannot do is refused before anything is declared.
 */
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as BrowserBidi from "../../bidi-protocol/Browser.ts"
import * as BrowsingContext from "../../bidi-protocol/BrowsingContext.ts"
import * as Emulation from "../../bidi-protocol/Emulation.ts"
import * as Network from "../../bidi-protocol/Network.ts"
import * as Script from "../../bidi-protocol/Script.ts"
import type * as Deadline from "../../Deadline.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import * as L1Target from "../../Target.ts"
import type * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import * as DeclarationCleanup from "../declarationCleanup.ts"
import * as Declarations from "../declarations.ts"
import * as Operation from "../operation.ts"
import * as ProtocolClient from "../protocolClient.ts"
import * as TimeZone from "../timeZone.ts"
import * as Shim from "../webSocketShim.ts"
import * as WorldNames from "../worldNames.ts"
import * as Cleanup from "./cleanup.ts"
import * as HostBridge from "./hostBridge.ts"
import { bidiHeaders, coveringPattern } from "./mapping.ts"
import { contextOf, navigableById, placement, reportingGone, scopeParams, type State } from "./state.ts"
import * as SystemAccess from "./systemAccess.ts"

let scriptLocks: WeakMap<State, Semaphore.Semaphore> | undefined

/** The params of a new declaration's scope: one whose page or context has gone fails as `Gone`. */
const declaredParams = Effect.fnUntraced(function*(state: State, scope: Adapter.DeclarationScope) {
  if (scope._tag === "UserContext") yield* contextOf(state, scope.context)
  if (scope._tag === "Page") yield* navigableById(state, scope.page)
  return scopeParams(state, scope)!
})

/** Whether Firefox refused a command because the page or context it names has gone. */
const targetGone = (error: unknown): boolean =>
  error instanceof Protocol.ProtocolError && error.reason._tag === "Rejected" &&
  (error.reason.code === "no such frame" || error.reason.code === "no such user context")

/** A release's command for a target that went while it was in flight had nothing left to restore. */
const unlessGone = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  command.pipe(Effect.catchIf(targetGone, () => Effect.void))

/** Whether a removal failed without an answer, so may still have taken effect. */
const unanswered = (cause: Cause.Cause<Protocol.ProtocolError>) =>
  Cause.hasInterrupts(cause) ||
  Option.exists(Cause.findErrorOption(cause), (error) => error.reason._tag === "NoReply")

const noSuchScript = (cause: Cause.Cause<Protocol.ProtocolError>) =>
  Option.exists(
    Cause.findErrorOption(cause),
    (error) => error.reason._tag === "Rejected" && error.reason.code === "no such script"
  )

/**
 * Removes those of the installed preload scripts that `remove` picks, and sends again the removals Firefox never
 * answered; returns the scripts still installed and recorded, in their order. A removal that gets no answer may or may
 * not have taken effect, so its script is kept as unconfirmed rather than registered, and for that script alone
 * Firefox's "no such script" settles it as removed.
 *
 * Firefox runs preload scripts in the order they were added, so they're removed last to first: what's left of the old
 * ones is then the start of that order, and the new ones supply the rest. Once a removal fails, the scripts whose
 * registrations are all `live` are left for the next write, so that none of them comes to run after one it came
 * before. Each runs once in a document, so they do no harm.
 */
const removePreloads = Effect.fnUntraced(function*(
  state: State,
  installed: State["preloads"],
  remove: (script: State["preloads"][number]) => boolean,
  live: ReadonlySet<Adapter.RegistrationId>
) {
  const pending = state.unconfirmedPreloads
  const removals = [
    ...pending.map((script) => ({ script, entry: undefined })),
    ...installed.filter(remove).reverse().map((entry) => ({ script: entry.script, entry }))
  ]
  const wanted = (entry: State["preloads"][number] | undefined) =>
    entry !== undefined && (entry.owners ?? [entry.declaration]).every((owner) => live.has(owner))
  const settled = (entry: State["preloads"][number] | undefined, cause: Cause.Cause<Protocol.ProtocolError>) =>
    entry === undefined && noSuchScript(cause)
  let stopped = false
  // One budget for the whole loop: a stalled browser cannot hold an operation five seconds per preload.
  const exits = yield* Cleanup.boundedEach(
    removals,
    ({ entry, script }) =>
      Effect.suspend(() =>
        stopped && wanted(entry) ? Effect.void : state.send(Script.removePreloadScript({ script })).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (Exit.isFailure(exit) && !settled(entry, exit.cause)) stopped = true
            })
          )
        )
      )
  )
  const gone = new Set<State["preloads"][number]>()
  const unconfirmed: Array<Script.PreloadScript> = []
  let failed = false
  for (const [index, exit] of exits.entries()) {
    const { entry, script } = removals[index]!
    // Not sent, whatever became of the budget
    if (failed && wanted(entry)) continue
    if (Exit.isSuccess(exit) || settled(entry, exit.cause)) {
      if (entry !== undefined) gone.add(entry)
      continue
    }
    failed = true
    if (entry === undefined || unanswered(exit.cause)) {
      unconfirmed.push(script)
      if (entry !== undefined) gone.add(entry)
    }
    yield* Cleanup.report(Effect.failCause(exit.cause), "BiDi preload cleanup could not confirm removal").pipe(
      Effect.catchCause((cause) => Effect.logWarning("BiDi preload cleanup failed", cause))
    )
  }
  state.unconfirmedPreloads = unconfirmed
  return installed.filter((entry) => !gone.has(entry))
})

/** The key a session's preload scripts keep a document's record under, made once per session. */
const recordKeys = new WeakMap<State, string>()

const recordKey = (state: State) => {
  let key = recordKeys.get(state)
  if (key === undefined) {
    key = `@usestrider/browser/initScripts/${crypto.randomUUID()}`
    recordKeys.set(state, key)
  }
  return key
}

/** The secret a session's routing preload scripts find a document's shim with, made once per session. */
const secrets = new WeakMap<State, string>()

/**
 * Registers WebSocket routing's preload scripts, one for each scope, with the routes of that scope. A document
 * shares one routing holder among them, so the host reaches every route through it, whatever order they run in and
 * whichever registration they come from: a reconciliation adds the new scripts before it removes the old, so a
 * document created in between runs both. Each script asks the constructor of a shim already in the document for its
 * holder with a secret only the session's scripts hold, and installs a shim only if none answers; nothing is put on
 * the page global. Each then removes from the holder the routes the host no longer had when it was registered, so an
 * older script's run leaves none behind once the newer scripts have run.
 */
const addRoutingScripts = Effect.fnUntraced(function*(
  state: State,
  entries: ReadonlyArray<
    Declarations.Registered & { declaration: Extract<Adapter.Declaration, { _tag: "InitScript" }> }
  >,
  next: Array<State["preloads"][number]>,
  declaring?: Adapter.RegistrationId
) {
  let secret = secrets.get(state)
  if (secret === undefined) {
    secret = `strider-routing:${crypto.randomUUID()}`
    secrets.set(state, secret)
  }
  const groups = new Map<string, Array<(typeof entries)[number]>>()
  for (const entry of entries) {
    if (entry.declaration.hostBridge === undefined) continue
    const key = JSON.stringify(entry.scope)
    groups.set(key, [...groups.get(key) ?? [], entry])
  }
  const live = entries.flatMap((entry) =>
    entry.declaration.hostBridge !== undefined && Shim.isRoute(entry.declaration.source)
      ? [entry.declaration.hostBridge.token]
      : []
  )
  for (const routes of groups.values()) {
    const scope = routes[0]!.scope
    // Its page or context may have gone before the declaration is released
    const where = scopeParams(state, scope)
    if (where === undefined) continue
    const routing = routes.some((route) => Shim.isRoute(route.declaration.source))
    const bridges = routes.map((route) => route.declaration.hostBridge!)
    const bindings = bridges.map((bridge, index) => `globalThis[${JSON.stringify(bridge.name)}] = sends[${index}];`)
      .join("\n")
    const body = routes.map((route) => route.declaration.source).join("\n")
    const prologue = routing ? Shim.join(secret) : `let ${Shim.holder};`
    const epilogue = routing ? Shim.retain(live) : ""
    const add = state.send(Script.addPreloadScript({
      functionDeclaration: `(...sends) => { ${prologue} ${bindings} ${body} ${epilogue} }`,
      arguments: bridges.map(HostBridge.channel),
      ...where
    }))
    const added = yield* add.pipe(
      Effect.map(Option.some),
      Effect.catchIf(
        (error) => routes.every((route) => route.id !== declaring) && targetGone(error),
        () => Effect.succeedNone
      )
    )
    if (Option.isSome(added)) {
      next.push({ script: added.value.script, declaration: routes[0]!.id, owners: routes.map((route) => route.id) })
    }
  }
})

/**
 * One init script's preload. Each is a preload of its own, so which scripts started and which ran without throwing
 * is kept where the next can look: a script runs only after what it comes after ran, and once in a document, though a
 * document created while the scripts are being registered again runs the old preload and the new one. Firefox runs
 * preload scripts once in a window, so the record lives there.
 */
const preload = (key: string, id: Adapter.RegistrationId, source: string, after: Iterable<Adapter.RegistrationId>) => {
  const record = `(globalThis[Symbol.for(${JSON.stringify(key)})] ??= { started: new Set(), ran: new Set() })`
  const dependencies = JSON.stringify(Array.from(after))
  const body = `try { ${source}\n;__strider_record__.ran.add(${JSON.stringify(id)}) } catch (error) { ` +
    `typeof reportError === "function" ? reportError(error) : console.error(error) }`
  return `() => { const __strider_record__ = ${record}; ` +
    `if (!__strider_record__.started.has(${JSON.stringify(id)}) && ` +
    `${dependencies}.every((id) => __strider_record__.ran.has(id))) ` +
    `{ __strider_record__.started.add(${JSON.stringify(id)}); ${body} } }`
}

/**
 * Registers the preload scripts for the scopes in order, environment phase first and broader scopes first. Any
 * change registers them all again, which only affects documents created after it. The new ones are added before the
 * old are removed, last to first, so no document misses a script, and a script runs once in a document that runs both.
 */
const reconcileScripts = Effect.fnUntraced(function*(state: State, declaring?: Adapter.RegistrationId) {
  const entries = state.registry.all()
    .filter((
      entry
    ): entry is Declarations.Registered & { declaration: Extract<Adapter.Declaration, { _tag: "InitScript" }> } =>
      entry.declaration._tag === "InitScript"
    )
    .sort((a, b) =>
      (a.declaration.phase === b.declaration.phase ? 0 : a.declaration.phase === "environment" ? -1 : 1) ||
      (a.scope._tag === b.scope._tag
        ? 0
        : a.scope._tag === "Browser"
        ? -1
        : b.scope._tag === "Browser"
        ? 1
        : a.scope._tag === "UserContext"
        ? -1
        : 1) ||
      a.sequence - b.sequence
    )
  const previous = state.preloads
  const next: Array<State["preloads"][number]> = []
  const installed = yield* Effect.gen(function*() {
    let routed = false
    for (const entry of entries) {
      if (entry.declaration.hostBridge !== undefined) {
        if (routed) continue
        routed = true
        yield* addRoutingScripts(state, entries, next, declaring)
        continue
      }
      // Its page or context may have gone before the declaration is released
      const where = scopeParams(state, entry.scope)
      if (where === undefined) continue
      const add = state.send(Script.addPreloadScript({
        functionDeclaration: preload(recordKey(state), entry.id, entry.declaration.source, entry.declaration.after),
        ...(entry.declaration.world._tag === "Isolated"
          ? { sandbox: WorldNames.wire(state.worlds, entry.declaration.world.name) }
          : {}),
        ...where
      }))
      // Another declaration's page or context may be going, which leaves this one to be declared all the same
      const added = yield* add.pipe(
        Effect.map(Option.some),
        Effect.catchIf((error) => entry.id !== declaring && targetGone(error), () => Effect.succeedNone)
      )
      if (Option.isSome(added)) next.push({ script: added.value.script, declaration: entry.id })
    }
  }).pipe(Effect.exit)
  const live = new Set(state.registry.all().map((entry) => entry.id))
  if (Exit.isFailure(installed)) {
    // A failed addition must preserve old survivors, but never preserve a removed declaration, nor the one it was
    // declaring.
    if (declaring !== undefined) live.delete(declaring)
    const added = new Set(next)
    state.preloads = yield* removePreloads(
      state,
      [...previous, ...next],
      (script) => added.has(script) || (script.owners ?? [script.declaration]).some((owner) => !live.has(owner)),
      live
    )
    return yield* Effect.failCause(installed.cause)
  }
  const replaced = new Set(previous)
  state.preloads = yield* removePreloads(state, [...previous, ...next], (script) => replaced.has(script), live)
}, Effect.uninterruptible)

const applyScripts = Effect.fnUntraced(function*(state: State, declaring?: Adapter.RegistrationId) {
  scriptLocks ??= new WeakMap()
  let lock = scriptLocks.get(state)
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1)
    scriptLocks.set(state, lock)
  }
  // Snapshot the registry only after preceding native replacements have completed.
  yield* lock.withPermits(1)(reconcileScripts(state, declaring))
})

/** A time zone as written, which the declaration checked, in the form Firefox takes. */
const zoneForBidi = (timeZone: string) => {
  const zone = TimeZone.parse(timeZone)
  return zone === undefined ? timeZone : TimeZone.bidi(zone)
}

/**
 * Updates viewport defaults for future pages, then resolves existing pages through the registry. BiDi's user
 * context command overwrites existing page settings, and clearing a page restores the browser default rather
 * than a surrounding declaration.
 */
const applyViewport = Effect.fnUntraced(function*<E>(
  state: State,
  scope: Adapter.DeclarationScope,
  apply: (
    command: Effect.Effect<unknown, Protocol.ProtocolError>,
    target: Parameters<typeof BrowsingContext.setViewport>[0]
  ) => Effect.Effect<unknown, E>
) {
  const set = (target: Parameters<typeof BrowsingContext.setViewport>[0], override: Adapter.Override | undefined) =>
    apply(
      state.send(BrowsingContext.setViewport({
        ...target,
        viewport: override?._tag === "Viewport" ? { width: override.width, height: override.height } : null,
        devicePixelRatio: override?._tag === "Viewport" ? override.deviceScaleFactor : null
      })),
      target
    )
  if (scope._tag !== "Page") {
    for (const context of state.contexts.values()) {
      if (context.removing || (scope._tag === "UserContext" && scope.context !== context.id)) continue
      yield* set({ userContexts: [context.bidi] }, state.registry.overrides({ context: context.id }).get("Viewport"))
    }
  }
  for (const page of state.navigables.values()) {
    if (
      page.parent !== undefined || page.removed || page.closing !== undefined || page.closePreparing === true ||
      page.context.removing || !Declarations.covers(scope, placement(page))
    ) continue
    const effective = state.registry.overrides(placement(page)).get("Viewport")
    // The user-context command already applied defaults. Only page overrides need restoring after it.
    if (scope._tag !== "Page" && effective === state.registry.overrides({ context: page.context.id }).get("Viewport")) {
      continue
    }
    yield* set({ context: page.bidi }, effective)
  }
})

/**
 * Turns scripts off or on through Firefox's own per-tab switch, over its privileged channel: an observer per user
 * context for the tabs it opens later, and the switch on each open top-level tab, as the registry resolves the
 * setting for it. Each switch is read back; one that didn't take is a defect, never a page that runs scripts.
 */
const applyScriptsSwitch = Effect.fnUntraced(function*(
  state: State,
  scope: Adapter.DeclarationScope,
  chrome: BrowsingContext.BrowsingContext
) {
  const off = (override: Adapter.Override | undefined) => override?._tag === "JavaScriptEnabled" && !override.enabled
  if (scope._tag !== "Page") {
    for (const context of state.contexts.values()) {
      if (scope._tag === "UserContext" && scope.context !== context.id) continue
      const wanted = !context.removing &&
        off(state.registry.overrides({ context: context.id }).get("JavaScriptEnabled"))
      const observing = yield* SystemAccess.observe(state, chrome, context.bidi, wanted)
      if (observing !== wanted) {
        return yield* Effect.die(
          new Error(`Firefox's browsing-context-attached observer for user context ${context.bidi} didn't take`)
        )
      }
    }
  }
  for (const page of state.navigables.values()) {
    if (
      page.parent !== undefined || page.removed || page.closing !== undefined || page.closePreparing === true ||
      page.context.removing || !Declarations.covers(scope, placement(page))
    ) continue
    const enabled = !off(state.registry.overrides(placement(page)).get("JavaScriptEnabled"))
    const read = yield* SystemAccess.setTab(state, chrome, page.bidi, enabled)
    // A tab Firefox says it no longer knows is closing; any other value than the one set means scripts may still run
    if (read !== undefined && read !== enabled) {
      return yield* Effect.die(new Error(`BrowsingContext.allowJavascript stayed ${read} on ${page.bidi}`))
    }
    page.scriptsWritten = enabled
  }
})

/** Reconciles surviving resources after a close/removal failed, independently for each native target. */
export const recoverViewport = (state: State, scope: Adapter.DeclarationScope) =>
  DeclarationCleanup.owned(
    applyViewport(state, scope, (command, target) =>
      Cleanup.report(Cleanup.bounded(command), `BiDi viewport recovery could not restore ${JSON.stringify(target)}`))
      .pipe(Operation.detached, Effect.provideService(ProtocolClient.CommandDeadline, Option.none())),
    state.cleanupScope
  )

/** Reconciles surviving pages' per-tab JavaScript switches after a close/removal failed. */
export const recoverScripts = (state: State, scope: Adapter.DeclarationScope): Effect.Effect<void> => {
  if (state.systemAccess._tag !== "Present") return Effect.void
  const chrome = state.systemAccess.chrome
  const off = (override: Adapter.Override | undefined) => override?._tag === "JavaScriptEnabled" && !override.enabled
  return DeclarationCleanup.owned(
    SystemAccess.serialized(
      state,
      Effect.gen(function*() {
        if (scope._tag !== "Page") {
          for (const context of state.contexts.values()) {
            if (context.removing || (scope._tag === "UserContext" && scope.context !== context.id)) continue
            const wanted = off(state.registry.overrides({ context: context.id }).get("JavaScriptEnabled"))
            if (!wanted) continue
            yield* Cleanup.report(
              Cleanup.bounded(
                SystemAccess.observe(state, chrome, context.bidi, true).pipe(
                  Effect.flatMap((observing) =>
                    observing === true
                      ? Effect.void
                      : Effect.die(
                        new Error(
                          `Firefox's browsing-context-attached observer for user context ${context.bidi} didn't take`
                        )
                      )
                  )
                )
              ),
              `BiDi scripts recovery could not restore observer for ${context.bidi}`
            )
          }
        }
        for (const page of state.navigables.values()) {
          if (
            page.parent !== undefined || page.removed || page.closing !== undefined || page.closePreparing === true ||
            page.context.removing || !Declarations.covers(scope, placement(page))
          ) continue
          const enabled = !off(state.registry.overrides(placement(page)).get("JavaScriptEnabled"))
          if (page.scriptsWritten === enabled) continue
          if (page.scriptsWritten === undefined && page.confirmation === undefined && enabled) continue
          yield* Cleanup.report(
            Cleanup.bounded(
              SystemAccess.setTab(state, chrome, page.bidi, enabled).pipe(
                Effect.flatMap((read) => {
                  if (read !== undefined && read !== enabled) {
                    return Effect.die(new Error(`BrowsingContext.allowJavascript stayed ${read} on ${page.bidi}`))
                  }
                  if (read === enabled) page.scriptsWritten = enabled
                  return Effect.void
                })
              )
            ),
            `BiDi scripts recovery could not restore ${page.bidi}`
          )
        }
      })
    ).pipe(Operation.detached, Effect.provideService(ProtocolClient.CommandDeadline, Option.none())),
    state.cleanupScope
  )
}

/** Sets or clears a kind at its scope; viewport precedence is resolved by the registry. */
export const applyKind = (
  state: State,
  kind: Adapter.Override["_tag"],
  scope: Adapter.DeclarationScope
): Effect.Effect<void, Protocol.ProtocolError> => {
  const latest = state.registry.all()
    .findLast((entry) =>
      entry.declaration._tag === "Override" && entry.declaration.override._tag === kind &&
      JSON.stringify(entry.scope) === JSON.stringify(scope)
    )
  const override = latest?.declaration._tag === "Override" ? latest.declaration.override : undefined
  const where = scopeParams(state, scope)
  if (where === undefined) return Effect.void
  switch (kind) {
    case "Viewport":
      // A page that closed meanwhile, or a context removed, fails only a declaration that names it
      return applyViewport(
        state,
        scope,
        (command, target) =>
          scope._tag === "Page" || (scope._tag === "UserContext" && "userContexts" in target!)
            ? command
            : unlessGone(command)
      )
    case "UserAgent":
      return state.send(Emulation.setUserAgentOverride({
        userAgent: override?._tag === "UserAgent" ? override.userAgent : null,
        ...where
      }))
    case "Locale":
      return state.send(Emulation.setLocaleOverride({
        locale: override?._tag === "Locale" ? override.locale : null,
        ...where
      }))
    case "TimeZone":
      return state.send(Emulation.setTimezoneOverride({
        timezone: override?._tag === "TimeZone" ? zoneForBidi(override.timeZone) : null,
        ...where
      }))
    case "Geolocation":
      return state.send(Emulation.setGeolocationOverride(
        override?._tag === "Geolocation"
          ? Option.match(override.position, {
            onNone: () => ({ error: { type: "positionUnavailable" }, ...where }),
            onSome: (position) => ({ coordinates: position, ...where })
          })
          : { coordinates: null, ...where }
      ))
    case "Media":
      return state.send(Emulation.setMediaFeaturesOverride({
        features: override?._tag === "Media" ? override.features : null,
        ...where
      }))
    case "Offline":
      return state.send(Emulation.setNetworkConditions({
        networkConditions: override?._tag === "Offline" && override.offline ? { type: "offline" } : null,
        ...where
      }))
    case "ExtraHeaders":
      return state.send(Network.setExtraHeaders({
        headers: override?._tag === "ExtraHeaders" ? bidiHeaders(override.headers) : [],
        ...where
      }))
    case "JavaScriptEnabled":
      // Firefox's own switch when the launch opened its privileged channel; the standard command otherwise
      if (state.systemAccess._tag === "Present") {
        return SystemAccess.serialized(state, applyScriptsSwitch(state, scope, state.systemAccess.chrome))
      }
      return state.send(Emulation.setScriptingEnabled({
        enabled: override?._tag === "JavaScriptEnabled" && !override.enabled ? false : null,
        ...where
      }))
    case "BypassCsp":
      return state.send(BrowsingContext.setBypassCSP({
        bypass: override?._tag === "BypassCsp" && override.enabled ? true : null,
        ...where
      }))
    case "Touch":
      return state.send(Emulation.setTouchOverride({
        maxTouchPoints: override?._tag === "Touch" && override.enabled ? override.maxTouchPoints : null,
        ...where
      }))
    case "CacheDisabled":
      return applyCache(state, scope)
    case "FocusEmulation":
      return override === undefined
        ? Effect.void
        : Effect.fail(new Protocol.ProtocolError({ reason: new Protocol.Unsupported({ method: "FocusEmulation" }) }))
    case "NetworkConditions":
    case "CpuThrottling":
      // Refused when declared
      return Effect.void
    case "ServiceWorkersBypassed":
      // Firefox can't send requests past a worker; declared only in a new context's options, where none exists yet
      return Effect.void
  }
}

/**
 * Whether a placement's requests bypass the cache: where a `CacheDisabled` override says so, or a request- or
 * response-phase intercept is in force. Firefox looks in its HTTP cache after the request pause, so a request an
 * intercept continues would be answered from the cache, never reaching the server.
 */
const bypass = (state: State, at: Declarations.Placement) => {
  const override = state.registry.overrides(at).get("CacheDisabled")
  const intercepts = state.registry.intercepts(at)
  return (override?._tag === "CacheDisabled" && override.disabled) || intercepts.request.length > 0 ||
    intercepts.response.length > 0
}

/**
 * Sets the cache behavior the declarations in force say. WebDriver BiDi sets it for the session or for top-level
 * browsing contexts, not for a user context: where a context or the browser wants the cache bypassed, the session
 * bypasses it, so the context's later pages do from their first request, and each page that wants otherwise is set
 * on its own, as the adapter first sees it and again whenever a declaration changes what it wants. A page with a
 * reload past the cache in flight bypasses it whatever its declarations say, since WebDriver BiDi's reload takes no
 * other way to.
 */
export const applyCache = (
  state: State,
  declaring?: Adapter.DeclarationScope
): Effect.Effect<void, Protocol.ProtocolError> =>
  state.cache.lock.withPermits(1)(Effect.gen(function*() {
    const session = [...state.contexts.values()].some((context) =>
      !context.removing && bypass(state, { context: context.id })
    )
    // A setting is recorded only once its command is answered: until then the browser may have applied it or not,
    // so it is unknown, and the next call sends it again
    if (session !== state.cache.bypass) {
      state.cache.pages.clear()
      state.cache.bypass = "unknown"
      yield* state.send(Network.setCacheBehavior({ cacheBehavior: session ? "bypass" : "default" }))
      state.cache.bypass = session
    }
    for (const [key, navigable] of state.navigables) {
      if (navigable.parent !== undefined || navigable.removed || navigable.context.removing) {
        state.cache.pages.delete(key)
        continue
      }
      const wanted = state.cache.reloads.has(key) || bypass(state, placement(navigable))
      if (wanted === (state.cache.pages.get(key) ?? session)) continue
      state.cache.pages.set(key, "unknown")
      const write = state.send(Network.setCacheBehavior({
        cacheBehavior: wanted ? "bypass" : "default",
        contexts: [navigable.bidi]
      }))
      // A page that closed meanwhile has no cache to set, and fails only its own declaration
      yield* declaring?._tag === "Page" && declaring.page === navigable.id ? write : unlessGone(write)
      if (wanted === session) state.cache.pages.delete(key)
      else state.cache.pages.set(key, wanted)
    }
  }))

const addIntercept = Effect.fnUntraced(function*(
  state: State,
  registration: Adapter.RegistrationId,
  scope: Adapter.DeclarationScope,
  declaration: Extract<Adapter.Declaration, { _tag: "Intercept" }>
) {
  const patterns = declaration.patterns.map(coveringPattern)
  const covering = patterns.length > 0 && patterns.every((pattern) => pattern !== undefined) ? patterns : undefined
  const where = yield* declaredParams(state, scope)
  const { intercept } = yield* Kit.protocol(state.send(Network.addIntercept({
    phases: declaration.phases.map((phase) =>
      phase === "request" ? "beforeRequestSent" : phase === "response" ? "responseStarted" : "authRequired"
    ),
    ...(covering === undefined ? {} : { urlPatterns: covering }),
    ...(scope._tag === "Page" ? { contexts: where.contexts } : {})
  })))
  state.intercepts.set(registration, {
    registration,
    bidi: intercept,
    scope,
    globs: declaration.patterns.map(Declarations.glob),
    phases: declaration.phases
  })
})

/**
 * A declaration's failure, reported as `Gone` where the page or context it names went while it was being written. A
 * command that names a page's own browsing context, or a user context, and finds none says it went.
 */
const whyRefused = <E extends Adapter.AdapterError | Deadline.Timeout>(
  state: State,
  scope: Adapter.DeclarationScope,
  error: E
): Effect.Effect<never, E | Adapter.AdapterError> =>
  Effect.suspend(() => {
    const failure = Effect.fail(error)
    if (error._tag !== "AdapterError" || scope._tag === "Browser") return failure
    if (scope._tag === "Page") {
      const page = state.navigablesById.get(scope.page)
      return page === undefined
        ? declaredParams(state, scope).pipe(Effect.andThen(failure))
        : Effect.fail(error as Adapter.AdapterError).pipe(reportingGone(state, page, true))
    }
    const removed = error.reason._tag === "Protocol" && error.reason.error.reason._tag === "Rejected" &&
      error.reason.error.reason.code === "no such user context"
    return removed
      ? Effect.fail(Kit.gone({ _tag: "UserContext" }, new L1Target.UserContextRemoved({})))
      : declaredParams(state, scope).pipe(Effect.andThen(failure))
  })

/** What Firefox can't do, refused before anything is declared. */
const refusal = (state: State, declaration: Adapter.Declaration): Adapter.AdapterError | undefined => {
  if (declaration._tag !== "Override") return undefined
  const override = declaration.override
  switch (override._tag) {
    case "Viewport":
      return override.mobile
        ? Kit.unsupported(
          "emulation.viewport.mobile",
          "Firefox 158 answers unknown command to emulation.setViewportMetaOverride"
        )
        : undefined
    case "Geolocation":
      return Option.isNone(override.position)
        ? Kit.unsupported("emulation.geolocation.unavailable", "Firefox rejects an unavailable position")
        : undefined
    // Firefox 158 doesn't implement these commands: refused under the capability that says so
    case "Media":
      return Kit.unsupported("emulation.media", "Firefox doesn't implement emulation.setMediaFeaturesOverride")
    case "Touch":
      return Kit.unsupported("emulation.touch", "Firefox 158 answers unknown command to emulation.setTouchOverride")
    case "JavaScriptEnabled":
      return override.enabled || state.systemAccess._tag === "Present"
        ? undefined
        : Kit.unsupported("emulation.javaScript.disabled", SystemAccess.hint(state.systemAccess))
    case "FocusEmulation":
      return Kit.unsupported("emulation.focus", "WebDriver BiDi has no focus emulation")
    case "NetworkConditions":
      return Kit.unsupported("emulation.network.throttling", "WebDriver BiDi can only take a page offline")
    case "CpuThrottling":
      return Kit.unsupported("emulation.cpuSlowdown", "WebDriver BiDi has no CPU throttling")
    default:
      return undefined
  }
}

/** Where a scope's downloads go: a user context's, or the browser's, which is the default context's. */
export const applyDownloads = (state: State, scope: Adapter.DeclarationScope) => {
  const context = scope._tag === "UserContext" ? scope.context : state.defaultContext
  const behavior = state.registry.downloads(context)
  const where = scope._tag === "UserContext" ? scopeParams(state, scope) : {}
  if (where === undefined) return Effect.void
  return state.send(BrowserBidi.setDownloadBehavior({
    downloadBehavior: Option.isNone(behavior)
      ? null
      : behavior.value._tag === "Allow"
      ? { type: "allowed", destinationFolder: behavior.value.directory }
      : { type: "denied" },
    ...where
  }))
}

/** A release's command that fails is logged, and leaves the release's other commands to be sent. */
const released = <A, E, R>(command: Effect.Effect<A, E, R>) =>
  Cleanup.report(unlessGone(command), "BiDi declaration release could not confirm a command")

/** Removes what a declaration added, once its scope closes. */
const releaseDeclaration = (
  state: State,
  id: Adapter.RegistrationId,
  scope: Adapter.DeclarationScope,
  declaration: Adapter.Declaration
): Effect.Effect<void> =>
  Effect.suspend(() => {
    switch (declaration._tag) {
      case "InitScript":
        // A script whose addition is cut off isn't left behind: the protocol client removes it if its reply comes
        return released(applyScripts(state))
      case "Override":
        return released(applyKind(state, declaration.override._tag, scope))
      case "Intercept":
      case "Challenges": {
        const cache = declaration._tag === "Intercept" ? released(applyCache(state)) : Effect.void
        const intercept = state.intercepts.get(id)
        state.intercepts.delete(id)
        const collector = state.requestCollectors.get(id)?.collector
        state.requestCollectors.delete(id)
        return Effect.all([
          intercept === undefined
            ? Effect.void
            : released(state.send(Network.removeIntercept({ intercept: intercept.bidi }))),
          collector === undefined
            ? Effect.void
            : released(state.send(Network.removeDataCollector({ collector }))),
          cache
        ], { discard: true })
      }
      case "BodyCollection": {
        const collector = state.collectors.get(id)
        state.collectors.delete(id)
        return collector === undefined
          ? Effect.void
          : released(state.send(Network.removeDataCollector({ collector })))
      }
      case "Downloads":
        return released(applyDownloads(state, scope))
      case "FileChooser":
      case "ConsoleArguments":
        return Effect.void
    }
  })

/** A release under its five-second budget; a viewport's has that budget for each target it restores. */
const boundedRelease = (
  state: State,
  id: Adapter.RegistrationId,
  scope: Adapter.DeclarationScope,
  declaration: Adapter.Declaration
): Effect.Effect<void> =>
  declaration._tag === "Override" && declaration.override._tag === "Viewport"
    ? Effect.suspend(() =>
      applyViewport(state, scope, (command, target) =>
        Cleanup.report(
          Cleanup.bounded(unlessGone(command)),
          `BiDi viewport release could not restore ${JSON.stringify(target)}`
        ))
    )
    : Cleanup.report(
      Cleanup.bounded(releaseDeclaration(state, id, scope, declaration)),
      `BiDi ${declaration._tag} release could not confirm in time`
    )

/** The top-level pages a declaration's scope holds: a page's own, or every page of its context or the browser. */
const pagesIn = (state: State, scope: Adapter.DeclarationScope) =>
  scope._tag === "Page"
    ? [scope.page]
    : [...state.navigables.values()]
      .filter((page) =>
        page.parent === undefined && !page.removed && (scope._tag === "Browser" || page.context.id === scope.context)
      )
      .map((page) => page.id)

/**
 * A release that the scope's pages may hold, as a looping script does: where they are all closing, only waited for
 * while they answer, since their close comes after it.
 */
const whileAnswering = (state: State, scope: Adapter.DeclarationScope, release: Effect.Effect<void>) =>
  Effect.suspend(() =>
    state.closingWait === undefined
      ? release
      : Effect.asVoid(state.closingWait(pagesIn(state, scope), release, Effect.never))
  )

export const declare = Effect.fnUntraced(
  function*(state: State, scope: Adapter.DeclarationScope, declaration: Adapter.Declaration) {
    const refused = refusal(state, declaration)
    if (refused !== undefined) return yield* Effect.fail(refused)
    yield* declaredParams(state, scope)
    if (declaration._tag === "InitScript" && declaration.hostBridge !== undefined) {
      yield* HostBridge.prepare(state, scope, declaration.hostBridge)
    }
    const id = state.ids.registration()
    state.registry.add(scope, declaration, id)
    const registrationContext = yield* Effect.context<never>()
    yield* Scope.addFinalizer(
      yield* Effect.scope,
      Effect.gen(function*() {
        // Recompute from the registry immediately, even if the caller cannot wait for native cleanup.
        state.registry.remove(id)
        const unconfirmed = yield* DeclarationCleanup.Unconfirmed
        // Five seconds of its own, not what's left of the declaring call's deadline
        const work = boundedRelease(state, id, scope, declaration).pipe(
          Operation.detached,
          Effect.provideContext(registrationContext),
          Effect.provideService(DeclarationCleanup.Unconfirmed, unconfirmed),
          Effect.interruptible
        )
        yield* DeclarationCleanup.owned(whileAnswering(state, scope, work), state.cleanupScope)
      })
    )
    const applying = Effect.gen(function*() {
      switch (declaration._tag) {
        case "InitScript":
          yield* Kit.protocol(applyScripts(state, id))
          break
        case "Override":
          yield* Kit.protocol(applyKind(state, declaration.override._tag, scope))
          break
        case "Intercept":
          if (declaration.phases.includes("request")) {
            const { collector } = yield* Kit.protocol(state.send(Network.addDataCollector({
              dataTypes: ["request"],
              maxEncodedDataSize: 10 * 1024 * 1024,
              ...yield* declaredParams(state, scope)
            })))
            state.requestCollectors.set(id, { collector, scope })
          }
          yield* addIntercept(state, id, scope, declaration)
          yield* Kit.protocol(applyCache(state, scope))
          break
        case "Challenges":
          // An intercept at the challenge alone, for every URL, which pauses nothing else. WebDriver BiDi can't
          // scope one to a user context, so a context's is the session's, and a challenge in another context
          // goes on as the browser answers it
          yield* addIntercept(state, id, scope, { _tag: "Intercept", patterns: [], phases: ["auth"] })
          break
        case "BodyCollection": {
          const { collector } = yield* Kit.protocol(state.send(Network.addDataCollector({
            dataTypes: [...declaration.bodies],
            // Request binary data can be counted as base64 by Firefox; L1 enforces the decoded byte limit.
            maxEncodedDataSize: declaration.decodedRequestBytes === true
              ? Math.ceil(declaration.maxBytes / 3) * 4
              : declaration.maxBytes,
            ...yield* declaredParams(state, scope)
          })))
          state.collectors.set(id, collector)
          break
        }
        case "Downloads":
          yield* Kit.protocol(applyDownloads(state, scope))
          break
        case "ConsoleArguments":
          break
        case "FileChooser":
          // File dialogs are always reported, and dismissed so none stays open (unhandledPromptBehavior.file is
          // "dismiss"): the page sees `cancel` before the decision, and files set after it still arrive
          break
      }
    })
    yield* applying.pipe(Effect.catch((error) => whyRefused(state, scope, error)))
    return id
  }
)
