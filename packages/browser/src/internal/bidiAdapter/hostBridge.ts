/**
 * BiDi channels are private to one opted-in declaration and scoped preload.
 *
 * Messages that can't be delivered yet are parked per realm and drained in strict FIFO order across captures, string
 * messages, and realm-end notifications through a single per-realm queue (with any live message arriving while that
 * queue is still draining queued behind it), started from `FactBuffer.onDelivered`. Two kinds of realm are parked:
 *
 * - One whose `RealmAdded` fact has not yet reached the sink (`realm.pending || !realm.delivered`, including pending
 *   window realms before commit and `Preloads.defer` replays before `FactBuffer.flush`). If a pending realm ends
 *   before commit, its parked messages are dropped and any parked object handles are disowned.
 * - One the model doesn't have yet: Firefox 158 sends the first messages of a `window.open()` popup's documents
 *   before it announces their realms, with a null context. If such a realm ends unannounced, its messages are
 *   forgotten, and nothing is disowned, since a handle ends with its realm. The fold tells of each destruction it
 *   takes, a held context's too (`State.realmDestructions`), and the ended realm's id is remembered for a message
 *   read after it. A message from an ended realm, or from an old id of a realm a download replaced, is dropped.
 *   The fold doesn't see every destruction: a resync's snapshot covers some, and an overload discards queued events,
 *   so what an ended realm left may stay parked.
 *
 * A held context's messages go into its recording (`Preloads.defer`), to be replayed with its events or dropped
 * with them. When it claims a realm (`State.realmClaims`), what was parked for that realm before its creation moves
 * into the recording, right after the creation, so a realm's early and later messages share one fate.
 *
 * A realm holds at most 4096 parked messages, and the unannounced realms at most 4096 among them: when those are
 * full, the one parked longest loses all of its own to make room, which is the sender if it is that one. A realm that
 * loses a message to either bound delivers none and fails once it's delivered, since its later messages can rest on a
 * lost one.
 * If the bridge scope closes while object captures are still parked, queued, or deferred in `Preloads.defer`, those
 * root-owned handles are disowned too.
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

interface QueuedDelivery {
  readonly run: Effect.Effect<void>
  readonly handle?: Script.Handle | undefined
}

interface PendingDelivery {
  readonly queue: Array<QueuedDelivery>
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
    // Messages parked while a realm is unannounced, pending, or its `RealmAdded` fact has not yet reached the sink
    const parked = new Map<string, ParkedRealm>()
    // The latest realms to end, oldest first, so a message read after its realm ended isn't parked as unannounced
    const endedRealms = new Set<string>()
    const rememberEnded = (bidi: string) => {
      endedRealms.add(bidi)
      if (endedRealms.size > maxParked) endedRealms.delete(endedRealms.values().next().value!)
    }
    // Object capture handles deferred in `Preloads.defer` while their context is held, so scope close disowns them
    const deferredHandles = new Map<Script.Realm, Set<Script.Handle>>()
    // Realms already reported failed due to parked overflow
    const failed = new Set<L1Target.RealmId>()
    // Per-realm FIFO delivery queue ordering captures, string messages, and `bridge.ended` across flush/replay/live
    const pendingDeliveries = new Map<string, PendingDelivery>()
    const enqueueDelivery = (bidi: Script.Realm, item: QueuedDelivery, schedule: "later" | "start" = "later") => {
      let entry = pendingDeliveries.get(bidi)
      if (entry === undefined) {
        entry = { queue: [], running: false }
        pendingDeliveries.set(bidi, entry)
      }
      entry.queue.push(item)
      if (entry.running) return
      entry.running = true
      const drain: Effect.Effect<void> = Effect.suspend(() => {
        if (closed) {
          pendingDeliveries.delete(bidi)
          return Effect.void
        }
        const next = entry.queue.shift()
        if (next !== undefined) return Effect.andThen(next.run, drain)
        pendingDeliveries.delete(bidi)
        if (entry.ended !== undefined) bridge.ended(entry.ended.id, entry.ended.reason)
        return Effect.void
      })
      const run = drain.pipe(Effect.onInterrupt(() => Effect.sync(() => void pendingDeliveries.delete(bidi))))
      if (schedule === "later") state.buffer.later(run)
      else state.buffer.start(run)
    }
    const originOf = (realm: RealmEntry) =>
      realm.navigable === undefined
        ? { _tag: "Worker" as const, realm: realm.id }
        : { _tag: "Frame" as const, page: realm.navigable.page.id, frame: realm.navigable.id }
    const queuedItem = (
      realm: RealmEntry,
      event: Script.MessageParameters,
      deferred: boolean
    ): QueuedDelivery | undefined => {
      if (event.data.type === "object" && event.data.handle !== undefined) {
        const rawHandle = event.data.handle
        return {
          handle: rawHandle,
          run: Effect.suspend(() => {
            if (closed) return Effect.void
            const handle = state.ids.handle()
            state.handles.set(handle, { handle: rawHandle, realm: realm.bidi })
            return bridge.captured(realm.id, handle, deferred ? () => !closed : () => !realm.ended)
          })
        }
      }
      if (event.data.type !== "string") return undefined
      const value = event.data.value
      return {
        run: Effect.sync(() => {
          if (closed) return
          bridge.receive(realm.id, Effect.succeed(value), originOf(realm), { isAlive: () => !realm.ended })
        })
      }
    }
    const flushRealm = (realm: RealmEntry, schedule: "later" | "start" = "later"): void => {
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
        const item = queuedItem(realm, event, deferred)
        if (item !== undefined) enqueueDelivery(realm.bidi, item, schedule)
      }
      if (bucket.ended !== undefined && known.delete(realm.bidi)) {
        const pending = pendingDeliveries.get(realm.bidi)
        if (pending !== undefined) {
          pending.ended = bucket.ended
        } else {
          bridge.ended(bucket.ended.id, bucket.ended.reason)
        }
      }
    }
    const flushOnDelivered = (realm: RealmEntry): void => flushRealm(realm, "later")
    /** Gives up a parked realm: nothing of it is delivered, and it fails if it ever is. */
    const overflow = (bidi: Script.Realm, bucket: ParkedRealm, handles = parkedHandles(bucket.messages)) => {
      bucket.messages.length = 0
      bucket.overflow = true
      disownHandles(state, bidi, handles)
    }
    /**
     * The unannounced realm parked longest, if the unannounced ones hold all they may. One that ended and only waits
     * to be delivered is neither counted nor given up.
     */
    const oldestIfFull = () => {
      let count = 0
      let oldest: readonly [Script.Realm, ParkedRealm] | undefined
      for (const [bidi, bucket] of parked) {
        if (state.realms.has(bidi as Script.Realm) || bucket.ended !== undefined || bucket.messages.length === 0) {
          continue
        }
        oldest ??= [bidi as Script.Realm, bucket]
        count += bucket.messages.length
      }
      return count >= maxParked ? oldest : undefined
    }
    const park = (event: Script.MessageParameters, deferred: boolean, unannounced: boolean): void => {
      const bidi = event.source.realm
      let bucket = parked.get(bidi)
      if (bucket === undefined) {
        bucket = { messages: [], overflow: false }
        parked.set(bidi, bucket)
      }
      if (unannounced && !bucket.overflow && bucket.messages.length < maxParked) {
        // The longest parked is the likeliest to have ended unseen, so it makes room, the sender too if it is that
        const oldest = oldestIfFull()
        if (oldest !== undefined) overflow(...oldest)
      }
      if (bucket.overflow || bucket.messages.length >= maxParked) {
        const handles = parkedHandles(bucket.messages)
        if (event.data.type === "object" && event.data.handle !== undefined) handles.push(event.data.handle)
        overflow(bidi, bucket, handles)
        return
      }
      bucket.messages.push({ event, deferred })
    }
    /** Records `run` among the events of the held context that holds `realm`, and says whether one does. */
    const record = (realm: Script.Realm, handles: ReadonlyArray<Script.Handle>, run: () => void): boolean => {
      const held = Preloads.defer(state, realm, () => {
        const pending = deferredHandles.get(realm)
        if (pending !== undefined) {
          for (const handle of handles) pending.delete(handle)
          if (pending.size === 0) deferredHandles.delete(realm)
        }
        if (!closed) run()
      })
      if (held && handles.length > 0) {
        let pending = deferredHandles.get(realm)
        if (pending === undefined) {
          pending = new Set()
          deferredHandles.set(realm, pending)
        }
        for (const handle of handles) pending.add(handle)
      }
      return held
    }
    const messages = yield* state.root().subscribe(Script.message).pipe(Scope.provide(bridge.scope))
    const deliver = (event: Script.MessageParameters, deferred = false): Effect.Effect<void> | undefined => {
      if (closed) return
      const sourceRealm = event.source.realm
      const realm = state.realms.get(sourceRealm)
      if (realm?.ended === true) return
      if (realm === undefined) {
        if (deferred) return
        // A realm of a context held as a possible preload: delivered where it came, if a tab holds the context
        const handles = event.data.type === "object" && event.data.handle !== undefined ? [event.data.handle] : []
        if (record(sourceRealm, handles, () => void deliver(event, true))) return
        if (
          !endedRealms.has(sourceRealm) && !state.realmAliases.has(sourceRealm) &&
          !state.displacedRealms.has(sourceRealm)
        ) park(event, false, true)
        return
      }
      if (realm.pending || !realm.delivered) {
        park(event, deferred, false)
        return
      }
      if (parked.has(realm.bidi)) flushRealm(realm, "start")
      if (failed.has(realm.id)) {
        if (event.data.type === "object" && event.data.handle !== undefined) {
          disownHandles(state, realm.bidi, [event.data.handle])
        }
        return
      }
      known.set(event.source.realm, realm)
      if (pendingDeliveries.has(realm.bidi)) {
        const item = queuedItem(realm, event, deferred)
        if (item !== undefined) enqueueDelivery(realm.bidi, item, "start")
        return
      }
      if (event.data.type === "object" && event.data.handle !== undefined) {
        if (deferred) {
          const item = queuedItem(realm, event, true)
          if (item !== undefined) enqueueDelivery(realm.bidi, item, "later")
          return
        }
        const handle = state.ids.handle()
        state.handles.set(handle, { handle: event.data.handle, realm: realm.bidi })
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
    const destroyed = (bidi: Script.Realm) => {
      rememberEnded(bidi)
      // A realm the model has, or had and is replaying, ends through `ended`
      if (!state.realms.has(bidi) && parked.get(bidi)?.ended === undefined) parked.delete(bidi)
    }
    const claimed = (bidi: Script.Realm) => {
      const bucket = parked.get(bidi)
      if (bucket === undefined) return
      let held: boolean
      if (bucket.overflow) {
        // The replayed realm fails for what it lost, as it would have outside the recording
        held = record(bidi, [], () => void parked.set(bidi, { messages: [], overflow: true }))
      } else {
        held = true
        for (const { event } of bucket.messages) {
          const handles = event.data.type === "object" && event.data.handle !== undefined ? [event.data.handle] : []
          held = record(bidi, handles, () => void deliver(event, true)) && held
        }
      }
      if (held) parked.delete(bidi)
    }
    // Every way the adapter ends a realm, with or without `script.realmDestroyed`, with the reason it chose
    const ended = (realm: RealmEntry, reason: L1Target.CloseReason) => {
      if (closed) return
      rememberEnded(realm.bidi)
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
      const pending = pendingDeliveries.get(realm.bidi)
      if (pending !== undefined) {
        pending.ended = { id: realm.id, reason }
        return
      }
      bridge.ended(realm.id, reason)
    }
    const connect = (realm: RealmEntry) =>
      closed || realm.ended || realm.world._tag !== "Main" || realm.navigable === undefined ||
        !Declarations.covers(scope, placement(realm.navigable))
        ? Effect.void
        : sendInRealm(
          state,
          realm,
          Script.callFunction({
            functionDeclaration: `(send) => { globalThis[${JSON.stringify(bridge.name)}] = send }`,
            target: { realm: realm.bidi },
            arguments: [channel(bridge)],
            awaitPromise: false
          }),
          () => !closed
        ).pipe(Effect.asVoid, Effect.mapError(Adapter.protocolError))
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        state.realmEnds.add(ended)
        state.realmDestructions.add(destroyed)
        state.realmClaims.add(claimed)
        if (bridge.reconnects === true) state.hostBridges.add(connect)
        const table = flushers ??= new WeakMap()
        let list = table.get(state)
        if (list === undefined) {
          list = new Set()
          table.set(state, list)
        }
        list.add(flushOnDelivered)
      }),
      () =>
        Effect.sync(() => {
          closed = true
          const toDisown = new Map<Script.Realm, Array<Script.Handle>>()
          const collect = (realm: Script.Realm, handles: ReadonlyArray<Script.Handle>) => {
            if (handles.length === 0) return
            let list = toDisown.get(realm)
            if (list === undefined) {
              list = []
              toDisown.set(realm, list)
            }
            list.push(...handles)
          }
          for (const [bidi, bucket] of parked) {
            collect(bidi as Script.Realm, parkedHandles(bucket.messages))
          }
          for (const [bidi, entry] of pendingDeliveries) {
            const handles: Array<Script.Handle> = []
            for (const item of entry.queue) {
              if (item.handle !== undefined) handles.push(item.handle)
            }
            collect(bidi as Script.Realm, handles)
          }
          for (const [bidi, handles] of deferredHandles) {
            collect(bidi, Array.from(handles))
          }
          parked.clear()
          deferredHandles.clear()
          failed.clear()
          pendingDeliveries.clear()
          for (const [bidi, handles] of toDisown) disownHandles(state, bidi, handles)
          state.realmEnds.delete(ended)
          state.realmDestructions.delete(destroyed)
          state.realmClaims.delete(claimed)
          state.hostBridges.delete(connect)
          const list = flushers?.get(state)
          if (list !== undefined) {
            list.delete(flushOnDelivered)
            if (list.size === 0) flushers?.delete(state)
          }
        })
    ).pipe(Scope.provide(bridge.scope))
    yield* Preloads.awaitRealms(state, scope)
    if (closed) return
    for (const realm of state.realms.values()) {
      if (closed) return
      yield* connect(realm)
    }
  }
)

/** Gives a restored realm the channel of each host bridge that reconnects. */
export const reconnect = (state: State, realm: RealmEntry): Effect.Effect<void> =>
  Effect.forEach(state.hostBridges, (connect) => Effect.ignore(connect(realm)), { discard: true })
