/** Scoped overlay handlers must validate ownership before doing any browser work. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import {
  Browser,
  Deadline,
  type Declaration,
  Diagnostics,
  Expect,
  type Locator,
  Target,
  Trace
} from "@usestrider/browser"
import { Protocol } from "@usestrider/browser/protocol"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Zip from "effect/encoding/Zip"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import { TestClock } from "effect/testing"
import { execFileSync } from "node:child_process"
import type * as Access from "../src/internal/access.ts"
import * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Engine from "../src/internal/engine.ts"
import * as Execution from "../src/internal/execution.ts"
import * as Fake from "../src/internal/fake.ts"
import { LocatorImpl } from "../src/internal/locator.ts"
import * as LocatorHandlers from "../src/internal/locatorHandlers.ts"
import * as Operation from "../src/internal/operation.ts"
import type * as MonotonicInstant from "../src/MonotonicInstant.ts"

describe("Page.addLocatorHandler", () => {
  it.effect("registration and idempotent removal do not evaluate the page or invoke the callback", () => {
    let evaluations = 0
    let callbacks = 0
    const layer = BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink).pipe(Effect.map((adapter) => ({
        ...adapter,
        evaluate: (...args: Parameters<typeof adapter.evaluate>) => {
          evaluations++
          return adapter.evaluate(...args)
        }
      })))
    )
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const trigger = page.locator("#overlay")
      const registration = yield* page.addLocatorHandler(trigger, (received) =>
        Effect.sync(() => {
          assert.strictEqual(received, trigger)
          callbacks++
        }))
      assert.strictEqual(callbacks, 0)
      yield* registration.remove
      yield* registration.remove
      assert.strictEqual(callbacks, 0)
      assert.strictEqual(evaluations, 0)
    }).pipe(Effect.scoped, Effect.provide(layer))
  })

  it.effect("rejects a locator from another page before invoking its callback", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const other = yield* Browser.newPage()
      const error = yield* page.addLocatorHandler(
        other.locator("#overlay"),
        () => Effect.die("A foreign-page handler must never run")
      ).pipe(Effect.flip)
      assert.strictEqual(error._tag, "PageError")
      if (error._tag === "PageError") {
        assert.strictEqual(error.operation, "Page.addLocatorHandler")
        assert.strictEqual(error.reason._tag, "InvalidInput")
      }
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))
  it.effect("rejects foreign runtime ownership even if a locator carries the registering page entry", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      yield* Effect.gen(function*() {
        const other = yield* Browser.newPage()
        const local = page.locator("body") as LocatorImpl
        const foreign = other.locator("body") as LocatorImpl
        const crossed = new LocatorImpl({ ...foreign.owner, page: local.owner.page }, foreign.steps)
        const failure = yield* page.addLocatorHandler(crossed, () => Effect.die("Foreign callback ran")).pipe(
          Effect.flip
        )
        assert.strictEqual(failure._tag, "PageError")
        if (failure._tag === "PageError") assert.strictEqual(failure.reason._tag, "InvalidInput")
      }).pipe(Effect.scoped, Effect.provide(Browser.layerTest("")))
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))
})

/** A wire fixture for public handler lifetime tests, without a browser or real-clock sleeps. */
const fixture = (expectationMiss = false, isolatedWorlds = false, asyncRounds = false) => {
  let visible = true
  let visibility: (() => boolean) | undefined
  let nextActionBlocker: Engine.NotReady | undefined
  let cooperation: ((command: Engine.CooperativeCommand) => Engine.CooperativeResponse | undefined) | undefined
  const decisions: Array<string> = []
  let hiddenWait: Effect.Effect<void> = Effect.void
  let hiddenHandler:
    | (() => Effect.Effect<Adapter.RemoteResult | undefined, Adapter.AdapterError>)
    | undefined
  const sessionOps = new Map<string, string>()
  const requests: Array<{ readonly page: string; readonly request: string }> = []
  const layer = BrowserImpl.layer((sink) =>
    Fake.connect([], {
      info: new Browser.Info(Fake.info),
      capabilities: new Browser.CapabilitySet({
        entries: Fake.capabilities.map((entry) =>
          entry.name === "isolatedWorlds" && isolatedWorlds ? { ...entry, status: "supported", limitations: [] } : entry
        )
      })
    })(sink).pipe(
      Effect.map((adapter) => ({
        ...adapter,
        realm: (document: Target.DocumentId) => Effect.succeed(Target.RealmId.make(document)),
        evaluate: Effect.fnUntraced(function*(realm: Target.RealmId, call: Adapter.EvaluationCall) {
          if (call.functionDeclaration === Engine.install) {
            return { _tag: "Value", value: { type: "string", value: "installed" } } as const
          }
          const arg = call.arguments[0]
          assert(arg?._tag === "Value" && arg.value.type === "string")
          // No element matches: a page-function check observes no match and waits for a change
          if (call.functionDeclaration === Engine.element) {
            return { _tag: "Value", value: { type: "string", value: JSON.stringify({ _tag: "NoMatch" }) } } as const
          }
          const request = JSON.parse(arg.value.value)
          requests.push({ page: realm, request: request.command ?? request.op })
          if (request.command === "resume") decisions.push(request.decision)
          const ready = {
            _tag: "Ready",
            element: "input",
            point: null,
            scrolled: false,
            draggable: false,
            checked: null,
            fill: null,
            selected: null
          }
          let response: unknown
          if (call.functionDeclaration === Engine.cooperate) {
            if (request.command === "start") {
              sessionOps.set(request.session, request.request.op)
              if (asyncRounds) yield* Effect.yieldNow
            }
            response = request.command === "start" ?
              { _tag: "Check", token: request.session, final: request.final || request.request.apply === true }
              : request.command === "cancel" ?
              { _tag: "Disposed" }
              : {
                _tag: "Done",
                response: request.command === "finish" ?
                  sessionOps.get(request.session) === "act" ?
                    { _tag: "NotReady", reason: { _tag: "NoMatch" }, history: [], scrolled: false, checked: false } :
                    { _tag: "Expected", passed: false, observed: "waiting", changed: false }
                  : request.decision === "restart"
                  ? undefined
                  : expectationMiss
                  ? { _tag: "Expected", passed: false, observed: "waiting", changed: false }
                  : ready
              }
            if (request.command === "resume" && request.decision === "restart") response = { _tag: "Restart" }
            if (
              request.command === "resume" && request.decision === "continue" &&
              sessionOps.get(request.session) === "act" && nextActionBlocker !== undefined
            ) {
              response = {
                _tag: "Done",
                response: {
                  _tag: "NotReady",
                  reason: nextActionBlocker,
                  history: [],
                  scrolled: false,
                  checked: true
                }
              }
              nextActionBlocker = undefined
            }
            response = cooperation?.(request) ?? response
          } else if (request.op === "change") {
            response = { _tag: "Watching", changed: false, token: request.next }
          } else if (request.op === "unwatch") {
            response = { _tag: "Watching", changed: false, token: "" }
          } else if (request.op === "visible") {
            if (asyncRounds) yield* Effect.yieldNow
            response = { _tag: "Visible", count: 1, visible: visibility?.() ?? visible }
          } else if (request.op === "expect") {
            if (request.expectation._tag === "Hidden") {
              if (hiddenHandler !== undefined) {
                const custom = yield* hiddenHandler()
                if (custom !== undefined) return custom
              }
              yield* hiddenWait
            }
            response = {
              _tag: "Expected",
              passed: request.expectation._tag === "Hidden" ? !visible : true,
              observed: visible,
              changed: false
            }
          } else response = ready
          return { _tag: "Value", value: { type: "string", value: JSON.stringify(response) } } as const
        })
      }))
    )
  )
  return {
    layer,
    requests,
    decisions,
    /** Sees each command of a cooperative round, and may answer it in the page's place. */
    onCooperate: (answer: typeof cooperation) => {
      cooperation = answer
    },
    blockNextAction: (reason: Engine.NotReady) => {
      nextActionBlocker = reason
    },
    setVisibility: (read: () => boolean) => {
      visibility = read
    },
    hide: () => {
      visible = false
    },
    show: () => {
      visible = true
    },
    waitHidden: (wait: Effect.Effect<void>) => {
      hiddenWait = wait
    },
    onHidden: (handler: () => Effect.Effect<Adapter.RemoteResult | undefined, Adapter.AdapterError>) => {
      hiddenHandler = handler
    }
  }
}

/** A deterministic browser clock whose sleeps wait until the test wakes a chosen waiter. */
const steeredClock = () => {
  let at = 0
  const waiters: Array<Deferred.Deferred<void>> = []
  const clock: BrowserClock.BrowserClock = {
    now: () => at as MonotonicInstant.MonotonicInstant,
    sleep: () =>
      Effect.suspend(() => {
        const waiter = Deferred.makeUnsafe<void>()
        waiters.push(waiter)
        return Deferred.await(waiter).pipe(
          Effect.ensuring(Effect.sync(() => {
            const index = waiters.indexOf(waiter)
            if (index !== -1) waiters.splice(index, 1)
          }))
        )
      })
  }
  return {
    clock,
    waiters,
    advance: (millis: number) => {
      at += millis * 1e6
    },
    wake: (index: number) => {
      const waiter = waiters[index]
      assert(waiter !== undefined, `Expected waiter at index ${index}, have ${waiters.length}`)
      return Deferred.succeed(waiter, undefined)
    }
  }
}

class CallbackService extends Context.Service<CallbackService, { readonly value: number }>()("test/CallbackService") {}

describe("locator handler execution", () => {
  it("drops callback-only services while a removed registration is retained", () => {
    const script = `
import * as Browser from ${JSON.stringify(new URL("../src/Browser.ts", import.meta.url).href)}
import * as Effect from 'effect/Effect'
import * as Context from 'effect/Context'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Scope from 'effect/Scope'
import * as Exit from 'effect/Exit'
import assert from 'node:assert/strict'
class Service extends Context.Service()('retention/service') {}
let retained
const runtime = ManagedRuntime.make(Browser.layerTest(''))
const scope = Effect.runSync(Scope.make())
async function acquire() {
  const value = { marker: 'callback-only service' }
  const weak = new WeakRef(value)
  retained = await runtime.runPromise(Effect.gen(function*() {
    const page = yield* Browser.newPage()
    const registration = yield* page.addLocatorHandler(page.locator('body'), () => Effect.asVoid(Service)).pipe(Effect.provideService(Service, value))
    yield* registration.remove
    return registration
  }).pipe(Scope.provide(scope)))
  return weak
}
const weak = await acquire()
for (let i=0; i<20; i++) { global.gc(); await new Promise(resolve => setImmediate(resolve)) }
assert.ok(retained)
assert.equal(weak.deref(), undefined, 'removed registration retains callback services')
console.log('callback-only service released while registration and open scope retained')
await runtime.runPromise(Scope.close(scope, Exit.void))
await runtime.dispose()

    `
    const output = execFileSync(process.execPath, ["--expose-gc", "--input-type=module", "--eval", script], {
      encoding: "utf8"
    })
    assert.include(output, "callback-only service released")
  })

  it.effect("captures callback services while inheriting the triggering operation and clock", () => {
    const f = fixture()
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      let operation = ""
      let value = 0
      yield* page.addLocatorHandler(page.locator("#overlay"), () =>
        Effect.gen(function*() {
          operation = (yield* Operation.record).name
          assert.strictEqual((yield* Effect.currentSpan).name, "Locator.focus")
          value = (yield* CallbackService).value
          yield* Effect.forkChild(page.locator("#inside").focus()).pipe(Effect.flatMap(Fiber.join))
          f.hide()
        })).pipe(Effect.provideService(CallbackService, { value: 42 }), Deadline.within("1 millis"))
      yield* page.locator("#target").focus()
      assert.strictEqual(value, 42)
      assert.strictEqual(operation, "Locator.focus")
    }).pipe(Effect.scoped, Effect.provide(f.layer))
  })

  it.effect("inherits the live triggering clock and charges callback waiting to one deadline", () => {
    const f = fixture()
    return Effect.gen(function*() {
      const clock = BrowserClock.fromClock(yield* Clock.Clock)
      const registrationClock = { ...clock }
      const entered = yield* Deferred.make<void>()
      let left = 0
      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* page.addLocatorHandler(page.locator("#overlay"), () =>
          Effect.gen(function*() {
            assert.strictEqual(yield* BrowserClock.CurrentClock, clock)
            yield* Deferred.succeed(entered, undefined)
            yield* BrowserClock.sleep(40)
            left = (yield* Operation.record).left()
            f.hide()
          })).pipe(Effect.provideService(BrowserClock.CurrentClock, registrationClock))
        const action = yield* page.locator("#target").focus().pipe(Deadline.within("100 millis"), Effect.forkChild)
        yield* Deferred.await(entered)
        yield* TestClock.adjust("40 millis")
        yield* Fiber.join(action)
        assert.strictEqual(left, 60)
      }).pipe(Effect.scoped, Effect.provide(f.layer), Effect.provideService(BrowserClock.CurrentClock, clock))
    })
  })

  it.effect("does not let removal or scope cleanup of an old registry disable a later registration", () => {
    const f = fixture()
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const scope = yield* Scope.make()
      const old = yield* page.addLocatorHandler(page.locator("#overlay"), () => Effect.void).pipe(Scope.provide(scope))
      yield* old.remove
      let calls = 0
      yield* page.addLocatorHandler(page.locator("#overlay"), () =>
        Effect.sync(() => {
          calls++
          f.hide()
        }))
      yield* old.remove
      yield* Scope.close(scope, Exit.void)
      assert.notStrictEqual((page.locator("#target") as LocatorImpl).owner.page.execution, Execution.ordinary)
      yield* page.locator("#target").focus()
      assert.strictEqual(calls, 1)
    }).pipe(Effect.scoped, Effect.provide(f.layer))
  })

  it.effect("keeps last-registration dispatch active through hidden waits and concurrent actions", () => {
    const f = fixture()
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const owner = (page.locator("#target") as LocatorImpl).owner
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let callbacks = 0
      f.waitHidden(Effect.andThen(Deferred.succeed(entered, undefined), Deferred.await(release)))
      const registration = yield* page.addLocatorHandler(page.locator("#overlay"), () =>
        Effect.sync(() => {
          callbacks++
          f.hide()
        }), { times: 1 })
      const first = yield* page.locator("#first").focus().pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      yield* registration.remove
      const second = yield* page.locator("#second").focus().pipe(Effect.forkChild)
      yield* Effect.yieldNow
      assert.notStrictEqual(owner.page.execution, Execution.ordinary)
      assert.isUndefined(second.pollUnsafe())
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(first)
      yield* Fiber.join(second)
      assert.strictEqual(callbacks, 1)
      assert.strictEqual(owner.page.execution, Execution.ordinary)
    }).pipe(Effect.scoped, Effect.provide(f.layer))
  })

  it.effect("scope closure interrupts a selected callback and prevents the triggering action succeeding", () => {
    const f = fixture()
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const scope = yield* Scope.make()
      const entered = yield* Deferred.make<void>()
      yield* page.addLocatorHandler(
        page.locator("#overlay"),
        () => Effect.andThen(Deferred.succeed(entered, undefined), Effect.never)
      ).pipe(Scope.provide(scope))
      const action = yield* page.locator("#target").focus().pipe(Effect.exit, Effect.forkChild)
      yield* Deferred.await(entered)
      yield* Scope.close(scope, Exit.void)
      const exit = yield* Fiber.join(action)
      assert.isTrue(Exit.isFailure(exit))
      if (Exit.isFailure(exit)) assert.isTrue(Cause.hasInterrupts(exit.cause))
      assert.strictEqual((page.locator("#target") as LocatorImpl).owner.page.execution, Execution.ordinary)
    }).pipe(Effect.scoped, Effect.provide(f.layer))
  })

  it.effect("scope closure waits for a selected callback's finalizers before releasing its services", () => {
    const f = fixture()
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const scope = yield* Scope.make()
      const entered = yield* Deferred.make<void>()
      const finalizing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* page.addLocatorHandler(
        page.locator("#overlay"),
        () =>
          Effect.andThen(Deferred.succeed(entered, undefined), Effect.never).pipe(
            Effect.ensuring(Effect.andThen(Deferred.succeed(finalizing, undefined), Deferred.await(release)))
          )
      ).pipe(Scope.provide(scope))
      const action = yield* page.locator("#target").focus().pipe(Effect.exit, Effect.forkChild)
      yield* Deferred.await(entered)
      const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild)
      yield* Deferred.await(finalizing)
      yield* Effect.yieldNow
      yield* Effect.sync(() => assert.isUndefined(closing.pollUnsafe())).pipe(
        Effect.ensuring(Deferred.succeed(release, undefined))
      )
      yield* Fiber.join(closing)
      assert.isTrue(Exit.isFailure(yield* Fiber.join(action)))
    }).pipe(Effect.scoped, Effect.provide(f.layer))
  })

  it.effect("interrupts a callback that closes its own registration scope without joining itself", () => {
    const f = fixture()
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const scope = yield* Scope.make()
      yield* page.addLocatorHandler(page.locator("#overlay"), () => Scope.close(scope, Exit.void)).pipe(
        Scope.provide(scope)
      )
      const exit = yield* page.locator("#target").focus().pipe(Effect.exit)
      assert.isTrue(Exit.isFailure(exit))
      if (Exit.isFailure(exit)) assert.isTrue(Cause.hasInterrupts(exit.cause))
    }).pipe(Effect.scoped, Effect.provide(f.layer))
  })

  it.effect("finishes removal called by a callback's finalizer", () => {
    const f = fixture()
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      let removed = false
      const registration: Declaration.Registration = yield* page.addLocatorHandler(
        page.locator("#overlay"),
        () =>
          Effect.sync(() => f.hide()).pipe(
            Effect.ensuring(
              Effect.suspend(() => registration.remove).pipe(
                Effect.andThen(Effect.sync(() => void (removed = true)))
              )
            )
          )
      )
      yield* page.locator("#target").focus()
      assert.isTrue(removed)
    }).pipe(Effect.scoped, Effect.provide(f.layer))
  })

  it.effect("finishes a callback's finalizer closing its registration scope", () => {
    const f = fixture()
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const scope = yield* Scope.make()
      let closed = false
      yield* page.addLocatorHandler(page.locator("#overlay"), () =>
        Effect.sync(() => f.hide()).pipe(
          Effect.ensuring(Scope.close(scope, Exit.void).pipe(Effect.andThen(Effect.sync(() => void (closed = true)))))
        )).pipe(Scope.provide(scope))
      yield* page.locator("#target").focus().pipe(Effect.exit)
      assert.isTrue(closed)
    }).pipe(Effect.scoped, Effect.provide(f.layer))
  })

  it.effect("explicit self-removal finishes its selected callback and restores dispatch", () => {
    const f = fixture()
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const registration: Declaration.Registration = yield* page.addLocatorHandler(
        page.locator("#overlay"),
        () =>
          Effect.gen(function*() {
            yield* registration.remove
            yield* page.locator("#inside").focus()
            f.hide()
          })
      )
      yield* page.locator("#target").focus()
      assert.strictEqual((page.locator("#target") as LocatorImpl).owner.page.execution, Execution.ordinary)
    }).pipe(Effect.scoped, Effect.provide(f.layer))
  })

  it.effect("preserves custom typed callback errors and defects without retrying", () => {
    const f = fixture()
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const sentinel = Object.assign(new Error("sentinel"), { code: 42, details: { retained: true } })
      let calls = 0
      const registration = yield* page.addLocatorHandler(page.locator("#overlay"), () => {
        calls++
        return Effect.fail(sentinel)
      })
      const failure = yield* page.locator("#target").focus().pipe(Effect.flip)
      assert.strictEqual(failure._tag, "LocatorError")
      if (failure._tag === "LocatorError") {
        assert.strictEqual(failure.reason._tag, "LocatorHandlerFailed")
        if (failure.reason._tag === "LocatorHandlerFailed") assert.strictEqual(failure.reason.error, sentinel)
      }
      assert.strictEqual(calls, 1)
      yield* registration.remove
      yield* page.addLocatorHandler(page.locator("#overlay"), () => Effect.die(sentinel))
      const exit = yield* page.locator("#target").focus().pipe(Effect.exit)
      assert.isTrue(Exit.isFailure(exit))
      if (Exit.isFailure(exit)) assert.strictEqual(Result.getOrThrow(Cause.findDefect(exit.cause)), sentinel)
    }).pipe(Effect.scoped, Effect.provide(f.layer))
  })

  it.effect("locator handler trigger and callback hints follow the active diagnostics preset", () => {
    const f = fixture()
    const local = "a[href='data:text/plain,handler-payload']"
    const strict = "a[href='data:REDACTED']"
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      yield* page.addLocatorHandler(page.locator(local), () => Effect.fail(`Could not dismiss ${local}`))
      for (const preset of ["strict", "local"] as const) {
        const error = yield* page.locator("#target").focus().pipe(Diagnostics.withPreset(preset), Effect.flip)
        assert(error._tag === "LocatorError" && error.reason._tag === "LocatorHandlerFailed")
        const selector = preset === "strict" ? strict : local
        assert.strictEqual(error.reason.trigger, `page.locator(${JSON.stringify(selector)})`)
        assert.strictEqual(error.reason.hint, `Could not dismiss ${selector}`)
      }
    }).pipe(Effect.scoped, Effect.provide(f.layer))
  })

  it.effect("preserves typed callback errors whose message getter throws", () => {
    const f = fixture()
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const original = Object.defineProperty(new Error(), "message", {
        get: () => {
          throw new Error("unprintable message")
        }
      })
      yield* page.addLocatorHandler(page.locator("#overlay"), () => Effect.fail(original))
      const failure = yield* page.locator("#target").focus().pipe(Effect.flip)
      assert.strictEqual(failure._tag, "LocatorError")
      if (failure._tag === "LocatorError" && failure.reason._tag === "LocatorHandlerFailed") {
        assert.strictEqual(failure.reason.error, original)
        assert.include(failure.message, "#overlay")
      } else assert.fail("Expected an original typed callback failure")
    }).pipe(Effect.scoped, Effect.provide(f.layer))
  })

  it.effect("isolates active dispatch to its page and restores ordinary reads and actions", () => {
    const f = fixture()
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const other = yield* Browser.newPage()
      const context = yield* Browser.newContext()
      const elsewhere = yield* context.newPage
      const registration = yield* page.addLocatorHandler(page.locator("body"), () => Effect.void, { noWaitAfter: true })
      for (const untouched of [other, elsewhere]) {
        assert.strictEqual((untouched.locator("#target") as LocatorImpl).owner.page.execution, Execution.ordinary)
        yield* untouched.locator("#target").focus()
      }
      assert.isFalse(f.requests.some((request) => request.request === "start"))
      yield* page.locator("body").isVisible
      assert.isFalse(f.requests.some((request) => request.request === "start"))
      yield* registration.remove
      yield* page.locator("#target").focus()
      const beforeURL = f.requests.length
      yield* Expect.toHaveURL(page, "about:blank")
      assert.strictEqual(f.requests.length, beforeURL)
      assert.isFalse(f.requests.some((request) => request.request === "start"))
    }).pipe(Effect.scoped, Effect.provide(f.layer))
  })

  for (const lost of ["outlasts its round", "has its round routed again"] as const) {
    it.effect(`drops an action's stability samples when a handler ${lost}`, () => {
      const f = fixture()
      const sample = (still: number): Engine.StabilitySamples => ({
        element: "target",
        box: { x: 0, y: 0, width: 1, height: 1 },
        still,
        taken: still,
        timed: false,
        sampledAt: 0
      })
      const unready = (samples?: Engine.StabilitySamples): Engine.CooperativeResponse => ({
        _tag: "Done",
        response: {
          _tag: "NotReady",
          reason: { _tag: "NotStable" },
          history: [],
          scrolled: false,
          checked: false,
          ...(samples === undefined ? {} : { samples })
        }
      })
      // The handler runs in the second round, which then answers without having checked or sampled anything, or is
      // gone from the page
      const answers: Array<Engine.CooperativeResponse> = [
        unready(sample(1)),
        lost === "outlasts its round" ? unready() : { _tag: "Departed" },
        unready(sample(2))
      ]
      const carried: Array<Engine.StabilitySamples | undefined> = []
      f.onCooperate((command) => {
        if (command.command === "start" && command.request.op === "act") carried.push(command.request.samples)
        return command.command === "resume" ? answers.shift() : undefined
      })
      return Effect.gen(function*() {
        const page = yield* Browser.newPage()
        let probes = 0
        let calls = 0
        f.setVisibility(() => ++probes === 2)
        yield* page.addLocatorHandler(page.locator("#overlay"), () =>
          Effect.sync(() => {
            calls++
            f.setVisibility(() => false)
            f.hide()
          }))
        yield* page.locator("#target").hover({ trial: true })
        assert.strictEqual(calls, 1)
        assert.deepStrictEqual(carried.slice(0, 4), [undefined, sample(1), undefined, sample(2)])
      }).pipe(Effect.scoped, Effect.provide(f.layer))
    })
  }

  it.effect("restarts a final check before calling a callback that needs the input permit", () => {
    const f = fixture()
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      let probes = 0
      let calls = 0
      f.setVisibility(() => ++probes > 1)
      yield* page.addLocatorHandler(page.locator("#overlay"), () =>
        Effect.gen(function*() {
          calls++
          f.setVisibility(() => false)
          yield* page.locator("#inside").focus()
          f.hide()
        }), { times: 1 })
      yield* page.locator("#target").focus()
      assert.strictEqual(calls, 1)
      assert.include(f.decisions, "restart")
    }).pipe(Effect.scoped, Effect.provide(f.layer))
  })

  it.effect("rechecks both the registering page grant and the trigger grant before invocation", () => {
    const f = fixture()
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const base = page.locator("#overlay") as LocatorImpl
      for (const which of ["page", "locator"] as const) {
        let released = false
        const grant: Access.Grant = {
          level: "control",
          target: { _tag: "Page", id: page.id },
          released: () => released,
          onRelease: () => Effect.void
        }
        const owner = { ...base.owner, grant: which === "page" ? Option.some(grant) : Option.none() }
        const locator = new LocatorImpl({
          ...base.owner,
          grant: which === "locator" ? Option.some(grant) : Option.none()
        }, base.steps)
        const registration = yield* LocatorHandlers.add(owner, locator, () => Effect.die("Revoked callback ran"))
        released = true
        const failure = yield* page.locator("#target").focus().pipe(Effect.flip)
        assert.strictEqual(failure._tag, "TargetGone")
        if (failure._tag === "TargetGone") assert.strictEqual(failure.reason._tag, "AccessReleased")
        yield* registration.remove
      }
    }).pipe(Effect.scoped, Effect.provide(f.layer))
  })

  it.effect("passes callback TargetGone unchanged and attributes step Timeout at the outer operation", () => {
    const f = fixture()
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      let original: Deadline.Timeout | undefined
      const registration = yield* page.addLocatorHandler(page.locator("#overlay"), () =>
        Effect.gen(function*() {
          const record = yield* Operation.record
          original = record.timeout(Option.some("callback detail"))
          return yield* Effect.fail(original)
        }).pipe(Operation.named("Callback.step")))
      const timeout = yield* page.locator("#target").focus().pipe(Effect.flip)
      assert.strictEqual(timeout._tag, "Timeout")
      if (timeout._tag === "Timeout") {
        assert.strictEqual(timeout.operation, "Locator.focus")
        assert.strictEqual(original!.operation, "Callback.step")
        assert.deepStrictEqual(timeout.hint, original!.hint)
      }
      const assertionTimeout = yield* Expect.toBeVisible(page.locator("#target")).pipe(Effect.flip)
      assert.strictEqual(assertionTimeout._tag, "Timeout")
      if (assertionTimeout._tag === "Timeout") assert.strictEqual(assertionTimeout.operation, "Expect.toBeVisible")
      yield* registration.remove
      const gone = new Target.TargetGone({
        target: { _tag: "Page", id: page.id },
        reason: new Target.AccessReleased({}),
        diagnostics: Operation.diagnosticsNow()
      })
      yield* page.addLocatorHandler(page.locator("#overlay"), () => Effect.fail(gone))
      assert.strictEqual(yield* page.locator("#target").focus().pipe(Effect.flip), gone)
    }).pipe(Effect.scoped, Effect.provide(f.layer))
  })

  for (const shorter of [true, false]) {
    it.effect(`distinguishes a shorter callback deadline from outer interruption (shorter deadline: ${shorter})`, () => {
      const f = fixture(true)
      return Effect.gen(function*() {
        const page = yield* Browser.newPage()
        let probes = 0
        f.setVisibility(() => ++probes > 1)
        const entered = yield* Deferred.make<void>()
        yield* page.addLocatorHandler(page.locator("#overlay"), () =>
          Effect.gen(function*() {
            const record = yield* Operation.record
            yield* Deferred.succeed(entered, undefined)
            return yield* record.bound(Effect.never, () => Option.some("callback's own wait"))
          }).pipe(Operation.named("Callback.wait"), Deadline.within(shorter ? "20 millis" : "1 second")))
        const pending = yield* Expect.toHaveURL(page, "https://example.test/done").pipe(
          Deadline.within("100 millis"),
          Effect.flip,
          Effect.forkChild
        )
        yield* Deferred.await(entered)
        yield* TestClock.adjust(shorter ? "20 millis" : "100 millis")
        const error = yield* Fiber.join(pending)
        if (shorter) {
          assert(Deadline.isTimeout(error), String(error))
          assert.deepStrictEqual(error.hint, Option.some("callback's own wait"))
        } else {
          assert(Expect.isExpectationFailed(error), String(error))
          assert.deepStrictEqual(error.history.map((entry) => entry.value), ["waiting"])
          assert.isUndefined(error.handlerTrigger)
        }
      }).pipe(Effect.scoped, Effect.provide(f.layer))
    })

    it.effect(`distinguishes a shorter callback deadline from toSatisfy's own (shorter deadline: ${shorter})`, () => {
      const f = fixture(false, true)
      return Effect.gen(function*() {
        const page = yield* Browser.newPage()
        let probes = 0
        // Hidden for the handlers' run before the first check, visible while the check waits for a change
        f.setVisibility(() => ++probes > 1)
        const entered = yield* Deferred.make<void>()
        yield* page.addLocatorHandler(page.locator("#overlay"), () =>
          Effect.gen(function*() {
            const record = yield* Operation.record
            yield* Deferred.succeed(entered, undefined)
            return yield* record.bound(Effect.never, () => Option.some("callback's own wait"))
          }).pipe(Operation.named("Callback.wait"), Deadline.within(shorter ? "20 millis" : "1 second")))
        const pending = yield* page.locator("#target").pipe(
          Expect.toSatisfy(() => true),
          Deadline.within("100 millis"),
          Effect.flip,
          Effect.forkChild
        )
        yield* Deferred.await(entered)
        yield* TestClock.adjust(shorter ? "20 millis" : "100 millis")
        const error = yield* Fiber.join(pending)
        if (shorter) {
          assert(Deadline.isTimeout(error), String(error))
          assert.deepStrictEqual(error.hint, Option.some("callback's own wait"))
        } else {
          assert(Expect.isExpectationFailed(error), String(error))
          assert.deepStrictEqual(error.history.map((entry) => entry.value), [{ matches: 0 }])
        }
      }).pipe(Effect.scoped, Effect.provide(f.layer))
    })
  }

  it.effect("keeps a callback's unsupported backend operation as the original typed failure", () => {
    const f = fixture()
    return Effect.gen(function*() {
      const page = yield* Browser.newPage()
      yield* page.addLocatorHandler(page.locator("#overlay"), () => page.keyboard.press("Escape"))
      const error = yield* page.locator("#target").focus().pipe(Effect.flip)
      assert.strictEqual(error._tag, "LocatorError")
      if (error._tag === "LocatorError" && error.reason._tag === "LocatorHandlerFailed") {
        const original = error.reason.error as {
          readonly reason: { readonly _tag: string; readonly capability: string }
        }
        assert.strictEqual(original.reason._tag, "Unsupported")
        assert.strictEqual(original.reason.capability, "input.native")
      } else assert.fail("Expected a typed callback failure")
    }).pipe(Effect.scoped, Effect.provide(f.layer))
  })

  it.effect("rejects invalid invocation counts without installing dispatch", () =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()
      for (const times of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
        const failure = yield* page.addLocatorHandler(page.locator("body"), () => Effect.void, { times }).pipe(
          Effect.flip
        )
        assert.strictEqual(failure._tag, "PageError")
        assert.strictEqual((page.locator("body") as LocatorImpl).owner.page.execution, Execution.ordinary)
      }
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))

  for (const wait of ["callback", "disappearance"] as const) {
    for (const deadline of ["direct", "cooperative"] as const) {
      it.effect(`redacts the trigger in ${wait} timeout hints and trace exports when the ${deadline} deadline fires`, () => {
        const f = fixture(false, false, true)
        const steered = steeredClock()
        return Effect.gen(function*() {
          const fs = yield* FileSystem.FileSystem
          const directory = yield* fs.makeTempDirectoryScoped()
          const page = yield* Browser.newPage()
          const trace = yield* Trace.record(page).pipe(Diagnostics.withPreset("local"))
          const query = "handler-query-value"
          // A relative URL exercises locator redaction even in the exported error message.
          const selector = `a[href='/overlay?token=${query}']`
          const strictSelector = selector.replace(query, "REDACTED")
          const expected = (selector: string) => {
            const trigger = `page.locator(${JSON.stringify(selector)})`
            return wait === "callback"
              ? `Waiting for the locator handler callback for ${trigger}`
              : `Waiting for the locator handler trigger ${trigger} to disappear`
          }
          const timeOut = Effect.fnUntraced(function*(preset?: Diagnostics.Preset) {
            const entered = yield* Deferred.make<void>()
            const stall = Effect.andThen(Deferred.succeed(entered, undefined), Effect.never)
            if (wait === "disappearance") f.waitHidden(stall)
            yield* page.addLocatorHandler(page.locator(selector), () => wait === "callback" ? stall : Effect.void)
            const focus = page.locator("#target").focus().pipe(Deadline.within("100 millis"))
            const action = yield* (preset === undefined ? focus : focus.pipe(Diagnostics.withPreset(preset))).pipe(
              Effect.flip,
              Effect.forkChild
            )
            yield* Deferred.await(entered)
            yield* Effect.yieldNow
            steered.advance(100)
            // The cooperative timer precedes the handler wait's timer.
            yield* steered.wake(deadline === "cooperative" ? 0 : 1)
            const error = yield* Fiber.join(action)
            assert(Deadline.isTimeout(error), String(error))
            return error
          })
          const local = yield* timeOut("local").pipe(Effect.scoped)
          assert.deepStrictEqual(local.hint, Option.some(expected(selector)))
          const archive = yield* trace.exportTrace(`${directory}/strict.zip`).pipe(Diagnostics.withPreset("strict"))
          const exported = yield* fs.stream(archive).pipe(
            Stream.pipeThroughChannel(Zip.decode()),
            Stream.filter((entry) => entry.header.path === "trace.trace"),
            Stream.flatMap((entry) => Stream.decodeText(entry.body)),
            Stream.mkString
          )
          assert.notInclude(exported, query)
          const after = exported.trim().split("\n").map((line) => JSON.parse(line))
            .find((event) => event.type === "after" && event.error?.message.includes(expected(strictSelector)))
          assert.isDefined(after, exported)

          const strict = yield* timeOut("strict").pipe(Effect.scoped)
          assert.deepStrictEqual(strict.hint, Option.some(expected(strictSelector)))
          const byDefault = yield* timeOut().pipe(Effect.scoped)
          assert.deepStrictEqual(byDefault.hint, Option.some(expected(strictSelector)))
        }).pipe(
          Effect.scoped,
          Effect.provide(f.layer.pipe(Layer.provideMerge(NodeServices.layer))),
          Effect.provideService(BrowserClock.CurrentClock, steered.clock)
        )
      })
    }
  }

  it.effect(
    "keeps the locator handler disappearance hint when cooperative deadline interrupts an in-flight hidden check",
    () => {
      const f = fixture(false, false, true)
      return Effect.gen(function*() {
        const clock = BrowserClock.fromClock(yield* Clock.Clock)
        const entered = yield* Deferred.make<void>()
        f.waitHidden(Effect.andThen(Deferred.succeed(entered, undefined), Effect.never))
        yield* Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* page.addLocatorHandler(page.locator("#overlay"), () => Effect.void)
          const action = yield* page.locator("#target").focus().pipe(
            Deadline.within("100 millis"),
            Effect.flip,
            Effect.forkChild
          )
          yield* Deferred.await(entered)
          yield* TestClock.adjust("100 millis")
          const error = yield* Fiber.join(action)
          assert(Deadline.isTimeout(error), String(error))
          assert.strictEqual(error.operation, "Locator.focus")
          assert.isTrue(Option.isSome(error.hint), String(error))
          if (Option.isSome(error.hint)) {
            assert.include(error.hint.value, "locator handler")
            assert.include(error.hint.value, "#overlay")
            assert.include(error.hint.value, "disappear")
            assert.notInclude(error.hint.value, "another locator handler")
          }
        }).pipe(Effect.scoped, Effect.provide(f.layer), Effect.provideService(BrowserClock.CurrentClock, clock))
      })
    }
  )

  it.effect(
    "keeps the locator handler callback hint when cooperative deadline interrupts a running callback",
    () => {
      const f = fixture(false, false, true)
      return Effect.gen(function*() {
        const clock = BrowserClock.fromClock(yield* Clock.Clock)
        const entered = yield* Deferred.make<void>()
        yield* Effect.gen(function*() {
          const page = yield* Browser.newPage()
          yield* page.addLocatorHandler(
            page.locator("#overlay"),
            () => Effect.andThen(Deferred.succeed(entered, undefined), Effect.never)
          )
          const action = yield* page.locator("#target").focus().pipe(
            Deadline.within("100 millis"),
            Effect.flip,
            Effect.forkChild
          )
          yield* Deferred.await(entered)
          yield* TestClock.adjust("100 millis")
          const error = yield* Fiber.join(action)
          assert(Deadline.isTimeout(error), String(error))
          assert.strictEqual(error.operation, "Locator.focus")
          assert.isTrue(Option.isSome(error.hint), String(error))
          if (Option.isSome(error.hint)) {
            assert.include(error.hint.value, "locator handler")
            assert.include(error.hint.value, "callback")
            assert.include(error.hint.value, "#overlay")
            assert.notInclude(error.hint.value, "another locator handler")
          }
        }).pipe(Effect.scoped, Effect.provide(f.layer), Effect.provideService(BrowserClock.CurrentClock, clock))
      })
    }
  )

  it.effect(
    "keeps the locator handler disappearance hint when hidden wait hits Deadline during routing",
    () => {
      const f = fixture()
      const steered = steeredClock()
      // Return Engine.missing on the first Hidden check after advancing past the deadline so
      // routingOrNavigating loops and fails with a bare { _tag: "Deadline" } without noting unanswered.
      f.onHidden(() =>
        Effect.sync(() => {
          steered.advance(100)
          return { _tag: "Value", value: { type: "string", value: Engine.missing } } as const
        })
      )
      return Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* page.addLocatorHandler(page.locator("#overlay"), () => Effect.void)
        const error = yield* page.locator("#target").focus().pipe(
          Deadline.within("100 millis"),
          Effect.flip
        )
        assert(Deadline.isTimeout(error), String(error))
        assert.strictEqual(error.operation, "Locator.focus")
        assert.isTrue(Option.isSome(error.hint), String(error))
        if (Option.isSome(error.hint)) {
          assert.notInclude(error.hint.value, "another locator handler")
          assert.include(error.hint.value, "locator handler")
          assert.include(error.hint.value, "#overlay")
          assert.include(error.hint.value, "disappear")
        }
      }).pipe(Effect.scoped, Effect.provide(f.layer), Effect.provideService(BrowserClock.CurrentClock, steered.clock))
    }
  )

  it.effect(
    "keeps the locator handler disappearance hint when hidden wait evaluation times out as NoReply",
    () => {
      const f = fixture()
      const steered = steeredClock()
      f.onHidden(() => {
        steered.advance(100)
        return Effect.fail(
          new Adapter.AdapterError({
            reason: {
              _tag: "Protocol",
              error: new Protocol.ProtocolError({
                reason: new Protocol.NoReply({ method: "script.callFunction", timeout: Duration.millis(100) })
              })
            }
          })
        )
      })
      return Effect.gen(function*() {
        const page = yield* Browser.newPage()
        yield* page.addLocatorHandler(page.locator("#overlay"), () => Effect.void)
        const error = yield* page.locator("#target").focus().pipe(
          Deadline.within("100 millis"),
          Effect.flip
        )
        assert(Deadline.isTimeout(error), String(error))
        assert.strictEqual(error.operation, "Locator.focus")
        assert.isTrue(Option.isSome(error.hint), String(error))
        if (Option.isSome(error.hint)) {
          assert.notInclude(error.hint.value, "another locator handler")
          assert.include(error.hint.value, "locator handler")
          assert.include(error.hint.value, "#overlay")
          assert.include(error.hint.value, "disappear")
        }
      }).pipe(Effect.scoped, Effect.provide(f.layer), Effect.provideService(BrowserClock.CurrentClock, steered.clock))
    }
  )

  it.effect(
    "does not report waiting for another locator handler while this fiber already holds the handler permit",
    () => {
      const f = fixture(false, false, true)
      const steered = steeredClock()
      return Effect.gen(function*() {
        const entered = yield* Deferred.make<void>()
        f.waitHidden(Effect.andThen(Deferred.succeed(entered, undefined), Effect.never))
        const page = yield* Browser.newPage()
        yield* page.addLocatorHandler(page.locator("#overlay"), () => Effect.void)
        const action = yield* page.locator("#target").focus().pipe(
          Deadline.within("100 millis"),
          Effect.flip,
          Effect.forkChild
        )
        yield* Deferred.await(entered)
        yield* Effect.yieldNow
        steered.advance(100)
        // Wake the first inner timer after sendCooperative's outer BrowserClock.until(at):
        // before the fix this is check's permit-wait timer around state.serial.withPermit(work).
        yield* steered.wake(1)
        const error = yield* Fiber.join(action)
        assert(Deadline.isTimeout(error), String(error))
        assert.strictEqual(error.operation, "Locator.focus")
        assert.isTrue(Option.isSome(error.hint), String(error))
        if (Option.isSome(error.hint)) {
          assert.notInclude(error.hint.value, "another locator handler")
          assert.include(error.hint.value, "locator handler")
          assert.include(error.hint.value, "#overlay")
          assert.include(error.hint.value, "disappear")
        }
      }).pipe(Effect.scoped, Effect.provide(f.layer), Effect.provideService(BrowserClock.CurrentClock, steered.clock))
    }
  )

  for (const assertion of [false, true]) {
    it.effect(
      assertion
        ? "keeps finish observations and leaves handlerTrigger unset when an expectation times out waiting for the handler permit"
        : "reports a queued handler when the cooperative deadline interrupts permit acquisition",
      () => {
        const f = fixture(true, false, true)
        return Effect.gen(function*() {
          const clock = BrowserClock.fromClock(yield* Clock.Clock)
          const entered = yield* Deferred.make<void>()
          let calls = 0
          yield* Effect.gen(function*() {
            const page = yield* Browser.newPage()
            yield* page.addLocatorHandler(page.locator("#overlay"), () =>
              Effect.gen(function*() {
                calls++
                yield* Deferred.succeed(entered, undefined)
                return yield* Effect.never
              }))
            const target = page.locator("#target")
            const holder = yield* target.focus().pipe(Deadline.within("1 second"), Effect.forkChild)
            yield* Deferred.await(entered)
            const wait: Effect.Effect<
              void,
              Expect.ExpectationFailed | Locator.LocatorError | Target.TargetGone | Deadline.Timeout
            > = assertion ? Expect.toBeVisible(target) : target.focus()
            const pending = yield* wait.pipe(
              Deadline.within("100 millis"),
              Effect.flip,
              Effect.forkChild
            )
            yield* TestClock.adjust("100 millis")
            const error = yield* Fiber.join(pending)
            assert.isUndefined(holder.pollUnsafe())
            assert.strictEqual(calls, 1)
            if (assertion) {
              assert(Expect.isExpectationFailed(error), String(error))
              assert.isUndefined(error.handlerTrigger)
              assert.deepStrictEqual(error.history.map(({ value }) => value), ["waiting"])
              assert.isFalse(f.requests.some(({ request }) => request === "resume"))
            } else {
              assert(Deadline.isTimeout(error), String(error))
              assert.deepStrictEqual(error.hint, Option.some("Waiting for another locator handler"))
              assert.isTrue(f.requests.some(({ request }) => request === "finish"))
            }
            yield* Fiber.interrupt(holder)
          }).pipe(Effect.scoped, Effect.provide(f.layer), Effect.provideService(BrowserClock.CurrentClock, clock))
        })
      }
    )
  }

  it.effect("keeps a pending navigation timeout when the hidden wait's timer interrupts it", () => {
    const f = fixture(false, false, true)
    const steered = steeredClock()
    return Effect.gen(function*() {
      const entered = yield* Deferred.make<void>()
      const page = yield* Browser.newPage()
      const navigationHint = "Waiting for the page's pending navigation to https://example.test/next"
      yield* page.addLocatorHandler(page.locator("#overlay"), () =>
        Effect.gen(function*() {
          const record = yield* Operation.record
          // Like the runtime's navigation wait, record the pending navigation when the deadline interrupts it.
          f.waitHidden(
            Effect.andThen(Deferred.succeed(entered, undefined), Effect.never).pipe(
              Effect.onInterrupt(() => Effect.sync(() => record.notePendingNavigation(navigationHint)))
            )
          )
        }))
      const action = yield* page.locator("#target").focus().pipe(
        Deadline.within("100 millis"),
        Effect.flip,
        Effect.forkChild
      )
      yield* Deferred.await(entered)
      yield* Effect.yieldNow
      steered.advance(100)
      // Leave the outer cooperative deadline asleep and wake the hidden wait's timer.
      yield* steered.wake(1)
      const error = yield* Fiber.join(action)
      assert(Deadline.isTimeout(error), String(error))
      assert.deepStrictEqual(error.hint, Option.some(navigationHint))
      assert.isTrue(Operation.isPendingNavigationTimeout(error))
    }).pipe(Effect.scoped, Effect.provide(f.layer), Effect.provideService(BrowserClock.CurrentClock, steered.clock))
  })

  it.effect("reports the handler disappearance hint ahead of a blocker observed in an earlier round", () => {
    const f = fixture(false, false, true)
    return Effect.gen(function*() {
      const clock = BrowserClock.fromClock(yield* Clock.Clock)
      const entered = yield* Deferred.make<void>()
      const blocker = { _tag: "NotVisible" } as const
      f.blockNextAction(blocker)
      let probes = 0
      f.setVisibility(() => ++probes > 1)
      f.waitHidden(Effect.andThen(Deferred.succeed(entered, undefined), Effect.never))
      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const trigger = page.locator("#overlay") as LocatorImpl
        yield* page.addLocatorHandler(trigger, () => Effect.void)
        const action = yield* page.locator("#target").focus().pipe(
          Deadline.within("100 millis"),
          Effect.flip,
          Effect.forkChild
        )
        yield* Deferred.await(entered)
        yield* TestClock.adjust("100 millis")
        const error = yield* Fiber.join(action)
        assert(Deadline.isTimeout(error), String(error))
        assert.deepStrictEqual(error.history.map(({ value }) => value), [blocker])
        assert.deepStrictEqual(
          error.hint,
          Option.some(`Waiting for the locator handler trigger ${trigger.displayName} to disappear`)
        )
      }).pipe(Effect.scoped, Effect.provide(f.layer), Effect.provideService(BrowserClock.CurrentClock, clock))
    })
  })
})
