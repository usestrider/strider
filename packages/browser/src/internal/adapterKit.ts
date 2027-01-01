/**
 * What every backend adapter does the same way, whatever its protocol: the bookkeeping beside the contract
 * (`adapter.ts`), so an adapter's own modules hold only what its protocol says.
 *
 * An adapter keeps its model in an explicit state object: its tables, keyed by L1's ids and by the protocol's,
 * and the kit's pieces below. Its per-domain modules (targets, navigation, network, evaluation, input…) take
 * that object, so no part of an adapter closes over another's tables. The kit's contract:
 *
 * - **Ids** (`makeIds`). The connection mints every id through the kit, which remembers what it minted as
 *   ranges of each kind's counter: a few numbers, however many ids. An id a table no longer holds is
 *   **`Gone`** if this connection minted it, since it ended, and **`Foreign`** only if it didn't (`lookup`,
 *   `missing`). `Foreign` is a bug in L1, which `Operation.fromAdapter` raises as a defect; an id that ended
 *   while L1 was about to use it is an ordinary race, which L1 handles as the target's end.
 * - **Facts** (`FactBuffer`). A fold handler only `emit`s; the fold's hook ends with `flush`, which delivers the
 *   facts to the sink in order, then wakes what waits on the model (`waitFor`), then starts the commands the
 *   handler couldn't wait for (`later`). An operation that learns something from a reply reports it with `run`,
 *   in order with the events. A realm reported ahead of its document is held (`Pending`): what it logs
 *   meanwhile is held with it, and reported after it is announced; one that ends unannounced is never reported.
 *   A fact that must come before ones already due, such as a response its headers delay, takes its place with
 *   `hold`, and the facts after that place wait for it. `onDelivered` runs a synchronous hook in `deliver` right
 *   after the facts emitted before it finish in the sink, honoring `hold` and running before later facts in the
 *   same flush.
 * - **Fire and forget** (`later`, `start`). Commands the fold can't wait for, and work an operation leaves running,
 *   run in fibers of a `FiberSet` in the connection's scope, so they end with the connection rather than outliving
 *   it. Never `Effect.forkDetach`.
 * - **Waiting on the model** (`waitFor`). An operation that needs something the fold will report, such as a
 *   document's main realm, waits with a check run after every flush, in the worker, which returns what it
 *   found. One mechanism for every adapter: no waiter sets keyed by hand, and no evaluation to make a realm
 *   appear.
 * - **Navigations a command started** (`Expectations`, `neverStarted`). A navigation command mints its id before
 *   it is sent, as an expectation the browser's event takes, by URL, oldest first. A command that never started a
 *   navigation takes its expectation back and reports it ended in one step of the worker, so the event can't
 *   slip between (QUIRKS.md, Q233).
 * - **Event handlers** (`handlers`). A typed table: each `on(event, handler)` gets the event's decoded params, and
 *   the table gives the fold both the events to decode and the handler to call, so the two can't drift apart.
 * - **Values.** `decodeBase64` fails with an `AdapterError` rather than returning empty bytes; `argument`
 *   resolves an evaluation's argument and fails a handle or node it can't resolve as `Gone`, never sending an
 *   empty reference; `realmFailure` gives `Gone` for an evaluation whose realm or session ended.
 */
import * as Effect from "effect/Effect"
import * as Encoding from "effect/encoding/Base64"
import * as FiberSet from "effect/FiberSet"
import * as Headers from "effect/http/Headers"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as ConsoleMessage from "../ConsoleMessage.ts"
import * as NetworkRequest from "../NetworkRequest.ts"
import type * as PageNavigation from "../PageNavigation.ts"
import * as Protocol from "../protocol/Protocol.ts"
import * as Target from "../Target.ts"
import * as Adapter from "./adapter.ts"
import * as BrowserOwnedHeaders from "./browserOwnedHeaders.ts"
import type * as ConsoleFormat from "./consoleFormat.ts"
import * as ConsolePreview from "./consolePreview.ts"
import type * as ProtocolClient from "./protocolClient.ts"
import * as Urls from "./urls.ts"

// ── Errors ────────────────────────────────────────────────────────────────────────────────────────────────

/** A target that ended, and why. */
export const gone = (target: Target.Description, reason: Target.CloseReason): Adapter.AdapterError =>
  new Adapter.AdapterError({ reason: { _tag: "Gone", target, reason } })

/** An obligation, a download or a hop that ended, with the reason for its kind; any other target, with none seen. */
export const ended = (target: Target.Description): Adapter.AdapterError =>
  gone(
    target,
    target._tag === "Obligation"
      ? new Target.ObligationEnded({})
      : target._tag === "Download"
      ? new Target.DownloadEnded({})
      : target._tag === "Hop"
      ? new Target.HopEnded({})
      : new Target.Vanished({})
  )

/** An id this connection never minted: a bug in L1. */
export const foreign = (id: string): Adapter.AdapterError =>
  new Adapter.AdapterError({ reason: { _tag: "Foreign", id } })

/** A capability the backend lacks, with what to do instead. */
export const unsupported = (capability: string, hint: string): Adapter.AdapterError =>
  new Adapter.AdapterError({ reason: { _tag: "Unsupported", capability, hint } })

/** What a connection's state knows of its browser's end: the reason, once the browser is closing. */
export interface Ending {
  browserEnd?: Target.CloseReason | undefined
  /** The owned process's reason, classified before the connection's sessions end. */
  processEnd?: Target.CloseReason | undefined
  /** Whether `closing` has marked it: the browser's layer is closing it, which nothing takes back. */
  released?: boolean | undefined
  /** The explicit closes sent and not refused. */
  closes?: number | undefined
}

/** Gives the reason for an explicit or scope close first, then the observed process reason, and finally `ConnectionLost`. */
export const closed = (ending: Ending): Target.CloseReason =>
  ending.browserEnd ?? ending.processEnd ?? new Target.ConnectionLost({})

/**
 * The page-end reason carried by a wire `SessionEnded` failure when the connection, model, or renderer ended before
 * the page's end event was folded. Page-scoped detach/target removal returns `undefined` so the caller can fall back
 * to its own closing reason or `Vanished`.
 */
export const sessionEndReason = (
  ending: Ending,
  error: Protocol.ProtocolError | undefined
): Target.CloseReason | undefined => {
  if (error === undefined || error.reason._tag !== "SessionEnded") return undefined
  switch (error.reason.why) {
    case "connectionLost":
      return closed(ending)
    case "modelUnavailable":
      return new Target.ModelUnavailable({})
    case "crashed":
      return new Target.PageCrashed({})
    default:
      return undefined
  }
}

/**
 * Whether a command failed because what it was sent to is gone: its session ended, or the browser knows no such
 * target. A frame the browser doesn't know is each adapter's to read: a WebDriver BiDi frame may be the page's own
 * browsing context, but a CDP frame is never the page.
 */
export const isTargetGone = (error: Protocol.ProtocolError): boolean =>
  error.reason._tag === "SessionEnded" ||
  (error.reason._tag === "Rejected" && error.reason.reason === "NoSuchTarget")

/** Whether the connection or the model was lost, which is never one target's own end. */
export const isLost = (error: Protocol.ProtocolError): boolean =>
  error.reason._tag === "SessionEnded" &&
  (error.reason.why === "connectionLost" || error.reason.why === "modelUnavailable")

/**
 * Whether a page that ended for `reason` is gone, which alone lets input skip what is left of it. A lost connection or
 * model says nothing of the page, which a remote browser may still run with a key or button held.
 */
export const isPageGone = (reason: Target.CloseReason): boolean =>
  reason._tag !== "ConnectionLost" && reason._tag !== "ModelUnavailable"

/** `page` gone under a command that failed with the connection or the model lost, for the reason it ended with. */
export const goneLost = (
  page: Target.NavigableId,
  ending: Ending,
  ended: Target.CloseReason | undefined,
  error: Protocol.ProtocolError
): Adapter.AdapterError => gone({ _tag: "Page", id: page }, ended ?? sessionEndReason(ending, error)!)

/**
 * Reports a failure with a lost connection or model as `page` gone, keeping its `unsent` mark, so no command of an
 * operation on a page needs to do so itself. `ownModel` says whether a lost model was the page's: a model that lost
 * less than the page, such as one of its frames, leaves the failure as it is.
 */
export const reportingLost = <A, R, R2 = never>(
  effect: Effect.Effect<A, Adapter.AdapterError, R>,
  page: Target.NavigableId,
  ending: Ending,
  endedPages: ReadonlyMap<string, Target.CloseReason>,
  ownModel: Effect.Effect<boolean, never, R2> = Effect.succeed(true)
): Effect.Effect<A, Adapter.AdapterError, R | R2> =>
  Effect.catch(effect, (failure) => {
    if (failure.reason._tag !== "Protocol" || !isLost(failure.reason.error)) return Effect.fail(failure)
    const error = failure.reason.error
    const connection = error.reason._tag === "SessionEnded" && error.reason.why === "connectionLost"
    return Effect.flatMap(connection ? Effect.succeed(true) : ownModel, (lost) => {
      if (!lost) return Effect.fail(failure)
      const reported = goneLost(page, ending, endedPages.get(page), error)
      return Effect.fail(failure.unsent === true ? Adapter.unsent(reported) : reported)
    })
  })

/**
 * Whether a command failed because what it was sent to had ended on its own: its session, but neither its renderer's
 * crash, which it can be reloaded from, nor the connection or the model, which are everything's loss.
 */
export const endedAlone = (error: Protocol.ProtocolError): boolean =>
  isTargetGone(error) && !isLost(error) &&
  !(error.reason._tag === "SessionEnded" && error.reason.why === "crashed")

/** Marks the browser closing, for `reason`: what ends from then on, as it shuts down, ends with it. */
export const closing = (ending: Ending) => (reason: Target.CloseReason): Effect.Effect<void> =>
  Effect.sync(() => {
    ending.released = true
    ending.browserEnd ??= reason
  })

/** Records an explicit close on its way: what ends from then on ends with `BrowserClosed`. */
export const requestClose = (ending: Ending): void => {
  ending.closes = (ending.closes ?? 0) + 1
  ending.browserEnd ??= new Target.BrowserClosed({})
}

/**
 * Records that the browser refused an explicit close, so it keeps running: once no other close is on its way and the
 * layer isn't closing it, a later end of the connection is a loss again. A close the caller stopped waiting for, by
 * its deadline or interruption, isn't a refusal: the browser may have accepted it.
 */
export const refuseClose = (ending: Ending): void => {
  ending.closes = Math.max(0, (ending.closes ?? 0) - 1)
  if (ending.closes === 0 && ending.released !== true) ending.browserEnd = undefined
}

/**
 * Ends the browser for every client: marks it closing, for `BrowserClosed`, until the browser refuses, sends
 * `close`, and waits for `ended`,
 * a launched browser's exit or else the connection's end. A reply the connection's end cuts off is the close
 * taking effect, not a failure; any other failure of `close` fails. A `close` sent with no reply in time
 * (`NoReply`) may still take effect, so it keeps the browser marked closing; any other failure is a refusal. On a
 * connection already ended, it has nothing left to do.
 */
export const closeBrowser = (
  ending: Ending,
  close: Effect.Effect<unknown, Protocol.ProtocolError>,
  ended: Effect.Effect<unknown, unknown>
): Effect.Effect<void, Adapter.AdapterError> =>
  Effect.suspend(() => {
    requestClose(ending)
    return Effect.all([
      close.pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "SessionEnded" && error.reason.why === "connectionLost",
          () => Effect.void
        ),
        Effect.tapError((error) =>
          error.reason._tag === "NoReply" ? Effect.void : Effect.sync(() => refuseClose(ending))
        ),
        Effect.mapError(protocolError)
      ),
      Effect.ignore(ended)
    ], { concurrency: "unbounded", discard: true })
  })

/** A protocol failure as an adapter error (`Adapter.protocolError`). */
export const protocolError = Adapter.protocolError

/**
 * Sends an answer to a paused request. The reply says whether the browser still held the request: a refusal that
 * `notHeld` reads as holding nothing under its id ends the pause through `end`, and fails as `Gone`. Any other
 * refusal leaves the request held.
 */
export const answerPause = <A, R>(
  id: Adapter.ObligationId,
  answer: Effect.Effect<A, Protocol.ProtocolError, R>,
  notHeld: (error: Protocol.ProtocolError) => string | undefined,
  end: (evidence: string) => Effect.Effect<void>
): Effect.Effect<A, Adapter.AdapterError, R> =>
  Effect.catch(answer, (error) => {
    const evidence = notHeld(error)
    return evidence === undefined
      ? Effect.fail(protocolError(error))
      : Effect.andThen(end(evidence), Effect.fail(ended({ _tag: "Obligation", id })))
  })

/** An effect's protocol failures as adapter errors. */
export const protocol = <A, R>(
  effect: Effect.Effect<A, Protocol.ProtocolError, R>
): Effect.Effect<A, Adapter.AdapterError, R> => Effect.mapError(effect, protocolError)

/** What the browser sent that didn't decode, as `Protocol`'s `Decode`, which L1 reports as an incompatible reply. */
export const undecodable = (method: string, issue: string): Adapter.AdapterError =>
  protocolError(new Protocol.ProtocolError({ reason: new Protocol.Decode({ method, issue }) }))

/**
 * A realm's end as `Gone`: the reason it ended with, as its page's when it ended with its page; else what `closing`
 * says its page is closing for, where the command fails before the realm is seen to end; else `RealmDestroyed`.
 */
export const realmGone = (
  realm: RealmNode,
  closing?: () => Target.CloseReason | undefined
): Adapter.AdapterError =>
  gone({ _tag: "Realm", id: realm.id }, realm.endedWith ?? closing?.() ?? new Target.RealmDestroyed({}))

/**
 * A command in a realm that failed: `Gone` where the realm ended or its session did, as when its page closed
 * while the command was in flight, or where the browser no longer holds the object the command named (its
 * context was discarded before the event that retires the realm arrived); the protocol's error otherwise. A command
 * whose reply missed its deadline stays `NoReply`, whatever its realm did meanwhile: nothing said whether it ran.
 */
export const realmFailure =
  (realm: RealmNode, closing?: () => Target.CloseReason | undefined) =>
  (error: Protocol.ProtocolError): Adapter.AdapterError =>
    error.reason._tag !== "NoReply" && (
        realm.ended || error.reason._tag === "SessionEnded" ||
        (error.reason._tag === "Rejected" && error.reason.reason === "NoSuchObject")
      )
      ? realmGone(realm, closing)
      : protocolError(error)

// ── Ids ───────────────────────────────────────────────────────────────────────────────────────────────────

/** A connection's ids, which also say which ids it minted. */
export interface Ids extends Adapter.Ids {
  /** Whether this connection minted an id (a hop's, by its request), whether or not it has ended. */
  readonly owns: (id: string) => boolean
}

/** The kinds' prefixes and counters: `N3`, `DL2`, a hop `Q12.1` by its request `Q12`. */
const idPattern = /^([A-Z]+)(\d+)(?:\.\d+)?$/

/**
 * A connection's ids (`Adapter.makeIds`), remembering what it minted. The process's connections share each kind's
 * counter, so one connection's ids are runs of consecutive numbers, kept as ranges: one range while a single
 * connection mints, another each time a second one minted in between.
 */
export const makeIds = (): Ids => {
  const base = Adapter.makeIds()
  const ranges = new Map<string, Array<[number, number]>>()
  const record = <A extends string>(mint: () => A) => (): A => {
    const id = mint()
    const match = idPattern.exec(id)
    if (match !== null) {
      const n = Number(match[2])
      const list = ranges.get(match[1]!) ?? []
      const last = list.at(-1)
      if (last !== undefined && last[1] === n - 1) last[1] = n
      else list.push([n, n])
      ranges.set(match[1]!, list)
    }
    return id
  }
  return {
    ...base,
    userContext: record(base.userContext),
    navigable: record(base.navigable),
    document: record(base.document),
    realm: record(base.realm),
    navigation: record(base.navigation),
    request: record(base.request),
    prompt: record(base.prompt),
    download: record(base.download),
    connection: record(base.connection),
    obligation: record(base.obligation),
    handle: record(base.handle),
    registration: record(base.registration),
    owns: (id) => {
      const match = idPattern.exec(id)
      if (match === null) return false
      const n = Number(match[2])
      return (ranges.get(match[1]!) ?? []).some(([from, to]) => n >= from && n <= to)
    }
  }
}

/** An id no table holds: `Gone` as `ended` says if this connection minted it, `Foreign` if it didn't. */
export const missing = (ids: Ids, id: string, ended: () => Adapter.AdapterError): Adapter.AdapterError =>
  ids.owns(id) ? ended() : foreign(id)

/**
 * The entry an L1 id names, if it is still live; an id this connection minted that ended fails as `ended` says,
 * and one it didn't, `Foreign`.
 */
export const lookup = <K extends string, V>(
  ids: Ids,
  table: ReadonlyMap<K, V>,
  id: K,
  ended: () => Adapter.AdapterError,
  live: (entry: V) => boolean = () => true
): Effect.Effect<V, Adapter.AdapterError> =>
  Effect.suspend(() => {
    const entry = table.get(id)
    return entry !== undefined && live(entry) ? Effect.succeed(entry) : Effect.fail(missing(ids, id, ended))
  })

// ── Facts ─────────────────────────────────────────────────────────────────────────────────────────────────

/** A realm that may be reported after it is created, once its document commits. */
export interface Pending {
  /** Not reported yet: what it emits is held. */
  pending: boolean
  /** What it emitted while pending, in order. */
  readonly held: Array<Adapter.Fact>
}

/** A fold's facts, delivered in order, and what waits on them. */
export interface FactBuffer {
  /** Adds a fact, delivered at the next flush. */
  readonly emit: (fact: Adapter.Fact) => void
  /** Adds a fact a realm caused: held while the realm is pending, so it is reported after the realm. */
  readonly emitFrom: (realm: Pending, fact: Adapter.Fact) => void
  /** Reports a pending realm with its `RealmAdded`, then what it held. */
  readonly announce: (realm: Pending, added: Adapter.Fact) => void
  /**
   * Takes a place among the facts, and holds there every fact emitted after it, until the returned function runs:
   * what that emits goes in the place taken, before what was held. Facts emitted before it are delivered as usual.
   */
  readonly hold: () => (first: () => void) => void
  /**
   * A command the fold can't wait for, started after the flush that follows, in the connection's scope: its
   * failure is ignored, and it ends with the connection.
   */
  readonly later: (effect: Effect.Effect<unknown, unknown>) => void
  /**
   * As `later`, but started only once every fact emitted before it has been delivered, however many flushes a place
   * `hold` took keeps them back: for a command that must not overtake those facts.
   */
  readonly afterDelivery: (effect: Effect.Effect<unknown, unknown>) => void
  /**
   * Registers a synchronous callback right after every fact emitted so far, to run in `deliver` as soon as those
   * preceding facts finish in the sink: honors `hold()` and runs before any fact emitted after it in the same flush.
   */
  readonly onDelivered: (callback: () => void) => void
  /**
   * Starts work now that outlives the operation starting it, such as a watch on a page, in the connection's scope:
   * its failure is ignored, and it ends with the connection. From the fold, use `later`.
   */
  readonly start: (effect: Effect.Effect<unknown, unknown>) => void
  /**
   * Waits until `check` finds something, checked now and after every flush, in the worker: what it found is the
   * value.
   */
  readonly waitFor: <A>(check: () => A | undefined) => Effect.Effect<A>
  /** Whether any emitted fact is still held or being delivered to the sink. */
  readonly hasPending: () => boolean
  /**
   * Waits until every fact emitted so far has been delivered to the sink, returning at once when nothing is held or
   * in flight.
   */
  readonly delivered: Effect.Effect<void>
  /**
   * Delivers the facts so far, wakes what they satisfy, and starts what `later` queued. Flushes deliver one at a
   * time: one that overlaps another waits for it, so it returns once the facts the other took are delivered too.
   * The sink must never flush.
   */
  readonly flush: Effect.Effect<void>
  /** Runs `facts` in the worker after every event received so far, then flushes (`FoldControl.run`). */
  readonly run: (facts: () => void) => Effect.Effect<void>
  /** Gives the buffer the client's control, once the client has made the fold. */
  readonly connect: (control: ProtocolClient.FoldControl) => void
}

/** A fact buffer delivering to a sink, whose `later` fibers live in the scope. */
export const makeFactBuffer = (sink: Adapter.Sink): Effect.Effect<FactBuffer, never, Scope.Scope> =>
  Effect.map(FiberSet.makeRuntime<never, unknown, unknown>(), (fork) => {
    // A place `hold` took: `facts` is undefined until it is filled
    interface Place {
      facts: Array<Entry> | undefined
    }
    // Where `afterDelivery` was called: its work starts once the facts before it are delivered
    interface Mark {
      readonly start: Effect.Effect<unknown, unknown>
    }
    // A caller waiting for every fact emitted so far to be delivered, or an `onDelivered` hook running right after them
    interface DeliveryWaiter {
      readonly resume: () => void
    }
    type Entry = Adapter.Fact | Place | Mark | DeliveryWaiter
    const out: Array<Entry> = []
    // Where facts go: `out`, or a place being filled
    let into = out
    let inFlight = false
    let queued: Array<Effect.Effect<unknown, unknown>> = []
    const waiters = new Set<() => void>()
    let control: ProtocolClient.FoldControl | undefined
    const emit = (fact: Adapter.Fact): void => void into.push(fact)
    // The facts ready to deliver, in order, with each delivery waiter kept right after the last fact emitted before
    // it, and the work marked among them, up to the first place not filled yet, which stays with what follows it
    const ready = () => {
      const starts: Array<Effect.Effect<unknown, unknown>> = []
      let facts = false
      let index = 0
      while (index < out.length) {
        const entry = out[index]!
        if ("_tag" in entry) {
          facts = true
          index++
        } else if ("start" in entry) {
          starts.push(entry.start)
          out.splice(index, 1)
        } else if ("resume" in entry) {
          index++
        } else if (entry.facts === undefined) break
        else out.splice(index, 1, ...entry.facts)
      }
      return { facts, items: out.splice(0, index) as Array<Adapter.Fact | DeliveryWaiter>, starts }
    }
    // One flush delivers at a time, so a flush that overlaps another, as one an operation runs beside the worker's
    // does, takes nothing and starts nothing until the facts before it are applied. What a flush wakes can flush in
    // turn, so it wakes it once the next may deliver.
    const delivering = Semaphore.makeUnsafe(1)
    const deliver = Effect.suspend(() => {
      const { facts, items, starts } = ready()
      if (!facts) {
        for (const item of items) {
          if ("resume" in item) item.resume()
        }
        return Effect.succeed({ starts })
      }
      inFlight = true
      return Effect.forEach(items, (item) => ("_tag" in item ? sink(item) : Effect.sync(item.resume)), {
        discard: true
      }).pipe(
        Effect.ensuring(Effect.sync(() => {
          inFlight = false
        })),
        Effect.as({ starts })
      )
    })
    // A flush waiting its turn has taken nothing, so its caller can still interrupt it. `withPermit` takes the turn and
    // registers its release in one step, so no interruption keeps the turn. Facts a flush took are in no other, so it
    // delivers them all, and once its turn is over starts what waits on them, even if its caller is interrupted.
    const flush = Effect.suspend(() => {
      let delivered: {
        readonly starts: ReadonlyArray<Effect.Effect<unknown, unknown>>
      } | undefined
      return deliver.pipe(
        Effect.map((result) => void (delivered = result)),
        Effect.uninterruptible,
        delivering.withPermit,
        Effect.ensuring(Effect.sync(() => {
          if (delivered === undefined) return
          for (const waiter of Array.from(waiters)) waiter()
          const list = queued
          queued = []
          for (const effect of list) fork(Effect.ignore(effect))
          for (const effect of delivered.starts) fork(Effect.ignore(effect))
        }))
      )
    })
    const hasPending = () => out.length > 0 || inFlight
    const delivered: Effect.Effect<void> = Effect.suspend(() => {
      if (out.length === 0) return inFlight ? delivering.withPermit(Effect.void) : Effect.void
      return Effect.callback<void>((resume) => {
        if (out.length === 0) {
          resume(inFlight ? delivering.withPermit(Effect.void) : Effect.void)
          return
        }
        const entry: DeliveryWaiter = { resume: () => resume(Effect.void) }
        out.push(entry)
        return Effect.sync(() => {
          const index = out.indexOf(entry)
          if (index >= 0) out.splice(index, 1)
        })
      })
    })
    return {
      emit,
      emitFrom: (realm, fact) => {
        if (realm.pending) realm.held.push(fact)
        else emit(fact)
      },
      announce: (realm, added) => {
        realm.pending = false
        emit(added)
        for (const fact of realm.held.splice(0)) emit(fact)
      },
      hold: () => {
        const place: Place = { facts: undefined }
        into.push(place)
        return (first) => {
          if (place.facts !== undefined) return
          const facts: Array<Entry> = []
          const outer = into
          into = facts
          try {
            first()
          } finally {
            into = outer
          }
          place.facts = facts
        }
      },
      later: (effect) => void queued.push(effect),
      afterDelivery: (effect) => void into.push({ start: effect }),
      onDelivered: (callback) => void into.push({ resume: callback }),
      start: (effect) => void fork(Effect.ignore(effect)),
      waitFor: <A>(check: () => A | undefined) =>
        Effect.callback<A>((resume) => {
          const found = check()
          if (found !== undefined) return resume(Effect.succeed(found))
          const waiter = () => {
            const found = check()
            if (found === undefined) return
            waiters.delete(waiter)
            resume(Effect.succeed(found))
          }
          waiters.add(waiter)
          return Effect.sync(() => void waiters.delete(waiter))
        }),
      hasPending,
      delivered,
      flush,
      run: (facts) =>
        Effect.suspend(() => {
          if (control === undefined) return Effect.die(new Error("The fact buffer has no client yet"))
          return control.run(Effect.suspend(() => {
            facts()
            return flush
          }))
        }),
      connect: (given) => {
        control = given
      }
    }
  })

// ── The navigable tree ────────────────────────────────────────────────────────────────────────────────────

/** A realm in the kit's tree: what the kit reads, which an adapter's entry extends. */
export interface RealmNode extends Pending {
  readonly id: Target.RealmId
  ended: boolean
  /** Why it ended, once it has: its page's reason where it ended with its page. */
  endedWith?: Target.CloseReason | undefined
}

/** A navigation in the kit's tree: what the kit reads, which an adapter's entry extends. */
export interface NavigationNode {
  readonly id: PageNavigation.Id
  ended: boolean
}

/** A navigable in the kit's tree, a page's main frame or a frame: what the kit reads. */
export interface NavigableNode<F> {
  readonly id: Target.NavigableId
  readonly parent: F | undefined
  readonly children: Set<F>
  readonly navigations: ReadonlyMap<string, NavigationNode>
  removed: boolean
}

/**
 * Removes a realm: `remove` forgets it in the adapter's tables, and a realm L1 was told of gets `RealmRemoved`;
 * a pending one never reached the model.
 */
export const removeRealm = <R extends RealmNode>(
  buffer: FactBuffer,
  realm: R,
  reason: Target.CloseReason,
  remove: (realm: R) => void
): void => {
  if (realm.ended) return
  realm.ended = true
  realm.endedWith = reason
  remove(realm)
  if (realm.pending) {
    realm.held.length = 0
    return
  }
  buffer.emit({ _tag: "RealmRemoved", realm: realm.id, reason })
}

/** Ends a navigation once: `remove` forgets it in the adapter's tables, and L1 gets its outcome. */
export const endNavigation = <N extends NavigationNode>(
  buffer: FactBuffer,
  navigation: N,
  outcome: Adapter.NavigationOutcome,
  evidence: string,
  remove: (navigation: N) => void
): void => {
  if (navigation.ended) return
  navigation.ended = true
  remove(navigation)
  buffer.emit({ _tag: "NavigationEnded", navigation: navigation.id, outcome, evidence })
}

/**
 * Ends a navigable and everything below it, deepest first: `remove` forgets each one in the adapter's tables,
 * with its document and realms; its navigations end with it, unreported, and L1 gets `NavigableRemoved`.
 */
export const removeNavigable = <F extends NavigableNode<F>>(
  buffer: FactBuffer,
  navigable: F,
  reason: Target.CloseReason,
  evidence: string,
  remove: (navigable: F, reason: Target.CloseReason) => void
): void => {
  if (navigable.removed) return
  for (const child of Array.from(navigable.children)) removeNavigable(buffer, child, reason, evidence, remove)
  navigable.removed = true
  navigable.parent?.children.delete(navigable)
  remove(navigable, reason)
  for (const navigation of navigable.navigations.values()) navigation.ended = true
  buffer.emit({ _tag: "NavigableRemoved", navigable: navigable.id, reason, evidence })
}

// ── Navigations a command started ─────────────────────────────────────────────────────────────────────────

/** A navigation a command started, which the browser hasn't announced yet. */
export interface Expected<AdditionalKind extends string = never> {
  readonly id: PageNavigation.Id
  readonly url: string
  readonly initiatedAs: Adapter.InitiatedAs | AdditionalKind
}

/** A navigable's expected navigations, oldest first. */
export interface Expectations<AdditionalKind extends string = never> {
  readonly list: Array<Expected<AdditionalKind>>
}

export const makeExpectations = <AdditionalKind extends string = never>(): Expectations<AdditionalKind> => ({
  list: []
})

/** Mints a navigation's id before its command is sent, for the browser's event to take. */
export const expect = <AdditionalKind extends string>(
  ids: Ids,
  expectations: Expectations<AdditionalKind>,
  url: string,
  kind: Adapter.InitiatedAs | NoInfer<AdditionalKind> = "crossDocument"
): PageNavigation.Id => {
  const id = ids.navigation()
  expectations.list.push({ id, url, initiatedAs: kind })
  return id
}

/** Takes an expectation back, as when its command failed; whether it was still there. */
export const unexpect = <AdditionalKind extends string>(
  expectations: Expectations<AdditionalKind>,
  id: PageNavigation.Id
): boolean => {
  const index = expectations.list.findIndex((expected) => expected.id === id)
  if (index < 0) return false
  expectations.list.splice(index, 1)
  return true
}

/**
 * The expectation a navigation the browser announced fulfils. The oldest to its URL comes first, then the oldest with
 * no URL, as a traversal's. A navigation announced with no URL matches the same way, so an expectation with no URL
 * wins there too, and only without one does it take the oldest of all. One announced for another URL takes none: it
 * is another navigation, such as one the page started that the command replaces.
 * When a kind is given, only expectations of that kind can match.
 */
export const take = <AdditionalKind extends string>(
  expectations: Expectations<AdditionalKind>,
  url: string,
  kind?: Adapter.InitiatedAs | NoInfer<AdditionalKind>
): Expected<AdditionalKind> | undefined => {
  const normalized = normalize(url)
  const compatible = (expected: Expected<AdditionalKind>) => kind === undefined || expected.initiatedAs === kind
  let index = expectations.list.findIndex((expected) => compatible(expected) && normalize(expected.url) === normalized)
  if (index < 0) {
    index = expectations.list.findIndex((expected) => compatible(expected) && (expected.url === "" || url === ""))
  }
  return index >= 0 ? expectations.list.splice(index, 1)[0] : undefined
}

/**
 * The navigation that replaced one the browser cancelled before announcing the replacement's start: the earliest
 * sent of the navigable's navigate commands still waiting for their navigation to start, replied or not, when the
 * adapter processes the cancel (`waiting`, in the order they were sent), other than the cancelled navigation's own.
 * Navigating a frame aborts the navigation in progress there, and Firefox and stock WebKit report that abort before
 * the new navigation starts. The caller reads `waiting` as it processes the cancel and, for a failure it resolves
 * later, keeps that list. The replacement's later start takes the command's expectation, so it reports under the same
 * id.
 */
export const replacement = (
  waiting: Iterable<PageNavigation.Id>,
  navigation: PageNavigation.Id
): PageNavigation.Id | undefined => {
  for (const id of waiting) {
    if (id !== navigation) return id
  }
  return undefined
}

interface UnstartedNavigation {
  readonly navigable: Target.NavigableId
  readonly navigation: PageNavigation.Id
  readonly url: string
  readonly error: string
  readonly evidence: string
}

/** Emits the facts for a command that failed before it started a navigation. */
export const reportNeverStarted = (buffer: FactBuffer, options: UnstartedNavigation): void => {
  buffer.emit({
    _tag: "NavigationStarted",
    navigation: options.navigation,
    navigable: options.navigable,
    url: Urls.reported(options.url),
    initiatedAs: "crossDocument",
    sameDocument: false
  })
  buffer.emit({
    _tag: "NavigationEnded",
    navigation: options.navigation,
    outcome: { _tag: "Failed", error: options.error, errorDocument: Option.none() },
    evidence: options.evidence
  })
}

/**
 * A command that never started its navigation: once the events before its reply are folded (`drained`), its
 * expectation is taken back and the navigation reported started and failed, in one step of the worker. An event
 * that announced it first took the expectation, and then nothing is reported here (QUIRKS.md, Q233).
 */
export const neverStarted = (
  buffer: FactBuffer,
  options: UnstartedNavigation & {
    readonly drained: Effect.Effect<void>
    readonly expectations: Expectations
  }
): Effect.Effect<void> =>
  Effect.andThen(
    options.drained,
    buffer.run(() => {
      if (unexpect(options.expectations, options.navigation)) reportNeverStarted(buffer, options)
    })
  )

// ── Event handlers ────────────────────────────────────────────────────────────────────────────────────────

/** A fold's event handlers, each typed by its event, and the events they need. */
export interface Handlers<C> {
  /** Handles an event with its decoded params; `context` is what the fold resolved the session to. */
  readonly on: <M extends string, A>(
    event: Protocol.EventDef<M, A>,
    handler: (params: A, context: C) => void
  ) => Handlers<C>
  /** The events the handlers need, by method: the fold's `events`. */
  readonly events: ReadonlyMap<string, Protocol.EventDef<string, any>>
  /** Calls the handler of a method, if there is one, unless the guard claims the event. */
  readonly apply: (method: string, params: unknown, context: C) => void
  /**
   * Sets a check every event passes before its handler: an event it claims, returning `true`, is the guard's, and
   * no handler sees it.
   */
  readonly guard: (claim: (method: string, params: unknown, context: C) => boolean) => Handlers<C>
}

/** An empty table of handlers. A method handled twice is a defect, as the fold could call only one. */
export const handlers = <C>(): Handlers<C> => {
  const events = new Map<string, Protocol.EventDef<string, any>>()
  const table = new Map<string, (params: unknown, context: C) => void>()
  let claim: ((method: string, params: unknown, context: C) => boolean) | undefined
  const self: Handlers<C> = {
    on: (event, handler) => {
      if (table.has(event.method)) throw new Error(`${event.method} is handled twice`)
      events.set(event.method, event)
      // The client decodes an event's params with its codec before the fold sees them
      table.set(event.method, handler as (params: unknown, context: C) => void)
      return self
    },
    events,
    apply: (method, params, context) => {
      if (claim?.(method, params, context) === true) return
      table.get(method)?.(params, context)
    },
    guard: (check) => {
      claim = check
      return self
    }
  }
  return self
}

// ── Values ────────────────────────────────────────────────────────────────────────────────────────────────

/** Bytes as base64, as protocols carry them. */
export const encodeBase64 = (bytes: Uint8Array): string => Encoding.encode(bytes)

/** Base64 the browser sent, decoded; `method` names what carried it, for the failure. */
export const decodeBase64 = (text: string, method: string): Effect.Effect<Uint8Array, Adapter.AdapterError> => {
  const decoded = Encoding.decode(text)
  return decoded._tag === "Success"
    ? Effect.succeed(decoded.success)
    : Effect.fail(undecodable(method, `its base64 didn't decode: ${decoded.failure.message}`))
}

/** Base64 decoded in the fold, which can't fail: `undefined` where it doesn't decode. */
export const tryDecodeBase64 = (text: string): Uint8Array | undefined => {
  const decoded = Encoding.decode(text)
  return decoded._tag === "Success" ? decoded.success : undefined
}

/** A body as the browser sent it: base64, or text. */
export const bodyBytes = (
  body: string,
  base64Encoded: boolean,
  method: string
): Effect.Effect<Uint8Array, Adapter.AdapterError> =>
  base64Encoded ? decodeBase64(body, method) : Effect.succeed(new TextEncoder().encode(body))

/** A URL as the browser writes it, so `http://a` and `http://a/` compare equal; anything else as it is. */
export const normalize = (url: string): string => URL.parse(url)?.href ?? url

/**
 * What a continue changed in a request's headers: the names it set, with their values, and the names it removed,
 * all lower case. A redirect's later hops carry the change, applied to the headers the browser gives each hop, so
 * the browser's own redirect rules, such as dropping the body's headers when a POST becomes a GET, still hold.
 */
export interface HeaderChange {
  readonly set: Readonly<Record<string, string>>
  readonly removed: ReadonlyArray<string>
}

const own = (headers: Readonly<Record<string, string>>, name: string) => Object.hasOwn(headers, name)

// Object.fromEntries defines each name as the object's own, `__proto__` too
const lowered = (headers: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]))

// A route can't change the browser's own headers, such as each hop's own body's length or its cookies
const withoutBrowserOwned = (headers: Record<string, string>) =>
  Object.fromEntries(Object.entries(headers).filter(([name, value]) => !BrowserOwnedHeaders.owned(name, value)))

/** The change from `paused` to `sent`, or `undefined` when there is none. */
export const headerChange = (
  sent: Readonly<Record<string, string>>,
  paused: Readonly<Record<string, string>>
): HeaderChange | undefined => {
  const after = withoutBrowserOwned(lowered(sent))
  const before = withoutBrowserOwned(lowered(paused))
  const set = Object.fromEntries(
    Object.entries(after).filter(([name, value]) => !own(before, name) || before[name] !== value)
  )
  const removed = Object.keys(before).filter((name) => !own(after, name))
  return Object.keys(set).length === 0 && removed.length === 0 ? undefined : { set, removed }
}

/** `first`, then `then` on top of it. */
export const composeHeaderChanges = (first: HeaderChange | undefined, then: HeaderChange | undefined) =>
  first === undefined || then === undefined ? first ?? then : {
    set: Object.fromEntries([
      ...Object.entries(first.set).filter(([name]) => !then.removed.includes(name) && !own(then.set, name)),
      ...Object.entries(then.set)
    ]),
    removed: [...new Set([...first.removed.filter((name) => !own(then.set, name)), ...then.removed])]
  }

/** `headers` with `change` applied, lower case. */
export const applyHeaderChange = (
  change: HeaderChange,
  headers: Readonly<Record<string, string>>
): Record<string, string> =>
  Object.fromEntries([
    ...Object.entries(lowered(headers)).filter(([name]) => !change.removed.includes(name) && !own(change.set, name)),
    ...Object.entries(change.set)
  ])

/** Headers from a protocol's record of them, each value as a string. */
export const headersOf = (headers: unknown): Headers.Headers => {
  if (typeof headers !== "object" || headers === null) return Headers.empty
  // Object.fromEntries defines each name as the record's own, `__proto__` too
  return Headers.fromInput(Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, String(value)])))
}

const methods = new Set(NetworkRequest.Method.literals as ReadonlyArray<string>)

/**
 * A request's start, from the browser's wall time in milliseconds since the epoch, or the host's wall clock where
 * that isn't a time a `Date` can hold: a finite number within ±8.64e15, which `NetworkRequest`'s schema requires.
 */
export const wallTime = (millis: number): number =>
  Number.isFinite(millis) && Math.abs(millis) <= 8.64e15 ? millis : Date.now()

/** A request's method, as the model knows them; another is `GET`. */
export const methodOf = (method: string): NetworkRequest.NetworkRequest["method"] =>
  (methods.has(method) ? method : "GET") as NetworkRequest.NetworkRequest["method"]

/** A stack frame as every wire sends one; only Firefox's has no script id. */
export interface WireFrame {
  readonly functionName: string
  readonly url: string
  readonly scriptId?: string | undefined
  readonly lineNumber: number
  readonly columnNumber: number
}

/**
 * A wire's stack frames, innermost first, with 1-based lines and columns: CDP's and BiDi's are 0-based (`base` 0),
 * WebKit's 1-based. A script with no URL, or one named by a string that isn't a URL, has none.
 */
export const stackFrames = (
  frames: ReadonlyArray<WireFrame> | undefined,
  base: 0 | 1
): Array<ConsoleMessage.StackFrame> =>
  (frames ?? []).map((frame) => ({
    functionName: frame.functionName,
    url: Urls.reportedOption(frame.url),
    line: frame.lineNumber + 1 - base,
    column: frame.columnNumber + 1 - base,
    scriptId: frame.scriptId === undefined || frame.scriptId === "" ? Option.none() : Option.some(frame.scriptId)
  }))

/** A frame of a stack to write as V8 does: one with no line or column, as stock WebKit gives some, writes none. */
export interface V8Frame {
  readonly functionName: string
  /** As the browser gives it, since a script's `sourceURL` may be any name, such as `app.js`. */
  readonly url: Option.Option<string>
  readonly line?: number | undefined
  readonly column?: number | undefined
}

/**
 * A wire's stack frames as `V8Frame`s, innermost first, with 1-based lines and columns: CDP's and BiDi's are 0-based
 * (`base` 0), WebKit's 1-based. Non-empty URLs stay as sent so a relative `sourceURL` name (such as `myscript.js`) is
 * preserved even where `stackFrames` leaves `url` empty; native or positionless frames (such as WebKit's
 * `[native code]` at `0:0`) omit `line` and `column` so `v8Stack` writes only their name.
 */
export const v8Frames = (
  frames: ReadonlyArray<WireFrame> | undefined,
  base: 0 | 1
): Array<V8Frame> =>
  (frames ?? []).map((frame) => {
    const line = frame.lineNumber + 1 - base
    const column = frame.columnNumber + 1 - base
    if (frame.url === "[native code]" || frame.url === "[wasm code]" || (line <= 0 && column <= 0)) {
      return { functionName: frame.functionName, url: Option.none() }
    }
    return {
      functionName: frame.functionName,
      url: frame.url === "" ? Option.none() : Option.some(frame.url),
      line,
      column
    }
  })

/**
 * A stack as V8 writes `error.stack`: the error's `header` (`Error: boom`), then a line a frame, innermost first:
 * `    at fn (url:line:column)`, or `    at url:line:column` for an unnamed function, with `<anonymous>` for a script
 * with no URL. A frame with no position writes only its name, `    at fn`, or `    at <anonymous>` when unnamed.
 */
export const v8Stack = (header: string, frames: ReadonlyArray<V8Frame>): string =>
  [
    header,
    ...frames.map((frame) => {
      if (frame.line === undefined || frame.column === undefined) {
        return `    at ${frame.functionName === "" ? "<anonymous>" : frame.functionName}`
      }
      const place = `${Option.getOrElse(frame.url, () => "<anonymous>")}:${frame.line}:${frame.column}`
      return frame.functionName === "" ? `    at ${place}` : `    at ${frame.functionName} (${place})`
    })
  ].join("\n")

/**
 * What a frame's place starts with in SpiderMonkey's and JSC's `error.stack`: a URL, JSC's `[native code]`, or nothing
 * but a position where the script has no URL.
 */
const framePlace =
  /@(?=[a-z][a-z\d+.-]*:\/\/|(?:about|blob|data|javascript):|\[(?:native|wasm) code\]$|(?::\d+:\d+)?$)/i

/**
 * A `fn@place` line of SpiderMonkey's or JSC's `error.stack`, as its function's name and its place. Either may hold an
 * `@`, as a method named `load@file` or a URL with `pkg@1.0` does, so the line divides at the first one a URL follows.
 * A script named by a relative `sourceURL`, such as `app.js`, has none, and its line divides at the first `@`.
 */
export const frameParts = (line: string): { readonly functionName: string; readonly place: string } => {
  const url = line.search(framePlace)
  const at = url < 0 ? line.indexOf("@") : url
  return at < 0
    ? { functionName: line, place: "" }
    : { functionName: line.slice(0, at), place: line.slice(at + 1) }
}
/** An initiator as every wire sends one: its type, a parser's place in the document, and a script's stack. */
export interface WireInitiator {
  readonly type?: string | undefined
  readonly url?: string | undefined
  readonly lineNumber?: number | undefined
  readonly columnNumber?: number | undefined
}

/**
 * A request's cause from its wire initiator, with `base` the wire's first line and column, or `None` where the wire
 * sent no initiator or no type. A type the API doesn't name, such as Chromium's `preload`, is `Other`.
 */
export const requestCause = (
  initiator: WireInitiator | undefined,
  frames: ReadonlyArray<WireFrame> | undefined,
  base: 0 | 1
): Option.Option<NetworkRequest.Cause> => {
  if (initiator?.type === undefined) return Option.none()
  const position = (value: number | undefined) =>
    value === undefined ? Option.none<number>() : Option.some(value + 1 - base)
  switch (initiator.type) {
    case "parser":
      return Option.some({
        _tag: "Parser",
        url: Urls.reportedOption(initiator.url ?? ""),
        line: position(initiator.lineNumber),
        column: position(initiator.columnNumber)
      })
    case "script":
      return Option.some({ _tag: "Script", stackTrace: stackFrames(frames, base) })
    case "preflight":
      return Option.some({ _tag: "Preflight" })
    default:
      return Option.some({ _tag: "Other" })
  }
}

/** Where a stack's top frame is, if it has one and its script has a URL. */
export const topLocation = (
  frames: ReadonlyArray<ConsoleMessage.StackFrame>
): Option.Option<ConsoleMessage.SourceLocation> => {
  const top = frames[0]
  return top === undefined
    ? Option.none()
    : Option.map(top.url, (url) => ({ url, line: top.line, column: top.column, scriptId: top.scriptId }))
}

/** A console message's level from the console method or type the page used (`warn`, or CDP's `warning`). */
export const consoleLevel = (type: string): ConsoleMessage.Level =>
  type === "error" || type === "assert"
    ? "error"
    : type === "warning" || type === "warn"
    ? "warning"
    : type === "info"
    ? "info"
    : type === "debug"
    ? "debug"
    : "log"

const consoleMethods = new Set<string>(ConsoleMessage.Method.literals)

/** The console method of each wire's name that isn't the Console Standard's. */
const consoleRenames: Readonly<Record<string, ConsoleMessage.Method>> = {
  warning: "warn",
  startGroup: "group",
  startGroupCollapsed: "groupCollapsed",
  endGroup: "groupEnd",
  // WebKit reports `timeLog` and `timeEnd` alike
  timing: "timeEnd"
}

/** The method that writes at a level: what a message reads as when its wire names no method of its own. */
const levelMethods: Readonly<Record<ConsoleMessage.Level, ConsoleMessage.Method>> = {
  debug: "debug",
  log: "log",
  info: "info",
  warning: "warn",
  error: "error"
}

/**
 * The console method a page called, from the type or method its wire names (CDP's `warning`, WebKit's `timing`), or,
 * where that names none, as WebKit's `log` doesn't for `console.warn`, from the level it wrote at.
 */
export const consoleMethod = (type: string | undefined, level: string = type ?? "log"): ConsoleMessage.Method =>
  type !== undefined && Object.hasOwn(consoleRenames, type)
    ? consoleRenames[type]!
    : type !== undefined && type !== "log" && consoleMethods.has(type)
    ? type as ConsoleMessage.Method
    : levelMethods[consoleLevel(level)]

/** A console argument as CDP and WebKit describe one: a `Runtime.RemoteObject`. */
export type RemoteObject = ConsolePreview.Remote

/**
 * A remote object's text, as the console prints it: an object as a preview of its value, read as the engine that
 * described it (V8's for CDP, WebKit's).
 */
export const textOf = (value: RemoteObject, engine: ConsolePreview.Engine): string =>
  ConsolePreview.remote(value, engine)

/** A console argument, for the Console Standard's formatter (QUIRKS.md, Q33). */
export const argumentOf = (engine: ConsolePreview.Engine) => (value: RemoteObject): ConsoleFormat.Argument => ({
  text: textOf(value, engine),
  value: value.type === "string" || value.type === "number"
    ? (typeof value.value === "string" || typeof value.value === "number" ? value.value : undefined) ??
      (value.unserializableValue === undefined ? undefined : Number(value.unserializableValue))
    : undefined,
  string: value.type === "string"
})

/** A serialized value as plain JSON, for protocols that take arguments by value. */
export const plain = (value: Adapter.RemoteValue): unknown => {
  switch (value.type) {
    case "undefined":
      return undefined
    case "null":
      return null
    case "string":
    case "boolean":
      return value.value
    case "number":
      return typeof value.value === "number" ? value.value : Number(value.value)
    case "array":
    case "set":
      return (value.value ?? []).map(plain)
    case "object":
    case "map":
      return Object.fromEntries(
        (value.value ?? []).map(([key, item]) => [typeof key === "string" ? key : String(plain(key)), plain(item)])
      )
    case "date":
      return typeof value.value === "number" ? new Date(value.value).toISOString() : value.value
    default:
      return null
  }
}

/** Whether a remote value stands for a handle, as one nested in an argument's value does. */
const referenceOf = (value: Adapter.RemoteValue): Adapter.HandleId | undefined =>
  "handle" in value ? value.handle : undefined

/**
 * A value for the argument decoder (`evaluationArgument.ts`), and the handles nested in it: each becomes
 * `{ type: "handle", index }`, its index among every argument's handles, counted from `start`, which the call
 * passes after the arguments.
 */
export const withReferences = (
  value: Adapter.RemoteValue,
  start = 0
): { readonly value: unknown; readonly handles: ReadonlyArray<Adapter.HandleId> } => {
  const handles: Array<Adapter.HandleId> = []
  const walk = (value: Adapter.RemoteValue): unknown => {
    const handle = referenceOf(value)
    if (handle !== undefined) {
      handles.push(handle)
      return { type: "handle", index: start + handles.length - 1 }
    }
    switch (value.type) {
      case "array":
      case "set":
      case "nodelist":
      case "htmlcollection":
        return value.value === undefined ? value : { ...value, value: value.value.map(walk) }
      case "object":
      case "map":
        return value.value === undefined
          ? value
          : {
            ...value,
            value: value.value.map(([key, item]) => [typeof key === "string" ? key : walk(key), walk(item)])
          }
      default:
        return value
    }
  }
  return { value: walk(value), handles }
}

/**
 * An evaluation's argument, as the protocol takes it: a value, with any handles nested in it, a handle the
 * connection holds, or a node by its binding. A handle it doesn't hold any more, nested or not, or a node its realm
 * can't resolve, fails as `Gone`; one another connection minted, `Foreign`. Nothing is sent with an empty reference.
 */
export const argument = <A>(
  local: Adapter.LocalValue,
  options: {
    readonly ids: Ids
    /** The realm called, which a missing handle or node is reported against. */
    readonly realm: Target.RealmId
    readonly value: (value: Adapter.RemoteValue) => A
    readonly handle: (handle: Adapter.HandleId) => A | undefined
    readonly node: (node: Adapter.NodeBinding) => A | undefined
    /** Absent where the protocol has no channels. */
    readonly channel?: ((name: string) => A) | undefined
  }
): Effect.Effect<A, Adapter.AdapterError> =>
  Effect.suspend(() => {
    switch (local._tag) {
      case "Channel":
        return options.channel === undefined
          ? Effect.die(new Error("A channel argument where the protocol has no channels"))
          : Effect.succeed(options.channel(local.name))
      case "Value": {
        // A handle nested in the value must be one the connection holds, as an argument's must
        const unheld = withReferences(local.value).handles.find((handle) => options.handle(handle) === undefined)
        return unheld === undefined
          ? Effect.succeed(options.value(local.value))
          : Effect.fail(
            missing(
              options.ids,
              unheld,
              () => gone({ _tag: "Realm", id: options.realm }, new Target.RealmDestroyed({}))
            )
          )
      }
      case "Handle": {
        const resolved = options.handle(local.handle)
        return resolved !== undefined
          ? Effect.succeed(resolved)
          : Effect.fail(
            missing(
              options.ids,
              local.handle,
              () => gone({ _tag: "Realm", id: options.realm }, new Target.RealmDestroyed({}))
            )
          )
      }
      case "Node": {
        const resolved = options.node(local.node)
        return resolved !== undefined
          ? Effect.succeed(resolved)
          : Effect.fail(
            missing(
              options.ids,
              local.node.document,
              () => gone({ _tag: "Document", id: local.node.document }, new Target.DocumentReplaced({}))
            )
          )
      }
    }
  })

/**
 * What a page evaluates to wait, before a print, until its fonts have settled: `document.fonts.ready`, which resolves
 * once loading has finished, a font that failed included. A document without `document.fonts` doesn't wait.
 */
export const fontsSettled =
  "typeof document.fonts === \"object\" && document.fonts !== null ? document.fonts.ready.then(() => {}) : undefined"
