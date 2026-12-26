/**
 * A `newPage`, `newContext`, or virtual authenticator whose caller is interrupted while the browser is still making
 * it: the call ends at once, what the browser makes is closed once it exists, and the scope that would have owned it
 * waits for that before it has closed.
 */
import { assert, describe, it } from "@effect/vitest"
import { Browser, Capability, Deadline, type Page } from "@usestrider/browser"
import * as Target from "@usestrider/browser/cdp/Target"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Scope from "effect/Scope"
import * as TestClock from "effect/testing/TestClock"
import * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as CdpWire from "../src/internal/cdpWire.ts"
import * as Fake from "../src/internal/fake.ts"
import * as ProtocolClient from "../src/internal/protocolClient.ts"
import { makeBrowser } from "./utils/FakeBrowser.ts"

/** Holds each creation, after the browser made it, until its gate opens, and keeps what was closed. */
const makeGates = Effect.gen(function*() {
  return {
    page: yield* Deferred.make<void>(),
    context: yield* Deferred.make<void>(),
    authenticator: yield* Deferred.make<void>(),
    asked: yield* Deferred.make<void>(),
    closed: [] as Array<string>,
    made: [] as Array<string>,
    /** When set, the next page is asked for with this command instead, which a test answers. */
    command: undefined as Effect.Effect<never, Adapter.AdapterError> | undefined,
    /** When set, the browser leaves every close of a page unanswered. */
    silent: false
  }
})

type Gates = Effect.Success<typeof makeGates>

const held = (gates: Gates, timeline = ""): Layer.Layer<Browser.Browser> =>
  Layer.unwrap(Clock.clockWith((clock) =>
    Effect.sync(() =>
      Layer.provideMerge(
        BrowserImpl.layer((sink) =>
          Effect.map(
            Fake.connect(Fake.parse(timeline), {
              info: new Browser.Info(Fake.info),
              capabilities: new Browser.CapabilitySet({
                entries: Fake.capabilities.map((entry) =>
                  entry.name === "capability.virtualAuthenticator"
                    ? { ...entry, status: "supported" as const, limitations: [] }
                    : entry
                )
              })
            })(sink),
            (fake) => {
              const hold = <A, E, R>(gate: Deferred.Deferred<void>, make: Effect.Effect<A, E, R>) =>
                Effect.tap(make, (made) =>
                  Effect.suspend(() => {
                    gates.made.push(String(made))
                    return Effect.andThen(Deferred.succeed(gates.asked, undefined), Deferred.await(gate))
                  }))
              const closing = <A, E, R>(name: string, close: Effect.Effect<A, E, R>) =>
                // Kept as it is asked: the page's end can reach a waiter before the close returns
                Effect.suspend(() => {
                  gates.closed.push(name)
                  return close
                })
              return {
                ...fake,
                createPage: (context: Parameters<typeof fake.createPage>[0]) =>
                  Effect.suspend(() => gates.command ?? hold(gates.page, fake.createPage(context))),
                closePage: (...args: Parameters<typeof fake.closePage>) =>
                  Effect.suspend(() => gates.silent ? Effect.never : closing(String(args[0]), fake.closePage(...args))),
                createUserContext: (options: Parameters<typeof fake.createUserContext>[0]) =>
                  hold(gates.context, fake.createUserContext(options)),
                removeUserContext: (context: Parameters<typeof fake.removeUserContext>[0]) =>
                  closing(String(context), fake.removeUserContext(context)),
                createAuthenticator: () =>
                  hold(gates.authenticator, Effect.succeed("authenticator" as unknown as Adapter.Authenticator)),
                releaseAuthenticator: () => closing("authenticator", Effect.void)
              }
            }
          )
        ),
        Layer.succeed(BrowserClock.CurrentClock, BrowserClock.fromClock(clock))
      )
    )
  ))

/** Lets every fiber that can run do so. */
const settle = Effect.gen(function*() {
  for (let i = 0; i < 100; i++) yield* Effect.yieldNow
})

const run = <A, E>(
  body: (gates: Gates) => Effect.Effect<A, E, Browser.Browser | Scope.Scope>
) => Effect.flatMap(makeGates, (gates) => body(gates).pipe(Effect.provide(held(gates)), Effect.scoped))

const defaultContext = Effect.flatMap(Browser.Browser, (browser) => browser.defaultContext.control)

/**
 * A `newPage` in a scope of its own whose command, sent by a protocol client over a scripted browser, gets no reply
 * by its deadline: the `newPage` has timed out, and the test answers the command, or not.
 */
const timedOut = Effect.fnUntraced(function*(gates: Gates) {
  const browser = yield* makeBrowser
  const clock = yield* Effect.clockWith(Effect.succeed)
  const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
    replyClock: clock
  })
  const context = yield* defaultContext
  const scope = yield* Scope.make()
  gates.command = client.root.send(Target.createTarget({ url: "about:blank" })).pipe(
    Effect.mapError((error) => new Adapter.AdapterError({ reason: { _tag: "Protocol", error } })),
    // A test never answers with a target: the model has no page for one
    Effect.andThen(Effect.never)
  )
  const fiber = yield* context.newPage.pipe(
    Deadline.within("1 second"),
    Effect.flip,
    Scope.provide(scope),
    Effect.forkScoped
  )
  const command = yield* browser.next
  assert.strictEqual(command.method, "Target.createTarget")
  yield* TestClock.adjust("1 second")
  assert.isTrue(Deadline.isTimeout(yield* Fiber.join(fiber)))
  const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkScoped)
  yield* settle
  return { browser, command, closing }
})

describe("An abandoned creation that ends without a failure of its own", () => {
  const ends = { "a defect": Effect.die("broke"), "an interruption": Effect.interrupt }

  for (const [name, end] of Object.entries(ends)) {
    it.effect(`leaves the scope's close to succeed after ${name}`, () =>
      run((gates) =>
        Effect.gen(function*() {
          const context = yield* defaultContext
          const scope = yield* Scope.make()
          gates.command = Deferred.await(gates.page).pipe(Effect.andThen(end))
          const fiber = yield* context.newPage.pipe(Scope.provide(scope), Effect.forkScoped)
          yield* settle
          yield* Fiber.interrupt(fiber).pipe(Effect.forkScoped)
          yield* settle
          const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.exit, Effect.forkScoped)
          yield* settle
          yield* Deferred.succeed(gates.page, undefined)
          assert.deepStrictEqual(yield* Fiber.join(closing), Exit.void)
        })
      ))

    it.effect(`still waits for a late reply after ${name}`, () =>
      run((gates) =>
        Effect.gen(function*() {
          const browser = yield* makeBrowser
          const clock = yield* Effect.clockWith(Effect.succeed)
          const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, { replyClock: clock })
          const context = yield* defaultContext
          const scope = yield* Scope.make()
          gates.command = client.root.send(Target.createTarget({ url: "about:blank" })).pipe(
            Effect.ignore,
            Effect.andThen(end)
          )
          const fiber = yield* context.newPage.pipe(
            Deadline.within("1 second"),
            Scope.provide(scope),
            Effect.forkScoped
          )
          const command = yield* browser.next
          yield* Fiber.interrupt(fiber).pipe(Effect.forkScoped)
          yield* settle
          const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.exit, Effect.forkScoped)
          yield* TestClock.adjust("1 second")
          yield* settle
          assert.isUndefined(closing.pollUnsafe(), "the scope closed before the reply")
          yield* browser.receive({ id: command.id, result: { targetId: "T" } })
          const close = yield* browser.next
          assert.strictEqual(close.method, "Target.closeTarget")
          yield* browser.receive({ id: close.id, result: { success: true } })
          assert.deepStrictEqual(yield* Fiber.join(closing), Exit.void)
        })
      ))
  }
})

describe("A creation that gets no reply by its deadline", () => {
  it.effect("is waited for until what a late reply hands out is closed", () =>
    run((gates) =>
      Effect.gen(function*() {
        const { browser, closing, command } = yield* timedOut(gates)
        assert.isUndefined(closing.pollUnsafe(), "the scope closed before the reply")
        yield* browser.receive({ id: command.id, result: { targetId: "T" } })
        const close = yield* browser.next
        assert.strictEqual(close.method, "Target.closeTarget")
        assert.deepStrictEqual(close.params, { targetId: "T" })
        yield* settle
        assert.isUndefined(closing.pollUnsafe(), "the scope closed before the close was answered")
        yield* browser.receive({ id: close.id, result: { success: true } })
        yield* browser.delivered
        yield* settle
        assert.isDefined(closing.pollUnsafe())
      })
    ))

  it.effect("is waited for no longer once the browser refuses it", () =>
    run((gates) =>
      Effect.gen(function*() {
        const { browser, closing, command } = yield* timedOut(gates)
        yield* browser.receive({ id: command.id, error: { code: -32000, message: "refused" } })
        yield* browser.delivered
        yield* settle
        assert.isDefined(closing.pollUnsafe())
      })
    ))

  it.effect("is waited for no longer once the connection is lost", () =>
    run((gates) =>
      Effect.gen(function*() {
        const { browser, closing } = yield* timedOut(gates)
        yield* browser.lose("gone")
        yield* settle
        assert.isDefined(closing.pollUnsafe())
      })
    ))

  for (const first of ["the owned page", "the creation"] as const) {
    it.effect(`costs one budget beside an owned page on a silent browser, ${first} first`, () =>
      run((gates) =>
        Effect.gen(function*() {
          yield* Deferred.succeed(gates.page, undefined)
          const context = yield* defaultContext
          const scope = yield* Scope.make()
          const browser = yield* makeBrowser
          const clock = yield* Effect.clockWith(Effect.succeed)
          const client = yield* ProtocolClient.make(browser.transport, CdpWire.wire, {
            replyClock: clock
          })
          const owned = context.newPage.pipe(Scope.provide(scope))
          const abandoned = Effect.gen(function*() {
            gates.command = client.root.send(Target.createTarget({ url: "about:blank" })).pipe(
              Effect.mapError((error) => new Adapter.AdapterError({ reason: { _tag: "Protocol", error } })),
              Effect.andThen(Effect.never)
            )
            const fiber = yield* context.newPage.pipe(
              Deadline.within("1 second"),
              Effect.flip,
              Scope.provide(scope),
              Effect.forkScoped
            )
            yield* browser.next
            yield* TestClock.adjust("1 second")
            yield* Fiber.join(fiber)
            gates.command = undefined
          })
          if (first === "the owned page") {
            yield* owned
            yield* abandoned
          } else {
            yield* abandoned
            yield* owned
          }
          gates.silent = true
          const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkScoped)
          yield* TestClock.adjust("30 seconds")
          yield* settle
          assert.isDefined(closing.pollUnsafe(), "the scope waits longer than one budget")
        })
      ))
  }
})

describe("A creation whose caller is interrupted", () => {
  it.effect("newPage ends before its page is made, and the page is closed once it is", () =>
    run((gates) =>
      Effect.gen(function*() {
        const context = yield* defaultContext
        const fiber = yield* context.newPage.pipe(Effect.forkScoped)
        yield* Deferred.await(gates.asked)
        const interrupting = yield* Fiber.interrupt(fiber).pipe(Effect.forkScoped)
        yield* settle
        assert.isDefined(interrupting.pollUnsafe(), "newPage still waits for its page")
        assert.deepStrictEqual(gates.closed, [])
        yield* Deferred.succeed(gates.page, undefined)
        yield* settle
        assert.deepStrictEqual(gates.closed, gates.made)
      })
    ))

  it.effect("leaves no page open however late newPage is interrupted", () =>
    Effect.gen(function*() {
      const left: Array<number> = []
      for (let yields = 0; yields < 40; yields++) {
        yield* run((gates) =>
          Effect.gen(function*() {
            const context = yield* defaultContext
            const scope = yield* Scope.make()
            const fiber = yield* context.newPage.pipe(Scope.provide(scope), Effect.forkScoped)
            yield* Deferred.await(gates.asked)
            yield* Deferred.succeed(gates.page, undefined)
            for (let i = 0; i < yields; i++) yield* Effect.yieldNow
            yield* Fiber.interrupt(fiber)
            yield* Scope.close(scope, Exit.void)
            yield* settle
            if (gates.closed.length === 0) left.push(yields)
          })
        )
      }
      assert.deepStrictEqual(left, [], "the points of interruption that left a page open")
    }))

  it.effect("newPage that its caller made uninterruptible waits for its page", () =>
    run((gates) =>
      Effect.gen(function*() {
        const context = yield* defaultContext
        let made: Page.Page | undefined
        const fiber = yield* context.newPage.pipe(
          Effect.tap((page) => Effect.sync(() => void (made = page))),
          Effect.uninterruptible,
          Effect.forkScoped
        )
        yield* Deferred.await(gates.asked)
        const interrupting = yield* Fiber.interrupt(fiber).pipe(Effect.forkScoped)
        yield* settle
        assert.isUndefined(interrupting.pollUnsafe())
        yield* Deferred.succeed(gates.page, undefined)
        yield* Fiber.join(interrupting)
        assert.isDefined(made)
        assert.deepStrictEqual(gates.closed, [])
      })
    ))

  it.effect("closes a page made uninterruptibly while its scope is closing", () =>
    run((gates) =>
      Effect.gen(function*() {
        const context = yield* defaultContext
        const scope = yield* Scope.make()
        yield* context.newPage.pipe(Effect.uninterruptible, Scope.provide(scope), Effect.forkIn(scope))
        yield* Deferred.await(gates.asked)
        const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkScoped)
        yield* settle
        assert.isUndefined(closing.pollUnsafe())
        yield* Deferred.succeed(gates.page, undefined)
        yield* Fiber.join(closing)
        assert.deepStrictEqual(gates.closed, gates.made)
      })
    ))

  it.effect("does not leave a page started by an older fork at the end of a slow release", () =>
    run((gates) =>
      Effect.gen(function*() {
        const context = yield* defaultContext
        const scope = yield* Scope.make()
        const start = yield* Deferred.make<void>()
        // This fork is interrupted after the owned page's release. It can still start a page during that wait.
        yield* Deferred.await(start).pipe(
          Effect.andThen(context.newPage),
          Scope.provide(scope),
          Effect.forkIn(scope)
        )
        yield* Deferred.succeed(gates.page, undefined)
        yield* context.newPage.pipe(Scope.provide(scope))
        gates.silent = true
        const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkScoped)
        yield* TestClock.adjust(29999)
        gates.silent = false
        gates.page = yield* Deferred.make<void>()
        yield* Deferred.succeed(start, undefined)
        yield* settle
        yield* TestClock.adjust(1)
        yield* settle
        const finished = closing.pollUnsafe()
        const pending = gates.made.slice(1)
        yield* Deferred.succeed(gates.page, undefined)
        yield* settle
        assert.strictEqual(pending.length, 1, "the fork's page wasn't asked for")
        assert.isUndefined(finished, "the scope closed before the new page could be closed")
        assert.deepStrictEqual(gates.closed, pending)
      })
    ))

  // An older fork's `newPage` on a browser that answers nothing, beside an owned page whose release takes all of 30 s:
  // one already under way adds nothing, and one started during the closing gets 30 s from its own start
  for (
    const { closes, name, startsAt } of [
      { name: "pending since before the closing", startsAt: 0, closes: 30_000 },
      { name: "started 10 s into the closing", startsAt: 10_000, closes: 40_000 }
    ]
  ) {
    it.effect(`waits for an older fork's page ${name} until ${closes / 1000} s`, () =>
      run((gates) =>
        Effect.gen(function*() {
          const context = yield* defaultContext
          const scope = yield* Scope.make()
          const start = yield* Deferred.make<void>()
          yield* Deferred.await(start).pipe(
            Effect.andThen(context.newPage),
            Scope.provide(scope),
            Effect.forkIn(scope)
          )
          yield* Deferred.succeed(gates.page, undefined)
          yield* context.newPage.pipe(Scope.provide(scope))
          gates.page = yield* Deferred.make<void>()
          gates.silent = true
          if (startsAt === 0) yield* Deferred.succeed(start, undefined)
          yield* settle
          const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkScoped)
          yield* settle
          if (startsAt > 0) {
            yield* TestClock.adjust(startsAt)
            yield* Deferred.succeed(start, undefined)
            yield* settle
          }
          yield* TestClock.adjust(closes - startsAt - 1)
          yield* settle
          assert.strictEqual(gates.made.length, 2, "the fork's page wasn't asked for")
          assert.isUndefined(closing.pollUnsafe(), "the scope stopped waiting too early")
          yield* TestClock.adjust(1)
          yield* settle
          assert.isDefined(closing.pollUnsafe(), "the scope waits longer")
        })
      ))
  }

  it.effect("shares the cleanup wait when closing the scope interrupts several pending pages", () =>
    run((gates) =>
      Effect.gen(function*() {
        const context = yield* defaultContext
        const scope = yield* Scope.make()
        const start = yield* Deferred.make<void>()
        for (let i = 0; i < 4; i++) {
          yield* Deferred.await(start).pipe(
            Effect.andThen(context.newPage),
            Deadline.within("5 minutes"),
            Scope.provide(scope),
            Effect.forkIn(scope)
          )
        }
        yield* Deferred.succeed(start, undefined)
        yield* settle
        assert.strictEqual(gates.made.length, 4)
        const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkScoped)
        yield* TestClock.adjust("60 seconds")
        yield* settle
        const done = closing.pollUnsafe()
        yield* Deferred.succeed(gates.page, undefined)
        yield* Fiber.join(closing)
        assert.isDefined(done, "scope still waiting after the first budget and the shared budget")
      })
    ))

  it.effect("newContext ends before its context is made, and the context is removed once it is", () =>
    run((gates) =>
      Effect.gen(function*() {
        const browser = yield* Browser.Browser
        const fiber = yield* browser.newContext().pipe(Effect.forkScoped)
        yield* Deferred.await(gates.asked)
        const interrupting = yield* Fiber.interrupt(fiber).pipe(Effect.forkScoped)
        yield* settle
        assert.isDefined(interrupting.pollUnsafe(), "newContext still waits for its context")
        yield* Deferred.succeed(gates.context, undefined)
        yield* settle
        assert.deepStrictEqual(gates.closed, gates.made)
      })
    ))

  it.effect("a virtual authenticator's creation ends early, and it is released once made", () =>
    run((gates) =>
      Effect.gen(function*() {
        const context = yield* defaultContext
        yield* Deferred.succeed(gates.page, undefined)
        const page = yield* context.newPage
        const gatesAsked = gates.made.length
        const fiber = yield* page.capability(Capability.VirtualAuthenticator).pipe(Effect.forkScoped)
        yield* settle
        assert.strictEqual(gates.made.length, gatesAsked + 1)
        const interrupting = yield* Fiber.interrupt(fiber).pipe(Effect.forkScoped)
        yield* settle
        assert.isDefined(interrupting.pollUnsafe(), "the capability still waits for its authenticator")
        yield* Deferred.succeed(gates.authenticator, undefined)
        yield* settle
        assert.deepStrictEqual(gates.closed, ["authenticator"])
      })
    ))

  it.effect("the scope waits, as it closes, for the abandoned page to be closed", () =>
    run((gates) =>
      Effect.gen(function*() {
        const context = yield* defaultContext
        const scope = yield* Scope.make()
        const fiber = yield* context.newPage.pipe(Scope.provide(scope), Effect.forkScoped)
        yield* Deferred.await(gates.asked)
        yield* Fiber.interrupt(fiber).pipe(Effect.forkScoped)
        yield* settle
        const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkScoped)
        yield* settle
        assert.isUndefined(closing.pollUnsafe(), "the scope closed with the page still being made")
        yield* Deferred.succeed(gates.page, undefined)
        yield* Fiber.join(closing)
        assert.deepStrictEqual(gates.closed, gates.made)
      })
    ))

  it.effect("the scope stops waiting for a page the browser never makes after 30 seconds", () =>
    run((gates) =>
      Effect.gen(function*() {
        const context = yield* defaultContext
        const scope = yield* Scope.make()
        const fiber = yield* context.newPage.pipe(Scope.provide(scope), Effect.forkScoped)
        yield* Deferred.await(gates.asked)
        yield* Fiber.interrupt(fiber).pipe(Effect.forkScoped)
        yield* settle
        const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkScoped)
        yield* TestClock.adjust("29 seconds")
        assert.isUndefined(closing.pollUnsafe(), "the scope didn't wait")
        yield* TestClock.adjust("1 second")
        yield* settle
        assert.isDefined(closing.pollUnsafe(), "the scope waits longer than its budget")
      })
    ))

  it.effect("waits on the browser clock when the owner closes outside the provided layer", () =>
    Effect.gen(function*() {
      const gates = yield* makeGates
      const services = yield* Layer.build(held(gates))
      // Give the browser clock a different origin from the live clock of the fiber closing the scope.
      yield* TestClock.adjust("1 day")
      const scope = yield* Scope.make()
      const fiber = yield* defaultContext.pipe(
        Effect.flatMap((context) => context.newPage),
        Scope.provide(scope),
        Effect.provideContext(services),
        Effect.forkScoped
      )
      yield* Deferred.await(gates.asked)
      yield* Fiber.interrupt(fiber)
      const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkScoped)
      yield* settle
      yield* TestClock.adjust("30 seconds")
      yield* settle
      const finished = closing.pollUnsafe()
      yield* Deferred.succeed(gates.page, undefined)
      yield* Fiber.join(closing)
      assert.isDefined(finished, "the scope waits beyond 30 seconds on the browser clock")
    }))

  it.effect("waits on the browser clock for a newPage called outside the layer", () =>
    Effect.gen(function*() {
      const gates = yield* makeGates
      // The test clock stays at its start, behind the live clock of the fiber calling newPage without the services.
      const services = yield* Layer.build(held(gates))
      const scope = yield* Scope.make()
      const context = yield* defaultContext.pipe(Effect.provideContext(services))
      const fiber = yield* context.newPage.pipe(Scope.provide(scope), Effect.forkScoped)
      yield* Deferred.await(gates.asked)
      yield* Fiber.interrupt(fiber)
      const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkScoped)
      yield* settle
      yield* TestClock.adjust(29999)
      yield* settle
      const early = closing.pollUnsafe()
      yield* TestClock.adjust(1)
      yield* settle
      const finished = closing.pollUnsafe()
      yield* Deferred.succeed(gates.page, undefined)
      yield* Fiber.join(closing)
      assert.isUndefined(early, "the scope stopped waiting too early")
      assert.isDefined(finished, "the scope waits beyond 30 seconds on the browser clock")
    }))

  it.effect("waits a full budget on the browser clock when a popup is released first outside the layer", () =>
    Effect.gen(function*() {
      const gates = yield* makeGates
      const services = yield* Layer.build(held(gates, "-popup"))
      // The browser clock is ahead of the live clock of the fiber closing the scope.
      yield* TestClock.adjust("1 day")
      const scope = yield* Scope.make()
      yield* Effect.gen(function*() {
        const context = yield* defaultContext
        yield* Deferred.succeed(gates.page, undefined)
        yield* context.newPage.pipe(Scope.provide(scope))
        gates.page = yield* Deferred.make<void>()
        gates.asked = yield* Deferred.make<void>()
        const fiber = yield* context.newPage.pipe(Scope.provide(scope), Effect.forkScoped)
        yield* Deferred.await(gates.asked)
        yield* Fiber.interrupt(fiber)
        // The opener's popup arrives after the interruption, so its release runs first.
        yield* TestClock.adjust("1 second")
        yield* settle
      }).pipe(Effect.provideContext(services))
      const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkScoped)
      yield* settle
      yield* TestClock.adjust(29999)
      yield* settle
      const early = closing.pollUnsafe()
      yield* TestClock.adjust(1)
      yield* settle
      const finished = closing.pollUnsafe()
      yield* Deferred.succeed(gates.page, undefined)
      yield* Fiber.join(closing)
      assert.strictEqual(gates.closed[1], gates.made[0], "the opener should close after its popup")
      assert.isUndefined(early, "the scope stopped waiting too early")
      assert.isDefined(finished, "the scope waits beyond 30 seconds on the browser clock")
    }))

  for (
    const { budget, closes, name } of [
      { name: "clock", closes: 30_000, budget: <A, E, R>(self: Effect.Effect<A, E, R>) => self },
      { name: "default budget", closes: 10_000, budget: Deadline.withDefaultBudget("10 seconds") }
    ]
  ) {
    it.effect(`waits on the creator's ${name} beside a context when the scope closes outside it`, () =>
      Effect.gen(function*() {
        const gates = yield* makeGates
        // The test clock stays at its start, behind the live clock of the fiber closing the scope.
        const services = yield* Layer.build(held(gates))
        const scope = yield* Scope.make()
        yield* Deferred.succeed(gates.context, undefined)
        yield* Effect.gen(function*() {
          const context = yield* defaultContext
          const fiber = yield* context.newPage.pipe(Scope.provide(scope), Effect.forkScoped)
          yield* Deferred.await(gates.asked)
          yield* Fiber.interrupt(fiber)
          // Made after the abandoned page, so its removal is the first of the scope's releases
          const browser = yield* Browser.Browser
          yield* browser.newContext().pipe(Scope.provide(scope))
        }).pipe(budget, Effect.provideContext(services))
        const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkScoped)
        yield* settle
        yield* TestClock.adjust(closes - 1)
        yield* settle
        const early = closing.pollUnsafe()
        yield* TestClock.adjust(1)
        yield* settle
        const finished = closing.pollUnsafe()
        yield* Deferred.succeed(gates.page, undefined)
        yield* Fiber.join(closing)
        assert.isUndefined(early, "the scope stopped waiting too early")
        assert.isDefined(finished, `the scope waits beyond ${closes / 1000} seconds on the browser clock`)
      }))
  }

  for (
    const { closes, context: contextBudget, page: pageBudget, waits } of [
      { page: "10 seconds", context: "30 seconds", waits: 0, closes: 10_000 },
      { page: "60 seconds", context: "10 seconds", waits: 50_000, closes: 60_000 }
    ] as const
  ) {
    it.effect(`waits for a page of a ${pageBudget} budget beside a context of ${contextBudget}`, () =>
      Effect.gen(function*() {
        const gates = yield* makeGates
        const services = yield* Layer.build(held(gates))
        const scope = yield* Scope.make()
        yield* Deferred.succeed(gates.context, undefined)
        yield* Effect.gen(function*() {
          const context = yield* defaultContext
          const fiber = yield* context.newPage.pipe(
            Deadline.withDefaultBudget(pageBudget),
            Scope.provide(scope),
            Effect.forkScoped
          )
          yield* Deferred.await(gates.asked)
          yield* Fiber.interrupt(fiber)
          yield* TestClock.adjust(waits)
          // Made after the abandoned page, so its removal is the first of the scope's releases
          const browser = yield* Browser.Browser
          yield* browser.newContext().pipe(Deadline.withDefaultBudget(contextBudget), Scope.provide(scope))
        }).pipe(Effect.provideContext(services))
        const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkScoped)
        yield* settle
        yield* TestClock.adjust(closes - 1)
        yield* settle
        const early = closing.pollUnsafe()
        yield* TestClock.adjust(1)
        yield* settle
        const finished = closing.pollUnsafe()
        yield* Deferred.succeed(gates.page, undefined)
        yield* Fiber.join(closing)
        assert.isUndefined(early, "the scope stopped waiting too early")
        assert.isDefined(finished, `the scope waits beyond ${closes / 1000} seconds`)
      }))
  }
})
