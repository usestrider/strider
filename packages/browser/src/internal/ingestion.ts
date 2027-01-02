/**
 * The protocol client's ingestion (PROTOCOL.md, Ingestion pipeline): the queue from the reader to the worker,
 * and the worker.
 *
 * - **The worker** takes events in the order they were received. For each, it decodes and folds the events the
 *   fold needs, then publishes to subscribers, so the model is updated before anyone sees the event. It never
 *   waits on commands or on subscribers; a subscriber's buffer fills or slides on its own.
 * - **Replies after events.** A command's reply waits, before its caller resumes, until the worker has handled
 *   every message the reader queued before the reply, on any session (`caughtUp`), so an operation's result comes
 *   after the events the browser sent before it, as on the wire.
 * - **Syncs.** A session the lifecycle attaches is held until the fold syncs it: its events are published but
 *   not folded until a snapshot of its state is in, and then those after the snapshot are folded on top. A sync's
 *   replies wait on the worker, so it goes on with other work meanwhile.
 * - **Children's attaches.** No snapshot of a session says which sessions are attached under it, so a held attach
 *   of a child is folded whatever the snapshot shows, in its place among the held events, and only once.
 * - **Ends.** A session's end is folded where it was received, ahead of everything received after it, on every
 *   session. A sync still pending then, as when a worker closes at once, is interrupted without being waited for,
 *   and its snapshot is dropped: the held events are folded on their own, past those an earlier snapshot took,
 *   and then the fold hears of the end. Sessions that end with their parent are queued ahead of it, descendants
 *   first. The one exception: while a parent's held events still hold a child's attach, the fold doesn't know the
 *   child, so the child's end is held with them and folded in its place among them, or, if it isn't reached there,
 *   before its parent's end. A session's first sync starts even if its end is already queued, as when its attach
 *   and detach come in one read. A resync after the end is skipped, so if folding the held events loses integrity,
 *   the rest are dropped and the end is delivered.
 * - **Overlapping syncs.** Syncs of one session may overlap, and each snapshot replaces the last one applied, in
 *   the order they complete. Every held event stays held until the last pending sync is done: a snapshot applied
 *   while another sync is pending has the held events after it folded on top, and keeps them for the next, so
 *   whichever snapshot comes last still has every event after it folded on top, except a child's attach, which is
 *   folded on the first. Any `Synced.after` effects run in
 *   fibers of their own once all pending syncs and resyncs have settled and the session is unheld, unless the
 *   session ended.
 * - **Integrity.** Each session's queued events are limited in count and bytes. Going past a limit, or a folded
 *   event that won't decode, makes the session's model unavailable: the fold is told, and syncs the session
 *   again. A sync that fails, or that falls behind the same limits, ends the session with `modelUnavailable`.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import type * as Fiber from "effect/Fiber"
import * as FiberSet from "effect/FiberSet"
import * as Queue from "effect/Queue"
import type * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import * as Protocol from "../protocol/Protocol.ts"
import type * as Transport from "../protocol/Transport.ts"
import type { Fold, FoldControl, IntegrityFailure, Limits, Session, Synced } from "./protocolClient.ts"
import { matches, type Subscriber } from "./subscriberBuffer.ts"

/** What ingestion keeps for one session. */
export interface Ingest {
  readonly session: Session
  readonly parent: Ingest | undefined
  /** The receive sequence of the message that attached it, which its parent's events share. */
  readonly attachedAt: number
  /** The receive sequences of the messages that attached its children, which tell their attaches from its other events. */
  readonly childAttaches: Set<number>
  readonly subscribers: Map<string, Set<Subscriber>>
  /** Complete once the worker has delivered the end. */
  readonly ended: Deferred.Deferred<Protocol.SessionEnded>
  /** Set when the end is queued: nothing is synced after it. */
  ending: Protocol.SessionEnded | undefined
  /** The receive sequence of the message that ended it, set with `ending`. */
  endingReceived: number | undefined
  /** Set once the worker has delivered the end: subscribers are done and `ended` is complete. */
  finished: boolean
  queuedEvents: number
  queuedBytes: number
  /** Advanced by an overload, which discards every event queued before it. */
  epoch: number
  /** The receive sequence of the last event queued for this session. */
  lastQueued: number
  /** The receive sequence of the last event the worker folded and published. */
  processed: number
  /** The receive sequence of the last `Runtime.executionContextsCleared` received on the session. */
  lastClear: number
  /** Events are held for the fold until a sync completes. */
  holding: boolean
  /** The syncs started and not yet done in the worker. */
  syncs: number
  /** The fibers of those syncs, which the session's end interrupts. */
  syncFibers: Array<Fiber.Fiber<unknown, unknown>>
  /** Whether the fold has started a sync of the session yet. */
  everSynced: boolean
  /**
   * The receive sequence through which held events are already folded into the current model, though they are still
   * held for the snapshot of a sync still pending to replace it: an end that gives the sync up skips them.
   */
  foldedThrough: number
  liveDuringSync: ((method: string, params: unknown) => boolean) | undefined
  lastLiveDuringSync: number
  /** The events held for a sync, and among them the ends of children whose attach is held here. */
  held: Array<QueuedEvent | End>
  heldBytes: number
  drains: Array<{ readonly target: number; readonly done: Deferred.Deferred<void> }>
  /** Waiters for the syncs started so far to be done in the worker (`FoldControl.settled`). */
  settles: Array<Deferred.Deferred<void>>
  /** Effects from `Synced.after`, forked once pending syncs and resyncs settle and the session is unheld. */
  afterSync: Array<Effect.Effect<void>>
}

interface QueuedEvent {
  readonly _tag: "Event"
  readonly received: number
  readonly ingest: Ingest
  readonly method: string
  readonly params: unknown
  readonly bytes: number
  /** The session's overload epoch when queued; an overload discards every event queued before it. */
  readonly epoch: number
}

interface End {
  readonly _tag: "End"
  readonly received: number
  readonly ingest: Ingest
  readonly reason: Protocol.SessionEnded
}

type Work =
  | QueuedEvent
  | {
    readonly _tag: "Overloaded"
    readonly received: number
    readonly ingest: Ingest
    readonly failure: IntegrityFailure
  }
  | { readonly _tag: "Synced"; readonly ingest: Ingest; readonly synced: Synced }
  | { readonly _tag: "SyncFailed"; readonly ingest: Ingest }
  | End
  | { readonly _tag: "Run"; readonly effect: Effect.Effect<void>; readonly done: Deferred.Deferred<void> }

/** What ingestion needs from the client. */
export interface Options {
  readonly fold: ((control: FoldControl) => Fold) | undefined
  readonly limits: Limits
  /** The decoder for an event's parameters, under the connection's validation. */
  readonly decoder: (
    codec: Schema.Codec<unknown, unknown>,
    method: string
  ) => (params: unknown) => Effect.Effect<unknown, Protocol.ProtocolError>
  /**
   * The session the fold knows by a key as of a receive sequence: the last one attached through it, which stays
   * until the fold has heard of its end. The sequence is that of the event being folded, a snapshot's `through`
   * while it is applied, the end or overload being handled, or else the last message handled.
   */
  readonly session: (key: Protocol.SessionKey, through: number) => Session | undefined
  /** The session the reader knows by a key: gone as soon as its end is received. */
  readonly received: (key: Protocol.SessionKey) => Session | undefined
  /** The fold has heard of a session's end, so `session` no longer finds it. */
  readonly released: (session: Session) => void
  /** Ends a session, which then queues its end here. */
  readonly end: (session: Session, why: Protocol.SessionEnded["why"]) => void
  /** Fails every command currently pending on a session without ending it. */
  readonly failPending: (session: Session, why: Protocol.SessionEnded["why"]) => void
  /** Why the connection was lost, once it is, after which `FoldControl.run` runs nothing. */
  readonly lost: () => Transport.ConnectionLost | undefined
}

/** The ingestion of one connection. */
export interface Ingestion {
  /** Tracks a session until its folded end. Events on attached sessions are held until their first sync. */
  readonly track: (session: Session, attached: boolean, received: number, parent?: Ingest | undefined) => Ingest
  /** Queues an event the reader received, and checks the session's limits. */
  readonly event: (ingest: Ingest, received: number, method: string, params: unknown, message: string) => void
  /** Queues a session's end, after every event received before it. */
  readonly end: (ingest: Ingest, reason: Protocol.SessionEnded, received: number) => void
  /** Waits until every event queued for the session so far has been folded and published. */
  readonly drained: (ingest: Ingest) => Effect.Effect<void>
  /** The receive sequence of the last message queued on the connection, for `caughtUp`. */
  readonly queued: () => number
  /**
   * Waits until the worker has handled every message queued through a receive sequence, on every session. A held
   * session's events count once they are held, so this never waits on a sync.
   */
  readonly caughtUp: (through: number) => Effect.Effect<void>
  /** The worker, which runs until it is interrupted or the fold fails. */
  readonly worker: Effect.Effect<never>
  /** Delivers every end the worker hasn't, at once: for when the worker is gone. */
  readonly finishAll: Effect.Effect<void>
}

const nonAscii = /[\u0080-￿]/

/** The UTF-8 length of a string, without encoding it. */
export const utf8Length = (text: string): number => {
  if (!nonAscii.test(text)) return text.length
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4
      i++
    } else bytes += 3
  }
  return bytes
}

/** Starts a connection's ingestion; syncs run in the scope. */
export const make: (options: Options) => Effect.Effect<Ingestion, never, Scope.Scope> = Effect.fnUntraced(
  function*(options: Options) {
    const { limits } = options
    const inbox = yield* Queue.unbounded<Work>()
    const run = yield* FiberSet.makeRuntime()
    const ingests = new WeakMap<Session, Ingest>()
    const live = new Set<Ingest>()
    const runs = new Set<Deferred.Deferred<void>>()
    // The connection's barrier: what the reader has queued, what the worker has handled, and who waits on it.
    let queued = 0
    let handled = 0
    // The receive sequence the fold's session lookup resolves as of: the event being folded, the end or overload
    // being handled, or a snapshot's `through` while it is applied; otherwise the last message handled
    let handling: number | undefined
    let catchUps: Array<{ readonly through: number; readonly done: Deferred.Deferred<void> }> = []
    const control: FoldControl = {
      sync: (session, sync, live) => {
        const ingest = ingests.get(session)
        // A session's first sync starts even once its end is queued, as when its attach and its detach come in one
        // read, so its held events are folded; a resync after the end has nothing to rebuild for
        if (ingest === undefined || ingest.finished || (ingest.ending !== undefined && ingest.everSynced)) return
        ingest.everSynced = true
        ingest.holding = true
        ingest.syncs++
        ingest.liveDuringSync = live
        ingest.lastLiveDuringSync = 0
        const fiber = run(
          sync.pipe(
            Effect.matchCause({
              onFailure: () => {
                Queue.offerUnsafe(inbox, { _tag: "SyncFailed", ingest })
                options.end(session, "modelUnavailable")
              },
              onSuccess: (synced) => Queue.offerUnsafe(inbox, { _tag: "Synced", ingest, synced })
            })
          )
        )
        ingest.syncFibers.push(fiber)
      },
      settled: (session) =>
        Effect.suspend(() => {
          const ingest = ingests.get(session)
          if (ingest === undefined || ingest.finished || ingest.syncs === 0) return Effect.void
          const done = Deferred.makeUnsafe<void>()
          ingest.settles.push(done)
          return Deferred.await(done)
        }),
      pendingClear: (session) => {
        const ingest = ingests.get(session)
        if (ingest === undefined || ingest.finished || ingest.processed >= ingest.lastClear) return undefined
        return drained(ingest, ingest.lastClear)
      },
      session: (key) => options.session(key, handling ?? handled),
      received: options.received,
      end: options.end,
      failPending: options.failPending,
      run: (effect) =>
        Effect.suspend(() => {
          if (options.lost() !== undefined) return Effect.void
          const done = Deferred.makeUnsafe<void>()
          runs.add(done)
          Queue.offerUnsafe(inbox, { _tag: "Run", effect, done })
          return Deferred.await(done)
        })
    }
    const fold = options.fold?.(control)
    const foldDecoders = new Map(
      [...(fold?.events.values() ?? [])].map((event) =>
        [
          event.method,
          event.Params === undefined
            ? (params: unknown) => Effect.succeed(params)
            : options.decoder(event.Params, event.method)
        ] as const
      )
    )

    const track = (session: Session, attached: boolean, received: number, parent?: Ingest): Ingest => {
      const ingest: Ingest = {
        session,
        parent,
        attachedAt: received,
        childAttaches: new Set(),
        subscribers: new Map(),
        ended: Deferred.makeUnsafe(),
        ending: undefined,
        endingReceived: undefined,
        finished: false,
        queuedEvents: 0,
        queuedBytes: 0,
        epoch: 0,
        lastQueued: received,
        processed: received,
        lastClear: 0,
        holding: fold !== undefined && attached,
        syncs: 0,
        syncFibers: [],
        everSynced: false,
        foldedThrough: 0,
        liveDuringSync: undefined,
        lastLiveDuringSync: 0,
        held: [],
        heldBytes: 0,
        drains: [],
        settles: [],
        afterSync: []
      }
      parent?.childAttaches.add(received)
      ingests.set(session, ingest)
      live.add(ingest)
      return ingest
    }

    const event = (ingest: Ingest, received: number, method: string, params: unknown, message: string): void => {
      const accepts = fold?.eventScopes?.get(method)
      if (accepts !== undefined && !accepts(ingest.session) && !ingest.subscribers.has(method)) return
      const bytes = utf8Length(message)
      ingest.queuedEvents++
      ingest.queuedBytes += bytes
      ingest.lastQueued = received
      // Noted as it arrives, so one still queued, held for a sync, or discarded by an overload is known of
      if (method === "Runtime.executionContextsCleared") ingest.lastClear = received
      queued = received
      Queue.offerUnsafe(inbox, { _tag: "Event", received, ingest, method, params, bytes, epoch: ingest.epoch })
      if (ingest.queuedEvents > limits.events || ingest.queuedBytes > limits.bytes) {
        // Everything queued for this session so far, this event included, is discarded
        const failure: IntegrityFailure = { _tag: "Overloaded", events: ingest.queuedEvents, bytes: ingest.queuedBytes }
        ingest.epoch++
        ingest.queuedEvents = 0
        ingest.queuedBytes = 0
        Queue.offerUnsafe(inbox, { _tag: "Overloaded", received, ingest, failure })
      }
    }

    const end = (ingest: Ingest, reason: Protocol.SessionEnded, received: number): void => {
      ingest.ending = reason
      ingest.endingReceived = received
      // Subscribers end after the events received before the end
      ingest.lastQueued = received
      queued = received
      Queue.offerUnsafe(inbox, { _tag: "End", received, ingest, reason })
    }

    /** Waits until what was received on the session through `through`, or so far, is handled. */
    const drained = (ingest: Ingest, through?: number): Effect.Effect<void> =>
      Effect.suspend(() => {
        const target = through ?? ingest.lastQueued
        if (ingest.finished || ingest.processed >= target) return Effect.void
        const done = Deferred.makeUnsafe<void>()
        ingest.drains.push({ target, done })
        return Deferred.await(done)
      })

    const caughtUp = (through: number): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (handled >= through) return Effect.void
        const done = Deferred.makeUnsafe<void>()
        catchUps.push({ through, done })
        return Deferred.await(done)
      })

    // Waking a waiter runs it at once, and it may start waiting again. The waiters that stay are stored before anyone
    // is woken, so a wait added then joins the stored list rather than one about to be replaced.
    const handle = (through: number): void => {
      handled = through
      if (catchUps.length === 0) return
      const ready = catchUps.filter((catchUp) => catchUp.through <= handled)
      if (ready.length === 0) return
      catchUps = catchUps.filter((catchUp) => catchUp.through > handled)
      for (const catchUp of ready) Deferred.doneUnsafe(catchUp.done, Effect.void)
    }

    const settle = (ingest: Ingest) => {
      const settles = ingest.settles
      ingest.settles = []
      for (const done of settles) Deferred.doneUnsafe(done, Effect.void)
    }

    // Runs work with the fold's session lookup resolving as of a receive sequence.
    const asOf = <A, E, R>(received: number, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.suspend(() => {
        const previous = handling
        handling = received
        return Effect.ensuring(
          effect,
          Effect.sync(() => {
            handling = previous
          })
        )
      })

    const lose = Effect.fnUntraced(function*(ingest: Ingest, integrity: IntegrityFailure) {
      if (fold === undefined || ingest.holding) return
      ingest.holding = true
      yield* fold.lost(ingest.session, integrity)
    })

    // Folds one event, resolving sessions as of it whether it is folded at once or replayed after a sync; one that
    // won't decode makes the session's model unavailable.
    const foldEvent = (event: QueuedEvent) => asOf(event.received, foldEventNow(event))

    const foldEventNow = Effect.fnUntraced(function*(event: QueuedEvent) {
      const accepts = fold?.eventScopes?.get(event.method)
      if (accepts !== undefined && !accepts(event.ingest.session)) return undefined
      const decode = foldDecoders.get(event.method)
      if (decode === undefined || fold === undefined) return undefined
      const decoded = yield* Effect.result(decode(event.params))
      if (decoded._tag === "Failure") {
        const reason = decoded.failure.reason
        yield* lose(event.ingest, {
          _tag: "Undecodable",
          method: event.method,
          issue: reason._tag === "Decode" ? reason.issue : reason.message
        })
        return undefined
      }
      yield* fold.apply(event.ingest.session, event.method, decoded.success, event.received)
      return { value: decoded.success, codec: fold.events.get(event.method)!.Params }
    })

    // A session ending with syncs pending gives them up, so its end folds where it was received. The held events
    // fold with no snapshot under them, as they would have had they not been held, past those an earlier snapshot
    // already took. The interruption isn't waited for: its finalizers can await replies, which wait on the worker.
    const abandonSyncs: (ingest: Ingest) => Effect.Effect<void> = Effect.fnUntraced(function*(ingest: Ingest) {
      for (const fiber of ingest.syncFibers) fiber.interruptUnsafe()
      const held = ingest.held
      ingest.holding = false
      ingest.liveDuringSync = undefined
      for (const event of held) {
        // Ends not reached here are folded by `finish`
        if (event._tag === "End") yield* endNow(event)
        else if (event.received <= ingest.foldedThrough) continue
        else yield* foldEvent(event)
        if (ingest.holding) break
      }
    })

    // The fold hears of the end first, as of any event; then subscribers and waiters do.
    const finish = Effect.fnUntraced(function*(ingest: Ingest, reason: Protocol.SessionEnded, received: number) {
      if (ingest.finished) return
      // Ends still held here are folded first, as of any child's before its parent's
      for (const held of ingest.held) {
        if (held._tag === "End") yield* endNow(held)
      }
      ingest.finished = true
      live.delete(ingest)
      ingest.parent?.childAttaches.delete(ingest.attachedAt)
      if (fold !== undefined) yield* fold.ended(ingest.session, reason, received)
      options.released(ingest.session)
      const ended = new Protocol.ProtocolError({ reason })
      for (const subscribers of ingest.subscribers.values()) {
        for (const subscriber of subscribers) subscriber.buffer.end(ended)
      }
      ingest.subscribers.clear()
      for (const drain of ingest.drains) Deferred.doneUnsafe(drain.done, Effect.void)
      ingest.drains = []
      ingest.afterSync = []
      settle(ingest)
      ingest.syncFibers = []
      ingest.held = []
      ingest.heldBytes = 0
      Deferred.doneUnsafe(ingest.ended, Effect.succeed(reason))
    })

    // Folds a session's end: now, giving up any sync still pending, as of the message that ended it
    const endNow: (work: End) => Effect.Effect<void> = Effect.fnUntraced(function*(work: End) {
      const ingest = work.ingest
      if (ingest.finished) return
      if (ingest.syncs > 0) yield* abandonSyncs(ingest)
      yield* asOf(work.received, finish(ingest, work.reason, work.received))
    })

    // Whether the fold has yet to hear of a session's attach, which its parent's held events still hold
    const unannounced = (ingest: Ingest): boolean => {
      const parent = ingest.parent
      return parent !== undefined && !parent.finished && parent.holding && ingest.attachedAt > parent.foldedThrough &&
        parent.held.some((held) => held._tag === "Event" && held.received === ingest.attachedAt)
    }

    const finishAll = Effect.suspend(() =>
      Effect.forEach(
        [...live],
        (ingest) => {
          const lost = options.lost()
          return finish(
            ingest,
            ingest.ending ??
              new Protocol.SessionEnded(
                lost === undefined
                  ? { why: "connectionLost" }
                  : { why: "connectionLost", description: lost.description }
              ),
            // An end still queued keeps the number it was queued at; one never queued ends now, with the connection
            ingest.endingReceived ?? queued
          )
        },
        { discard: true }
      ).pipe(
        Effect.andThen(Effect.sync(() => {
          for (const done of runs) Deferred.doneUnsafe(done, Effect.void)
          runs.clear()
          // Nothing is handled after this, so nothing waits on it
          handled = Number.MAX_SAFE_INTEGER
          for (const catchUp of catchUps) Deferred.doneUnsafe(catchUp.done, Effect.void)
          catchUps = []
        }))
      )
    )

    // ── The worker ──

    const advance = (ingest: Ingest, through: number): void => {
      if (through > ingest.processed) ingest.processed = through
      if (ingest.drains.length === 0) return
      const ready = ingest.drains.filter((drain) => drain.target <= ingest.processed)
      if (ready.length === 0) return
      // Stored before anyone is woken, as in `handle`: a woken waiter may drain again at once
      ingest.drains = ingest.drains.filter((drain) => drain.target > ingest.processed)
      for (const drain of ready) Deferred.doneUnsafe(drain.done, Effect.void)
    }

    const subscribersOf = function*(event: QueuedEvent): Generator<Subscriber> {
      const subscribers = event.ingest.subscribers.get(event.method)
      if (subscribers === undefined) return
      for (const subscriber of subscribers) {
        if (event.received <= subscriber.from) continue
        if (subscriber.prefilter !== undefined && !matches(subscriber.prefilter, event.params)) continue
        yield subscriber
      }
    }

    const publish = (event: QueuedEvent, decoded: { readonly value: unknown; readonly codec: unknown } | undefined) => {
      for (const subscriber of subscribersOf(event)) {
        subscriber.buffer.offer(
          decoded !== undefined && decoded.codec === subscriber.Params
            ? { params: decoded.value, decoded: true }
            : { params: event.params, decoded: false }
        )
      }
    }

    // A sync is done in the worker: once none is left, waiters registered before
    // post-sync work are snapshotted, and queued `Synced.after` effects are shifted and forked one at a time while
    // the session remains live, unheld, and without a new sync. Queued effects are cleared only if the session ended
    // (staying queued while held for a later recovery sync), and only the snapshotted waiters are completed so a
    // waiter registered inside `after` for a newly started sync waits for that sync.
    const syncDone = Effect.fnUntraced(function*(ingest: Ingest) {
      ingest.syncs--
      if (ingest.syncs > 0) return
      ingest.syncFibers = []
      const settles = ingest.settles
      ingest.settles = []
      while (
        !ingest.finished &&
        ingest.ending === undefined &&
        !ingest.holding &&
        ingest.syncs === 0 &&
        ingest.afterSync.length > 0
      ) {
        run(ingest.afterSync.shift()!)
      }
      if (ingest.finished || ingest.ending !== undefined) ingest.afterSync = []
      for (const done of settles) Deferred.doneUnsafe(done, Effect.void)
    })

    const process = Effect.fnUntraced(function*(work: Work) {
      if (work._tag === "Run") {
        if (runs.delete(work.done)) {
          yield* work.effect
          Deferred.doneUnsafe(work.done, Effect.void)
        }
        return
      }
      const ingest = work.ingest
      if (ingest.finished) return
      switch (work._tag) {
        case "Event": {
          if (work.epoch < ingest.epoch) {
            for (const subscriber of subscribersOf(work)) subscriber.buffer.lose()
            if (fold === undefined) advance(ingest, work.received)
            return
          }
          ingest.queuedEvents--
          ingest.queuedBytes -= work.bytes
          if (ingest.holding && ingest.liveDuringSync?.(work.method, work.params)) {
            publish(work, yield* foldEvent(work))
            ingest.lastLiveDuringSync = work.received
            return
          }
          if (ingest.holding) {
            publish(work, undefined)
            ingest.held.push(work)
            ingest.heldBytes += work.bytes
            if (ingest.held.length > limits.events || ingest.heldBytes > limits.bytes) {
              options.end(ingest.session, "modelUnavailable")
            }
            return
          }
          publish(work, yield* foldEvent(work))
          if (!ingest.holding) advance(ingest, work.received)
          return
        }
        case "Overloaded":
          return yield* lose(ingest, work.failure)
        case "Synced": {
          // The snapshot is the state as of its `through`, so it resolves sessions as of then
          yield* asOf(work.synced.through, work.synced.apply)
          if (work.synced.after !== undefined) ingest.afterSync.push(work.synced.after)
          // With another sync pending, its snapshot will replace this one: the held events are folded on this
          // one, and kept to fold again on the next
          const last = ingest.syncs === 1
          const held = ingest.held
          // A child's attach, once folded, isn't held to be folded again. Found before the replay, which may end the child
          const childAttaches = new Set(
            held.filter((event) => event._tag === "Event" && ingest.childAttaches.has(event.received))
          )
          const attaches = (event: QueuedEvent | End) => childAttaches.has(event)
          ingest.holding = false
          if (last) advance(ingest, work.synced.through)
          for (let i = 0; i < held.length; i++) {
            const event = held[i]!
            // An end is folded whatever the snapshot shows: the fold hears of each once
            if (event._tag === "End") {
              yield* endNow(event)
              continue
            }
            if (event.received <= work.synced.through && !attaches(event)) continue
            yield* foldEvent(event)
            if (ingest.holding) {
              // Lost again: what is left waits for the next sync, or is dropped with the session's end. A
              // pending sync's snapshot may be older, so it keeps the events before this one too.
              ingest.held = last ? held.slice(i + 1) : held.filter((each, j) => j > i || (j < i && !attaches(each)))
              ingest.heldBytes = ingest.held.reduce(
                (bytes, held) => bytes + (held._tag === "Event" ? held.bytes : 0),
                0
              )
              // The model already has the events up to the one that lost it
              ingest.foldedThrough = event.received
              return yield* syncDone(ingest)
            }
            if (last) advance(ingest, event.received)
          }
          if (!last) {
            ingest.holding = true
            ingest.foldedThrough = held.at(-1)?.received ?? ingest.foldedThrough
            ingest.held = held.filter((each) => !attaches(each))
            ingest.heldBytes = ingest.held.reduce(
              (bytes, held) => bytes + (held._tag === "Event" ? held.bytes : 0),
              0
            )
            return yield* syncDone(ingest)
          }
          ingest.held = []
          ingest.heldBytes = 0
          ingest.foldedThrough = 0
          ingest.liveDuringSync = undefined
          const liveThrough = ingest.lastLiveDuringSync
          ingest.lastLiveDuringSync = 0
          // Live events after the snapshot have already folded, but drains cannot pass earlier held events.
          advance(ingest, liveThrough)
          return yield* syncDone(ingest)
        }
        case "SyncFailed":
          // A failure that isn't the end's own ends the session, whose end drops the held events
          return yield* syncDone(ingest)
        case "End":
          // Held, it still counts as handled, so the replies its parent's sync waits on aren't held up
          if (unannounced(ingest)) return void ingest.parent!.held.push(work)
          return yield* endNow(work)
      }
    })

    return {
      track,
      event,
      end,
      drained,
      queued: () => queued,
      caughtUp,
      worker: Queue.take(inbox).pipe(
        Effect.flatMap((work) =>
          work._tag === "Run" || work._tag === "Synced" || work._tag === "SyncFailed"
            ? process(work)
            : (work._tag === "Event" ? process(work) : asOf(work.received, process(work))).pipe(
              Effect.andThen(Effect.sync(() => handle(work.received)))
            )
        ),
        Effect.forever
      ),
      finishAll
    } satisfies Ingestion
  }
)
