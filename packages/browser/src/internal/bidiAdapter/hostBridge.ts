/**
 * BiDi channels are private to one opted-in declaration and scoped preload.
 *
 * Messages from a realm whose `RealmAdded` fact has not yet reached the sink (`realm.pending || !realm.delivered`,
 * including pending window realms before commit and `Preloads.defer` replays before `FactBuffer.flush`) are parked
 * per realm (bounded at 4096) and flushed in FIFO order from `FactBuffer.onDelivered`. If a pending realm ends before
 * commit, its parked messages are dropped and any parked object handles are disowned.
 */
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as Script from "../../bidi-protocol/Script.ts"
import type * as L1Target from "../../Target.ts"
import * as Adapter from "../adapter.ts"
import * as Declarations from "../declarations.ts"
import * as Preloads from "./preloads.ts"
import { placement, type RealmEntry, sendInRealm, type State } from "./state.ts"

const maxParked = 4096

interface PendingCaptures {
  readonly queue: Array<Effect.Effect<void>>
  running: boolean
  ended?: { readonly id: L1Target.RealmId; readonly reason: L1Target.CloseReason } | undefined
}

interface ParkedMessage {
  readonly event: Script.MessageParameters
  readonly deferred: boolean
}

interface ParkedRealm {
  readonly messages: Array<ParkedMessage>
  overflow: boolean
  ended?: { readonly id: L1Target.RealmId; readonly reason: L1Target.CloseReason } | undefined
}

let flushers: WeakMap<State, Set<(realm: RealmEntry) => void>> | undefined

const parkedHandles = (messages: ReadonlyArray<ParkedMessage>, from = 0): Array<Script.Handle> => {
  const handles: Array<Script.Handle> = []
  for (let i = from; i < messages.length; i++) {
    const data = messages[i]!.event.data
    if (data.type === "object" && data.handle !== undefined) handles.push(data.handle)
  }
  return handles
}

const disownHandles = (state: State, realm: Script.Realm, handles: Array<Script.Handle>): void => {
  if (handles.length === 0) return
  state.buffer.start(
    sendInRealm(state, realm, Script.disown({ handles, target: { realm } })).pipe(Effect.ignore)
  )
}

/** Flushes parked `script.message` events for `realm` right after its `RealmAdded` fact reaches the sink. */
export const flush = (state: State, realm: RealmEntry): void => {
  const list = flushers?.get(state)
  if (list === undefined) return
  for (const run of list) run(realm)
}

export const channel = (bridge: Adapter.HostBridge): Script.ChannelValue => ({
  type: "channel",
  value: { channel: bridge.name as Script.Channel, ownership: "root" }
})

export const prepare = Effect.fnUntraced(
  function*(state: State, scope: Adapter.DeclarationScope, bridge: Adapter.HostBridge) {
    let closed = false
    // The realms that sent on its channel and haven't ended, which it tells when they end or the channel fails
    const known = new Map<string, RealmEntry>()
    // Messages parked while a realm is still pending or its `RealmAdded` fact has not yet reached the sink
    const parked = new Map<string, ParkedRealm>()
    // Realms already reported failed due to parked overflow
    const failed = new Set<L1Target.RealmId>()
    // Per-realm deferred object captures queued during replay or delivery flush, so `realmDestroyed` waits for them
    // before delivering `bridge.ended`
    const pendingCaptures = new Map<string, PendingCaptures>()
    const enqueueCapture = (bidi: string, capture: Effect.Effect<void>) => {
      let entry = pendingCaptures.get(bidi)
      if (entry === undefined) {
        entry = { queue: [], running: false }
        pendingCaptures.set(bidi, entry)
      }
      entry.queue.push(capture)
      if (entry.running) return
      entry.running = true
      const drain: Effect.Effect<void> = Effect.suspend(() => {
        if (closed) {
          pendingCaptures.delete(bidi)
          return Effect.void
        }
        const next = entry.queue.shift()
        if (next !== undefined) return Effect.andThen(next, drain)
        pendingCaptures.delete(bidi)
        if (entry.ended !== undefined) bridge.ended(entry.ended.id, entry.ended.reason)
        return Effect.void
      })
      state.buffer.later(drain.pipe(Effect.onInterrupt(() => Effect.sync(() => void pendingCaptures.delete(bidi)))))
    }
    const originOf = (realm: RealmEntry) =>
      realm.navigable === undefined
        ? { _tag: "Worker" as const, realm: realm.id }
        : { _tag: "Frame" as const, page: realm.navigable.page.id, frame: realm.navigable.id }
    const flushRealm = (realm: RealmEntry): void => {
      if (closed) return
      const bucket = parked.get(realm.bidi)
      if (bucket === undefined) return
      parked.delete(realm.bidi)
      if (bucket.overflow) {
        if (!realm.ended || bucket.ended !== undefined) {
          if (!failed.has(realm.id)) {
            failed.add(realm.id)
            known.set(realm.bidi, realm)
            bridge.failed(realm.id)
          }
          if (bucket.ended !== undefined && known.delete(realm.bidi)) {
            bridge.ended(bucket.ended.id, bucket.ended.reason)
          }
        }
        return
      }
      if (realm.ended && bucket.ended === undefined) {
        disownHandles(state, realm.bidi, parkedHandles(bucket.messages))
        return
      }
      for (let i = 0; i < bucket.messages.length; i++) {
        if (closed) {
          disownHandles(state, realm.bidi, parkedHandles(bucket.messages, i))
          return
        }
        const { deferred, event } = bucket.messages[i]!
        known.set(realm.bidi, realm)
        if (event.data.type === "object" && event.data.handle !== undefined) {
          const handle = state.ids.handle()
          state.handles.set(handle, { handle: event.data.handle, realm: realm.bidi })
          enqueueCapture(
            realm.bidi,
            bridge.captured(realm.id, handle, deferred ? () => !closed : () => !realm.ended)
          )
        } else if (event.data.type === "string") {
          bridge.receive(realm.id, Effect.succeed(event.data.value), originOf(realm), { isAlive: () => !realm.ended })
        }
      }
      if (bucket.ended !== undefined && known.delete(realm.bidi)) {
        const pending = pendingCaptures.get(realm.bidi)
        if (pending !== undefined) {
          pending.ended = bucket.ended
        } else {
          bridge.ended(bucket.ended.id, bucket.ended.reason)
        }
      }
    }
    const messages = yield* state.root().subscribe(Script.message).pipe(Scope.provide(bridge.scope))
    const deliver = (event: Script.MessageParameters, deferred = false): Effect.Effect<void> | undefined => {
      if (closed) return
      const realm = state.realms.get(event.source.realm)
      if (realm === undefined || realm.ended) {
        // A realm of a context held as a possible preload: delivered where it came, if a tab holds the context
        if (realm === undefined && !deferred) {
          Preloads.defer(state, event.source.realm, () => {
            if (closed) return
            deliver(event, true)
          })
        }
        return
      }
      if (realm.pending || !realm.delivered) {
        let bucket = parked.get(realm.bidi)
        if (bucket === undefined) {
          bucket = { messages: [], overflow: false }
          parked.set(realm.bidi, bucket)
        }
        if (bucket.overflow || bucket.messages.length >= maxParked) {
          const handles = parkedHandles(bucket.messages)
          if (event.data.type === "object" && event.data.handle !== undefined) handles.push(event.data.handle)
          bucket.messages.length = 0
          bucket.overflow = true
          disownHandles(state, realm.bidi, handles)
          return
        }
        bucket.messages.push({ event, deferred })
        return
      }
      if (parked.has(realm.bidi)) flushRealm(realm)
      if (failed.has(realm.id)) {
        if (event.data.type === "object" && event.data.handle !== undefined) {
          disownHandles(state, realm.bidi, [event.data.handle])
        }
        return
      }
      known.set(event.source.realm, realm)
      if (event.data.type === "object" && event.data.handle !== undefined) {
        const handle = state.ids.handle()
        state.handles.set(handle, { handle: event.data.handle, realm: realm.bidi })
        if (deferred) {
          enqueueCapture(realm.bidi, bridge.captured(realm.id, handle, () => !closed))
          return
        }
        return bridge.captured(realm.id, handle, () => !realm.ended)
      }
      if (event.data.type !== "string") return
      bridge.receive(realm.id, Effect.succeed(event.data.value), originOf(realm), { isAlive: () => !realm.ended })
    }
    yield* messages.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => event.channel === bridge.name ? deliver(event) : undefined).pipe(
          Effect.flatMap((captured) => captured ?? Effect.void)
        )
      ),
      Effect.onExit((exit) =>
        closed || (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) ? Effect.void : Effect.sync(() => {
          for (const realm of known.values()) bridge.failed(realm.id)
        })
      ),
      Effect.forkIn(bridge.scope)
    )
    // Every way the adapter ends a realm, with or without `script.realmDestroyed`, with the reason it chose
    const ended = (realm: RealmEntry, reason: L1Target.CloseReason) => {
      if (closed) return
      failed.delete(realm.id)
      const bucket = parked.get(realm.bidi)
      if (bucket !== undefined) {
        if (realm.pending) {
          parked.delete(realm.bidi)
          disownHandles(state, realm.bidi, parkedHandles(bucket.messages))
          return
        }
        // `RealmAdded` was already emitted with its `onDelivered` hook ahead of `RealmRemoved` (e.g. a preload replay).
        bucket.ended = { id: realm.id, reason }
        return
      }
      if (!known.delete(realm.bidi)) return
      const pending = pendingCaptures.get(realm.bidi)
      if (pending !== undefined) {
        pending.ended = { id: realm.id, reason }
        return
      }
      bridge.ended(realm.id, reason)
    }
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        state.realmEnds.add(ended)
        const table = flushers ??= new WeakMap()
        let list = table.get(state)
        if (list === undefined) {
          list = new Set()
          table.set(state, list)
        }
        list.add(flushRealm)
      }),
      () =>
        Effect.sync(() => {
          closed = true
          for (const [bidi, bucket] of parked) {
            disownHandles(state, bidi as Script.Realm, parkedHandles(bucket.messages))
          }
          parked.clear()
          failed.clear()
          pendingCaptures.clear()
          state.realmEnds.delete(ended)
          const list = flushers?.get(state)
          if (list !== undefined) {
            list.delete(flushRealm)
            if (list.size === 0) flushers?.delete(state)
          }
        })
    ).pipe(Scope.provide(bridge.scope))
    yield* Preloads.awaitRealms(state, scope)
    if (closed) return
    for (const realm of state.realms.values()) {
      if (closed) return
      if (
        realm.ended || realm.world._tag !== "Main" || realm.navigable === undefined ||
        !Declarations.covers(scope, placement(realm.navigable))
      ) continue
      yield* sendInRealm(
        state,
        realm,
        Script.callFunction({
          functionDeclaration: `(send) => { globalThis[${JSON.stringify(bridge.name)}] = send }`,
          target: { realm: realm.bidi },
          arguments: [channel(bridge)],
          awaitPromise: false
        }),
        () => !closed
      ).pipe(Effect.mapError(Adapter.protocolError))
    }
  }
)
