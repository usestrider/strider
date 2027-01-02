/**
 * A clock's timeline, without a browser: operations that overlap on it each replace the init script the one before
 * them declared, so one script stays registered for later documents, never one per operation.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Cause from "effect/Cause"
import * as EffectClock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as TestClock from "effect/testing/TestClock"
import * as Deadline from "../src/Deadline.ts"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Clock from "../src/internal/clock.ts"
import type * as Model from "../src/internal/model.ts"
import type * as Runtime from "../src/internal/runtime.ts"

/** A timeline over no pages, on an adapter whose declarations take a turn of the scheduler to register. */
const timeline = (holdSecond: Effect.Effect<void> = Effect.void) => {
  const registered = new Set<string>()
  /** Every init script declared, oldest first. */
  const sources: Array<string> = []
  let next = 0
  const adapter = {
    info: { product: "Fake", protocol: "fake" },
    declare: Effect.fnUntraced(function*(_scope: Adapter.DeclarationScope, declaration: Adapter.Declaration) {
      yield* Effect.yieldNow
      if (next === 1) yield* holdSecond
      const id = `script-${next++}`
      registered.add(id)
      if (declaration._tag === "InitScript") sources.push(declaration.source)
      yield* Effect.addFinalizer(() => Effect.sync(() => registered.delete(id)))
      assert.strictEqual(declaration._tag, "InitScript")
      return id
    })
  }
  const runtime = { model: { adapter }, timelines: Clock.makeTimelines() } as unknown as Runtime.Runtime
  const key = {}
  /** A clock as another handle of the same page gets it. */
  const handle = () =>
    Clock.make(
      {
        runtime,
        scope: { _tag: "Browser" } as unknown as Adapter.DeclarationScope,
        context: {} as Model.ContextEntry,
        pages: () => [],
        name: "Page.clock",
        conflicting: () => Option.none()
      },
      key
    )
  return { clock: handle(), handle, registered, sources }
}

/** The key a clock's init script leaves its shim under, in a document. */
const tokenOf = (source: string) => source.match(/@usestrider\/browser\/clock\/[0-9a-f-]{36}/)![0]

describe("PageClock timeline", () => {
  it.effect("expires a queued clock operation while another holds the permit", () =>
    Effect.gen(function*() {
      const browserClock = BrowserClock.fromClock(yield* EffectClock.Clock)
      yield* Effect.scoped(Effect.gen(function*() {
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const { clock } = timeline(Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))))
        yield* clock.install({ mode: "controlled", at: 1000 })
        yield* Effect.forkChild(clock.adjust(100))
        yield* Deferred.await(entered)
        const queued = yield* Effect.forkChild(Effect.exit(clock.adjust(1).pipe(Deadline.within("1 second"))))
        yield* TestClock.adjust("2 seconds")
        const result = queued.pollUnsafe()
        yield* Deferred.succeed(release, undefined)
        assert(result !== undefined, "the queued operation still holds its caller after its deadline")
        assert(result._tag === "Success" && result.value._tag === "Failure", "the queued operation must fail")
        const error = Cause.findErrorOption(result.value.cause)
        assert(Option.isSome(error) && Deadline.isTimeout(error.value))
      })).pipe(Effect.provideService(BrowserClock.CurrentClock, browserClock))
    }))

  it.effect("keeps one init script registered after overlapping operations", () =>
    Effect.scoped(Effect.gen(function*() {
      const { clock, registered } = timeline()
      yield* clock.install({ mode: "controlled", at: "2026-01-01T00:00:00Z" })
      assert.strictEqual(registered.size, 1)
      for (let i = 0; i < 5; i++) {
        yield* Effect.all([
          clock.adjust("16 millis"),
          clock.setTime(Date.UTC(2026, 0, 1, 0, 0, i + 1))
        ], { concurrency: "unbounded", discard: true })
        assert.strictEqual(registered.size, 1)
      }
    })))

  it.effect("refuses a second install through another handle of the page", () =>
    Effect.scoped(Effect.gen(function*() {
      const { clock, handle, registered } = timeline()
      yield* clock.install({ mode: "controlled", at: 1000 })
      const error = yield* Effect.flip(handle().install({ mode: "controlled", at: 2000 }))
      assert(error._tag === "DeclarationError", error._tag)
      assert.strictEqual(error.reason._tag, "Conflict")
      assert.strictEqual(registered.size, 1)
    })))

  it.effect("moves the installed clock through another handle of the page", () =>
    Effect.scoped(Effect.gen(function*() {
      const { clock, handle, registered, sources } = timeline()
      yield* clock.install({ mode: "controlled", at: 1000 })
      const other = handle()
      yield* other.adjust("1 second")
      assert.strictEqual(registered.size, 1)
      assert.include(sources.at(-1), `{"mode":"controlled","wall":2000}`)
    })))

  it.effect("keeps the clock's key in documents when another handle installs it again", () =>
    Effect.scoped(Effect.gen(function*() {
      const { clock, handle, sources } = timeline()
      const first = yield* clock.install({ mode: "controlled", at: 1000 })
      yield* first.remove
      yield* handle().install({ mode: "controlled", at: 2000 })
      // A document that has the first shim takes the new state, rather than a second shim on top of it
      assert.strictEqual(tokenOf(sources.at(-1)!), tokenOf(sources[0]!))
    })))
})
