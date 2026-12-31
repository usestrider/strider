import { assert, it } from "@effect/vitest"
import { Browser, Target } from "@usestrider/browser"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Scheduler from "effect/Scheduler"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as DeclarationCleanup from "../src/internal/declarationCleanup.ts"
import { harness } from "./utils/WebSocketHostHarness.ts"

/** A removal whose cleanup waits to be resumed, counting its runs and releases. */
const held = Effect.gen(function*() {
  const scope = yield* Effect.scope
  const started = yield* Deferred.make<void>()
  const resume = yield* Deferred.make<void>()
  const counts = { runs: 0, finished: 0, releases: 0 }
  const remove = DeclarationCleanup.once(
    Effect.gen(function*() {
      counts.runs++
      yield* Deferred.succeed(started, undefined)
      yield* Deferred.await(resume)
      counts.finished++
    }),
    Effect.sync(() => void counts.releases++),
    scope
  )
  return { remove, started, resume, counts }
})

it.effect("runs a cleanup once for a second caller when the first is interrupted as it forks", () =>
  Effect.gen(function*() {
    const { counts, remove, resume, started } = yield* held
    // Yields, once, as soon as the caller has scheduled the cleanup
    const base = yield* Scheduler.Scheduler
    let scheduled = false
    let yielded = false
    const scheduler: Scheduler.Scheduler = {
      executionMode: base.executionMode,
      shouldYield: () => {
        if (!scheduled || yielded) return false
        yielded = true
        return true
      },
      makeDispatcher: () => {
        const dispatcher = base.makeDispatcher()
        return {
          scheduleTask(task, priority) {
            scheduled = true
            dispatcher.scheduleTask(task, priority)
          },
          flush: () => dispatcher.flush()
        }
      }
    }
    const first = yield* remove.pipe(
      Effect.provideService(Scheduler.Scheduler, scheduler),
      Effect.forkScoped({ startImmediately: true })
    )
    yield* Fiber.interrupt(first)
    yield* Deferred.await(started)
    const second = yield* remove.pipe(
      Effect.map(() => counts.finished),
      Effect.forkScoped({ startImmediately: true })
    )
    yield* Effect.yieldNow
    yield* Deferred.succeed(resume, undefined)
    assert.strictEqual(yield* Fiber.join(second), 1)
    assert.deepStrictEqual(counts, { runs: 1, finished: 1, releases: 0 })
  }))

it.effect("has two callers at once wait for one run of a cleanup", () =>
  Effect.gen(function*() {
    const { counts, remove, resume } = yield* held
    const finished = remove.pipe(Effect.map(() => counts.finished), Effect.forkScoped({ startImmediately: true }))
    const first = yield* finished
    const second = yield* finished
    yield* Deferred.succeed(resume, undefined)
    assert.strictEqual(yield* Fiber.join(first), 1)
    assert.strictEqual(yield* Fiber.join(second), 1)
    assert.deepStrictEqual(counts, { runs: 1, finished: 1, releases: 0 })
  }))

it.effect("releases what is held, without running the cleanup, when the scope has already closed", () =>
  Effect.gen(function*() {
    const scope = yield* Scope.make()
    yield* Scope.close(scope, Exit.void)
    let runs = 0
    let releases = 0
    const remove = DeclarationCleanup.once(
      Effect.sync(() => void runs++),
      Effect.sync(() => void releases++),
      scope
    )
    yield* remove
    yield* remove
    assert.strictEqual(runs, 0)
    assert.strictEqual(releases, 1)
  }))

it.effect("fails every caller with a cleanup's defect", () =>
  Effect.gen(function*() {
    const defect = new Error("cleanup died")
    const remove = DeclarationCleanup.once(Effect.die(defect), Effect.void, yield* Effect.scope)
    for (const exit of [yield* Effect.exit(remove), yield* Effect.exit(remove)]) {
      assert.isTrue(Exit.isFailure(exit))
      if (Exit.isFailure(exit)) assert.strictEqual(Cause.squash(exit.cause), defect)
    }
  }))

it.effect("releases a binding payload accepted just before removal even if its fetch never starts", () =>
  harness(
    (getBridge) =>
      Effect.gen(function*() {
        const context = yield* Browser.newContext()
        const binding = yield* context.exposeBinding("answer", { arguments: Schema.Tuple([]), result: Schema.Int }, () =>
          Effect.succeed(42)
        )
        const page = Target.NavigableId.make("page")
        let releases = 0
        assert.isTrue(getBridge().receive(
          Target.RealmId.make("realm"),
          Effect.never,
          { _tag: "Frame", page, frame: page },
          { isAlive: () => true, release: Effect.sync(() => void releases++) }
        ))
        yield* binding.remove
        assert.strictEqual(releases, 1)
      }),
    undefined,
    { capture: false }
  ))
