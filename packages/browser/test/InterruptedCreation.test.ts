/**
 * A `newPage`, `newContext`, or virtual authenticator whose caller is interrupted while the browser is still making
 * it: the call ends at once, what the browser makes is closed once it exists, and the scope that would have owned it
 * waits for that before it has closed.
 */
import { assert, describe, it } from "@effect/vitest"
import { Browser, Capability, Deadline, type Page } from "@usestrider/browser"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Scope from "effect/Scope"
import * as TestClock from "effect/testing/TestClock"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Fake from "../src/internal/fake.ts"

/** Holds each creation, after the browser made it, until its gate opens, and keeps what was closed. */
const makeGates = Effect.gen(function*() {
  return {
    page: yield* Deferred.make<void>(),
    context: yield* Deferred.make<void>(),
    authenticator: yield* Deferred.make<void>(),
    asked: yield* Deferred.make<void>(),
    closed: [] as Array<string>,
    made: [] as Array<string>
  }
})

type Gates = Effect.Success<typeof makeGates>

const held = (gates: Gates): Layer.Layer<Browser.Browser> =>
  Layer.unwrap(Clock.clockWith((clock) =>
    Effect.sync(() =>
      Layer.provideMerge(
        BrowserImpl.layer((sink) =>
          Effect.map(
            Fake.connect([], {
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
                Effect.tap(close, () => Effect.sync(() => void gates.closed.push(name)))
              return {
                ...fake,
                createPage: (context: Parameters<typeof fake.createPage>[0]) =>
                  hold(gates.page, fake.createPage(context)),
                closePage: (...args: Parameters<typeof fake.closePage>) =>
                  closing(String(args[0]), fake.closePage(...args)),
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
})
