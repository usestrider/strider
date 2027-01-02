/**
 * Ownership (CONCEPTS.md §3): a page the library owns is released by the scope that owns it, its creator's or, for
 * a popup, its opener's, unless a transfer moved it; a context the library creates is removed by the scope it was
 * created in. Who owns a page is its state, which the fold writes (`Model.own`, `Model.transfer`); releasing a page
 * or removing a context is a command the browser confirms by ending it, which happens here, apart from the fold,
 * once the model has its adapter.
 *
 * Both wait the same way (`awaitEnd`). The command is sent in a fiber of the model's scope, and the wait is once,
 * for the target's end as the fold reports it, not for the command's reply first: a browser that ends the target
 * and answers late, or never, keeps the wait no longer than the end. The command runs to its own end, its replies
 * bounded by `Protocol.CommandTimeout`, however the wait ends: stopping waiting never interrupts cleanup. The wait
 * is its own, `Deadline.DefaultBudget` from when it starts, whatever operation's deadline its scope's finalizer
 * captured: it is cleanup, which no operation bounds. It stops early when the command fails, since then either
 * nothing will end the target, or the target or the connection is gone already and the fold reports it. Halfway
 * through its budget, a wait still waiting logs a warning naming the target and what it waits on, and again if it
 * stops waiting with the target still open. A target that has ended already, as everything has once the connection
 * is lost, is never waited for.
 *
 * A creation the operation stopped waiting for, interrupted or past its deadline, is cleaned up apart: what it makes
 * is closed once the browser has made it, or by the release of a late reply (`boundedAdapter.ts`). The scope that would
 * have owned it waits for that as it closes, so the connection doesn't end with the close unsent, but no longer than the
 * default budget after the later of the scope beginning to release and the creation's start; what the browser makes
 * after that can stay open. So creations of the same budget under way when the closing began end their waits together,
 * and one a fiber of the scope starts while it closes gets a budget of its own. The wait runs on the browser's clock,
 * under the default budget and logger in force where the creation was called, wherever the scope is closed. The waits
 * hold up no release: each is handed on, to the finalizer below, unless that has started, as when the scope's closing
 * interrupts the creation, which then waits there.
 *
 * A scope releases its pages and removes its contexts one after another, so a browser that answers nothing would cost
 * each its whole budget. Once one stops with its target still open for want of an answer, its budget out or its
 * command without a reply, the scope's later ones start and hand their waits on, to a finalizer the scope got before
 * the first of them (`closesIn`), which so runs after all of them and waits for those at once. A page handed on gets a
 * full budget from then; a context handed on keeps the budgets of its own cleanup's steps, each from when that step
 * starts. One that comes once that finalizer has started waits alone. Past the first handed on, the cleanups start in
 * order, though their commands may not be sent in order, and a finalizer the program added never finds a context or
 * page created before it already closed.
 *
 * A context a scope creates has more to clean up than its removal: its settings, which go before the removal, and its
 * certificate proxy and download folder, which go after it. They are added to a scope of the context's own
 * (`holdContext`), which one finalizer of the creator's scope closes, so they keep their order and their waits however
 * the wait for the whole is handed on. That finalizer is added when the browser has made the context, not when setup
 * starts: for a context acquired while the creator's scope is open, its place is that of the acquisition, so what the
 * program adds to the scope while the context is being made is released after the context is removed. The removal, or
 * the close of a page it left open, says when it has given up.
 */
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import type * as MonotonicInstant from "../MonotonicInstant.ts"
import * as Protocol from "../protocol/Protocol.ts"
import * as Target from "../Target.ts"
import type * as Adapter from "./adapter.ts"
import * as BoundedAdapter from "./boundedAdapter.ts"
import * as BrowserClock from "./browserClock.ts"
import * as Cleanup from "./declarationCleanup.ts"
import * as Handlers from "./handlers.ts"
import * as Handoff from "./handoff.ts"
import type * as Model from "./model.ts"
import * as Operation from "./operation.ts"
import * as ProtocolClient from "./protocolClient.ts"

export interface Ownership {
  /** The adapter, once the model has it: a release before then waits for it. */
  readonly connected: Deferred.Deferred<Adapter.AdapterConnection>
  readonly attach: (
    adapter: Adapter.AdapterConnection,
    claims?: BoundedAdapter.Bounded["claims"]
  ) => Effect.Effect<void>
  /**
   * Sends a page's close in a fiber of the model's scope, which runs to its own end however long its sender waits,
   * and returns the fiber: `Page.close` waits for the page's end, under its own deadline, rather than the reply.
   */
  readonly closeApart: (
    page: Target.NavigableId,
    options: Adapter.ClosePage
  ) => Effect.Effect<Fiber.Fiber<void, Adapter.AdapterError>>
  /**
   * Readies `scope` to release pages and remove contexts; to run before the first of either is added to it, which every
   * page's owner gets through `UserContext.newPage` or a transfer, and a context's through `holdContext`. A popup's
   * owner is its opener's.
   */
  readonly closesIn: (scope: Scope.Scope) => Effect.Effect<void>
  /**
   * Closes a page its owner's scope released, unless it already closed, and waits for the page's end under the
   * default budget: a page created right after must not meet a browser still closing this one (QUIRKS.md, Q119
   * and Q135). With `by`, only while `by` still owns it: a page transferred is its new owner's to release.
   */
  readonly release: (page: Model.PageEntry, by?: Scope.Scope) => Effect.Effect<void>
  /**
   * To run as a creation of a `what` for `scope` starts: notes the time, and returns what takes over the cleanup if
   * the creation is no longer waited for. `scope` then waits for that cleanup as it closes: until the creator's default
   * budget has run out from the creation's start, or from when the scope began releasing if that is later, on the
   * browser's clock. The budget and the warnings' logger are those in force where the cleanup is taken over, not where
   * `scope` is closed. The wait holds up none of the scope's releases.
   */
  readonly creating: (
    scope: Scope.Scope,
    what: string
  ) => Effect.Effect<(cleanup: Fiber.Fiber<void>) => Effect.Effect<void>>
  /**
   * A scope for the finalizers of a context `scope` creates. `acquired` adds the finalizer that closes it, with
   * `scope`'s exit, in `scope`'s place for the context: to run in the same uninterruptible step as the context's
   * acquisition. `scope` waits for it, or, once a release or a removal of `scope`'s has given up, waits for it with the
   * others at the end. Until `acquired`, as when setup fails before the context exists, `scope` closes it as any fork
   * of its own, from where setup started. `gaveUp` is for the context's removal to call.
   */
  readonly holdContext: (scope: Scope.Scope) => Effect.Effect<{
    readonly scope: Scope.Closeable
    readonly acquired: Effect.Effect<void>
    readonly gaveUp: () => void
  }>
  /**
   * Removes a context its creator's scope released, unless it already ended, and waits for its end, which follows
   * its pages', under the default budget. Calls `gaveUp` once the removal, or the close of a page it left open, stops
   * with its target still open for want of an answer.
   */
  readonly remove: (context: Model.ContextEntry, gaveUp?: () => void) => Effect.Effect<void>
  /**
   * Says that `scope` removes the context when it closes, if `removes` still says so then, and so the pages it
   * releases in that context needn't be closed one by one: the removal ends them, and the browser closes them
   * with it. A page `scope` doesn't own, or released by another scope, is closed as ever.
   */
  readonly removedWith: (context: Model.ContextEntry, scope: Scope.Scope, removes: () => boolean) => void
  /**
   * Whether a page is closing: the scope that releases it, or removes its context, is closing. False for a page that
   * stays open, one handed off included.
   */
  readonly isClosing: (page: Model.PageEntry) => boolean
  /**
   * Runs a cleanup that the renderers of `pages` answer: `None` where its wait ended before the cleanup did. A page
   * that is closing may hold the answer until it has closed, and its close comes after the cleanup. So where all of
   * `pages` are closing, the cleanup is started in the model's scope and the wait for it ends once `held` does, or once
   * the cleanup has gone 2 s unfinished.
   *
   * Pages that stay open are waited for one command timeout, whatever `held` does, since a dialog decided within it
   * leaves the cleanup done as the caller goes on. The cleanup then runs on in the model's scope. One that has to be
   * confirmed (`declarationCleanup.Confirm` or `Handoff`) is waited for itself.
   *
   * Either way, until a cleanup that went unfinished ends, one whose pages include all of its pages isn't waited for.
   * Starting a cleanup doesn't say its commands are written.
   */
  readonly whileAnswering: <A, E, R>(
    pages: ReadonlyArray<Model.PageEntry>,
    cleanup: Effect.Effect<A, E, R>,
    held: Effect.Effect<unknown>
  ) => Effect.Effect<Option.Option<A>, E, R>
  /**
   * `whileAnswering` for a cleanup inside one page's documents, held while a navigation is pending in the page or a
   * dialog is open on it. Says whether the wait ended before the cleanup did. A page that stays open is waited for
   * as long as the cleanup takes, as an installation needs, unless the cleanup is a `"removal"`, which gets the one
   * command timeout `whileAnswering` gives.
   */
  readonly inPage: <A, E, R>(
    page: Model.PageEntry,
    cleanup: Effect.Effect<A, E, R>,
    kind?: "removal",
    /** What a removal's failure that comes after its caller stopped waiting is logged as. */
    failure?: string
  ) => Effect.Effect<boolean, E, R>
}

/** What the page releases and context removals of one closing scope share. */
interface Releases {
  /** Whether one of them stopped with its target still open for want of an answer. */
  gaveUp: boolean
  /**
   * When the scope began releasing, on the browser's clock. It holds no budget: the wait for each abandoned creation
   * runs its own creator's default budget from then, or from the creation's start if that is later.
   */
  began: MonotonicInstant.MonotonicInstant | undefined
  /** Whether the finalizer that waits for those handed on has started: one from then on waits alone. */
  waiting: boolean
  readonly handedOn: Array<Effect.Effect<unknown>>
}

/** How a wait's warnings name its target and what the browser was asked to do to it. */
interface Words {
  /** The target, as a warning starts: `Page N1`. */
  readonly target: string
  /** The warning's log annotation: the target's id, under its span attribute's name. */
  readonly annotation: readonly [key: string, id: string]
  /** What the target is doing while the wait lasts: `is still closing`. */
  readonly doing: string
  /** The wait, as its warnings name it: `release`. */
  readonly wait: string
  /** What the wait's time counts from, when not from the wait itself: `its scope released its pages`. */
  readonly from?: { readonly after: string; readonly of: string } | undefined
  /** What ends: `page`. */
  readonly what: string
  /** What the browser was asked to do: `close`. */
  readonly command: string
  /** That it wasn't done: `wasn't closed`. */
  readonly undone: string
  /** What the wait waits on once the command was answered: `the page hasn't ended`. */
  readonly remaining: () => string
}

/**
 * Whether a command failed for a reason other than its target or the connection being gone already, whose end the
 * fold reports.
 */
const refused = (exit: Exit.Exit<void, Adapter.AdapterError>): Option.Option<string> => {
  if (Exit.isSuccess(exit)) return Option.none()
  const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
  if (failure === undefined) return Option.none()
  const reason = failure.error.reason
  return reason._tag === "Gone" || (reason._tag === "Protocol" && reason.error.reason._tag === "SessionEnded")
    ? Option.none()
    : Option.some(failure.error.message)
}

/**
 * Whether a removal's failure says nothing once its wait is over: what it was sent to, or the connection, is gone,
 * taking what it removes with it, or a command got no reply, as the wait's warning already said of the page.
 */
const expected = (error: unknown): boolean => {
  if (Target.isTargetGone(error)) return true
  // A route's evaluation gives a protocol failure as the cause of its own error's reason
  const cause = (error as { readonly reason?: { readonly cause?: unknown } } | null | undefined)?.reason?.cause
  const failure = Protocol.isProtocolError(cause) ? cause : error
  if (Protocol.isProtocolError(failure)) {
    return failure.reason._tag === "NoReply" || failure.reason._tag === "SessionEnded"
  }
  const reason = error as { readonly _tag?: string; readonly reason?: Adapter.AdapterErrorReason } | null
  if (reason?._tag !== "AdapterError") return false
  const adapted = reason.reason!
  return adapted._tag === "Gone" ||
    (adapted._tag === "Protocol" &&
      (adapted.error.reason._tag === "NoReply" || adapted.error.reason._tag === "SessionEnded"))
}

/** Whether a scope, or one it was forked from, is closed: Effect marks it so before it runs its finalizers. */
const closed = (scope: Scope.Scope): boolean => {
  for (let current: Scope.Scope | undefined = scope; current !== undefined; current = current.parent) {
    if (current.state._tag === "Closed") return true
  }
  return false
}

/** Pages' ids, as a sentence lists them: `N1`, `N1 and N2`, `N1, N2, and N3`. */
const listed = (pages: ReadonlyArray<Model.PageEntry>): string =>
  pages.length < 3
    ? pages.map((page) => page.id).join(" and ")
    : `${pages.slice(0, -1).map((page) => page.id).join(", ")}, and ${pages.at(-1)!.id}`

/** Whether a command ran out of time waiting for the browser's reply. */
const unanswered = (exit: Exit.Exit<void, Adapter.AdapterError>): boolean =>
  Exit.isFailure(exit) &&
  exit.cause.reasons.some((reason) => reason._tag === "Fail" && BoundedAdapter.noReply(reason.error))

/**
 * Waits for `ended`, which the command `sent` asks for, under the default budget from now; it warns halfway through
 * and on giving up, and when the command failed, refused or never answered. True when it stops with the target still
 * open for want of an answer: the budget ran out, or the command got no reply.
 */
const awaitEnd = Effect.fnUntraced(function*(
  sent: Fiber.Fiber<void, Adapter.AdapterError>,
  ended: Deferred.Deferred<Target.CloseReason>,
  words: Words
) {
  const budget = yield* Operation.budget
  const half = Duration.divideUnsafe(budget.budget, 2)
  const halfway = yield* BrowserClock.after(Duration.toMillis(half))
  // The target's end; or the command's failure, after which nothing will end it, or the fold reports what did
  const done = Effect.raceFirst(
    Deferred.await(ended),
    Effect.flatMap(Fiber.await(sent), (exit) => Exit.isSuccess(exit) ? Effect.never : Effect.void)
  )
  const waitingOn = () =>
    sent.pollUnsafe() === undefined
      ? `the browser hasn't answered the command to ${words.command} it`
      : `the browser answered the command to ${words.command} it, and ${words.remaining()}`
  const warn = (message: string) =>
    Effect.logWarning(`${words.target} ${message}`).pipe(Effect.annotateLogs(words.annotation[0], words.annotation[1]))
  if (Option.isNone(yield* done.pipe(BrowserClock.until(halfway)))) {
    const { from } = words
    yield* warn(
      `${words.doing} ${
        from === undefined ? `after ${Duration.format(half)}` : `${Duration.format(half)} after ${from.after}`
      }: ${waitingOn()}; its ${words.wait} waits up to ${Duration.format(budget.budget)}${
        from === undefined ? "" : " from then"
      } for the ${words.what} to end`
    )
    if (Option.isNone(yield* done.pipe(BrowserClock.until(budget.at)))) {
      yield* warn(
        `didn't end within ${Duration.format(budget.budget)} of ${from?.of ?? `its ${words.wait}`}: ${waitingOn()}; ` +
          `its ${words.wait} stopped waiting`
      )
      return true
    }
  }
  if (Option.isSome(yield* Deferred.poll(ended))) return false
  const exit = sent.pollUnsafe()
  if (exit === undefined) return false
  const failure = refused(exit)
  if (Option.isSome(failure)) {
    const why = unanswered(exit) ? "didn't answer" : "refused"
    yield* warn(`${words.undone}: the browser ${why} the command to ${words.command} it (${failure.value})`)
  }
  return unanswered(exit)
})

/** How long a closing page's cleanup goes unfinished before the page counts as not answering, in milliseconds. */
const unansweredAfter = 2_000

/**
 * Waits for the cleanup of an abandoned creation of a `what` until `deadline`, warning half the default budget before
 * it and on giving up.
 */
const awaitCleanup = Effect.fnUntraced(function*(
  cleanup: Fiber.Fiber<void>,
  what: string,
  deadline: MonotonicInstant.MonotonicInstant
) {
  const { budget } = yield* Operation.budget
  const half = Duration.divideUnsafe(budget, 2)
  const done = Fiber.join(cleanup).pipe(Effect.as(true))
  const left = yield* BrowserClock.left(deadline)
  const beforeHalf = left - Duration.toMillis(half)
  if (beforeHalf > 0) {
    if (Option.isSome(yield* done.pipe(BrowserClock.until(yield* BrowserClock.after(beforeHalf))))) return
    yield* Effect.logWarning(
      `A ${what} no longer waited for is still being cleaned up; its scope waits for it up to ${
        Duration.format(half)
      } more`
    )
  }
  if (Option.isSome(yield* done.pipe(BrowserClock.until(deadline)))) return
  yield* Effect.logWarning(`A ${what} no longer waited for wasn't cleaned up in time; its scope stopped waiting`)
})

export const make = Effect.fnUntraced(function*() {
  const modelScope = yield* Effect.scope
  // The browser's: every time compared here is read on it and every wait runs on it, whichever fiber is running
  const clock = yield* BrowserClock.CurrentClock
  const onClock = Effect.provideService(BrowserClock.CurrentClock, clock)
  /** When `shared`'s scope began releasing, which the first call sets to now. */
  const releasing = (shared: Releases) => shared.began ??= clock.now()
  const skipped = new WeakMap<Model.ContextEntry, Set<Model.PageEntry>>()
  const removers = new WeakMap<Model.ContextEntry, { readonly scope: Scope.Scope; readonly removes: () => boolean }>()
  const releases = new WeakMap<Scope.Scope, Releases>()
  /** Sends a page's close, in the model's scope, so it ends with the connection at the latest, never with a wait. */
  const sendClose = (adapter: Adapter.AdapterConnection, page: Model.PageEntry) =>
    Effect.forkIn(adapter.closePage(page.id, { runBeforeUnload: false }), modelScope)
  /** Waits for the end of a page whose close was sent, under the default budget. */
  const awaitPage = (sent: Fiber.Fiber<void, Adapter.AdapterError>, page: Model.PageEntry, from?: Words["from"]) =>
    awaitEnd(sent, page.closed, {
      target: `Page ${page.id}`,
      annotation: ["browser.page.id", page.id],
      doing: "is still closing",
      wait: "release",
      from,
      what: "page",
      command: "close",
      undone: "wasn't closed",
      remaining: () => "the page hasn't ended"
    })
  /** Closes a page and waits for its end, under the default budget. */
  const closing = (adapter: Adapter.AdapterConnection, page: Model.PageEntry) =>
    Effect.flatMap(sendClose(adapter, page), (sent) => awaitPage(sent, page))
  /** What `scope`'s releases and removals share, adding the finalizer that waits for those handed on, once. */
  const sharedIn = (scope: Scope.Scope): Effect.Effect<Releases> =>
    Effect.suspend(() => {
      const known = releases.get(scope)
      if (known !== undefined) return Effect.succeed(known)
      const shared: Releases = { gaveUp: false, began: undefined, waiting: false, handedOn: [] }
      releases.set(scope, shared)
      return Effect.as(
        Scope.addFinalizer(
          scope,
          Effect.suspend(() => {
            shared.waiting = true
            // Every one is waited for, whichever of them fails
            return Effect.flatMap(
              Effect.forEach(shared.handedOn, Effect.exit, { concurrency: "unbounded" }),
              Exit.asVoidAll
            )
          })
        ),
        shared
      )
    })
  const connected = yield* Deferred.make<Adapter.AdapterConnection>()
  let handoffClaims: BoundedAdapter.Bounded["claims"]
  const isClosing = (page: Model.PageEntry): boolean => {
    const owner = page.state.getUnsafe().owner
    if (Option.isSome(owner) && closed(owner.value) && !Handoff.leavesOpen(owner.value)) return true
    const remover = removers.get(page.contextEntry)
    return remover !== undefined && closed(remover.scope) && remover.removes()
  }
  /** The pages of each cleanup that went unfinished for too long and still is. */
  const overdueCleanups = new Set<ReadonlyArray<Model.PageEntry>>()
  const answering = <A, E, R>(
    pages: ReadonlyArray<Model.PageEntry>,
    cleanup: Effect.Effect<A, E, R>,
    held: Effect.Effect<unknown>,
    removal: boolean,
    /** What a failure that comes once the caller has stopped waiting is logged as, where nothing else reports it. */
    failure?: string
  ) =>
    Effect.suspend((): Effect.Effect<Option.Option<A>, E, R> => {
      if (pages.length === 0 || closed(modelScope)) return Effect.asSome(cleanup)
      const leaving = pages.every(isClosing)
      if (!leaving && !removal) return Effect.asSome(cleanup)
      // On a page that stays open, a command the cleanup sends first waits past this wait. One that gave up as the
      // wait did would end the cleanup, as though the page had answered it, and the next would wait all over again.
      // Interruptible, even where it starts from a finalizer, so that closing the model's scope ends it
      const work = Effect.interruptible(
        leaving ? cleanup : Effect.flatMap(Protocol.CommandTimeout, (timeout) =>
          Effect.provideService(
            cleanup,
            ProtocolClient.CommandFloor,
            Option.some(
              (clock.now() + 2 * Duration.toMillis(timeout) * 1e6) as MonotonicInstant.MonotonicInstant
            )
          ))
      )
      // Started at once, so a command it can write is written before whatever the caller sends next
      const started = Effect.flatMap(Effect.forkIn(work, modelScope, { startImmediately: true }), (running) => {
        const done = Effect.asSome(Fiber.join(running))
        if (running.pollUnsafe() !== undefined) return done
        /** Logs the cleanup's failure, should it fail: for when no one is going to be told of it. */
        const report = failure === undefined ? Effect.void : Fiber.await(running).pipe(
          Effect.flatMap((exit) =>
            Exit.isFailure(exit) && !expected(Option.getOrUndefined(Cause.findErrorOption(exit.cause)))
              ? Handlers.report(failure, exit.cause)
              : Effect.void
          ),
          Effect.forkIn(modelScope, { startImmediately: true })
        )
        // A page that doesn't answer is surely among these only if all of an overdue cleanup's pages are
        const stalled = [...overdueCleanups].some((overdue) => overdue.every((page) => pages.includes(page)))
        if (stalled) return Effect.as(report, Option.none<A>())
        const overdue = (after: number, warn: Effect.Effect<void>) =>
          Effect.andThen(
            clock.sleep(after),
            Effect.suspend(() => {
              if (running.pollUnsafe() !== undefined) return Effect.void
              const own = [...pages]
              overdueCleanups.add(own)
              running.addObserver(() => overdueCleanups.delete(own))
              return warn
            })
          )
        const ended = leaving
          ? Effect.raceFirst(held, overdue(unansweredAfter, Effect.void))
          : Effect.flatMap(Protocol.CommandTimeout, (timeout) =>
            overdue(
              Duration.toMillis(timeout),
              Effect.logWarning(
                `${pages.length === 1 ? "Page" : "Pages"} ${listed(pages)} didn't answer a removal within ${
                  Duration.format(timeout)
                }. It takes effect once answered`
              ).pipe(Effect.annotateLogs("browser.page.id", listed(pages)))
            ))
        return Effect.raceFirst(done, Effect.as(Effect.andThen(ended, report), Option.none()))
      })
      if (leaving) return started
      // A release that has to be confirmed is waited for as it is, whatever else its page has left unanswered
      return Effect.flatMap(
        Cleanup.Confirm,
        (confirm) => Effect.flatMap(Cleanup.Handoff, (handoff) => confirm || handoff ? Effect.asSome(cleanup) : started)
      )
    })
  const whileAnswering: Ownership["whileAnswering"] = (pages, cleanup, held) => answering(pages, cleanup, held, true)
  const ownership: Ownership = {
    isClosing,
    whileAnswering,
    inPage: <A, E, R>(
      page: Model.PageEntry,
      cleanup: Effect.Effect<A, E, R>,
      kind?: "removal",
      failure = "A removal from a page failed"
    ) =>
      Effect.suspend(() =>
        Effect.map(
          answering(
            [page],
            cleanup,
            page.state.changes.pipe(
              Stream.filter((state) => state.navigating.length > 0 || Option.isSome(state.dialog)),
              Stream.runHead
            ),
            kind === "removal",
            kind === "removal" ? failure : undefined
          ),
          Option.isNone
        )
      ),
    removedWith: (context, scope, removes) => {
      removers.set(context, { scope, removes })
    },
    connected,
    attach: (adapter, claims = BoundedAdapter.make(adapter).claims) =>
      Effect.sync(() => {
        handoffClaims = claims
        Deferred.doneUnsafe(connected, Effect.succeed(adapter))
      }),
    closeApart: (page, options) =>
      Effect.flatMap(
        Deferred.await(connected),
        (adapter) => Effect.forkIn(adapter.closePage(page, options), modelScope)
      ),
    closesIn: (scope) => Effect.asVoid(sharedIn(scope)),
    creating: (scope, what) =>
      Effect.sync(() => {
        const started = clock.now()
        return Effect.fnUntraced(function*(cleanup: Fiber.Fiber<void>) {
          // Before this one's, so the wait for those handed on runs after it
          const shared = yield* sharedIn(scope)
          // The finalizer runs with the closing fiber's context: the wait keeps the creator's budget and logger
          const context = yield* Effect.context<never>()
          // A scope of this wait's own, so that it leaves `scope` once there is nothing to wait for
          const waiting = yield* Scope.fork(scope)
          yield* Scope.addFinalizer(
            waiting,
            Effect.gen(function*() {
              if (cleanup.pollUnsafe() !== undefined) return
              const began = releasing(shared)
              const { budget } = yield* Operation.budget
              const from = started > began ? started : began
              const deadline = (from + Duration.toMillis(budget) * 1e6) as MonotonicInstant.MonotonicInstant
              const wait = awaitCleanup(cleanup, what, deadline)
              // The cleanup is under way, so nothing later has to wait for it: it is handed on, to be waited for with
              // the others. Once that wait has started, as when the scope's closing interrupted the creation, it is here
              if (shared.waiting) return yield* wait
              // Started now, so that it warns and gives up on time whenever it is waited for
              const apart = yield* Effect.forkDetach(wait, { startImmediately: true })
              shared.handedOn.push(Fiber.join(apart))
            }).pipe(Operation.detached, onClock, Effect.provideContext(context))
          )
          yield* Fiber.await(cleanup).pipe(
            Effect.andThen(Scope.close(waiting, Exit.void)),
            Effect.forkIn(modelScope)
          )
        })
      }),
    holdContext: Effect.fnUntraced(function*(scope: Scope.Scope) {
      // Before anything of the context's, so the wait for those handed on runs after it
      const shared = yield* sharedIn(scope)
      const held = yield* Scope.fork(scope)
      // Done once the context's scope has closed, or its removal has given up
      const moved = yield* Deferred.make<void>()
      // Added after the fork, so it runs before the fork's own finalizer, which then finds the scope closed
      const acquired = Scope.addFinalizerExit(
        scope,
        Effect.fnUntraced(function*(exit) {
          releasing(shared)
          // In a fiber of its own, which carries on with what follows the removal once its wait is handed on
          const closing = yield* Scope.close(held, exit).pipe(
            Effect.ensuring(Deferred.succeed(moved, undefined)),
            Effect.forkDetach({ startImmediately: true, uninterruptible: true })
          )
          if (!shared.gaveUp) yield* Deferred.await(moved)
          if (shared.gaveUp && !shared.waiting) shared.handedOn.push(Fiber.join(closing))
          else yield* Fiber.join(closing)
        })
      )
      return {
        scope: held,
        acquired,
        gaveUp: () => {
          shared.gaveUp = true
          Deferred.doneUnsafe(moved, Effect.void)
        }
      }
    }),
    release: Effect.fnUntraced(
      function*(page: Model.PageEntry, by?: Scope.Scope) {
        const state = yield* page.state.get
        if (state.status._tag === "Closed") return
        if (by !== undefined && !Option.exists(state.owner, (owner) => owner === by)) return
        const adapter = yield* Deferred.await(connected)
        if (handoffClaims !== undefined && Option.exists(state.owner, Handoff.leavesOpen)) {
          return yield* Handoff.dismiss(page, handoffClaims)
        }
        // Its context is removed when this same scope closes, right after: that closes the page with it
        const remover = removers.get(page.contextEntry)
        if (by !== undefined && remover !== undefined && remover.scope === by && remover.removes()) {
          const pending = skipped.get(page.contextEntry) ?? new Set()
          pending.add(page)
          skipped.set(page.contextEntry, pending)
          return
        }
        const shared = by === undefined ? undefined : releases.get(by)
        if (shared !== undefined) releasing(shared)
        const sent = yield* sendClose(adapter, page)
        // With its own release's budget and logger, and the browser's clock, whenever it runs
        const context = yield* Effect.context<never>()
        if (shared !== undefined && shared.gaveUp && !shared.waiting) {
          shared.handedOn.push(
            awaitPage(sent, page, {
              after: "its scope released its pages",
              of: "its scope releasing its pages"
            }).pipe(Effect.provideContext(context))
          )
        } else if ((yield* awaitPage(sent, page)) && shared !== undefined) {
          shared.gaveUp = true
        }
      },
      // Cleanup: its budget is its own, never the deadline of the operation whose scope it finalizes
      Operation.detached,
      onClock
    ),
    remove: Effect.fnUntraced(
      function*(context: Model.ContextEntry, gaveUp: () => void = () => {}) {
        if (Option.isSome(yield* Deferred.poll(context.closed))) return
        const adapter = yield* Deferred.await(connected)
        const sent = yield* Effect.forkIn(adapter.removeUserContext(context.id), modelScope)
        const unheard = yield* awaitEnd(sent, context.closed, {
          target: `Context ${context.id}`,
          annotation: ["browser.context.id", context.id],
          doing: "is still being removed",
          wait: "removal",
          what: "context",
          command: "remove",
          undone: "wasn't removed",
          remaining: () => {
            // Its pages end first, each as the browser reports it, and the context once they all have
            const open = context.state.getUnsafe().pages
            return open.length === 0
              ? "the context hasn't ended"
              : open.length === 1
              ? `its page ${listed(open)} hasn't ended`
              : `its pages ${listed(open)} haven't ended`
          }
        })
        if (unheard) gaveUp()
        // The removal didn't end the context: its pages, left for it to close, are closed as ever, all at once so that
        // a browser that answers nothing holds this for one budget, not one per page
        if (Option.isNone(yield* Deferred.poll(context.closed))) {
          yield* Effect.forEach(
            skipped.get(context) ?? [],
            (page) =>
              Effect.flatMap(
                page.state.get,
                (state) =>
                  state.status._tag === "Closed"
                    ? Effect.void
                    : Effect.map(closing(adapter, page), (unheard) => {
                      if (unheard) gaveUp()
                    })
              ),
            { concurrency: "unbounded", discard: true }
          )
        }
        skipped.delete(context)
      },
      // Cleanup, as a release is
      Operation.detached,
      onClock
    )
  }
  return ownership
})
