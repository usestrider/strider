/**
 * A page's release and a context's removal: each done once its target ends, whether or not the browser has answered
 * the command, under a budget of its own; each warns halfway through naming what it waits on, and the command it
 * sends runs to its own end. A target that ended already, as everything has once the connection is lost, isn't
 * waited for.
 */
import { assert, describe, it } from "@effect/vitest"
import { Deadline, type Reason, WebSocketRoute } from "@usestrider/browser"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { TestClock } from "effect/testing"
import * as Adapter from "../src/internal/adapter.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Cleanup from "../src/internal/declarationCleanup.ts"
import type * as Model from "../src/internal/model.ts"
import * as Operation from "../src/internal/operation.ts"
import * as Ownership from "../src/internal/ownership.ts"
import * as Readable from "../src/internal/readable.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import * as Target from "../src/Target.ts"
import type * as UserContext from "../src/UserContext.ts"

const id = "page-1" as Target.NavigableId

const withClock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(
    Clock.Clock,
    (clock) => effect.pipe(Effect.provideService(BrowserClock.CurrentClock, BrowserClock.fromClock(clock)))
  )

/** An open page, owned by nobody in particular, with only what a release reads. */
const openPage = Effect.gen(function*() {
  const state = yield* SubscriptionRef.make({ status: { _tag: "Open" }, owner: Option.none() })
  const closed = yield* Deferred.make<Target.CloseReason>()
  return { id, state: Readable.of(state), closed } as unknown as Model.PageEntry
})

/** An open context with `pages` open in it, with only what a removal reads. */
const openContext = Effect.fnUntraced(function*(pages: ReadonlyArray<string>) {
  const state = yield* SubscriptionRef.make({ pages: pages.map((page) => ({ id: page })), closed: Option.none() })
  const closed = yield* Deferred.make<Target.CloseReason>()
  return { id: "U2" as UserContext.Id, state: Readable.of(state), closed } as unknown as Model.ContextEntry
})

/**
 * Runs what `run` asks of ownership over an adapter of only `adapter`'s methods, on the test clock, collecting the
 * warnings logged; the test drives it with `TestClock.adjust`.
 */
const running = Effect.fnUntraced(function*<E>(
  adapter: Partial<Adapter.AdapterConnection>,
  run: (ownership: Ownership.Ownership) => Effect.Effect<void, E>
) {
  const warnings: Array<string> = []
  const logger = Logger.make((options) => {
    if (options.logLevel === "Warn") warnings.push((options.message as ReadonlyArray<string>).join(" "))
  })
  const ownership = yield* withClock(Ownership.make())
  yield* ownership.attach(adapter as Adapter.AdapterConnection)
  const fiber = yield* run(ownership).pipe(
    Effect.provideService(BrowserClock.CurrentClock, BrowserClock.fromClock(yield* Clock.Clock)),
    Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
    Effect.forkChild({ startImmediately: true })
  )
  return { fiber, warnings }
})

type Wrap = (effect: Effect.Effect<void>) => Effect.Effect<void, Reason.InvalidInput>

/** Releases a page through an adapter whose `closePage` is `closePage`. */
const releasing = Effect.fnUntraced(function*(
  closePage: Adapter.AdapterConnection["closePage"],
  wrap: Wrap = (release) => release
) {
  const page = yield* openPage
  const { fiber, warnings } = yield* running({ closePage }, (ownership) => wrap(ownership.release(page)))
  return { page, release: fiber, warnings }
})

/** Removes a context with `pages` open through an adapter whose `removeUserContext` is `removeUserContext`. */
const removing = Effect.fnUntraced(function*(
  removeUserContext: Adapter.AdapterConnection["removeUserContext"],
  options: { readonly pages?: ReadonlyArray<string>; readonly wrap?: Wrap } = {}
) {
  const context = yield* openContext(options.pages ?? [])
  const { fiber, warnings } = yield* running(
    { removeUserContext },
    (ownership) => (options.wrap ?? ((removal) => removal))(ownership.remove(context))
  )
  return { context, removal: fiber, warnings }
})

const ends = (page: Model.PageEntry) => Deferred.succeed(page.closed, new Target.PageClosed({ by: "command" }))

const removed = (context: Model.ContextEntry) => Deferred.succeed(context.closed, new Target.UserContextRemoved({}))

const refusal = new Adapter.AdapterError({
  reason: { _tag: "Unsupported", capability: "close", hint: "refused in the test" }
})

/** The failure of a command whose connection was lost. */
const lost = new Adapter.AdapterError({
  reason: {
    _tag: "Protocol",
    error: new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "connectionLost" }) })
  }
})

/** The failure of a command that got no reply within its 30 s. */
const noReply = new Adapter.AdapterError({
  reason: {
    _tag: "Protocol",
    error: new Protocol.ProtocolError({
      reason: new Protocol.NoReply({ method: "Target.closeTarget", timeout: Duration.seconds(30) })
    })
  }
})

describe("Ownership.release", () => {
  it.effect("is done once the page ends, though the browser never answers the close, which it doesn't cut short", () =>
    Effect.gen(function*() {
      const interrupted = yield* Deferred.make<void>()
      const { page, release, warnings } = yield* releasing(() =>
        Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)))
      )
      yield* TestClock.adjust("14 seconds")
      assert.deepStrictEqual(warnings, [])
      yield* TestClock.adjust("1 second")
      assert.deepStrictEqual(warnings, [
        "Page page-1 is still closing after 15s: the browser hasn't answered the command to close it; its release " +
        "waits up to 30s for the page to end"
      ])
      assert.isUndefined(release.pollUnsafe())
      yield* ends(page)
      yield* Fiber.join(release)
      assert.isFalse(yield* Deferred.isDone(interrupted))
      assert.strictEqual(warnings.length, 1)
    }).pipe(Effect.scoped))

  it.effect("is done at once when the page ends before the close is answered, with no warning", () =>
    Effect.gen(function*() {
      const reply = yield* Deferred.make<void>()
      const { page, release, warnings } = yield* releasing(() => Deferred.await(reply))
      yield* TestClock.adjust("1 second")
      yield* ends(page)
      yield* Fiber.join(release)
      assert.deepStrictEqual(warnings, [])
    }).pipe(Effect.scoped))

  it.effect("names the page's end as what it waits on once the close is answered, and stops at its budget", () =>
    Effect.gen(function*() {
      const { release, warnings } = yield* releasing(() => Effect.void)
      yield* TestClock.adjust("15 seconds")
      assert.deepStrictEqual(warnings, [
        "Page page-1 is still closing after 15s: the browser answered the command to close it, and the page hasn't " +
        "ended; its release waits up to 30s for the page to end"
      ])
      yield* TestClock.adjust("15 seconds")
      yield* Fiber.join(release)
      assert.deepStrictEqual(warnings.slice(1), [
        "Page page-1 didn't end within 30s of its release: the browser answered the command to close it, and the " +
        "page hasn't ended; its release stopped waiting"
      ])
    }).pipe(Effect.scoped))

  it.effect("stops waiting once the browser refuses the close, which nothing else will end, and says so", () =>
    Effect.gen(function*() {
      const { release, warnings } = yield* releasing(() => Effect.fail(refusal))
      yield* Fiber.join(release)
      assert.deepStrictEqual(warnings, [
        "Page page-1 wasn't closed: the browser refused the command to close it (Unsupported: close (refused in the " +
        "test))"
      ])
    }).pipe(Effect.scoped))

  it.effect("says the browser didn't answer a close that got no reply, not that it refused it", () =>
    Effect.gen(function*() {
      const { release, warnings } = yield* releasing(() => Effect.fail(noReply))
      yield* Fiber.join(release)
      assert.deepStrictEqual(warnings, [
        `Page page-1 wasn't closed: the browser didn't answer the command to close it (${noReply.message})`
      ])
    }).pipe(Effect.scoped))

  it.effect("stops without a word when the close fails because the connection is lost, whose loss ends the page", () =>
    Effect.gen(function*() {
      const { release, warnings } = yield* releasing(() => Effect.fail(lost))
      yield* Fiber.join(release)
      assert.deepStrictEqual(warnings, [])
    }).pipe(Effect.scoped))

  it.effect("waits under a budget of its own, not the deadline of the operation its finalizer was added in", () =>
    Effect.gen(function*() {
      const { page, release, warnings } = yield* releasing(() => Effect.void, Deadline.within("1 second"))
      yield* TestClock.adjust("2 seconds")
      assert.isUndefined(release.pollUnsafe())
      yield* ends(page)
      yield* Fiber.join(release)
      assert.deepStrictEqual(warnings, [])
    }).pipe(Effect.scoped))
})

describe("Ownership.remove", () => {
  it.effect("stops waiting at its budget, warning halfway and as it stops, and never cuts the removal short", () =>
    Effect.gen(function*() {
      const interrupted = yield* Deferred.make<void>()
      const { removal, warnings } = yield* removing(
        () => Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))),
        { pages: ["N1"] }
      )
      yield* TestClock.adjust("14 seconds")
      assert.deepStrictEqual(warnings, [])
      yield* TestClock.adjust("1 second")
      assert.deepStrictEqual(warnings, [
        "Context U2 is still being removed after 15s: the browser hasn't answered the command to remove it; its " +
        "removal waits up to 30s for the context to end"
      ])
      yield* TestClock.adjust("15 seconds")
      yield* Fiber.join(removal)
      assert.deepStrictEqual(warnings.slice(1), [
        "Context U2 didn't end within 30s of its removal: the browser hasn't answered the command to remove it; its " +
        "removal stopped waiting"
      ])
      assert.isFalse(yield* Deferred.isDone(interrupted))
    }).pipe(Effect.scoped))

  it.effect("names the pages that haven't ended once the browser has answered, and is done when the context ends", () =>
    Effect.gen(function*() {
      const { context, removal, warnings } = yield* removing(() => Effect.void, { pages: ["N1", "N2", "N3"] })
      yield* TestClock.adjust("15 seconds")
      assert.deepStrictEqual(warnings, [
        "Context U2 is still being removed after 15s: the browser answered the command to remove it, and its pages " +
        "N1, N2, and N3 haven't ended; its removal waits up to 30s for the context to end"
      ])
      yield* removed(context)
      yield* Fiber.join(removal)
      assert.strictEqual(warnings.length, 1)
    }).pipe(Effect.scoped))

  it.effect("is done at once when the context ends before the removal is answered, with no warning", () =>
    Effect.gen(function*() {
      const reply = yield* Deferred.make<void>()
      const { context, removal, warnings } = yield* removing(() => Deferred.await(reply))
      yield* TestClock.adjust("1 second")
      yield* removed(context)
      yield* Fiber.join(removal)
      assert.deepStrictEqual(warnings, [])
    }).pipe(Effect.scoped))

  it.effect("waits under a budget of its own, not the deadline of the operation its finalizer was added in", () =>
    Effect.gen(function*() {
      const { context, removal, warnings } = yield* removing(() => Effect.void, { wrap: Deadline.within("1 second") })
      yield* TestClock.adjust("2 seconds")
      assert.isUndefined(removal.pollUnsafe())
      yield* removed(context)
      yield* Fiber.join(removal)
      assert.deepStrictEqual(warnings, [])
    }).pipe(Effect.scoped))

  it.effect("sends nothing and waits for nothing once the context has ended, as it has when the connection is lost", () =>
    Effect.gen(function*() {
      let sent = 0
      const context = yield* openContext(["N1"])
      yield* Deferred.succeed(context.closed, new Target.ConnectionLost({}))
      const { fiber, warnings } = yield* running({
        removeUserContext: () => Effect.sync(() => void sent++)
      }, (ownership) => ownership.remove(context))
      yield* Fiber.join(fiber)
      assert.strictEqual(sent, 0)
      assert.deepStrictEqual(warnings, [])
    }).pipe(Effect.scoped))

  it.effect("stops without a word when the removal fails because the connection is lost", () =>
    Effect.gen(function*() {
      const { removal, warnings } = yield* removing(() => Effect.fail(lost), { pages: ["N1"] })
      yield* Fiber.join(removal)
      assert.deepStrictEqual(warnings, [])
    }).pipe(Effect.scoped))

  it.effect("says the browser didn't answer a removal that got no reply, not that it refused it", () =>
    Effect.gen(function*() {
      const { removal, warnings } = yield* removing(() => Effect.fail(noReply))
      yield* Fiber.join(removal)
      assert.deepStrictEqual(warnings, [
        `Context U2 wasn't removed: the browser didn't answer the command to remove it (${noReply.message})`
      ])
    }).pipe(Effect.scoped))

  it.effect("stops waiting once the browser refuses the removal, and says so", () =>
    Effect.gen(function*() {
      const { removal, warnings } = yield* removing(() => Effect.fail(refusal))
      yield* Fiber.join(removal)
      assert.deepStrictEqual(warnings, [
        "Context U2 wasn't removed: the browser refused the command to remove it (Unsupported: close (refused in " +
        "the test))"
      ])
    }).pipe(Effect.scoped))
})

/** Lets the commands the model's scope runs on their own fibers go out. */
const settle = Effect.forEach([1, 2, 3, 4, 5], () => Effect.yieldNow, { discard: true })

describe("A context removed with the scope that released its pages", () => {
  /** A context with `count` pages in it, owned by `owner`, with `adapter`'s commands counted. */
  const setup = Effect.fnUntraced(function*(
    removes: () => boolean,
    count = 2,
    removeUserContext: Adapter.AdapterConnection["removeUserContext"] = () => Effect.void,
    closePage: () => Effect.Effect<void> = () => Effect.void
  ) {
    const owner = yield* Scope.make()
    const context = yield* openContext([])
    const sent: Array<string> = []
    const pages = yield* Effect.forEach(Array.from({ length: count }), (_, index) =>
      Effect.gen(function*() {
        const state = yield* SubscriptionRef.make({ status: { _tag: "Open" }, owner: Option.some(owner) })
        const closed = yield* Deferred.make<Target.CloseReason>()
        return {
          id: `page-${index}`,
          state: Readable.of(state),
          closed,
          contextEntry: context
        } as unknown as Model.PageEntry
      }))
    const ownership = yield* withClock(Ownership.make())
    yield* ownership.attach({
      closePage: (page: string) =>
        Effect.sync(() => void sent.push(`closePage ${page}`)).pipe(Effect.andThen(closePage())),
      removeUserContext: (...args: Parameters<Adapter.AdapterConnection["removeUserContext"]>) =>
        Effect.sync(() => void sent.push("removeUserContext")).pipe(Effect.andThen(removeUserContext(...args)))
    } as unknown as Adapter.AdapterConnection)
    ownership.removedWith(context, owner, removes)
    return { owner, context, pages, ownership, sent }
  })

  it.effect("closes no page of it, a popup included, since the removal does", () =>
    Effect.gen(function*() {
      const { owner, context, pages, ownership, sent } = yield* setup(() => true)
      // The opener, and a popup it opened: both owned by the scope
      for (const page of pages) yield* ownership.release(page, owner)
      assert.deepStrictEqual(sent, [])
      const removal = yield* ownership.remove(context).pipe(Effect.forkChild({ startImmediately: true }))
      yield* removed(context)
      yield* Fiber.join(removal)
      yield* settle
      assert.deepStrictEqual(sent, ["removeUserContext"])
    }).pipe(Effect.scoped, withClock))

  it.effect("still closes a page its own scope released when another scope owns the context", () =>
    Effect.gen(function*() {
      const { pages, ownership, sent } = yield* setup(() => true, 1)
      const other = yield* Scope.make()
      const state = yield* SubscriptionRef.make({ status: { _tag: "Open" }, owner: Option.some(other) })
      const page = { ...pages[0]!, state: Readable.of(state) } as unknown as Model.PageEntry
      const release = yield* ownership.release(page, other).pipe(Effect.forkChild({ startImmediately: true }))
      yield* ends(page)
      yield* Fiber.join(release)
      yield* settle
      assert.deepStrictEqual(sent, ["closePage page-0"])
    }).pipe(Effect.scoped, withClock))

  it.effect("still closes a page when the context isn't to be removed, or when nothing says which scope releases", () =>
    Effect.gen(function*() {
      for (const mode of ["kept", "unowned"] as const) {
        const { owner, pages, ownership, sent } = yield* setup(() => mode !== "kept", 1)
        const release = yield* ownership.release(pages[0]!, mode === "kept" ? owner : undefined).pipe(
          Effect.forkChild({ startImmediately: true })
        )
        yield* ends(pages[0]!)
        yield* Fiber.join(release)
        yield* settle
        assert.deepStrictEqual(sent, ["closePage page-0"], mode)
      }
    }).pipe(Effect.scoped, withClock))

  it.effect("closes the pages it left to the removal together when the browser refuses it, leaving the context usable", () =>
    Effect.gen(function*() {
      const { owner, context, pages, ownership, sent } = yield* setup(() => true, 2, () => Effect.fail(refusal))
      for (const page of pages) yield* ownership.release(page, owner)
      const removal = yield* ownership.remove(context).pipe(Effect.forkChild({ startImmediately: true }))
      yield* settle
      for (const page of pages) yield* ends(page)
      yield* Fiber.join(removal)
      yield* settle
      assert.deepStrictEqual(sent, ["removeUserContext", "closePage page-0", "closePage page-1"])
      assert.isFalse(yield* Deferred.isDone(context.closed), "the context did not end")
    }).pipe(Effect.scoped, withClock))

  it.effect("falls back after the removal budget with a fresh page budget, without interrupting the removal", () =>
    Effect.gen(function*() {
      const interrupted = yield* Deferred.make<void>()
      const { owner, context, pages, ownership, sent } = yield* setup(
        () => true,
        1,
        () => Effect.never.pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)))
      )
      yield* ownership.release(pages[0]!, owner)
      const removal = yield* ownership.remove(context).pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust("30 seconds")
      yield* settle
      assert.deepStrictEqual(sent, ["removeUserContext", "closePage page-0"])
      yield* TestClock.adjust("29 seconds")
      assert.isUndefined(removal.pollUnsafe(), "the fallback still waits under its own budget")
      yield* ends(pages[0]!)
      yield* Fiber.join(removal)
      assert.isFalse(yield* Deferred.isDone(interrupted))
      assert.isFalse(yield* Deferred.isDone(context.closed))
    }).pipe(Effect.scoped, withClock))

  it.effect("closes the pages of a removal never answered all under one budget, not one after another", () =>
    Effect.gen(function*() {
      const { owner, context, pages, ownership, sent } = yield* setup(
        () => true,
        3,
        () => Effect.never,
        () => Effect.never
      )
      for (const page of pages) yield* ownership.release(page, owner)
      const removal = yield* ownership.remove(context).pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust("30 seconds")
      yield* settle
      assert.deepStrictEqual(sent, [
        "removeUserContext",
        "closePage page-0",
        "closePage page-1",
        "closePage page-2"
      ])
      yield* TestClock.adjust("30 seconds")
      yield* settle
      assert.isDefined(removal.pollUnsafe(), "the removal and its pages' closes take 60s in all")
    }).pipe(Effect.scoped, withClock))
})

/** How one page's close goes. */
type Close = (end: Effect.Effect<boolean>) => Effect.Effect<void, Adapter.AdapterError>

const hung: Close = () => Effect.never

/** Answers at once, and ends the page at once. */
const healthy: Close = (end) => Effect.asVoid(end)

/** Answers at once, and ends the page 3 s later. */
const slow: Close = (end) => Effect.sleep("3 seconds").pipe(Effect.andThen(end), Effect.forkDetach, Effect.asVoid)

const refused: Close = () => Effect.fail(refusal)

/** Fails for want of a reply after 30 s, as the protocol client fails a command. */
const unanswered: Close = () => Effect.sleep("30 seconds").pipe(Effect.andThen(Effect.fail(noReply)))

const ownedBy = (scope: Scope.Scope) => SubscriptionRef.make({ status: { _tag: "Open" }, owner: Option.some(scope) })

describe("Ownership.release of several pages in one scope", () => {
  /**
   * A scope with pages `page-0`, `page-1`, …, released in that order as it closes, their closes going as `closes`
   * says.
   */
  const setup = Effect.fnUntraced(function*(closes: ReadonlyArray<Close>, strategy?: "sequential" | "parallel") {
    const scope = yield* Scope.make(strategy)
    const sent: Array<string> = []
    const warnings: Array<string> = []
    const logger = Logger.make((options) => {
      if (options.logLevel === "Warn") warnings.push((options.message as ReadonlyArray<string>).join(" "))
    })
    const context = yield* openContext([])
    const byId = new Map<string, { readonly page: Model.PageEntry; readonly close: Close }>()
    const newPage = Effect.fnUntraced(function*(close: Close) {
      const state = yield* SubscriptionRef.make({ status: { _tag: "Open" }, owner: Option.some(scope) })
      const closed = yield* Deferred.make<Target.CloseReason>()
      const page = {
        id: `page-${byId.size}`,
        state: Readable.of(state),
        closed,
        contextEntry: context
      } as unknown as Model.PageEntry
      byId.set(page.id, { page, close })
      return page
    })
    const ownership = yield* withClock(Ownership.make())
    yield* ownership.attach({
      closePage: (id: string) =>
        Effect.suspend(() => {
          sent.push(id)
          const { close, page } = byId.get(id)!
          return close(ends(page))
        })
    } as unknown as Adapter.AdapterConnection)
    const inTest = <A, E>(self: Effect.Effect<A, E>) =>
      self.pipe(withClock, Effect.provideService(Logger.CurrentLoggers, new Set([logger])))
    const release = (page: Model.PageEntry) => inTest(ownership.release(page, scope))
    const pages = yield* Effect.forEach(closes, newPage)
    yield* ownership.closesIn(scope)
    // Last added runs first
    for (const page of [...pages].reverse()) yield* Scope.addFinalizer(scope, release(page))
    const close = Scope.close(scope, Exit.void).pipe(Effect.forkChild({ startImmediately: true }))
    return { scope, sent, warnings, ownership, newPage, release, close }
  })

  /** Moves the clock to `seconds` from where it is, in which `fiber` ends and not before. */
  const endsAfter = Effect.fnUntraced(function*(fiber: Fiber.Fiber<unknown, unknown>, seconds: number) {
    yield* TestClock.adjust(Duration.millis(seconds * 1000 - 1))
    yield* settle
    assert.isUndefined(fiber.pollUnsafe(), `done before ${seconds} s`)
    yield* TestClock.adjust("1 millis")
    yield* settle
    assert.isDefined(fiber.pollUnsafe(), `not done after ${seconds} s`)
  })

  it.effect("waits 60 s, not 30 s a page, for pages whose closes are never answered", () =>
    Effect.gen(function*() {
      const { close, sent, warnings } = yield* setup([hung, hung, hung])
      const fiber = yield* close
      yield* TestClock.adjust("30 seconds")
      yield* settle
      assert.deepStrictEqual(sent, ["page-0", "page-1", "page-2"])
      yield* TestClock.adjust("15 seconds")
      yield* endsAfter(fiber, 15)
      const waiting = "the browser hasn't answered the command to close it"
      assert.deepStrictEqual(warnings.slice(2), [
        ...["page-1", "page-2"].map((page) =>
          `Page ${page} is still closing 15s after its scope released its pages: ${waiting}; its release waits up ` +
          "to 30s from then for the page to end"
        ),
        ...["page-1", "page-2"].map((page) =>
          `Page ${page} didn't end within 30s of its scope releasing its pages: ${waiting}; its release stopped ` +
          "waiting"
        )
      ])
    }).pipe(Effect.scoped))

  it.effect("still waits for a healthy page after a hung one, and closes the scope only once it ends", () =>
    Effect.gen(function*() {
      const { close, warnings } = yield* setup([hung, slow])
      const fiber = yield* close
      yield* endsAfter(fiber, 33)
      assert.strictEqual(warnings.length, 2)
    }).pipe(Effect.scoped))

  it.effect("waits for the pages handed on all at once, a healthy one among hung ones with no warning", () =>
    Effect.gen(function*() {
      const { close, warnings } = yield* setup([hung, hung, healthy])
      const fiber = yield* close
      yield* endsAfter(fiber, 60)
      assert.isFalse(warnings.some((warning) => warning.includes("page-2")))
    }).pipe(Effect.scoped))

  it.effect("goes on waiting page by page after a refused close", () =>
    Effect.gen(function*() {
      const { close, sent } = yield* setup([refused, slow, slow])
      const fiber = yield* close
      yield* settle
      assert.deepStrictEqual(sent, ["page-0", "page-1"])
      yield* endsAfter(fiber, 6)
    }).pipe(Effect.scoped))

  it.effect("counts a close that failed for want of a reply, under a longer default budget", () =>
    Effect.gen(function*() {
      const { close, sent } = yield* setup([unanswered, hung, hung])
      const fiber = yield* close.pipe(Effect.provideService(Deadline.DefaultBudget, Duration.minutes(2)))
      yield* TestClock.adjust("30 seconds")
      yield* settle
      assert.deepStrictEqual(sent, ["page-0", "page-1", "page-2"])
      yield* endsAfter(fiber, 120)
    }).pipe(Effect.scoped))

  it.effect("waits alone for a page released after the scope closed", () =>
    Effect.gen(function*() {
      const { close, newPage, release, scope } = yield* setup([hung, hung])
      yield* endsAfter(yield* close, 60)
      const late = yield* Scope.addFinalizer(scope, release(yield* newPage(hung))).pipe(
        Effect.forkChild({ startImmediately: true })
      )
      yield* endsAfter(late, 30)
    }).pipe(Effect.scoped))

  it.effect("waits alone for a page released while the pages handed on are waited for", () =>
    Effect.gen(function*() {
      const { close, newPage, release } = yield* setup([hung, hung])
      const fiber = yield* close
      yield* TestClock.adjust("40 seconds")
      const late = yield* release(yield* newPage(hung)).pipe(Effect.forkChild({ startImmediately: true }))
      yield* endsAfter(fiber, 20)
      yield* endsAfter(late, 10)
    }).pipe(Effect.scoped))

  it.effect("waits alone for each page of a scope that was closed before its first", () =>
    Effect.gen(function*() {
      const scope = yield* Scope.make()
      yield* Scope.close(scope, Exit.void)
      const { newPage, ownership } = yield* setup([])
      yield* ownership.closesIn(scope)
      const releases = Effect.gen(function*() {
        for (let index = 0; index < 2; index++) {
          const page = yield* newPage(hung)
          const state = Readable.of(yield* ownedBy(scope))
          yield* ownership.release({ ...page, state } as unknown as Model.PageEntry, scope)
        }
      })
      yield* endsAfter(yield* releases.pipe(withClock, Effect.forkChild({ startImmediately: true })), 60)
    }).pipe(Effect.scoped))

  it.effect("waits once for all the pages of a scope that closes its finalizers in parallel", () =>
    Effect.gen(function*() {
      const { close } = yield* setup([hung, hung, hung], "parallel")
      yield* endsAfter(yield* close, 30)
    }).pipe(Effect.scoped))
})

describe("a closing page's cleanup", () => {
  const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, { discard: true })

  /** A page whose owner is closing unless `stays`, which neither navigates nor shows a dialog. */
  const pageOf = Effect.fnUntraced(function*(stays = false) {
    const owner = yield* Scope.make()
    if (!stays) yield* Scope.close(owner, Exit.void)
    const state = yield* SubscriptionRef.make({
      status: { _tag: "Open" },
      owner: Option.some(owner),
      navigating: [],
      dialog: Option.none()
    })
    return { id, state: Readable.of(state), contextEntry: {} } as unknown as Model.PageEntry
  })

  /** A cleanup that notes its name as it sends, answered once `reply` is. */
  const commands = () => {
    const sent: Array<string> = []
    const command = (name: string, reply: Deferred.Deferred<void>) =>
      Effect.suspend(() => {
        sent.push(name)
        return Deferred.await(reply)
      })
    return { sent, command }
  }

  const cleaning = Effect.fnUntraced(function*(
    ownership: Ownership.Ownership,
    page: Model.PageEntry,
    cleanup: Effect.Effect<void>
  ) {
    const fiber = yield* ownership.inPage(page, cleanup).pipe(Effect.forkChild({ startImmediately: true }))
    yield* settle
    return fiber
  })

  it.effect("stops waiting after 2 s without an answer", () =>
    Effect.gen(function*() {
      const ownership = yield* withClock(Ownership.make())
      const { command } = commands()
      const reply = yield* Deferred.make<void>()
      const first = yield* cleaning(ownership, yield* pageOf(), command("first", reply))
      yield* TestClock.adjust("1999 millis")
      yield* settle
      assert.isUndefined(first.pollUnsafe())
      yield* TestClock.adjust("1 millis")
      yield* settle
      assert.isDefined(first.pollUnsafe())
      yield* Deferred.succeed(reply, undefined)
    }).pipe(Effect.scoped))

  it.effect("sends the next, in order, without waiting while the first is unanswered", () =>
    Effect.gen(function*() {
      const ownership = yield* withClock(Ownership.make())
      const { command, sent } = commands()
      const page = yield* pageOf()
      const reply = yield* Deferred.make<void>()
      yield* cleaning(ownership, page, command("first", reply))
      yield* TestClock.adjust("2 seconds")
      for (const name of ["second", "third"]) {
        yield* ownership.inPage(page, command(name, reply))
        assert.strictEqual(sent.at(-1), name)
      }
      assert.deepStrictEqual(sent, ["first", "second", "third"])
      yield* Deferred.succeed(reply, undefined)
    }).pipe(Effect.scoped))

  it.effect("waits for a responsive sibling's own release after a context release stalls", () =>
    Effect.gen(function*() {
      const ownership = yield* withClock(Ownership.make())
      const lifetime = yield* Scope.make()
      const busy = yield* pageOf(true)
      const sibling = { ...yield* pageOf(true), id: "page-2" as Target.NavigableId, contextEntry: busy.contextEntry }
      ownership.removedWith(busy.contextEntry, lifetime, () => true)
      const reply = yield* Deferred.make<void>()
      const { command, sent } = commands()
      yield* Scope.addFinalizer(lifetime, ownership.inPage(sibling, command("sibling", reply)))
      yield* Scope.addFinalizer(lifetime, ownership.whileAnswering([busy, sibling], Effect.never, Effect.never))
      const closing = yield* Scope.close(lifetime, Exit.void).pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust("2 seconds")
      yield* settle
      assert.deepStrictEqual(sent, ["sibling"])
      const beforeReply = closing.pollUnsafe()
      yield* Deferred.succeed(reply, undefined)
      yield* Fiber.join(closing)
      assert.isUndefined(beforeReply, "the next finalizer can run before the sibling answers")
    }).pipe(Effect.scoped))

  it.effect("doesn't wait for a context's release while one of its pages' is unanswered", () =>
    Effect.gen(function*() {
      const ownership = yield* withClock(Ownership.make())
      const busy = yield* pageOf()
      const sibling = { ...yield* pageOf(), id: "page-2" as Target.NavigableId }
      const reply = yield* Deferred.make<void>()
      const { command, sent } = commands()
      yield* cleaning(ownership, busy, command("page", reply))
      yield* TestClock.adjust("2 seconds")
      const context = yield* ownership.whileAnswering([busy, sibling], command("context", reply), Effect.never).pipe(
        Effect.forkChild({ startImmediately: true })
      )
      yield* settle
      assert.deepStrictEqual(sent, ["page", "context"])
      assert.isDefined(context.pollUnsafe(), "the context's release waited")
      yield* Deferred.succeed(reply, undefined)
    }).pipe(Effect.scoped))

  it.effect("waits for a release that has to be confirmed, on a page that hasn't answered another", () =>
    Effect.gen(function*() {
      const ownership = yield* withClock(Ownership.make())
      const { command } = commands()
      const page = yield* pageOf(true)
      const reply = yield* Deferred.make<void>()
      const first = yield* ownership.inPage(page, command("first", reply), "removal").pipe(
        Protocol.withCommandTimeout("1 second"),
        Effect.forkChild({ startImmediately: true })
      )
      yield* TestClock.adjust("1 second")
      assert.isTrue(yield* Fiber.join(first))
      // As an adapter's release is waited for, on any backend
      const confirming = yield* Effect.forEach(
        [Cleanup.Confirm, Cleanup.Handoff],
        (flag) =>
          ownership.whileAnswering([page], command("release", reply), Effect.never).pipe(
            Effect.provideService(flag, true),
            Effect.forkChild({ startImmediately: true })
          )
      )
      yield* TestClock.adjust("1 minute")
      yield* settle
      assert.deepStrictEqual(confirming.map((each) => each.pollUnsafe()), [undefined, undefined])
      yield* Deferred.succeed(reply, undefined)
      for (const each of confirming) assert.isTrue(Option.isSome(yield* Fiber.join(each)))
    }).pipe(Effect.scoped))

  it.effect("reports late refusals and operation timeouts once, but skips ended targets and unanswered commands", () =>
    Effect.gen(function*() {
      const ownership = yield* withClock(Ownership.make())
      const page = yield* pageOf()
      const gone = new Adapter.AdapterError({
        reason: { _tag: "Gone", target: { _tag: "Page", id }, reason: new Target.PageClosed({ by: "command" }) }
      })
      const route = (error: Adapter.AdapterError) => {
        const failure = Operation.fromAdapter(error, Operation.idNow(), "cdp")
        return failure._tag === "Reason"
          ? new WebSocketRoute.WebSocketRouteError({ reason: failure.reason, diagnostics: Operation.diagnosticsNow() })
          : failure.error
      }
      const timeout = new Deadline.Timeout({
        operation: "remove",
        phase: "dispatchedUnconfirmed",
        budget: Duration.seconds(1),
        last: Option.none(),
        history: [],
        hint: Option.none(),
        diagnostics: Operation.diagnosticsNow()
      })
      const logs: Array<string> = []
      const logger = Logger.make(({ message }) => {
        logs.push(String(message))
      })
      // Keep the first removal overdue so the others start without waiting for their replies.
      const reply = yield* Deferred.make<void>()
      const remove = (error: unknown, message: string) =>
        ownership.inPage(page, Deferred.await(reply).pipe(Effect.andThen(Effect.fail(error))), "removal", message)
          .pipe(Effect.provideService(Logger.CurrentLoggers, new Set([logger])))
      const first = yield* remove(refusal, "binding").pipe(Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust("2 seconds")
      assert.isTrue(yield* Fiber.join(first))
      for (const error of [gone, lost, noReply, route(gone), route(lost), route(noReply)]) {
        assert.isTrue(yield* remove(error, "expected failure"))
      }
      assert.isTrue(yield* remove(route(refusal), "route"))
      assert.isTrue(yield* remove(timeout, "timeout"))
      yield* Deferred.succeed(reply, undefined)
      yield* settle
      assert.deepStrictEqual(logs.sort(), ["binding", "route", "timeout"])
    }).pipe(Effect.scoped))

  it.effect("reports a document removal failure after the caller stopped waiting", () =>
    Effect.gen(function*() {
      const ownership = yield* withClock(Ownership.make())
      const page = yield* pageOf(true)
      const reply = yield* Deferred.make<void, Error>()
      const logs: Array<string> = []
      const logger = Logger.make(({ cause, message }) => {
        logs.push(`${String(message)} ${String(cause)}`)
      })
      const removing = yield* ownership.inPage(page, Deferred.await(reply), "removal").pipe(
        Protocol.withCommandTimeout("1 second"),
        Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
        Effect.forkChild({ startImmediately: true })
      )
      yield* TestClock.adjust("1 second")
      assert.isTrue(yield* Fiber.join(removing))
      yield* Deferred.fail(reply, new Error("document removal rejected"))
      yield* settle
      assert.include(logs.join("\n"), "document removal rejected")
    }).pipe(Effect.scoped))

  it.effect("waits one command timeout for a removal on a page that stays open, then not at all", () =>
    Effect.gen(function*() {
      const ownership = yield* withClock(Ownership.make())
      const { command, sent } = commands()
      const page = yield* pageOf(true)
      const reply = yield* Deferred.make<void>()
      const first = yield* ownership.inPage(page, command("first", reply), "removal").pipe(
        Protocol.withCommandTimeout("3 seconds"),
        Effect.forkChild({ startImmediately: true })
      )
      yield* TestClock.adjust("2999 millis")
      yield* settle
      assert.isUndefined(first.pollUnsafe())
      yield* TestClock.adjust("1 millis")
      yield* settle
      assert.isTrue(first.pollUnsafe() !== undefined)
      assert.isTrue(yield* Fiber.join(first))
      assert.isTrue(yield* ownership.inPage(page, command("second", reply), "removal"))
      // What isn't a removal, such as an installation, is still waited for
      const installing = yield* ownership.inPage(page, command("third", reply)).pipe(
        Effect.forkChild({ startImmediately: true })
      )
      yield* TestClock.adjust("1 minute")
      yield* settle
      assert.isUndefined(installing.pollUnsafe())
      assert.deepStrictEqual(sent, ["first", "second", "third"])
      yield* Deferred.succeed(reply, undefined)
      assert.isFalse(yield* Fiber.join(installing))
      assert.isFalse(yield* ownership.inPage(page, command("fourth", reply), "removal"))
    }).pipe(Effect.scoped))

  it.effect("waits again once the first is answered", () =>
    Effect.gen(function*() {
      const ownership = yield* withClock(Ownership.make())
      const { command } = commands()
      const page = yield* pageOf()
      const late = yield* Deferred.make<void>()
      yield* cleaning(ownership, page, command("first", late))
      yield* TestClock.adjust("2 seconds")
      yield* Deferred.succeed(late, undefined)
      yield* settle
      const reply = yield* Deferred.make<void>()
      const second = yield* cleaning(ownership, page, command("second", reply))
      yield* TestClock.adjust("1 second")
      yield* settle
      assert.isUndefined(second.pollUnsafe())
      yield* Deferred.succeed(reply, undefined)
      yield* Fiber.join(second)
    }).pipe(Effect.scoped))

  it.effect("is waited for past 2 s on a page that stays open", () =>
    Effect.gen(function*() {
      const ownership = yield* withClock(Ownership.make())
      const { command } = commands()
      const reply = yield* Deferred.make<void>()
      const first = yield* cleaning(ownership, yield* pageOf(true), command("first", reply))
      yield* TestClock.adjust("1 minute")
      yield* settle
      assert.isUndefined(first.pollUnsafe())
      yield* Deferred.succeed(reply, undefined)
      yield* Fiber.join(first)
    }).pipe(Effect.scoped))
})
