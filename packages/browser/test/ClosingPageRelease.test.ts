/** Releasing handles and held input from a closing page that answers nothing. */
import { assert, describe, it } from "@effect/vitest"
import { Browser } from "@usestrider/browser"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { TestClock } from "effect/testing"
import * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Evaluation from "../src/internal/evaluation.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Handles from "../src/internal/handles.ts"
import type * as Model from "../src/internal/model.ts"
import * as Ownership from "../src/internal/ownership.ts"
import * as Readable from "../src/internal/readable.ts"
import type * as Runtime from "../src/internal/runtime.ts"
import * as Reason from "../src/Reason.ts"
import type * as Target from "../src/Target.ts"

const settle = Effect.forEach(Array.from({ length: 50 }), () => Effect.yieldNow, { discard: true })

const onTestClock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(
    Clock.Clock,
    (clock) => effect.pipe(Effect.provideService(BrowserClock.CurrentClock, BrowserClock.fromClock(clock)))
  )

/** Ends once `self` has, 2 s on: not before, and not later. */
const endsAfterTheWait = Effect.fnUntraced(function*(self: Fiber.Fiber<unknown, unknown>) {
  yield* settle
  assert.isUndefined(self.pollUnsafe(), "didn't wait")
  yield* TestClock.adjust("2 seconds")
  yield* settle
  assert.isDefined(self.pollUnsafe(), "still waits for the page's reply")
})

describe("releasing a handle of a closing page that answers nothing", () => {
  const realm = "R1" as Target.RealmId
  const handle = "H1" as Adapter.HandleId

  const closingRuntime = Effect.fnUntraced(function*() {
    const ownership = yield* onTestClock(Ownership.make())
    const owner = yield* Scope.make()
    const state = yield* SubscriptionRef.make({
      status: { _tag: "Open" },
      owner: Option.some(owner),
      navigating: [],
      dialog: Option.none()
    })
    const page = { id: "page-1", state: Readable.of(state), contextEntry: {} } as unknown as Model.PageEntry
    const runtime = {
      model: {
        adapter: { releaseHandles: () => Effect.never },
        realmPage: () => Option.some(page),
        inPage: ownership.inPage
      }
    } as unknown as Runtime.Runtime
    return { runtime, owner }
  })

  it.effect("waits 2 s as the scope of its group closes", () =>
    Effect.gen(function*() {
      const { owner, runtime } = yield* closingRuntime()
      const group = yield* Evaluation.groupOf(runtime, owner, realm)
      group.handles.add({ released: false, remote: Option.some(handle) } as never)
      yield* endsAfterTheWait(yield* Scope.close(owner, Exit.void).pipe(Effect.forkChild({ startImmediately: true })))
    }))

  it.effect("waits 2 s when released by hand", () =>
    Effect.gen(function*() {
      const { owner, runtime } = yield* closingRuntime()
      yield* Scope.close(owner, Exit.void)
      const held = new Evaluation.HandleImpl(runtime, realm, { type: "object", handle }, Option.none())
      yield* endsAfterTheWait(yield* held.release.pipe(Effect.forkChild({ startImmediately: true })))
    }))
})

describe("releasing a held key of a closing page that answers nothing", () => {
  it.effect("waits 2 s, keeps the page's input until the reply, and records the release failing", () =>
    Effect.gen(function*() {
      const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
      const reply = yield* Deferred.make<void, Adapter.AdapterError>()
      const layer = BrowserImpl.layer((sink) =>
        Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
        })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
          ...adapter,
          dispatchInput: (_page, events) =>
            events.some((event) => event._tag === "Key" && event.type === "up") ? Deferred.await(reply) : Effect.void
        })))
      )
      yield* Effect.gen(function*() {
        const closing = yield* Scope.fork(yield* Effect.scope)
        const page = yield* Browser.newPage().pipe(Scope.provide(closing))
        yield* page.keyboard.hold("Shift").pipe(Scope.provide(closing))
        const entry = Handles.page(page).entry
        yield* endsAfterTheWait(
          yield* Scope.close(closing, Exit.void).pipe(Effect.forkChild({ startImmediately: true }))
        )
        const taken = yield* entry.input.withPermit(Effect.void).pipe(Effect.forkChild({ startImmediately: true }))
        yield* settle
        assert.isUndefined(taken.pollUnsafe(), "the page's input was freed before the release ended")
        yield* Deferred.fail(
          reply,
          new Adapter.AdapterError({
            reason: new Reason.BackendFailure({ kind: "Rejected", method: "input", hint: "late" })
          })
        )
        yield* Fiber.join(taken)
        assert.isTrue(Option.isSome(entry.inputState.broken), "the failed release wasn't recorded")
      }).pipe(Effect.scoped, Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
    }).pipe(Effect.scoped))
})

for (const input of ["Shift", "the left button"] as const) {
  it.effect(`a late failure releasing ${input} does not undo a finalizer's new hold of it`, () =>
    Effect.gen(function*() {
      const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
      const reply = yield* Deferred.make<void, Adapter.AdapterError>()
      let first = true
      const pressed = new Set<string>()
      const layer = BrowserImpl.layer((sink) =>
        Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
        })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
          ...adapter,
          dispatchInput: Effect.fnUntraced(function*(_page, events) {
            for (const event of events) {
              if (event._tag !== "Key" && event._tag !== "Mouse") continue
              const name = event._tag === "Key" ? event.code : event.button
              if (event.type === "down") pressed.add(name)
              else if (event.type !== "up") continue
              else if (first) {
                first = false
                yield* Deferred.await(reply)
              } else pressed.delete(name)
            }
          })
        })))
      )
      yield* Effect.gen(function*() {
        const closing = yield* Scope.fork(yield* Effect.scope)
        const page = yield* Browser.newPage().pipe(Scope.provide(closing))
        let stillHeld = false
        const hold: Effect.Effect<unknown, unknown, Scope.Scope> = input === "Shift"
          ? page.keyboard.hold("Shift")
          : page.mouse.hold("left")
        yield* Scope.addFinalizer(
          closing,
          Effect.gen(function*() {
            // It waits for the first release, which keeps the page's input until it ends
            const holding = yield* Effect.forkChild(hold, { startImmediately: true })
            yield* settle
            assert.isUndefined(holding.pollUnsafe())
            yield* Deferred.fail(
              reply,
              new Adapter.AdapterError({
                reason: new Reason.BackendFailure({ kind: "Rejected", method: "input", hint: "late" })
              })
            )
            yield* Fiber.join(holding)
            yield* page.keyboard.press("a")
            stillHeld = pressed.has(input === "Shift" ? "ShiftLeft" : "left")
          }).pipe(Effect.scoped, Effect.orDie)
        )
        yield* hold.pipe(Scope.provide(closing))
        const close = yield* Scope.close(closing, Exit.void).pipe(Effect.forkChild({ startImmediately: true }))
        yield* settle
        yield* TestClock.adjust("2 seconds")
        yield* settle
        assert.isDefined(close.pollUnsafe())
        yield* Fiber.join(close)
        assert.isTrue(stillHeld)
      }).pipe(Effect.scoped, Effect.provide(layer), Effect.provideService(BrowserClock.CurrentClock, clock))
    }).pipe(Effect.scoped))
}
