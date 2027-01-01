/**
 * Bindings are created only for targets covered by a declaration that carries a host bridge.
 *
 * Captures, binding calls, and overflow failures wait until the target realm's `RealmAdded` fact has reached the
 * sink (`realm.delivered`, set from `FactBuffer.onDelivered`), so L1's model always owns the realm before the host
 * bridge reports connections or events for it, even while `holdForDocument` holds `RealmAdded` in `FactBuffer`.
 */
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as Page from "../../cdp/Page.ts"
import * as Runtime from "../../cdp/Runtime.ts"
import * as Target from "../../cdp/Target.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import type * as L1Target from "../../Target.ts"
import type * as WebSocketRoute from "../../WebSocketRoute.ts"
import type * as Adapter from "../adapter.ts"
import type * as Kit from "../adapterKit.ts"
import * as Declarations from "../declarations.ts"
import * as Operation from "../operation.ts"
import { captureMarker } from "../webSocketShim.ts"
import { releaseOn } from "./release.ts"
import {
  closingReason,
  contextKey,
  type Event,
  placement,
  type RealmEntry,
  type State,
  type TargetEntry
} from "./state.ts"

const origin = (realm: RealmEntry): WebSocketRoute.Initiator =>
  realm.frame === undefined
    ? { _tag: "Worker", realm: realm.id }
    : { _tag: "Frame", page: realm.frame.page.id, frame: realm.frame.id }
const maxPendingCaptures = 64
const maxPendingEvents = 4096

const isReady = (realm: RealmEntry | undefined): realm is RealmEntry =>
  realm !== undefined && !realm.ended && !realm.pending && realm.delivered

const releaseCapture = (state: State, target: TargetEntry, event: Runtime.ConsoleAPICalledParams): void => {
  const objectId = event.args[1]?.objectId
  if (objectId === undefined) return
  state.buffer.start(Runtime.releaseObject({ objectId }).pipe(Protocol.on(target.session), Effect.ignore))
}

let installed:
  | WeakMap<
    TargetEntry,
    { names: Set<string>; base: Kit.Handlers<Event>; table: Kit.Handlers<Event> }
  >
  | undefined
let pending:
  | WeakMap<
    TargetEntry,
    Map<
      string,
      {
        readonly bridge: Adapter.HostBridge
        readonly events: Array<Runtime.BindingCalledParams>
        readonly captures: Array<Runtime.ConsoleAPICalledParams>
        readonly known: Map<string, L1Target.RealmId>
        readonly failed: Set<L1Target.RealmId>
        overflow: boolean
        closed: boolean
      }
    >
  >
  | undefined

/**
 * Drops parked captures and binding calls for a realm that ended before delivery, releasing any parked capture
 * remote objects. No-op on targets without an active host bridge (`pending` WeakMap lookup only).
 */
export const discard = (state: State, realm: RealmEntry): void => {
  const holders = pending?.get(realm.target)
  if (holders === undefined) return
  for (const holder of holders.values()) {
    if (holder.closed) continue
    holder.failed.delete(realm.id)
    let write = 0
    for (let i = 0; i < holder.captures.length; i++) {
      const event = holder.captures[i]!
      if (event.executionContextId === realm.contextId) releaseCapture(state, realm.target, event)
      else holder.captures[write++] = event
    }
    holder.captures.length = write
    write = 0
    for (let i = 0; i < holder.events.length; i++) {
      const event = holder.events[i]!
      if (event.executionContextId !== realm.contextId) holder.events[write++] = event
    }
    holder.events.length = write
  }
}

// Delivers the calls and captures parked for a realm whose `RealmAdded` hadn't reached the sink yet. Called from
// `FactBuffer.onDelivered` right after `RealmAdded` finishes in the sink, so a call parked behind `holdForDocument`
// or while the target's session was held reaches the bridge as soon as L1 knows the realm, with no later event needed.
export const flush = (state: State, target: TargetEntry): void => {
  const holders = pending?.get(target)
  if (holders === undefined) return
  for (const holder of holders.values()) {
    if (holder.closed) continue
    if (holder.overflow) {
      for (const event of holder.captures.splice(0)) releaseCapture(state, target, event)
      holder.events.length = 0
      for (const realm of state.realms.values()) {
        if (
          realm.target === target && realm.world._tag === "Main" && isReady(realm) && !holder.failed.has(realm.id)
        ) {
          holder.failed.add(realm.id)
          holder.bridge.failed(realm.id)
        }
      }
      continue
    }
    for (const event of holder.captures.splice(0)) {
      const realm = state.realmsByContext.get(contextKey(target, event.executionContextId))
      if (!isReady(realm)) {
        holder.captures.push(event)
        continue
      }
      holder.known.set(realm.uniqueId, realm.id)
      const objectId = event.args[1]?.objectId
      if (objectId === undefined) {
        holder.bridge.failed(realm.id)
        continue
      }
      const handle = state.ids.handle()
      state.handles.set(handle, { target, realm, objectId, group: undefined })
      state.buffer.start(holder.bridge.captured(realm.id, handle, () => !realm.ended))
    }
    for (const event of holder.events.splice(0)) {
      const realm = state.realmsByContext.get(contextKey(target, event.executionContextId))
      if (isReady(realm)) {
        holder.known.set(realm.uniqueId, realm.id)
        holder.bridge.receive(realm.id, Effect.succeed(event.payload), origin(realm), { isAlive: () => !realm.ended })
      } else holder.events.push(event)
    }
  }
}
/**
 * Takes an unregistered bridge's binding off a target, so that documents created from here on don't get it: one that
 * runs no script of the bridge's would keep it on its global. The bridge still hears its captures until its scope
 * closes.
 */
export const unbind = (state: State, target: TargetEntry, bridge: Adapter.HostBridge) =>
  Effect.suspend(() => {
    if (target.page === undefined || !installed?.get(target)?.names.has(bridge.name)) return Effect.void
    // Another registration under the same name keeps the binding
    const bridges = state.registry.bundles(placement(target.page)).get(Declarations.worldKey({ _tag: "Main" }))
      ?.hostBridges
    if (bridges?.some((each) => each.name === bridge.name)) return Effect.void
    const removal = Runtime.removeBinding({ name: bridge.name }).pipe(Protocol.on(target.session), Effect.ignore)
    return releaseOn(state, target, removal)
  })

export const prepare = Effect.fnUntraced(
  function*(state: State, target: TargetEntry, given?: ReadonlyArray<Adapter.HostBridge>, send = true) {
    const commands: Array<ReturnType<typeof Runtime.addBinding>> = []
    if (target.page === undefined) return commands
    const placementOfTarget = placement(target.page)
    const bridges = given ?? state.registry.all().flatMap((entry) =>
      entry.declaration._tag === "InitScript" &&
        entry.declaration.hostBridge !== undefined && Declarations.covers(entry.scope, placementOfTarget) &&
        (target.kind !== "worker" || entry.declaration.workers) ?
        [entry.declaration.hostBridge] :
        []
    )
    for (const bridge of bridges) {
      const installs = installed ??= new WeakMap()
      const awaiting = pending ??= new WeakMap()
      let installation = installs.get(target)
      if (installation === undefined) {
        const base = target.event.handlers
        const table: Kit.Handlers<Event> = {
          ...base,
          apply: (method, params, event) => {
            if (method === Runtime.executionContextCreated.method) {
              const context = (params as Runtime.ExecutionContextCreatedParams).context
              if (context.uniqueId !== undefined && state.realmsByUnique.has(context.uniqueId)) return
            }
            if (method === Runtime.consoleAPICalled.method) {
              const message = params as Runtime.ConsoleAPICalledParams
              const marker = message.args[0]?.value
              const holder = [...(awaiting.get(target)?.values() ?? [])].find((h) =>
                captureMarker + h.bridge.token === marker
              )
              if (holder !== undefined && message.args[1]?.objectId !== undefined) {
                return
              }
            }
            base.apply(method, params, event)
          }
        }
        installation = { names: new Set(), base, table }
        installs.set(target, installation)
        target.event.handlers = table
      }
      const names = installation.names
      if (names.has(bridge.name)) continue
      names.add(bridge.name)
      let deferred = awaiting.get(target)
      if (deferred === undefined) {
        deferred = new Map()
        awaiting.set(target, deferred)
      }
      const known = new Map<string, L1Target.RealmId>()
      const holder = {
        bridge,
        events: [] as Array<Runtime.BindingCalledParams>,
        captures: [] as Array<Runtime.ConsoleAPICalledParams>,
        known,
        failed: new Set<L1Target.RealmId>(),
        overflow: false,
        closed: false
      }
      deferred.set(bridge.name, holder)
      const lifetime = yield* Scope.fork(bridge.scope)
      const captures = yield* target.session.subscribe(Runtime.consoleAPICalled).pipe(Scope.provide(lifetime))
      yield* captures.pipe(
        Stream.runForEach((message) =>
          Effect.sync(() => {
            if (
              message.args[0]?.value !== captureMarker + bridge.token ||
              message.args[1]?.objectId === undefined
            ) return
            if (holder.closed) {
              releaseCapture(state, target, message)
              return
            }
            if (!holder.overflow && holder.captures.length < maxPendingCaptures) holder.captures.push(message)
            else {
              releaseCapture(state, target, message)
              holder.overflow = true
            }
            flush(state, target)
          })
        ),
        Effect.forkIn(lifetime)
      )
      const events = yield* target.session.subscribe(Runtime.bindingCalled).pipe(Scope.provide(lifetime))
      yield* events.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (holder.closed || event.name !== bridge.name) return
            const realm = state.realmsByContext.get(contextKey(target, event.executionContextId))
            if (!isReady(realm)) {
              if (holder.overflow) {
                flush(state, target)
                return
              }
              if (holder.events.length < maxPendingEvents) holder.events.push(event)
              else {
                holder.overflow = true
                flush(state, target)
              }
              return
            }
            // A capture may have arrived before the realm was delivered; flush parked items in FIFO order first.
            flush(state, target)
            if (holder.overflow) return
            known.set(realm.uniqueId, realm.id)
            bridge.receive(realm.id, Effect.succeed(event.payload), origin(realm), { isAlive: () => !realm.ended })
          })
        ),
        Effect.onExit((exit) =>
          holder.closed || (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) ?
            Effect.void :
            Target.getTargets().pipe(
              Protocol.on(state.root()),
              Operation.detached,
              Effect.match({
                onFailure: () => {
                  for (const realm of known.values()) bridge.failed(realm)
                },
                onSuccess: ({ targetInfos }) => {
                  const listed = targetInfos.some((info) => info.targetId === target.targetId)
                  // A realm that has gone, as a cached frame's with its session, has ended rather than failed
                  const live = new Set(
                    Array.from(state.realms.values()).flatMap((realm) => realm.ended ? [] : [realm.id])
                  )
                  for (const realm of known.values()) {
                    if (listed && live.has(realm)) bridge.failed(realm)
                    else bridge.ended(realm)
                  }
                }
              })
            )
        ),
        Effect.ensuring(Scope.close(lifetime, Exit.void)),
        Effect.forkIn(lifetime)
      )
      const created = yield* target.session.subscribe(Runtime.executionContextCreated).pipe(Scope.provide(lifetime))
      yield* created.pipe(
        Stream.runForEach(() =>
          Effect.sync(() => {
            if (!holder.closed) flush(state, target)
          })
        ),
        Effect.forkIn(lifetime)
      )
      const committed = yield* target.session.subscribe(Page.frameNavigated).pipe(Scope.provide(lifetime))
      yield* committed.pipe(
        Stream.runForEach(() =>
          Effect.sync(() => {
            if (!holder.closed) flush(state, target)
          })
        ),
        Effect.forkIn(lifetime)
      )
      const destroyed = yield* target.session.subscribe(Runtime.executionContextDestroyed).pipe(
        Scope.provide(lifetime)
      )
      yield* destroyed.pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (holder.closed) return
            const id = known.get(event.executionContextUniqueId ?? "")
            if (id !== undefined) {
              known.delete(event.executionContextUniqueId ?? "")
              bridge.ended(id, target.page === undefined ? state.browserEnd : closingReason(state, target.page))
            }
          })
        ),
        Effect.forkIn(lifetime)
      )
      const cleared = yield* target.session.subscribe(Runtime.executionContextsCleared).pipe(
        Scope.provide(lifetime)
      )
      yield* cleared.pipe(
        Stream.runForEach(() =>
          Effect.sync(() => {
            if (holder.closed) return
            const reason = target.page === undefined ? state.browserEnd : closingReason(state, target.page)
            for (const realm of known.values()) bridge.ended(realm, reason)
            known.clear()
          })
        ),
        Effect.forkIn(lifetime)
      )
      commands.push(Runtime.addBinding({ name: bridge.name }))
      yield* Scope.addFinalizer(
        lifetime,
        Effect.suspend(() => {
          // Stop delivery synchronously before sending `Runtime.removeBinding` while keeping `deferred` and
          // `target.event.handlers` intact until removal settles so late captures stay out of `ConsoleMessage`.
          holder.closed = true
          const parkedCaptures = holder.captures.splice(0)
          holder.events.length = 0
          holder.failed.clear()
          const removal = Runtime.removeBinding({ name: bridge.name }).pipe(
            Protocol.on(target.session),
            Effect.ignore,
            Effect.andThen(
              Effect.forEach(
                parkedCaptures,
                (event) =>
                  event.args[1]?.objectId === undefined
                    ? Effect.void
                    : Runtime.releaseObject({ objectId: event.args[1].objectId }).pipe(
                      Protocol.on(target.session),
                      Effect.ignore
                    ),
                { concurrency: "unbounded", discard: true }
              )
            ),
            Effect.ensuring(Effect.sync(() => {
              names.delete(bridge.name)
              deferred.delete(bridge.name)
              if (deferred.size === 0) awaiting.delete(target)
              if (names.size === 0) {
                if (target.event.handlers === installation.table) target.event.handlers = installation.base
                installs.delete(target)
              }
            }))
          )
          return releaseOn(state, target, removal)
        })
      )
    }
    if (send) yield* Effect.forEach(commands, (command) => command.pipe(Protocol.on(target.session)), { discard: true })
    return commands
  }
)
