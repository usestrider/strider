/**
 * Events (CONCEPTS.md §9, Subscriptions and Event logs): one mechanism under every
 * event module's `next`, `stream` and `history`.
 *
 * The model's fold publishes each event to a channel, one per kind and target (a page's popups, a context's
 * automatic decisions). A channel keeps a bounded log, and offers each event to the live subscriptions whose
 * filter it matches, each into a buffer of its own; offering never blocks the fold. A subscription is live
 * once it is in its channel's set, and the fold is the only writer, so a subscription sees every event folded
 * after `next` or `stream` returns, and none before. A wait whose source lost events stays in the set only so that
 * its target's end reaches it, so being in the set no longer means a subscription is live.
 *
 * Entries are L1's data. The public modules map them to what they emit (a `Page` handle, a `Dialog`) as they
 * are delivered, and filter on what an entry knows, which can grow: a popup's URL arrives with its first
 * navigation, so `revise` offers the entry again to the subscriptions it now matches.
 *
 * A recording that must keep every event in the order it was published observes the channel instead (`observe`):
 * the fold calls its function with each event as it publishes it, so nothing sits in a buffer between publication
 * and the recording.
 *
 * Delivering can take an effect: a response's body loads after the response, and a
 * navigation waited for until `load` ends after it commits. It runs in the subscriber, as `where` does, and its
 * failure fails the wait or the stream. `history` only projects, and never waits.
 *
 * A subscription's queue says what ended or overflowed it (`Ended`), not the public error, which describes an
 * operation: a stream's is the one that reads the failure, and a wait's is the wait's own. A wait has no bound,
 * so only a source that lost events overflows it, and only a kind that says so (`Kind.sourceLost`) reports that.
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import type * as Deadline from "../Deadline.ts"
import * as Diagnostics from "../Diagnostics.ts"
import type * as MonotonicInstant from "../MonotonicInstant.ts"
import * as Subscription from "../Subscription.ts"
import * as Target from "../Target.ts"
import { now } from "./adapter.ts"
import * as Operation from "./operation.ts"

/** One event in a channel: L1's data, when the fold received it, and its place in the channel's order. */
export interface Entry<A> {
  readonly value: A
  readonly at: MonotonicInstant.MonotonicInstant
  readonly sequence: number
  /** Its place in the order of every channel's entries, which a `Navigated` mark is compared with. */
  readonly order: number
  /** The mark of the page it belongs to, if it belongs to one. */
  readonly navigated: Navigated | undefined
}

/**
 * Where a page's main frame last committed a new document, in the order of every channel's entries: the entries
 * of the page whose `order` is at least `at` were folded after it. The fold moves it as the document commits.
 */
export interface Navigated {
  at: number
}

/** The next entry's place in the order of every channel's entries. */
let order = 0

/** A mark at no navigation yet, which every entry of its page comes after. */
export const navigated = (): Navigated => ({ at: 0 })

/** Moves a page's mark to now: the entries folded from here on come after its navigation. */
export const navigate = (mark: Navigated): void => {
  mark.at = order
}

/**
 * How a channel's target ended: normally (closed by a command, its script, or with its context), which ends
 * its streams, or not, which fails them with `TargetGone`. Either fails its waits with `TargetGone`.
 */
export interface End {
  readonly normal: boolean
  readonly reason: Target.CloseReason
  /**
   * Whether its source stopped reporting it before it ended, as a page script past its bound: its streams, those
   * subscribed after too, fail with `EventOverflow` instead.
   */
  readonly overflowed?: boolean | undefined
}

/**
 * How a subscription failed, as its queue carries it: its target ended, or it overflowed. Whoever ends or feeds the
 * channel doesn't build the public error, whose diagnostics belong to whoever receives it (`readEnd`).
 */
export class Ended {
  readonly how:
    | { readonly _tag: "TargetGone"; readonly target: Target.Description; readonly reason: Target.CloseReason }
    | {
      readonly _tag: "EventOverflow"
      readonly bound: number
      readonly lostBy: Subscription.EventOverflow["lostBy"]
      readonly at: MonotonicInstant.MonotonicInstant
    }
  constructor(how: Ended["how"]) {
    this.how = how
  }
}

export type Failure = Ended | Cause.Done

const eventOverflow = (
  how: Extract<Ended["how"], { readonly _tag: "EventOverflow" }>,
  diagnostics: Diagnostics.Diagnostics
): Subscription.EventOverflow =>
  new Subscription.EventOverflow({ bound: how.bound, lostBy: how.lostBy, at: how.at, diagnostics })

/** The public error for what ended a subscription, described by the operation that reads it here and now. */
const read = ({ how }: Ended): Subscription.EventOverflow | Target.TargetGone => {
  const diagnostics = Operation.diagnosticsNow()
  return how._tag === "TargetGone"
    ? new Target.TargetGone({ target: how.target, reason: how.reason, diagnostics })
    : eventOverflow(how, diagnostics)
}

/** A stream with what ended its subscription made the public error as its consumer pulls it. */
export const readEnd = <A, E, R>(
  self: Stream.Stream<A, E | Ended, R>
): Stream.Stream<A, E | Subscription.EventOverflow | Target.TargetGone, R> =>
  Stream.mapError(self, (error) => error instanceof Ended ? read(error) : error)

interface Subscriber<A> {
  /**
   * A wait's end path: given the entries still queued, it latches the end itself and returns `true`, or returns
   * `false` to have the queue end, or fail, after them.
   */
  readonly onEnd: ((how: End, pending: number) => boolean) | undefined
  /**
   * Told that the subscription ended before its scope closed: its target ended, or it overflowed, with the entry
   * that overflowed it, which it never queued.
   */
  readonly settled: ((overflowed?: A) => void) | undefined
  readonly accepts: (entry: Entry<A>) => boolean
  readonly queue: Queue.Queue<Entry<A>, Failure>
  /** The entries offered already, so a revised entry reaches a subscription at most once. */
  readonly offered: WeakSet<Entry<A>>
  readonly bound: number
  /** The first entry it may see: none published before it subscribed, even when revised after. */
  readonly from: number
  /**
   * Whether it is a wait whose source lost events: it takes no more entries, and stays in its channel until it
   * settles so that the target's end still reaches it.
   */
  lost: boolean
}

/** A synchronous subscription: told of each entry its filter accepts as it is published (`observe`). */
interface Observer<A> {
  readonly accepts: (entry: Entry<A>) => boolean
  readonly record: (entry: Entry<A>) => void
  /** The entries offered already, so a revised entry reaches it at most once. */
  readonly offered: WeakSet<Entry<A>>
  /** The first entry it may see: none published before it subscribed, even when revised after. */
  readonly from: number
}

export interface Channel<A> {
  readonly target: Target.Description
  /** The log's cap, read at each append: the context's `eventLog`. */
  readonly cap: () => number
  readonly entries: Array<Entry<A>>
  /** Every entry the cap discarded. */
  dropped: number
  /**
   * What the cap discarded of each page's entries, by the page's mark: how many, and the newest one's `order`, so
   * `history` can tell they all came before the page's navigation. A page's drops that already came before its
   * navigation are replaced by its next drop, since they can never count again.
   */
  readonly droppedByPage: Map<Navigated, { count: number; newest: number }>
  /** What the cap discarded of entries that belong to no page, which always count. */
  droppedWithoutPage: number
  /** The sequence number of the next entry. */
  published: number
  readonly subscribers: Set<Subscriber<A>>
  readonly observers: Set<Observer<A>>
  end: Option.Option<End>
  /**
   * What a source lost for good and will never report, by the source that lost it: a subscription made while one
   * stands whose filter accepts it fails at once, as those it found did (`lose`).
   */
  readonly losses: Map<unknown, A>
}

export const make = <A>(target: Target.Description, cap: () => number): Channel<A> => ({
  target,
  cap,
  entries: [],
  dropped: 0,
  droppedByPage: new Map(),
  droppedWithoutPage: 0,
  published: 0,
  subscribers: new Set(),
  observers: new Set(),
  end: Option.none(),
  losses: new Map()
})

const overflowFailure = <A>(subscriber: Subscriber<A>, lostBy: Subscription.EventOverflow["lostBy"]) =>
  Cause.fail(new Ended({ _tag: "EventOverflow", bound: subscriber.bound, lostBy, at: now() }))

const offer = <A>(channel: Channel<A>, entry: Entry<A>): void => {
  for (const observer of channel.observers) {
    if (entry.sequence < observer.from || observer.offered.has(entry) || !observer.accepts(entry)) continue
    observer.offered.add(entry)
    observer.record(entry)
  }
  for (const subscriber of channel.subscribers) {
    if (subscriber.lost || entry.sequence < subscriber.from) continue
    if (subscriber.offered.has(entry) || !subscriber.accepts(entry)) continue
    subscriber.offered.add(entry)
    if (Queue.offerUnsafe(subscriber.queue, entry)) continue
    // A full buffer fails its own subscription, and no other
    channel.subscribers.delete(subscriber)
    subscriber.settled?.(entry.value)
    Queue.failCauseUnsafe(subscriber.queue, overflowFailure(subscriber, "consumer"))
  }
}

/**
 * The entries `accepts` takes that are published while the scope lasts, read without waiting: what an operation
 * reads of the events the browser sent before answering it. The subscription ends with the scope. It holds the
 * first 64; a read returns them, and only a later read fails with the overflow.
 */
export const collect = <A>(
  channel: Channel<A>,
  accepts: (entry: Entry<A>) => boolean
) => Effect.map(subscribe(channel, accepts, 64), (subscriber) => Effect.mapError(Queue.clear(subscriber.queue), read))

const drop = <A>(channel: Channel<A>, entry: Entry<A>): void => {
  channel.dropped++
  const mark = entry.navigated
  if (mark === undefined) {
    channel.droppedWithoutPage++
    return
  }
  const page = channel.droppedByPage.get(mark)
  if (page === undefined || page.newest < mark.at) channel.droppedByPage.set(mark, { count: 1, newest: entry.order })
  else {
    page.count++
    page.newest = entry.order
  }
}

/**
 * Logs an event and offers it to the subscriptions it matches. Never blocks: the fold calls it. `navigated` is the
 * mark of the page the event belongs to, for `history`'s `sinceNavigation`.
 */
export const publish = <A>(channel: Channel<A>, value: A, navigated?: Navigated | undefined): Entry<A> => {
  const entry: Entry<A> = { value, at: now(), sequence: channel.published++, order: order++, navigated }
  if (Option.isSome(channel.end)) return entry
  const cap = channel.cap()
  if (cap > 0) channel.entries.push(entry)
  else drop(channel, entry)
  while (channel.entries.length > cap) drop(channel, channel.entries.shift()!)
  offer(channel, entry)
  return entry
}

/**
 * Empties a channel's log and forgets what it dropped. Its subscriptions keep their own queues and recordings keep
 * their own retained records, so they are untouched.
 */
export const clear = <A>(channel: Channel<A>): void => {
  channel.entries.length = 0
  channel.dropped = 0
  channel.droppedByPage.clear()
  channel.droppedWithoutPage = 0
}

/** Offers an entry again, after what filters read about it changed, to the subscriptions it now matches. */
export const revise = <A>(channel: Channel<A>, entry: Entry<A>): void => {
  if (Option.isNone(channel.end)) offer(channel, entry)
}

/** Fails a subscription whose source lost events. */
const overflowed = <A>(subscriber: Subscriber<A>): void => {
  subscriber.settled?.()
  Queue.failCauseUnsafe(subscriber.queue, overflowFailure(subscriber, "source"))
}

/** An event its source lost, as though it had been published now. */
const stand = <A>(channel: Channel<A>, lost: A): Entry<A> => ({
  value: lost,
  at: now(),
  sequence: channel.published,
  order,
  navigated: undefined
})

/** Whether a subscription's filter accepts an event its source lost, as though it had been published now. */
const accepting = <A>(channel: Channel<A>, subscriber: Subscriber<A>, lost: A): boolean =>
  subscriber.accepts(stand(channel, lost))

/**
 * Fails the subscriptions of a channel with `EventOverflow`, as a full buffer fails its own, for an event its source
 * lost: every one, or with `lost`, a stand-in for the event, those whose filter accepts it. The channel goes on, and
 * a later subscription sees what comes after. A wait fails once it has checked what was queued before, and until then
 * its target's end still reaches it.
 */
export const overflow = <A>(channel: Channel<A>, lost?: A | undefined): void => {
  for (const observer of channel.observers) {
    if (lost === undefined || observer.accepts(stand(channel, lost))) channel.observers.delete(observer)
  }
  for (const subscriber of channel.subscribers) {
    if (subscriber.lost || (lost !== undefined && !accepting(channel, subscriber, lost))) continue
    if (subscriber.onEnd === undefined) channel.subscribers.delete(subscriber)
    else subscriber.lost = true
    overflowed(subscriber)
  }
}

/**
 * Overflows the subscriptions whose filter accepts `lost`, for events a source will never report again, and those
 * made later too, until `regain` with the same key: the source's reports, as a document's page script, end.
 */
export const lose = <A>(channel: Channel<A>, key: unknown, lost: A): void => {
  if (Option.isSome(channel.end)) return
  channel.losses.set(key, lost)
  overflow(channel, lost)
}

/** Forgets what `lose` recorded for a source, whose reports ended. */
export const regain = <A>(channel: Channel<A>, key: unknown): void => {
  channel.losses.delete(key)
}

/** Ends a channel with its target: streams end, or fail with `TargetGone`; waits fail with `TargetGone`. */
export const end = <A>(channel: Channel<A>, how: End): void => {
  if (Option.isSome(channel.end)) return
  channel.end = Option.some(how)
  for (const subscriber of channel.subscribers) close(channel, subscriber, how)
  channel.subscribers.clear()
  channel.observers.clear()
}

const close = <A>(channel: Channel<A>, subscriber: Subscriber<A>, how: End): void => {
  // A wait whose source lost events has overflowed already, and the loss is one more thing it has yet to take: its
  // end latches only if it is checking an entry, and otherwise it fails with the overflow
  const lost = subscriber.lost ? 1 : 0
  if (how.overflowed === true) {
    if (!subscriber.lost) overflowed(subscriber)
    return
  }
  if (!subscriber.lost) subscriber.settled?.()
  if (subscriber.onEnd !== undefined && subscriber.onEnd(how, Queue.sizeUnsafe(subscriber.queue) + lost)) {
    Queue.shutdownUnsafe(subscriber.queue)
  } else if (how.normal) Queue.endUnsafe(subscriber.queue)
  else {
    Queue.failCauseUnsafe(
      subscriber.queue,
      Cause.fail(new Ended({ _tag: "TargetGone", target: channel.target, reason: how.reason }))
    )
  }
}

/**
 * Adds a subscription for the scope; a channel that already ended hands back one that ended with it, and one whose
 * source lost an event its filter accepts, one that overflowed.
 */
const subscribe = <A>(
  channel: Channel<A>,
  accepts: (entry: Entry<A>) => boolean,
  bound: number,
  onEnd?: ((how: End, pending: number) => boolean) | undefined,
  settled?: ((overflowed?: A) => void) | undefined
): Effect.Effect<Subscriber<A>, never, Scope.Scope> =>
  Effect.gen(function*() {
    const queue = yield* Queue.make<Entry<A>, Failure>({ capacity: bound })
    const subscriber: Subscriber<A> = {
      accepts,
      queue,
      offered: new WeakSet(),
      bound,
      from: channel.published,
      onEnd,
      settled,
      lost: false
    }
    if (Option.isSome(channel.end)) {
      close(channel, subscriber, channel.end.value)
      return subscriber
    }
    for (const lost of channel.losses.values()) {
      if (!accepting(channel, subscriber, lost)) continue
      overflowed(subscriber)
      return subscriber
    }
    channel.subscribers.add(subscriber)
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        channel.subscribers.delete(subscriber)
        Queue.endUnsafe(queue)
      })
    )
    return subscriber
  })

/**
 * Every entry the filter accepts from now on, with no bound, for a recording that keeps them all:
 * its queue ends when the channel's target ends normally or the scope closes, and fails with `Ended` on another
 * end.
 */
export const recorded = <A>(
  channel: Channel<A>,
  accepts: (entry: Entry<A>) => boolean
): Effect.Effect<Queue.Dequeue<Entry<A>, Failure>, never, Scope.Scope> =>
  Effect.map(subscribe(channel, accepts, Number.POSITIVE_INFINITY), (subscriber) => subscriber.queue)

/**
 * Calls `record` with every entry the filter accepts from now on, as `publish` offers it, so it sees them in the
 * order they were published and none waits in a buffer. `record` runs inside the fold: it must not throw, block or
 * publish. Returns what removes the subscription. It ends with its channel's target, and as a recording's queue
 * overflows, when its source loses an event the filter accepts; one made while such a loss stands records nothing.
 */
export const observeUnsafe = <A>(
  channel: Channel<A>,
  accepts: (entry: Entry<A>) => boolean,
  record: (entry: Entry<A>) => void
): () => void => {
  const observer: Observer<A> = { accepts, record, offered: new WeakSet(), from: channel.published }
  const remove = () => {
    channel.observers.delete(observer)
  }
  if (Option.isSome(channel.end)) return remove
  for (const lost of channel.losses.values()) {
    if (accepts(stand(channel, lost))) return remove
  }
  channel.observers.add(observer)
  return remove
}

/** `observeUnsafe` for the scope: the subscription ends as it closes. */
export const observe = <A>(
  channel: Channel<A>,
  accepts: (entry: Entry<A>) => boolean,
  record: (entry: Entry<A>) => void
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.acquireRelease(Effect.sync(() => observeUnsafe(channel, accepts, record)), (remove) => Effect.sync(remove))
    .pipe(Effect.asVoid)

/** What a module tells the mechanism about its events. */
export interface Kind<A, B, LE = never> {
  /** The operation, as errors and spans name it: `"Popup.next"`. */
  readonly operation: string
  /** What one event is called in a hint: `"a popup"`. */
  readonly noun: string
  /**
   * What a `next` waits for, as its hint names it: the noun and what its filter asks of the event,
   * `'a request whose URL matches "**\/foo.css"'`. The noun when not given.
   */
  readonly waitingFor?: Readonly<Record<Diagnostics.Preset, string>> | undefined
  /** The event a caller sees, made as it is delivered, and as `history` reads it. */
  readonly deliver: (value: A) => B
  /**
   * What a `next` fails with when the source of its events lost some, given the wait's `EventOverflow`, for a kind
   * whose source can (`lose`). Without it, such a loss reaching a wait is a defect.
   */
  readonly sourceLost?: ((error: Subscription.EventOverflow) => LE) | undefined
}

/**
 * Delivery that takes an effect, in place of `Kind.deliver`, for `next` and `stream`: its failure fails the
 * wait or the stream, and `unfinished` is the hint for a `next` whose deadline passes while it runs.
 */
export interface Delivery<A, B, DE> {
  readonly deliver: (value: A) => Effect.Effect<B, DE>
  readonly unfinished: (value: A, preset: Diagnostics.Preset) => string
}

/** An event as a hint names it: its noun, then what a filter asks of it, `"whose URL matches …"`. */
export const describe = (
  noun: string,
  clauses: (preset: Diagnostics.Preset) => ReadonlyArray<string>
): Readonly<Record<Diagnostics.Preset, string>> => {
  const format = (preset: Diagnostics.Preset) => {
    const parts = clauses(preset)
    return parts.length === 0 ? noun : `${noun} ${parts.join(", ")}`
  }
  return { strict: format("strict"), local: format("local") }
}

const immediate = <A, B>(kind: Kind<A, B, unknown>): Delivery<A, B, never> => ({
  deliver: (value) => Effect.succeed(kind.deliver(value)),
  unfinished: () => ""
})

/**
 * `next`: subscribed when it returns, with the wait as its value. The first event the filter and
 * `where` accept completes the deferred the wait reads, or the deadline in force now fails it with
 * `Timeout{waitingForEvent}`, its target's end with `TargetGone`, or its source losing events with what
 * `kind.sourceLost` makes of an `EventOverflow`, once what was queued before is checked. Closing the scope first
 * interrupts it. The wait is latched: running it again gives the same result.
 */
export const next = <A, B, PE, PR, DE = never, LE = never>(
  kind: Kind<A, B, LE>,
  channel: Channel<A>,
  accepts: (entry: Entry<A>) => boolean,
  where: Subscription.Where<B, PE, PR> | undefined,
  delivery: Delivery<A, B, DE> = immediate(kind) as Delivery<A, B, DE>,
  /** Told once that the wait ended, and whether it failed. */
  ended?: ((failed: boolean) => void) | undefined
): Effect.Effect<
  Effect.Effect<B, PE | DE | LE | Target.TargetGone | Deadline.Timeout>,
  never,
  Scope.Scope | PR
> =>
  Effect.gen(function*() {
    // The wait is an operation of its own, which outlives `next`: its deadline is the one in force now
    const record = yield* Operation.start(kind.operation)
    const preset = yield* Diagnostics.CurrentPreset
    const context = yield* Effect.context<PR>()
    const since = channel.published
    const subscribed = now()
    // A child scope releases completed waits before their acquiring scope closes.
    const lifetime = yield* Effect.flatMap(Effect.scope, (scope) => Scope.fork(scope))
    const deferred = Deferred.makeUnsafe<B, PE | DE | LE | Target.TargetGone | Deadline.Timeout>()
    let outcome: Exit.Exit<B, PE | DE | LE | Target.TargetGone | Deadline.Timeout> | undefined
    let subscriber: Subscriber<A> | undefined
    const release = () => {
      if (subscriber === undefined) return
      channel.subscribers.delete(subscriber)
      Queue.shutdownUnsafe(subscriber.queue)
    }
    // The fold can latch target end without running delivery, predicates or finalizers.
    const commit = (exit: Exit.Exit<B, PE | DE | LE | Target.TargetGone | Deadline.Timeout>, notify = true) => {
      if (outcome === undefined) {
        outcome = exit
        release()
        ended?.(Exit.isFailure(exit))
      }
      if (notify) Deferred.doneUnsafe(deferred, outcome)
    }
    // The entry being delivered, if the deadline passes while it is
    let delivering: Option.Option<A> = Option.none()
    // Whether an entry is being delivered or checked against `where`
    let busy = false
    // Its failures are the wait's own, whoever ends the channel or reads the wait
    const gone = (reason: Target.CloseReason) =>
      new Target.TargetGone({ target: channel.target, reason, diagnostics: record.diagnostics() })
    // Entries queued before the end, with none being delivered, are still the wait's: the queue ends after them,
    // and the worker delivers and checks them first, failing the wait once it is empty. Otherwise the end latches
    // `TargetGone` now, so a delivery or predicate blocked on the ended target can't hold the wait.
    const registered = yield* subscribe(channel, accepts, Number.POSITIVE_INFINITY, (how, pending) => {
      if (pending > 0 && !busy) return false
      commit(Exit.fail(gone(how.reason)))
      return true
    }).pipe(Effect.provideService(Scope.Scope, lifetime))
    subscriber = registered
    if (outcome !== undefined) {
      release()
    }
    const take: Effect.Effect<B, PE | DE | Failure> = Effect.gen(
      function*() {
        while (true) {
          if (outcome !== undefined) {
            return yield* Effect.interrupt
          }
          const entry = yield* Queue.take(registered.queue)
          if (outcome !== undefined) {
            return yield* Effect.interrupt
          }
          busy = true
          delivering = Option.some(entry.value)
          const event = yield* delivery.deliver(entry.value)
          delivering = Option.none()
          if (outcome !== undefined) {
            return yield* Effect.interrupt
          }
          if (where === undefined || (yield* Effect.provideContext(where(event), context))) {
            return event
          }
          busy = false
        }
      }
    )
    const waited = (preset: Diagnostics.Preset) =>
      `waited for ${kind.waitingFor?.[preset] ?? kind.noun}${
        where === undefined ? "" : ", which a predicate also had to accept"
      }`
    // What it waited for, then why it may not have seen it: an event it missed, or one still being delivered
    const missed = (): (preset: Diagnostics.Preset) => string => {
      if (Option.isSome(delivering)) {
        const { value } = delivering
        return (preset) => {
          const unfinished = delivery.unfinished(value, preset)
          return unfinished === ""
            ? waited(preset)
            : `${waited(preset)}; ${unfinished.charAt(0).toLowerCase()}${unfinished.slice(1)}`
        }
      }
      const late = channel.entries.findLast((entry) => entry.sequence < since && accepts(entry))
      if (late === undefined) return waited
      const before = `${Math.round((subscribed - late.at) / 1e6)} ms before ${kind.operation} subscribed`
      // The predicate never saw an event from before the wait, and running it at the deadline could take effects or
      // time of its own, so the hint claims only what the filter accepted
      return (preset) =>
        where === undefined
          ? `${waited(preset)}; ${kind.noun} came ${before}; call ${kind.operation} before the action that causes it`
          : `${
            waited(preset)
          }; ${kind.noun} the filter accepted, which the predicate wasn't checked against, came ${before}; ` +
            `if it was the one waited for, call ${kind.operation} before the action that causes it`
    }
    const work = take.pipe(
      Effect.catch((failure): Effect.Effect<never, PE | DE | LE | Target.TargetGone | Deadline.Timeout> => {
        if (failure instanceof Ended) {
          const { how } = failure
          if (how._tag === "TargetGone") return Effect.fail(gone(how.reason))
          // A `next` buffer has no bound, so only a source that lost events overflows it
          return kind.sourceLost === undefined
            ? Effect.die(new Error(`${kind.operation} can't report that the source of its events lost some`))
            : Effect.fail(kind.sourceLost(eventOverflow(how, record.diagnostics())))
        }
        if (Cause.isDone(failure)) {
          // Its target ended normally, which a wait still fails on; or its scope closed, which interrupts it
          return Option.isSome(channel.end)
            ? Effect.fail(gone(channel.end.value.reason))
            : Effect.interrupt
        }
        return Effect.fail(failure)
      })
    )
    const complete = (exit: Exit.Exit<B, PE | DE | LE | Target.TargetGone | Deadline.Timeout>) => {
      commit(exit, false)
      return Scope.close(lifetime, Exit.void)
    }
    // Notify at the deadline, but leave this scope attached until the delivery worker exits.
    // Closing it here would detach it before its uninterruptible work has stopped.
    yield* record.bound(Effect.never, () => {
      const format = missed()
      return { preset, values: { strict: format("strict"), local: format("local") } }
    }, "waitingForEvent").pipe(
      Effect.onExit((exit) => Effect.sync(() => commit(exit))),
      Effect.forkIn(lifetime)
    )
    yield* Effect.raceFirst(work, Deferred.await(deferred)).pipe(
      Effect.onExit(complete),
      Effect.forkIn(lifetime)
    )
    // Registered last: scope cancellation commits before interrupting either worker.
    yield* Scope.addFinalizer(
      lifetime,
      Effect.withFiber((fiber) => Effect.sync(() => commit(Exit.interrupt(fiber.id))))
    )
    // The read side only: an effect that awaits it, which nothing can complete. Awaited inside an operation, the
    // wait is a step of it
    return Deferred.await(deferred).pipe(Operation.asStep(record))
  })

/**
 * `stream` before its consumer: it fails with `Ended` where `stream` fails with `TargetGone` or `EventOverflow`, for
 * a module that buffers it again, whose consumer pulls through `readEnd`.
 */
export const unreadStream = <A, B, PE, PR, DE = never>(
  kind: Kind<A, B, unknown>,
  channel: Channel<A>,
  accepts: (entry: Entry<A>) => boolean,
  where: Subscription.Where<B, PE, PR> | undefined,
  delivery?: Delivery<A, B, DE>,
  /**
   * Told once that the stream's subscription ended, with the entry that overflowed it, if it did; what it queued
   * before is still delivered.
   */
  ended?: ((overflowed: A | undefined) => void) | undefined
): Effect.Effect<Stream.Stream<B, PE | DE | Ended>, never, Scope.Scope | PR> =>
  Effect.gen(function*() {
    const context = yield* Effect.context<PR>()
    let told = false
    const settled = (overflowed?: A) => {
      if (told) return
      told = true
      ended?.(overflowed)
    }
    const subscriber = yield* subscribe(channel, accepts, yield* Subscription.Capacity, undefined, settled)
    const entries = Stream.fromQueue(subscriber.queue)
    const events: Stream.Stream<B, DE | Ended> = delivery === undefined
      ? entries.pipe(Stream.map((entry) => kind.deliver(entry.value)))
      : entries.pipe(Stream.mapEffect((entry) => delivery.deliver(entry.value)))
    return where === undefined
      ? events
      : events.pipe(Stream.filterEffect((event) => Effect.provideContext(where(event), context)))
  })

/**
 * `stream`: subscribed when it returns; every event the filter and `where` accept, from then on. It ends
 * when its target ends normally or its scope closes, and fails with `TargetGone` on another end and with
 * `EventOverflow` when its consumer falls more than `Subscription.Capacity` events behind.
 */
export const stream = <A, B, PE, PR, DE = never>(
  kind: Kind<A, B, unknown>,
  channel: Channel<A>,
  accepts: (entry: Entry<A>) => boolean,
  where: Subscription.Where<B, PE, PR> | undefined,
  delivery?: Delivery<A, B, DE>,
  /**
   * Told once that the stream's subscription ended, with the entry that overflowed it, if it did; what it queued
   * before is still delivered.
   */
  ended?: ((overflowed: A | undefined) => void) | undefined
): Effect.Effect<
  Stream.Stream<B, PE | DE | Subscription.EventOverflow | Target.TargetGone>,
  never,
  Scope.Scope | PR
> => Effect.map(unreadStream(kind, channel, accepts, where, delivery, ended), readEnd)

/** Whether an entry was folded after its page's main frame last committed a new document; one of no page was. */
const sinceNavigation = (entry: Entry<unknown>) => entry.navigated === undefined || entry.order >= entry.navigated.at

/**
 * `history`: what the log retained that the filter accepts, oldest first, and everything it dropped. With
 * `sinceNavigation`, only the entries folded after their page's last navigation, and of what the log dropped only
 * what may have come after it: none, when every dropped entry is known to have come before.
 */
export const history = <A, B>(
  kind: Kind<A, B, unknown>,
  channel: Channel<A>,
  accepts: (entry: Entry<A>) => boolean,
  options?: { readonly sinceNavigation?: boolean | undefined } | undefined
): Effect.Effect<Subscription.History<B>> =>
  Effect.sync(() => {
    if (options?.sinceNavigation !== true) {
      return {
        entries: channel.entries.filter(accepts).map((entry) => kind.deliver(entry.value)),
        dropped: channel.dropped
      }
    }
    // A page's entries are dropped oldest first, so all of them came before a navigation its newest came before
    let dropped = channel.droppedWithoutPage
    for (const [mark, page] of channel.droppedByPage) {
      if (page.newest >= mark.at) dropped += page.count
    }
    return {
      entries: channel.entries.filter((entry) => sinceNavigation(entry) && accepts(entry)).map((entry) =>
        kind.deliver(entry.value)
      ),
      dropped
    }
  })
