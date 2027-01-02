/** Shared-context isolation across interrupted cases and bounded storage reads. */
import { assert, describe, it, type Vitest } from "@effect/vitest"
import {
  Browser,
  Deadline,
  type Page,
  type PageNavigation,
  Target,
  type Url,
  type UserContext
} from "@usestrider/browser"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import { TestClock } from "effect/testing"
import type { TestContext } from "vitest"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BoundedAdapter from "../src/internal/boundedAdapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Handles from "../src/internal/handles.ts"
import * as Operation from "../src/internal/operation.ts"
import { Recycler, recycling } from "./integration/slice/recycledBrowser.ts"
import * as SharedContext from "./integration/slice/sharedContext.ts"

const guarded = <A, E>(
  name: string,
  self: (context: TestContext) => Effect.Effect<A, E, SharedContext.Shared | Scope.Scope>,
  context = {} as TestContext
) => {
  let run!: Effect.Effect<A, E, SharedContext.Shared | Scope.Scope>
  SharedContext.guard({
    effect: ((
      _name: string,
      fn: (context: TestContext) => Effect.Effect<A, E, SharedContext.Shared | Scope.Scope>
    ) => {
      run = fn(context)
    }) as unknown as Vitest.Tester<SharedContext.Shared | Scope.Scope>
  }).effect(name, self)
  return run
}

/** A case's context as Vitest's: `skip` marks the result pending, which reports the case skipped, then throws. */
const skippable = () => {
  const result = { state: "run", pending: false }
  const context = {
    task: { result },
    skip: () => {
      result.pending = true
      throw Object.assign(new Error("test is skipped; abort execution"), { code: "VITEST_PENDING" })
    }
  } as unknown as TestContext
  return { context, result }
}

const modelOf = (context: UserContext.UserContext) => {
  const target = Handles.target(context)
  if (target._tag !== "UserContext") throw new Error("Expected a UserContext handle")
  return target.behind.runtime.model
}

describe("SharedContext", () => {
  it.effect("keeps the shared context across a case that skips, and still reports it skipped", () =>
    Effect.gen(function*() {
      const shared = yield* SharedContext.Shared
      const original = yield* shared.current
      const { context, result } = skippable()

      const exit = yield* Effect.exit(guarded("skipped", (context) =>
        Effect.gen(function*() {
          yield* SharedContext.newPage
          context.skip()
        }), context))

      assert.isTrue(Exit.isFailure(exit))
      assert.isTrue(result.pending)
      assert.strictEqual(yield* shared.current, original)
    }).pipe(Effect.scoped, Effect.provide(SharedContext.layer(Browser.layerTest("")))))

  it.effect("fails a case that skips after leaving something in the shared context", () =>
    Effect.gen(function*() {
      const shared = yield* SharedContext.Shared
      const original = yield* shared.current
      const { context, result } = skippable()

      const exit = yield* Effect.exit(guarded("skipped, leaving a page", (context) =>
        Effect.gen(function*() {
          const current = yield* SharedContext.current
          // Opened on the suite's scope, so it outlives the case
          yield* current.newPage.pipe(Scope.provide(shared.owner))
          context.skip()
        }), context))

      assert.isTrue(Exit.isFailure(exit))
      if (Exit.isFailure(exit)) assert.include(Cause.pretty(exit.cause), "1 page(s) open")
      // A result still pending is reported skipped, whatever was thrown
      assert.isFalse(result.pending)
      assert.notStrictEqual(yield* shared.current, original)
    }).pipe(Effect.scoped, Effect.provide(SharedContext.layer(Browser.layerTest("")))))

  it.effect("reports a failed cleanup that leaves a page open when the case skips", () =>
    Effect.gen(function*() {
      const shared = yield* SharedContext.Shared
      const original = yield* shared.current
      const { context, result } = skippable()

      const exit = yield* Effect.exit(guarded("skipped with failed cleanup", (context) =>
        Effect.gen(function*() {
          const current = yield* SharedContext.current
          yield* current.newPage.pipe(Scope.provide(shared.owner))
          yield* Effect.addFinalizer(() => Effect.die(new Error("page cleanup failed")))
          context.skip()
        }), context))

      assert.notStrictEqual(yield* shared.current, original)
      assert.isTrue(Exit.isFailure(exit))
      if (Exit.isFailure(exit)) {
        assert.include(Cause.pretty(exit.cause), "page cleanup failed")
        assert.isFalse(result.pending)
        assert.include(String(Cause.squash(exit.cause)), "page cleanup failed")
      }
    }).pipe(Effect.scoped, Effect.provide(SharedContext.layer(Browser.layerTest("")))))

  it.effect(
    "replaces the shared context and clears notes and committed origins when a case is interrupted during finalization",
    () =>
      Effect.gen(function*() {
        const shared = yield* SharedContext.Shared
        const firstContext = yield* shared.current
        const { adapter } = modelOf(firstContext)
        const originalRealm = adapter.realm
        const originalNavigate = adapter.navigate

        const exportStarted = yield* Deferred.make<void>()
        const inFinalizer = yield* Deferred.make<void>()
        const releaseFinalizer = yield* Deferred.make<void>()
        let interceptCase1 = true
        const case2Navigations: Array<string> = []

        const bounded = BoundedAdapter.make({
          ...adapter,
          realm: (document: Target.DocumentId, world: Adapter.World) =>
            Effect.flatMap(Operation.current, (current) => {
              if (!interceptCase1 || Option.isNone(current)) return originalRealm(document, world)
              if (current.value.name === "UserContext.exportStorageState") {
                return Deferred.succeed(exportStarted, undefined).pipe(Effect.andThen(Effect.never))
              }
              if (current.value.name === "Test.sharedContextStorage") {
                return Deferred.succeed(inFinalizer, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseFinalizer)),
                  Effect.andThen(originalRealm(document, world))
                )
              }
              return originalRealm(document, world)
            })
        } as unknown as Adapter.AdapterConnection)
        ;(adapter as { realm: typeof bounded.realm }).realm = bounded.realm
        ;(adapter as { navigate: typeof originalNavigate }).navigate = (navigable, url, options) => {
          if (!interceptCase1) case2Navigations.push(url)
          return originalNavigate(navigable, url, options)
        }

        const first = yield* Effect.forkChild(
          guarded("interrupted during finalization", () =>
            Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto("https://example.test/")
            }))
        )

        yield* Deferred.await(exportStarted)
        // Let readStorage's 5-second UserContext.exportStorageState budget expire so it records its note
        yield* TestClock.adjust("5 seconds")
        // Wait until readStorage has recorded the note and newPage's finalizer has entered shared.read(page)
        yield* Deferred.await(inFinalizer)

        const interrupting = yield* Effect.forkChild(Fiber.interrupt(first), { startImmediately: true })
        yield* Deferred.succeed(releaseFinalizer, undefined)
        yield* Fiber.join(interrupting)
        const firstExit = yield* Fiber.await(first)
        assert.isTrue(Exit.isFailure(firstExit) && Cause.hasInterrupts(firstExit.cause))

        interceptCase1 = false

        let secondContext: UserContext.UserContext | undefined
        yield* guarded("next passing case", () =>
          Effect.gen(function*() {
            secondContext = yield* SharedContext.current
            yield* SharedContext.newPage
          }))

        assert.notStrictEqual(secondContext, firstContext)
        assert.deepStrictEqual(case2Navigations, [])
      }).pipe(Effect.scoped, Effect.provide(SharedContext.layer(Browser.layerTest(""))))
  )

  it.effect("isolates the next guarded case when an interrupted page finalizer outlasts the test-finished hook", () =>
    Effect.gen(function*() {
      const shared = yield* SharedContext.Shared
      const original = yield* shared.current
      const { adapter } = modelOf(original)
      const resolveRealm = adapter.realm
      const reading = yield* Deferred.make<void>()
      let stalled = false
      const bounded = BoundedAdapter.make({
        ...adapter,
        realm: (document, world) =>
          stalled
            ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Effect.never))
            : resolveRealm(document, world)
      } as Adapter.AdapterConnection)
      ;(adapter as { realm: typeof bounded.realm }).realm = bounded.realm

      const first = yield* Effect.forkChild(guarded("stalled while closing", () =>
        Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          yield* page.goto("https://example.test/")
          stalled = true
        })))
      yield* Deferred.await(reading)
      const interrupt = yield* Effect.forkChild(Fiber.interrupt(first), { startImmediately: true })
      // On timeout Vitest awaits the running test in onTestFinished only until hookTimeout.
      yield* TestClock.adjust("10 seconds")
      const next = yield* Effect.forkChild(guarded("next passing case", () => shared.current), {
        startImmediately: true
      })
      stalled = false
      yield* TestClock.adjust("30 seconds")
      yield* Fiber.join(interrupt)
      assert.notStrictEqual(yield* Fiber.join(next), original)
    }).pipe(Effect.scoped, Effect.provide(SharedContext.layer(Browser.layerTest("")))))

  it.effect("does not leak the exclusive turn permit when a waiting guarded case is interrupted", () =>
    Effect.gen(function*() {
      const enteredFirst = yield* Deferred.make<void>()
      const releaseFirst = yield* Deferred.make<void>()
      let waitingRan = false

      const first = yield* Effect.forkChild(
        guarded("holding turn", () =>
          Effect.gen(function*() {
            yield* Deferred.succeed(enteredFirst, undefined)
            yield* Deferred.await(releaseFirst)
          }))
      )
      yield* Deferred.await(enteredFirst)

      const waiting = yield* Effect.forkChild(
        guarded("interrupted while waiting", () =>
          Effect.sync(() => {
            waitingRan = true
          })),
        { startImmediately: true }
      )
      yield* Effect.yieldNow
      assert.isFalse(waitingRan)
      assert.isUndefined(waiting.pollUnsafe())

      const waitingExit = yield* Fiber.interrupt(waiting).pipe(Effect.andThen(Fiber.await(waiting)))
      assert.isTrue(Exit.isFailure(waitingExit) && Cause.hasInterrupts(waitingExit.cause))
      assert.isFalse(waitingRan)

      yield* Deferred.succeed(releaseFirst, undefined)
      yield* Fiber.join(first)

      let afterRan = false
      yield* guarded("following case after interrupted waiter", () =>
        Effect.gen(function*() {
          afterRan = true
          yield* SharedContext.newPage
        }))
      assert.isTrue(afterRan)
    }).pipe(Effect.scoped, Effect.provide(SharedContext.layer(Browser.layerTest("")))))

  it.effect("shares one recovered context across concurrent acquisitions in the next case", () =>
    Effect.gen(function*() {
      const shared = yield* SharedContext.Shared
      const { adapter } = modelOf(yield* shared.current)
      const create = adapter.createUserContext
      let attempts = 0
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      ;(adapter as { createUserContext: typeof create }).createUserContext = Effect.fnUntraced(
        function*(...args: Parameters<typeof create>) {
          if (++attempts === 1) return yield* Effect.die("replacement context unavailable")
          yield* Deferred.succeed(started, undefined)
          yield* Deferred.await(release)
          return yield* create(...args)
        }
      )
      assert.isTrue(Exit.isFailure(yield* Effect.exit(shared.reset)))

      yield* guarded("parallel acquisitions after failed replacement", () =>
        Effect.gen(function*() {
          const a = yield* Effect.forkChild(shared.current)
          yield* Deferred.await(started)
          const b = yield* Effect.forkChild(shared.current, { startImmediately: true })
          yield* Deferred.succeed(release, undefined)
          const first = yield* Fiber.join(a)
          const second = yield* Fiber.join(b)
          assert.strictEqual(first.id, second.id)
          assert.strictEqual(attempts, 2)
        }))
    }).pipe(Effect.scoped, Effect.provide(SharedContext.layer(Browser.layerTest("")))))

  it.effect("enforces the 5-second deadline on shared.read(page) when evaluate stalls", () =>
    Effect.gen(function*() {
      const shared = yield* SharedContext.Shared
      const context = yield* shared.current
      const page = yield* context.newPage
      yield* page.goto("https://example.test/")

      const { adapter } = modelOf(context)
      const entered = yield* Deferred.make<void>()
      const bounded = BoundedAdapter.make({
        ...adapter,
        realm: () => Effect.succeed("realm-1" as Target.RealmId),
        evaluate: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
      } as unknown as Adapter.AdapterConnection)
      ;(adapter as { realm: typeof bounded.realm; evaluate: typeof bounded.evaluate }).realm = bounded.realm
      ;(adapter as { realm: typeof bounded.realm; evaluate: typeof bounded.evaluate }).evaluate = bounded.evaluate

      const reading = yield* Effect.forkChild(shared.read(page))
      yield* Deferred.await(entered)
      yield* TestClock.adjust("5 seconds")
      yield* Effect.yieldNow

      const atFiveSeconds = reading.pollUnsafe()
      if (atFiveSeconds === undefined) yield* Fiber.interrupt(reading)
      assert.isDefined(atFiveSeconds, "shared.read(page) stayed pending past its 5-second deadline")
      assert.isTrue(Exit.isSuccess(atFiveSeconds))
    }).pipe(Effect.scoped, Effect.provide(SharedContext.layer(Browser.layerTest("")))))

  it.effect("skips storage reads and replaces the shared context when interrupted during the test body on a stalled page", () =>
    Effect.gen(function*() {
      const shared = yield* SharedContext.Shared
      const firstContext = yield* shared.current
      const { adapter } = modelOf(firstContext)
      const originalRealm = adapter.realm
      const originalEvaluate = adapter.evaluate
      const originalNavigate = adapter.navigate

      let stall = false
      let realmCalls = 0
      let evaluateCalls = 0
      const case2Navigations: Array<string> = []
      const ready = yield* Deferred.make<void>()

      const bounded = BoundedAdapter.make({
        ...adapter,
        realm: (document: Target.DocumentId, world: Adapter.World) => {
          if (!stall) return originalRealm(document, world)
          realmCalls++
          return Effect.never
        },
        evaluate: (realm: Target.RealmId, call: Adapter.EvaluationCall) => {
          if (!stall) return originalEvaluate(realm, call)
          evaluateCalls++
          return Effect.never
        }
      } as unknown as Adapter.AdapterConnection)
      ;(adapter as { realm: typeof bounded.realm; evaluate: typeof bounded.evaluate }).realm = bounded.realm
      ;(adapter as { realm: typeof bounded.realm; evaluate: typeof bounded.evaluate }).evaluate = bounded.evaluate
      ;(adapter as { navigate: typeof originalNavigate }).navigate = (navigable, url, options) => {
        if (!stall) case2Navigations.push(url)
        return originalNavigate(navigable, url, options)
      }

      const first = yield* Effect.forkChild(
        guarded("interrupted during body", () =>
          Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto("https://example.test/")
            stall = true
            yield* Deferred.succeed(ready, undefined)
            return yield* Effect.never
          }))
      )

      yield* Deferred.await(ready)
      // Completes without advancing TestClock because the interrupted newPage finalizer skips readStorage/readPage
      const firstExit = yield* Fiber.interrupt(first).pipe(Effect.andThen(Fiber.await(first)))
      assert.isTrue(Exit.isFailure(firstExit) && Cause.hasInterrupts(firstExit.cause))
      assert.strictEqual(realmCalls, 0)
      assert.strictEqual(evaluateCalls, 0)

      stall = false
      case2Navigations.length = 0

      let secondContext: UserContext.UserContext | undefined
      yield* guarded("next passing case", () =>
        Effect.gen(function*() {
          secondContext = yield* SharedContext.current
          yield* SharedContext.newPage
        }))

      assert.notStrictEqual(secondContext, firstContext)
      assert.deepStrictEqual(case2Navigations, [])
    }).pipe(Effect.scoped, Effect.provide(SharedContext.layer(Browser.layerTest("")))))

  it.effect("preserves a failing case's original error when reset fails and recovers on the next case", () => {
    let opens = 0
    const flakyBrowser = Layer.effect(
      Browser.Browser,
      Effect.map(Browser.Browser, (browser) =>
        new Proxy(browser, {
          get: (target, key) => {
            if (key !== "newContext") return Reflect.get(target, key)
            return (...args: Parameters<Browser.Browser["newContext"]>) =>
              Effect.gen(function*() {
                const attempt = ++opens
                if (attempt === 2) return yield* Effect.fail("replacement context failed")
                const context = yield* target.newContext(...args)
                if (attempt === 1) {
                  // A close failure on the old scope must not abort replacement
                  yield* Effect.addFinalizer(() => Effect.die(new Error("old context close failed")))
                }
                return context
              })
          }
        }))
    ).pipe(Layer.provide(Browser.layerTest("")))

    return Effect.gen(function*() {
      const shared = yield* SharedContext.Shared
      const firstContext = yield* shared.current
      let page!: Page.Page

      const firstExit = yield* Effect.exit(
        guarded("normal failure with failing reset", () =>
          Effect.gen(function*() {
            page = yield* SharedContext.newPage
            yield* shared.note(["stale note from failed case"])
            return yield* Effect.fail("original-case-error")
          }))
      )

      assert.deepStrictEqual(Exit.findErrorOption(firstExit), Option.some("original-case-error"))
      // Attempt 1 opened initial context; attempt 2 ran after close failed and failed to reopen
      assert.strictEqual(opens, 2)
      // With held cleared, shared.read no-ops cleanly
      yield* shared.read(page)

      let secondContext: UserContext.UserContext | undefined
      yield* guarded("next case recovers", () =>
        Effect.gen(function*() {
          secondContext = yield* SharedContext.current
          yield* SharedContext.newPage
        }))

      assert.strictEqual(opens, 3)
      assert.notStrictEqual(secondContext, firstContext)
    }).pipe(Effect.scoped, Effect.provide(SharedContext.layer(flakyBrowser)))
  })

  it.effect("completes settle uninterruptibly without leaving held pointing at a closed context", () => {
    let opens = 0
    return Effect.gen(function*() {
      const openStarted = yield* Deferred.make<void>()
      const releaseOpen = yield* Deferred.make<void>()

      const delayedBrowser = Layer.effect(
        Browser.Browser,
        Effect.map(Browser.Browser, (browser) =>
          new Proxy(browser, {
            get: (target, key) => {
              if (key !== "newContext") return Reflect.get(target, key)
              return (...args: Parameters<Browser.Browser["newContext"]>) =>
                Effect.gen(function*() {
                  const attempt = ++opens
                  if (attempt === 2) {
                    yield* Deferred.succeed(openStarted, undefined)
                    yield* Deferred.await(releaseOpen)
                  }
                  return yield* target.newContext(...args)
                })
            }
          }))
      ).pipe(Layer.provide(Browser.layerTest("")))

      yield* Effect.gen(function*() {
        const shared = yield* SharedContext.Shared
        const firstContext = yield* shared.current
        yield* shared.note(["leftover forcing replacement"])

        const settling = yield* Effect.forkChild(shared.settle)
        yield* Deferred.await(openStarted)

        const interrupting = yield* Effect.forkChild(Fiber.interrupt(settling), { startImmediately: true })
        yield* Effect.yieldNow
        assert.isUndefined(settling.pollUnsafe())

        yield* Deferred.succeed(releaseOpen, undefined)
        yield* Fiber.join(interrupting)
        yield* Fiber.await(settling)

        const after = yield* shared.current
        assert.notStrictEqual(after, firstContext)
        assert.strictEqual(opens, 2)
        // Next case runs cleanly on the replacement context
        yield* guarded("case after interrupted settle", () =>
          Effect.gen(function*() {
            yield* SharedContext.newPage
          }))
      }).pipe(Effect.scoped, Effect.provide(SharedContext.layer(delayedBrowser)))
    })
  })

  it.effect("does not report a skip when interrupted during the cookie check in settle", () =>
    Effect.gen(function*() {
      const { context, result } = skippable()
      const { adapter } = modelOf(yield* SharedContext.current)
      const cookies = adapter.cookies
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      ;(adapter as { cookies: typeof cookies }).cookies = (id, within) =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(cookies(id, within))
        )

      const running = yield* Effect.forkChild(
        guarded("skipped before settle", (context) => Effect.sync(() => context.skip()), context)
      )
      yield* Deferred.await(entered)
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(running), { startImmediately: true })
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(interrupting)
      const exit = yield* Fiber.await(running)
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause))
      assert.isFalse(result.pending)
    }).pipe(Effect.scoped, Effect.provide(SharedContext.layer(Browser.layerTest("")))))

  it.effect("replaces the shared context before re-raising when cookies.list fails in settle", () =>
    Effect.gen(function*() {
      const shared = yield* SharedContext.Shared
      const firstContext = yield* shared.current
      const { adapter } = modelOf(firstContext)
      const originalCookies = adapter.cookies
      const entered = yield* Deferred.make<void>()

      const bounded = BoundedAdapter.make({
        ...adapter,
        cookies: (contextId: UserContext.Id) =>
          Effect.flatMap(
            Operation.current,
            (current) =>
              contextId === firstContext.id && Option.isSome(current) && current.value.name === "CookieJar.list"
                ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
                : originalCookies(contextId)
          )
      } as unknown as Adapter.AdapterConnection)
      ;(adapter as { cookies: typeof bounded.cookies }).cookies = bounded.cookies

      const running = yield* Effect.forkChild(
        guarded("stalled cookies.list", () =>
          Effect.gen(function*() {
            yield* SharedContext.newPage
          }))
      )

      yield* Deferred.await(entered)
      yield* TestClock.adjust("5 seconds")
      const exit = yield* Fiber.await(running)

      if (!Exit.isFailure(exit)) assert.fail("expected cookies.list failure")
      const failure = Cause.squash(exit.cause)
      assert.isTrue(Deadline.isTimeout(failure))
      assert.strictEqual((failure as Deadline.Timeout).operation, "CookieJar.list")

      const secondContext = yield* shared.current
      assert.notStrictEqual(secondContext, firstContext)

      yield* guarded("next case after cookies failure", () =>
        Effect.gen(function*() {
          yield* SharedContext.newPage
        }))
    }).pipe(Effect.scoped, Effect.provide(SharedContext.layer(Browser.layerTest("")))))

  it.effect("recycles the browser during reset when at the page limit", () => {
    const backend = recycling(Browser.layerTest(""), 2)
    return Effect.gen(function*() {
      const shared = yield* SharedContext.Shared
      const recycler = yield* Recycler
      const firstContext = yield* shared.current

      const exit = yield* Effect.exit(
        guarded("fails at page limit", () =>
          Effect.gen(function*() {
            yield* SharedContext.newPage
            yield* SharedContext.newPage
            return yield* Effect.fail("boom")
          }))
      )

      assert.deepStrictEqual(Exit.findErrorOption(exit), Option.some("boom"))
      assert.strictEqual((yield* recycler.stats).launches, 2)
      assert.notStrictEqual(yield* shared.current, firstContext)

      yield* guarded("next case after recycled reset", () =>
        Effect.gen(function*() {
          yield* SharedContext.newPage
        }))
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(SharedContext.layer(backend), backend)))
  })

  it.effect("recovers on the next case when recycling fails to launch the replacement browser", () => {
    let launches = 0
    const backend = Layer.effect(
      Browser.Browser,
      Effect.gen(function*() {
        if (++launches === 2) return yield* Effect.fail("browser launch failed")
        const browser = yield* Browser.Browser
        let closed = false
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            closed = true
          })
        )
        return new Proxy(browser, {
          get: (target, key) => {
            if (key !== "newContext") return Reflect.get(target, key)
            return (...args: Parameters<Browser.Browser["newContext"]>) =>
              closed ? Effect.die("context opened on a closed browser") : target.newContext(...args)
          }
        })
      })
    ).pipe(Layer.provide(Browser.layerTest("")))
    const recycled = recycling(backend, 1)
    return Effect.gen(function*() {
      const shared = yield* SharedContext.Shared
      const original = yield* shared.current
      yield* Effect.scoped(original.newPage)
      const reset = yield* Effect.exit(shared.reset)
      assert.deepStrictEqual(Exit.findErrorOption(reset), Option.some("browser launch failed"))
      const recovered = yield* shared.current
      yield* Effect.scoped(recovered.newPage)
      assert.strictEqual(launches, 3)
    }).pipe(Effect.provide(SharedContext.layer(recycled)))
  })

  it.effect("gives readPage a fresh 5-second budget under an already-expired enclosing deadline", () =>
    Effect.gen(function*() {
      const shared = yield* SharedContext.Shared
      const context = yield* shared.current
      const page = yield* context.newPage
      yield* page.goto("https://example.test/")

      const { adapter } = modelOf(context)
      const entered = yield* Deferred.make<void>()
      const bounded = BoundedAdapter.make({
        ...adapter,
        realm: () => Effect.succeed("realm-1" as Target.RealmId),
        evaluate: () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Effect.sleep("2 seconds")),
            Effect.as({
              _tag: "Value" as const,
              value: {
                type: "string" as const,
                value: JSON.stringify({
                  origin: "https://example.test",
                  localStorage: 1,
                  databases: 0,
                  registrations: 0
                })
              }
            })
          )
      } as unknown as Adapter.AdapterConnection)
      ;(adapter as { realm: typeof bounded.realm; evaluate: typeof bounded.evaluate }).realm = bounded.realm
      ;(adapter as { realm: typeof bounded.realm; evaluate: typeof bounded.evaluate }).evaluate = bounded.evaluate

      const reading = yield* Effect.gen(function*() {
        yield* TestClock.adjust("200 millis")
        assert.deepStrictEqual(yield* Deadline.remaining, Option.some(Duration.zero))
        return yield* Effect.forkChild(shared.read(page))
      }).pipe(Deadline.within("100 millis"))

      yield* Deferred.await(entered)
      yield* TestClock.adjust("2 seconds")
      yield* Fiber.join(reading)

      const leftovers = yield* shared.settle
      assert.include(leftovers, "1 localStorage item(s) on https://example.test")
    }).pipe(Effect.scoped, Effect.provide(SharedContext.layer(Browser.layerTest("")))))

  it.effect("does not call navigateBack after readPage's 5-second budget expires and leaves committed origins pending for settle", () =>
    Effect.gen(function*() {
      const shared = yield* SharedContext.Shared
      const firstContext = yield* shared.current
      const { adapter } = modelOf(firstContext)
      const originalNavigate = adapter.navigate

      const navigations: Array<string> = []
      const entered = yield* Deferred.make<void>()
      let stallEvaluate = false

      const bounded = BoundedAdapter.make({
        ...adapter,
        realm: () => Effect.succeed("realm-1" as Target.RealmId),
        evaluate: () =>
          stallEvaluate
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.succeed({ _tag: "Value" as const, value: { type: "undefined" as const } })
      } as unknown as Adapter.AdapterConnection)
      ;(adapter as { realm: typeof bounded.realm; evaluate: typeof bounded.evaluate }).realm = bounded.realm
      ;(adapter as { realm: typeof bounded.realm; evaluate: typeof bounded.evaluate }).evaluate = bounded.evaluate

      const pageScope = yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* firstContext.newPage
        yield* page.goto("https://example.test/")
        ;(adapter as { navigate: typeof originalNavigate }).navigate = (navigable, url, options) => {
          navigations.push(url)
          return originalNavigate(navigable, url, options)
        }
        stallEvaluate = true
        const reading = yield* Effect.forkChild(shared.read(page))
        yield* Deferred.await(entered)
        yield* TestClock.adjust("5 seconds")
        yield* Fiber.join(reading)
        return true
      }))

      assert.isTrue(pageScope)
      assert.deepStrictEqual(navigations, [])

      // Stop stalling evaluate (it still returns unreadable undefined); settle must see the pending origin and replace the context
      stallEvaluate = false
      const leftovers = yield* shared.settle
      assert.deepStrictEqual(leftovers, [])
      assert.include(navigations, "https://example.test/")
      assert.notStrictEqual(yield* shared.current, firstContext)
    }).pipe(Effect.scoped, Effect.provide(SharedContext.layer(Browser.layerTest("")))))

  /** A fake browser whose `cookies` capability reads as given. */
  const withCookies = (status: "supported" | "partial") =>
    Layer.effect(
      Browser.Browser,
      Effect.map(
        Browser.Browser,
        (browser) =>
          Browser.Browser.of(Object.assign(Object.create(Object.getPrototypeOf(browser)), browser, {
            capabilities: Effect.map(browser.capabilities, (set) =>
              new Browser.CapabilitySet({
                entries: [...set.entries, { name: "cookies", status, evidence: "test", limitations: [] }]
              }))
          }))
      )
    ).pipe(Layer.provideMerge(Browser.layerTest("")))

  for (const [status, exports] of [["supported", 0], ["partial", 1]] as const) {
    it.effect(`exports a closing page's storage ${exports} time(s) where cookies are ${status}`, () =>
      Effect.gen(function*() {
        const shared = yield* SharedContext.Shared
        const { adapter } = modelOf(yield* shared.current)
        const cookies = adapter.cookies
        let exported = 0
        ;(adapter as { cookies: typeof cookies }).cookies = (id, within) =>
          Effect.flatMap(Operation.current, (current) => {
            if (Option.isSome(current) && current.value.name === "UserContext.exportStorageState") exported++
            return cookies(id, within)
          })
        yield* guarded("closes a page", () =>
          Effect.gen(function*() {
            yield* SharedContext.newPage
          }))
        assert.strictEqual(exported, exports)
      }).pipe(Effect.scoped, Effect.provide(SharedContext.layer(withCookies(status)))))
  }

  it.effect("fails a case whose page doesn't answer the storage read, and probes it, without an export", () =>
    Effect.gen(function*() {
      const shared = yield* SharedContext.Shared
      const firstContext = yield* shared.current
      const { adapter } = modelOf(firstContext)
      const originalNavigate = adapter.navigate

      const entered = yield* Deferred.make<void>()
      const evaluations: Array<string> = []
      const navigations: Array<string> = []
      const bounded = BoundedAdapter.make({
        ...adapter,
        realm: () => Effect.succeed("realm-1" as Target.RealmId),
        evaluate: () =>
          Effect.flatMap(Operation.current, (current) => {
            evaluations.push(Option.isSome(current) ? current.value.name : "")
            return Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
          })
      } as unknown as Adapter.AdapterConnection)
      ;(adapter as { realm: typeof bounded.realm; evaluate: typeof bounded.evaluate }).realm = bounded.realm
      ;(adapter as { realm: typeof bounded.realm; evaluate: typeof bounded.evaluate }).evaluate = bounded.evaluate

      const running = yield* Effect.forkChild(
        guarded("stalled storage read", () =>
          Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto("https://example.test/")
            ;(adapter as { navigate: typeof originalNavigate }).navigate = (navigable, url, options) => {
              navigations.push(url)
              return originalNavigate(navigable, url, options)
            }
          }))
      )
      yield* Deferred.await(entered)
      // The read's 5 seconds, then each probe's 2, which starts once the one before has ended
      for (let second = 0; second < 30 && running.pollUnsafe() === undefined; second++) {
        yield* TestClock.adjust("1 second")
      }
      const exit = yield* Fiber.await(running)

      if (!Exit.isFailure(exit)) assert.fail("expected the case to fail")
      assert.include(Cause.pretty(exit.cause), "storage that couldn't be read: ")
      assert.include(evaluations, "Page.evaluate", "the stalled page was asked again")
      assert.include(navigations, "https://example.test/", "a new page was sent to the origin")
      assert.notStrictEqual(yield* shared.current, firstContext)
    }).pipe(Effect.scoped, Effect.provide(SharedContext.layer(withCookies("supported")))))

  it.effect("names the open page's storage and reports an unreadable frame when its read stalls", () =>
    Effect.gen(function*() {
      const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
      const entered = yield* Deferred.make<void>()
      const child = Target.DocumentId.make("child-document")
      let reads = 0
      let emit!: Adapter.Sink
      const backend = BrowserImpl.layer((sink) => {
        emit = sink
        return Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({
            entries: [...Fake.capabilities, { name: "cookies", status: "supported", evidence: "test", limitations: [] }]
          })
        })(sink).pipe(Effect.map((fake): Adapter.AdapterConnection => ({
          ...fake,
          realm: (document) => Effect.succeed(Target.RealmId.make(String(document)))
        })))
      })
      yield* Effect.gen(function*() {
        const shared = yield* SharedContext.Shared
        const before = yield* shared.current
        // Leave the enclosing five-second bound as the only timer. A separate adapter timeout could
        // finish the frame read first and let the whole read return normally.
        const { adapter } = modelOf(before)
        ;(adapter as { evaluate: typeof adapter.evaluate }).evaluate = (realm) =>
          String(realm) === String(child)
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.succeed({
              _tag: "Value",
              value: {
                type: "string",
                value: JSON.stringify({
                  origin: "https://example.test",
                  localStorage: reads++ === 0 ? 1 : 0,
                  databases: 0,
                  registrations: 0
                })
              }
            })
        const running = yield* Effect.forkChild(guarded("stalled frame", () =>
          Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto("https://example.test/")
            const frame = Target.NavigableId.make("child")
            yield* emit({ _tag: "FrameAdded", frame, parent: page.id, page: page.id })
            yield* emit({
              _tag: "DocumentCommitted",
              navigable: frame,
              document: child,
              url: "https://example.test/child" as Url.Url,
              origin: "https://example.test",
              name: Option.none(),
              createdBy: { _tag: "Navigation", navigation: "loaded" as PageNavigation.Id },
              replaced: Option.none(),
              evidence: "test"
            })
          })))
        yield* Deferred.await(entered)
        yield* TestClock.adjust("5 seconds")
        const exit = yield* Fiber.await(running)
        if (!Exit.isFailure(exit)) assert.fail("expected the case to fail")
        assert.include(Cause.pretty(exit.cause), "1 localStorage item(s) on https://example.test")
        assert.include(Cause.pretty(exit.cause), "storage that couldn't be read: ")
        assert.notStrictEqual(yield* shared.current, before)
      }).pipe(
        Effect.scoped,
        Effect.provide(SharedContext.layer(backend)),
        Effect.provideService(BrowserClock.CurrentClock, clock)
      )
    }))

  for (const stall of ["the navigation back", "the read of the document navigated back to"] as const) {
    for (const items of [1, 0]) {
      const outcome = items > 0 ? "fails a case, naming what its open document holds," : "passes a case"
      it.effect(`${outcome} where ${stall} never answers`, () =>
        Effect.gen(function*() {
          const shared = yield* SharedContext.Shared
          const firstContext = yield* shared.current
          const { adapter } = modelOf(firstContext)

          const entered = yield* Deferred.make<void>()
          const never = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
          // The fake browser commits every document at example.test, so the page's open one reads as another origin's,
          // which leaves example.test to be navigated back to. Only the first read, the closing page's, finds the
          // items, so no later one can name them in its place
          let reads = 0
          const bounded = BoundedAdapter.make({
            ...adapter,
            realm: () => Effect.succeed("realm-1" as Target.RealmId),
            evaluate: () =>
              Effect.suspend(() => {
                const read = reads++
                if (read > 0 && stall === "the read of the document navigated back to") return never
                return Effect.succeed({
                  _tag: "Value" as const,
                  value: {
                    type: "string" as const,
                    value: JSON.stringify({
                      origin: "https://open.test",
                      localStorage: read === 0 ? items : 0,
                      databases: 0,
                      registrations: 0
                    })
                  }
                })
              })
          } as unknown as Adapter.AdapterConnection)
          ;(adapter as { realm: typeof bounded.realm; evaluate: typeof bounded.evaluate }).realm = bounded.realm
          ;(adapter as { realm: typeof bounded.realm; evaluate: typeof bounded.evaluate }).evaluate = bounded.evaluate

          const running = yield* Effect.forkChild(
            guarded("stalled return", () =>
              Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                yield* page.goto("https://example.test/")
                if (stall === "the navigation back") {
                  ;(adapter as { navigate: typeof adapter.navigate }).navigate = () => never
                }
              }))
          )
          yield* Deferred.await(entered)
          // The closing page's 5 seconds, then those of the page opened to read what it left pending
          for (let second = 0; second < 30 && running.pollUnsafe() === undefined; second++) {
            yield* TestClock.adjust("1 second")
          }
          const exit = yield* Fiber.await(running)

          if (items === 0) {
            assert.deepStrictEqual(exit, Exit.void)
          } else {
            if (!Exit.isFailure(exit)) assert.fail("expected the case to fail")
            assert.include(Cause.pretty(exit.cause), "1 localStorage item(s) on https://open.test")
            assert.notInclude(Cause.pretty(exit.cause), "couldn't be read")
          }
          assert.notStrictEqual(yield* shared.current, firstContext)
        }).pipe(Effect.scoped, Effect.provide(SharedContext.layer(withCookies("supported")))))
    }
  }
})
