/** Scoped page-local overlay dispatch; never entered by pages that have not registered a handler. */
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as References from "effect/References"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Tracer from "effect/Tracer"
import * as Deadline from "../Deadline.ts"
import type * as Declaration from "../Declaration.ts"
import type * as Locator from "../Locator.ts"
import * as Page from "../Page.ts"
import * as Reason from "../Reason.ts"
import * as Target from "../Target.ts"
import * as Access from "./access.ts"
import * as BrowserClock from "./browserClock.ts"
import * as Execution from "./execution.ts"
import * as ExpectImpl from "./expect.ts"
import * as Handles from "./handles.ts"
import { LocatorImpl } from "./locator.ts"
import type { Owner } from "./locatorOwner.ts"
import type * as Model from "./model.ts"
import * as Operation from "./operation.ts"
import * as Recorders from "./recorders.ts"
import * as Redaction from "./redaction.ts"
import * as Runtime from "./runtime.ts"

const Suppressed = Context.Reference<boolean>("@usestrider/browser/LocatorHandlers/Suppressed", {
  defaultValue: () => false
})
interface Entry {
  readonly locator: LocatorImpl
  readonly pageGrant: Owner["grant"]
  readonly closed: Deferred.Deferred<void>
  callback: (() => Effect.Effect<void, unknown>) | undefined
  remaining: number
  stopped: boolean
  done: Deferred.Deferred<void> | undefined
  invokingFiber: Fiber.Fiber<unknown, unknown> | undefined
  readonly noWaitAfter: boolean
}
interface State {
  readonly entries: Set<Entry>
  readonly serial: Semaphore.Semaphore
  /** The `noWaitAfter` entries run in each action attempt, or in an expectation's current check. */
  readonly serviced: WeakMap<object, Serviced>
  running: number
  busy: boolean
}
/**
 * The `noWaitAfter` entries run since a boundary: an expectation's check, numbered where the expectation counts
 * them, or, in the engine's rounds, the end of the check after the one a handler ran before.
 */
interface Serviced {
  readonly entries: Set<Entry>
  check: number | undefined
  /** Whether the last call let a check run, so the next call comes after one that completed. */
  passed: boolean
}
/**
 * Where `check` is: an action's attempt, whose checks run a `noWaitAfter` entry once; an expectation's check by
 * number; or, without either, an expectation's checks in the engine, each servicing call after the first.
 */
type Boundary = { readonly attempt: object } | { readonly check: number } | undefined
const servicedFor = (state: State, record: Operation.Record, boundary: Boundary): Serviced => {
  const key = boundary !== undefined && "attempt" in boundary ? boundary.attempt : record
  const check = boundary !== undefined && "check" in boundary ? boundary.check : undefined
  let serviced = state.serviced.get(key)
  if (serviced === undefined) {
    state.serviced.set(key, serviced = { entries: new Set(), check, passed: false })
    return serviced
  }
  if (key === record && (check === undefined ? serviced.passed : serviced.check !== check)) serviced.entries.clear()
  serviced.check = check
  serviced.passed = false
  return serviced
}
const states = new WeakMap<Model.PageEntry, State>()
const restore = (page: Model.PageEntry, state: State) => {
  if (states.get(page) === state && state.entries.size === 0 && state.running === 0 && !state.busy) {
    Execution.handleWith(page, undefined)
    states.delete(page)
  }
}
const failureHint = (error: unknown): string => {
  try {
    if (typeof error === "string") return error
    if (error instanceof Error) {
      const message: unknown = error.message
      if (typeof message === "string") return message
    }
  } catch {
    // Reading user-defined error properties can itself throw; the original typed value still belongs to the failure.
  }
  return "Inspect error for the original callback failure"
}
const asFailure = (failure: Runtime.SendFailure): Execution.Failure => failure
const unexpectedTrigger = (entry: Entry, answer: string): Execution.Failure => ({
  _tag: "Reason",
  reason: Redaction.presetReason((preset) =>
    new Reason.BackendFailure({
      kind: "IncompatibleResponse",
      method: "Page.addLocatorHandler",
      hint: `Trigger ${entry.locator.diagnosticDescription[preset]} returned ${answer}`
    })
  )
})
const probe = Effect.fnUntraced(function*(entry: Entry, record: Operation.Record, final: boolean) {
  yield* Access.check(entry.pageGrant)
  yield* Access.check(entry.locator.owner.grant)
  if (final) {
    const answer = yield* Runtime.sendAction(
      entry.locator.owner.runtime,
      entry.locator.owner.page,
      {
        op: "visible",
        steps: entry.locator.steps
      },
      record.id,
      record.budget.at,
      true
    ).pipe(Effect.mapError(asFailure))
    if ("_tag" in answer) return "navigating" as const
    if (answer.response._tag === "Visible") return answer.response.visible
    return yield* Effect.fail(unexpectedTrigger(entry, answer.response._tag))
  }
  const response = yield* Runtime.send(
    entry.locator.owner.runtime,
    entry.locator.owner.page,
    {
      op: "visible",
      steps: entry.locator.steps
    },
    record.id,
    record.budget.at
  ).pipe(Effect.mapError(asFailure))
  if (response._tag === "Visible") return response.visible
  return yield* Effect.fail(unexpectedTrigger(entry, response._tag))
})
/** How `check` reports the operation's deadline passing in a wait of its own: an action's `Timeout`, as it is. */
type Expiry = (timeout: Deadline.Timeout) => Execution.Failure
const asTimeout: Expiry = (timeout) => timeout
/**
 * An expectation's: as the deadline cutting a check, which ends it with what it observed, apart from a callback's
 * own `Timeout`, which passes through.
 */
const asDeadline: Expiry = (timeout) => ({ _tag: "Deadline", error: timeout })

/**
 * `self`, bounded by the operation's deadline, whose expiry is reported as `expiry` says. A callback that inherits
 * the deadline runs out of it at the same instant: its `Timeout` then is the deadline's, whichever timer fired first;
 * a callback's shorter deadline of its own is its own.
 */
const bounded = <A, R>(
  record: Operation.Record,
  self: Effect.Effect<A, Execution.Failure, R>,
  hint: () => Operation.TimeoutHint,
  expiry: Expiry
): Effect.Effect<A, Execution.Failure, R> =>
  record.bound(Effect.mapError(self, (failure) => ({ failure })), hint).pipe(
    Effect.mapError((error) =>
      Deadline.isTimeout(error)
        ? record.pendingNavigation !== undefined
          ? { _tag: "Deadline", hint: record.pendingNavigation, pendingNavigation: true }
          : expiry(error)
        : error.failure._tag === "Timeout" && record.left() <= 0
        ? expiry(error.failure)
        : error.failure
    )
  )

/**
 * Runs the handler of each visible trigger before a check. A `noWaitAfter` entry runs at most once an action
 * attempt, and once an expectation's check: the checks after it in the same attempt, its last among them, neither
 * probe its trigger nor run it again, so a trigger that stays visible doesn't hold the action back, and the
 * expectation's check after it completes before its trigger is probed again.
 */
const check = (
  state: State,
  final: boolean,
  expiry: Expiry,
  boundary: Boundary
): Effect.Effect<"continue" | "invalidate" | "restart", Execution.Failure> =>
  Effect.gen(function*() {
    if (final && state.busy) return "restart" as const
    const record = yield* Operation.record
    const work = Effect.gen(function*() {
      let invoked = false
      const current = servicedFor(state, record, boundary)
      const serviced = current.entries
      for (const entry of state.entries) {
        if (entry.remaining <= 0 || entry.callback === undefined) continue
        if (entry.noWaitAfter && serviced.has(entry)) continue
        const visible = yield* probe(entry, record, final)
        if (visible === "navigating") return "restart" as const
        if (!visible) continue
        if (final) return "restart" as const
        const callback = entry.callback
        if (callback === undefined || !state.entries.has(entry)) continue
        entry.remaining--
        if (entry.remaining === 0) {
          state.entries.delete(entry)
          entry.callback = undefined
        }
        serviced.add(entry)
        invoked = true
        record.handlerRuns++
        state.busy = true
        const done = yield* Deferred.make<void>()
        entry.done = done
        const trigger = entry.locator.diagnosticDescription
        const preset = Redaction.presetNow()
        const hintFor = (format: (description: string) => string): Operation.TimeoutHint => ({
          preset,
          values: { local: format(trigger.local), strict: format(trigger.strict) }
        })
        const callbackHint = hintFor((description) => `Waiting for the locator handler callback for ${description}`)
        const hiddenHint = hintFor((description) =>
          `Waiting for the locator handler trigger ${description} to disappear`
        )
        const runCallback = Effect.gen(function*() {
          entry.invokingFiber = Fiber.getCurrent()
          if (entry.stopped) return yield* Effect.interrupt
          yield* Access.check(entry.pageGrant)
          yield* Access.check(entry.locator.owner.grant)
          yield* callback().pipe(Effect.catch((error) => {
            if (Deadline.isTimeout(error) || Target.isTargetGone(error)) return Effect.fail(error)
            const hint = failureHint(error)
            return Effect.fail<Execution.Failure>({
              _tag: "Reason",
              reason: Redaction.presetReason((preset) =>
                new Reason.LocatorHandlerFailed({
                  error,
                  trigger: trigger[preset],
                  hint: Redaction.locatorDescription(Redaction.errorMessage(error, hint, preset), preset)
                })
              )
            })
          }))
        })
        const hiddenExpiry = (): Execution.Failure =>
          record.pendingNavigation !== undefined
            ? { _tag: "Deadline", hint: record.pendingNavigation, pendingNavigation: true }
            : expiry(record.timeout(hiddenHint))
        const hidden = Effect.gen(function*() {
          while (true) {
            yield* Access.check(entry.pageGrant)
            yield* Access.check(entry.locator.owner.grant)
            if (record.left() <= 0) return yield* Effect.fail(hiddenExpiry())
            const response = yield* Runtime.send(
              entry.locator.owner.runtime,
              entry.locator.owner.page,
              {
                op: "expect",
                steps: entry.locator.steps,
                expectation: { _tag: "Hidden" },
                cap: Runtime.roundCap(record.left())
              },
              record.id,
              record.budget.at
            ).pipe(Effect.mapError((failure) =>
              failure._tag === "Deadline" && failure.pendingNavigation !== true &&
                record.pendingNavigation === undefined
                ? hiddenExpiry()
                : failure
            ))
            if (record.left() <= 0) return yield* Effect.fail(hiddenExpiry())
            if (response._tag === "Expected" && response.passed) return
          }
        })
        yield* Effect.gen(function*() {
          yield* bounded(record, runCallback, () => callbackHint, expiry).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                if (Exit.hasInterrupts(exit) && !entry.stopped && record.left() <= 0) record.handlerHint = callbackHint
              })
            )
          )
          if (entry.stopped) return yield* Effect.interrupt
          if (entry.noWaitAfter) return
          // The cooperative deadline can interrupt this wait before its own timer fires.
          yield* bounded(record, hidden, () => hiddenHint, expiry).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                const byDeadline = Exit.isFailure(exit) && (
                  Exit.hasInterrupts(exit)
                    ? !entry.stopped && record.left() <= 0
                    : Option.exists(
                      Exit.findErrorOption(exit),
                      (error) => error._tag === "Timeout" || error._tag === "Deadline"
                    )
                )
                if (byDeadline) {
                  record.handlerWait = trigger
                  record.handlerHint = hiddenHint
                }
              })
            )
          )
        }).pipe(
          Effect.provideService(Suppressed, true),
          Effect.raceFirst(Deferred.await(entry.closed).pipe(Effect.andThen(Effect.interrupt))),
          Effect.ensuring(Effect.sync(() => {
            state.busy = false
          })),
          Effect.ensuring(Effect.andThen(
            Deferred.succeed(done, undefined),
            Effect.sync(() => {
              entry.done = undefined
              entry.invokingFiber = undefined
            })
          ))
        )
        if (entry.stopped) return yield* Effect.interrupt
      }
      if (invoked) return "invalidate" as const
      current.passed = true
      return "continue" as const
    })
    // Never queue behind a callback while holding the input permit: that callback may need input itself.
    const available = yield* state.serial.withPermitsIfAvailable(1)(work)
    if (Option.isSome(available)) return available.value
    if (final) return "restart" as const
    const permitHint = Option.some("Waiting for another locator handler")
    return yield* Effect.scoped(Effect.gen(function*() {
      yield* bounded(record, state.serial.takeScoped(1), () => permitHint, expiry).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            if (record.left() <= 0) record.handlerHint = permitHint
          })
        )
      )
      return yield* work
    }))
  })

const activate = (page: Model.PageEntry, state: State) => {
  const managed = Effect.fnUntraced(function*<A>(self: Effect.Effect<A, Execution.Failure>) {
    state.running++
    return yield* self.pipe(Effect.ensuring(Effect.sync(() => {
      state.running--
      restore(page, state)
    })))
  })
  const dispatch = Effect.fnUntraced(
    function*<A>(self: Effect.Effect<A, Execution.Failure>, ordinary: Effect.Effect<A, Execution.Failure>) {
      if (yield* Effect.service(Suppressed)) return yield* ordinary
      return yield* managed(self)
    }
  )
  Execution.handleWith(page, {
    url: Effect.fnUntraced(function*(
      page: Page.ReadonlyPage,
      expected: string | RegExp,
      options?: ExpectImpl.URLOptions | undefined
    ) {
      if (yield* Effect.service(Suppressed)) return yield* ExpectImpl.watchURL(page, expected, options)
      return yield* ExpectImpl.handlerURL(page, expected, options, (request, record) =>
        managed(
          Runtime.sendCooperative<Execution.Failure, never>(
            Handles.page(page).runtime,
            Handles.page(page).entry,
            request,
            record.id,
            record.budget.at,
            (_route, last) => check(state, last, asDeadline, undefined)
          ).pipe(
            Effect.flatMap((answer) =>
              "_tag" in answer ? Effect.die("URL assertion unexpectedly restarted") : Effect.succeed(answer.response)
            )
          )
        ))
    }),
    action: (runtime, target, request, id, at, final, attempt, held) =>
      dispatch(
        Runtime.sendCooperative<Execution.Failure, never>(
          runtime,
          target,
          request,
          id,
          at,
          (_route, last) => check(state, last, asTimeout, attempt === undefined ? undefined : { attempt }),
          {
            final: final === true,
            held
          }
        ),
        Runtime.sendAction(runtime, target, request, id, at, final === true, held)
      ),
    expect: (runtime, target, request, id, at) =>
      dispatch(
        Runtime.sendCooperative<Execution.Failure, never>(
          runtime,
          target,
          request,
          id,
          at,
          (_route, last) => check(state, last, asDeadline, undefined)
        ).pipe(
          Effect.flatMap((answer) =>
            "_tag" in answer ? Effect.die("Assertion unexpectedly restarted") : Effect.succeed(answer.response)
          )
        ),
        Runtime.send(runtime, target, request, id, at)
      ),
    handle: (number) =>
      dispatch(
        Effect.map(check(state, false, asDeadline, { check: number }), (outcome) => outcome === "invalidate"),
        Effect.succeed(false)
      ),
    handlers: true,
    beforeCheck: (number) =>
      dispatch(check(state, false, asDeadline, { check: number }).pipe(Effect.asVoid), Effect.void)
  })
}

// Keep captured services in a separate lexical environment: a retained remove handle must not retain them.
const captureCallback =
  <E, R>(
    handler: (locator: Locator.Locator) => Effect.Effect<void, E, R>,
    locator: Locator.Locator,
    services: Context.Context<R>
  ): () => Effect.Effect<void, unknown> =>
  () =>
    Effect.contextWith((current: Context.Context<never>) =>
      Effect.provideContext(Effect.suspend(() => handler(locator)), Context.merge(current, services))
    )

export const add = Effect.fnUntraced(function*<E, R>(
  owner: Owner,
  locator: Locator.Locator,
  handler: (locator: Locator.Locator) => Effect.Effect<void, E, R>,
  options?: { readonly times?: number | undefined; readonly noWaitAfter?: boolean | undefined }
) {
  yield* Access.check(owner.grant)
  const record = yield* Operation.record
  if (
    !(locator instanceof LocatorImpl) || locator.owner.page !== owner.page || locator.owner.runtime !== owner.runtime
  ) {
    return yield* Effect.fail(
      new Page.PageError({
        operation: "Page.addLocatorHandler",
        reason: new Reason.InvalidInput({
          input: "locator",
          expected: "a locator from this exact page and connection",
          hint: "Create the trigger through this page"
        }),
        diagnostics: Operation.diagnostics(record.id)
      })
    )
  }
  yield* Access.check(locator.owner.grant)
  const times = options?.times ?? Infinity
  if (options?.times !== undefined && (!Number.isSafeInteger(times) || times <= 0)) {
    return yield* Effect.fail(
      new Page.PageError({
        operation: "Page.addLocatorHandler",
        reason: new Reason.InvalidInput({
          input: "times",
          expected: "a positive safe integer",
          hint: "Omit times for unlimited invocations"
        }),
        diagnostics: Operation.diagnostics(record.id)
      })
    )
  }
  const captured = Context.omit(
    Context.Service<unknown, unknown>(Operation.CurrentKey),
    Deadline.CurrentDeadline,
    BrowserClock.CurrentClock,
    Tracer.ParentSpan,
    References.CurrentStackFrame,
    Recorders.CurrentSubject,
    Suppressed
  )(yield* Effect.context<R>())
  const entry: Entry = {
    locator,
    pageGrant: owner.grant,
    closed: yield* Deferred.make<void>(),
    remaining: times,
    stopped: false,
    done: undefined,
    invokingFiber: undefined,
    noWaitAfter: options?.noWaitAfter === true,
    callback: captureCallback(handler, locator, captured as Context.Context<R>)
  }
  const page = owner.page
  let state = states.get(page)
  if (state === undefined) {
    state = {
      entries: new Set(),
      serial: yield* Semaphore.make(1),
      running: 0,
      busy: false,
      serviced: new WeakMap()
    }
  }
  const registry = state
  const remove = Effect.sync(() => {
    registry.entries.delete(entry)
    entry.callback = undefined
    restore(page, registry)
  })
  const close = Effect.gen(function*() {
    entry.stopped = true
    yield* remove
    yield* Deferred.succeed(entry.closed, undefined)
    // A callback closing its own registration scope cannot join itself; its return is interrupted above.
    if (entry.done !== undefined && entry.invokingFiber !== Fiber.getCurrent()) yield* Deferred.await(entry.done)
  })
  // This finalizer needs no caller services; Effect.addFinalizer would capture the entire registration context.
  yield* Scope.addFinalizer(yield* Effect.scope, close)
  if (Option.isSome(owner.grant)) yield* owner.grant.value.onRelease(close)
  if (Option.isSome(locator.owner.grant)) yield* locator.owner.grant.value.onRelease(close)
  yield* Effect.sync(() => {
    if (entry.callback === undefined) return
    registry.entries.add(entry)
    states.set(page, registry)
    activate(page, registry)
  })
  const watcher = yield* Runtime.pageEnded(page).pipe(
    Effect.ignore,
    Effect.andThen(close),
    Operation.detached,
    Effect.forkScoped
  )
  const registration: Declaration.Registration = {
    remove: Effect.andThen(remove, Fiber.interrupt(watcher)).pipe(Effect.asVoid)
  }
  return registration
}, Operation.named("Page.addLocatorHandler"))
