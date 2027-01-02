/**
 * How long the setup of a new page or worker waits for its replies. A connection sends those commands from its own
 * fibers, since a browser announces a page before it answers the command that asked for it, so no operation's
 * deadline is theirs. Each waits `Protocol.CommandTimeout`, or until whoever waits for the page stops, if that is
 * later (`ProtocolClient.CommandFloor`):
 *
 * - a page `newPage` asked for: the latest deadline of the `newPage` calls in flight in its user context, since the
 *   page is announced before the reply that says which call it is;
 * - a page or worker a launched browser already had: the launch's deadline;
 * - a page or iframe that was already running when Strider attached to it (`running`): until it answers or ends. One
 *   whose renderer a dialog or a busy script blocks answers once it is unblocked, and nothing attaches to it again
 *   if its setup is given up. The events held meanwhile are capped (`protocolClient.ts`'s `Limits`), and the
 *   connect's own handshake and its service and shared workers, which it waits for, keep the limit;
 * - anything else, such as a popup held for its setup (one already running when it is attached is `running`,
 *   above): `Protocol.CommandTimeout` alone. No operation asked for it, and its events are
 *   held in memory while its setup runs, so something has to end that.
 *
 * A page not known to be a popup may wait as long as a `newPage` in flight, as one opened with `noopener`, which may
 * name no opener, does, and as any new page on stock WebKit, which names none, does.
 */
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as MonotonicInstant from "../MonotonicInstant.ts"
import * as Operation from "./operation.ts"
import * as ProtocolClient from "./protocolClient.ts"

export type Until = Option.Option<MonotonicInstant.MonotonicInstant>

/** No limit: a setup command waits until it is answered or its session ends, whatever `Protocol.CommandTimeout` is. */
export const untilEnded: Until = Option.some(Number.POSITIVE_INFINITY as MonotonicInstant.MonotonicInstant)

/** What a `Timeout` says of a wait for a page Strider attached to that hasn't answered since. */
const unanswered =
  "The page hasn't answered since Strider attached to it; a dialog may have been open then, or a script busy"

/** Runs `self`, a wait for such a page: a `Timeout` that ends it says so. */
export const awaitingAttached = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(
    Operation.current,
    Option.match({
      onNone: () => self,
      onSome: (record) => awaitingAttachedBy(record, self)
    })
  )

/** `awaitingAttached` for an operation that isn't the fiber's `Operation.Current`, as a `waitFor` is. */
export const awaitingAttachedBy = <A, E, R>(
  record: Operation.Record,
  self: Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> => record.awaitingPage(unanswered, self)

/**
 * How long past the waiter's deadline a setup command still waits, so that the waiter's deadline ends the wait, with
 * its own `Timeout`, before the unanswered command ends the page.
 */
const margin = 1000

const past = (deadline: MonotonicInstant.MonotonicInstant) =>
  (deadline + margin * 1e6) as MonotonicInstant.MonotonicInstant

/** Runs `self` with the commands it sends outside any operation waiting at least until `until`. */
export const waitingUntil = (until: Until) => <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Option.isNone(until) ? self : Effect.provideService(self, ProtocolClient.CommandFloor, until)

/** `waitingUntil` for a session's sync, what runs after it too. */
export const syncUntil =
  (until: Until) =>
  <E, R>(
    self: Effect.Effect<ProtocolClient.Synced, E, R>
  ): Effect.Effect<ProtocolClient.Synced, E, R> =>
    Option.isNone(until) ?
      self :
      waitingUntil(until)(
        Effect.map(
          self,
          (synced) => synced.after === undefined ? synced : { ...synced, after: waitingUntil(until)(synced.after) }
        )
      )

/** Who waits for a connection's new pages: its launch, and then its `newPage` calls. */
export const make = () => {
  let launch: Until = Option.none()
  let launched = false
  const creating = new Set<{ readonly context: string; readonly deadline: MonotonicInstant.MonotonicInstant }>()
  return {
    /** Run by a launch's handshake: what the browser already has is waited for until its deadline. */
    connecting: Effect.map(ProtocolClient.CommandDeadline, (deadline) => {
      launched = true
      launch = Option.map(deadline, past)
    }),
    connected: () => {
      launch = Option.none()
    },
    /** Runs a creation of a page in `context`, its deadline that of the page's setup. */
    creating: (context: string) => <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.flatMap(ProtocolClient.CommandDeadline, (deadline) => {
        if (Option.isNone(deadline)) return self
        const entry = { context, deadline: deadline.value }
        return Effect.acquireUseRelease(
          Effect.sync(() => void creating.add(entry)),
          () => self,
          () => Effect.sync(() => void creating.delete(entry))
        )
      }),
    /** For a page or worker the launched browser already had. */
    atLaunch: (): Until => launch,
    /** For a page or iframe already running as Strider attached to it; a launched browser's keeps the launch's. */
    running: (): Until => launched ? launch : untilEnded,
    /** For a page `newPage` asked for, in `context`, or in any where the page's isn't known. */
    asked: (context?: string): Until => {
      let latest: MonotonicInstant.MonotonicInstant | undefined
      for (const entry of creating) {
        if (context !== undefined && entry.context !== context) continue
        if (latest === undefined || entry.deadline > latest) latest = entry.deadline
      }
      return latest === undefined ? Option.none() : Option.some(past(latest))
    }
  }
}

export type SetupWait = ReturnType<typeof make>
