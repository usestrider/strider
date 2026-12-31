/**
 * What a document that opens, or is first listed, while a clock operation runs gets of the clock, without a browser:
 * each document is a JavaScript realm of its own, which the clock's scripts run in.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as vm from "node:vm"
import * as Deadline from "../src/Deadline.ts"
import { AdapterError } from "../src/internal/adapter.ts"
import * as Clock from "../src/internal/clock.ts"
import type * as Model from "../src/internal/model.ts"
import type * as Runtime from "../src/internal/runtime.ts"
import * as PageClock from "../src/PageClock.ts"
import * as Reason from "../src/Reason.ts"

/** A page whose documents start with the init scripts declared when they open. */
const setup = () => {
  /** The declared init scripts, oldest first. */
  const scripts = new Map<object, string>()
  const documents = new Map<string, (source: string) => any>()
  const listed: Array<string> = []
  const hooks: {
    declaring?: ((register: () => void) => Effect.Effect<void, AdapterError>) | undefined
    wait?: ((id: string) => Effect.Effect<unknown>) | undefined
    answered?: (() => Effect.Effect<unknown>) | undefined
    evaluating?: (() => void) | undefined
  } = {}
  /** A same-origin frame replaces its blank document, running the init scripts again in the same window. */
  const replace = (id: string) => {
    for (const script of scripts.values()) documents.get(id)!(script)
  }
  /** Opens a document, and gives what `Date.now()` read in its first script. */
  const open = (id: string, options?: { readonly listed?: boolean; readonly rate?: number }): number => {
    // How fast the document's monotonic clock runs: at more than 1, its budget ends before the host's deadline does
    const rate = options?.rate ?? 1
    const started = globalThis.performance.now()
    class Performance {
      now() {
        return (globalThis.performance.now() - started) * rate
      }
      get timeOrigin() {
        return globalThis.performance.timeOrigin + started
      }
    }
    const context = vm.createContext({
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      MessageChannel,
      requestAnimationFrame: (callback: (at: number) => void) =>
        setTimeout(() => callback(globalThis.performance.now() - started), 16),
      cancelAnimationFrame: clearTimeout,
      performance: new Performance(),
      reportError: () => {},
      open,
      /** Keeps the document busy for `millis` of real time, which its clock doesn't move. */
      spin: (millis: number) => {
        const end = globalThis.performance.now() + millis
        while (globalThis.performance.now() < end) {}
      },
      list: (document: string) => listed.push(document)
    })
    const run = (source: string) => vm.runInContext(source, context)
    documents.set(id, run)
    replace(id)
    if (options?.listed !== false) listed.push(id)
    return run("Date.now()")
  }
  const adapter = {
    info: { product: "Fake", protocol: "fake" },
    declare: (_scope: unknown, declaration: { readonly source: string }) => {
      const key = {}
      const register = () => scripts.set(key, declaration.source)
      return Effect.addFinalizer(() => Effect.sync(() => scripts.delete(key))).pipe(
        Effect.andThen(Effect.suspend(() => hooks.declaring?.(register) ?? Effect.sync(register)))
      )
    },
    realm: (id: string) => Effect.succeed(id),
    evaluate: (id: string, options: { readonly functionDeclaration: string; readonly awaitPromise: boolean }) =>
      Effect.andThen(
        hooks.wait?.(id) ?? Effect.void,
        Effect.promise(async () => {
          hooks.evaluating?.()
          const result = documents.get(id)!(`(${options.functionDeclaration})()`)
          const value = options.awaitPromise ? await result : "sent"
          return { _tag: "Value", value: { type: "string", value } }
        })
      ).pipe(Effect.tap(() => hooks.answered?.() ?? Effect.void))
  }
  const runtime = {
    model: { adapter, inPage: (_page: unknown, effect: unknown) => effect },
    timelines: Clock.makeTimelines()
  } as unknown as Runtime.Runtime
  const page = {
    contextEntry: {},
    state: {
      get: Effect.sync(() => ({
        status: { _tag: "Open", document: { id: listed[0] }, url: listed[0] },
        frames: listed.slice(1).map((id) => ({ document: Option.some(id), url: id })),
        workers: []
      }))
    }
  } as unknown as Model.PageEntry
  const clock = Clock.make({
    runtime,
    scope: { _tag: "Browser" },
    pages: () => [page],
    name: "clock",
    conflicting: Option.none
  }, page)
  open("main")
  return {
    clock,
    declared: () => scripts.size,
    hooks,
    open,
    replace,
    list: (id: string) => {
      if (!listed.includes(id)) listed.push(id)
    },
    run: <A = unknown>(id: string, source: string): A => documents.get(id)!(source) as A
  }
}

const real = (millis: number) => Effect.promise(() => new Promise((resolve) => setTimeout(resolve, millis)))

const operations = [
  { name: "adjust", mode: { mode: "controlled", at: 1000 }, run: (c: PageClock.PageClock) => c.adjust(1000) },
  { name: "setTime", mode: { mode: "controlled", at: 1000 }, run: (c: PageClock.PageClock) => c.setTime(2000) },
  { name: "pauseAt", mode: { mode: "controlled", at: 1000 }, run: (c: PageClock.PageClock) => c.pauseAt(2000) }
] as const

describe("PageClock and documents that open during an operation", () => {
  for (const operation of operations) {
    it.effect(`starts a document a timer opens during ${operation.name} at the operation's time`, () =>
      Effect.scoped(Effect.gen(function*() {
        const { clock, run } = setup()
        yield* clock.install(operation.mode)
        run("main", "var first; setTimeout(() => { first = open('frame') }, 500)")
        yield* operation.run(clock)
        assert.deepStrictEqual([run("main", "first"), run("frame", "Date.now()")], [2000, 2000])
      })))
  }

  it.effect("moves a document that has both the new script and the operation once", () =>
    Effect.scoped(Effect.gen(function*() {
      const { clock, hooks, open, run } = setup()
      yield* clock.install({ mode: "controlled", at: 1000 })
      hooks.declaring = (register) =>
        Effect.sync(() => {
          register()
          open("frame")
          run("frame", "var first = [Date.now(), performance.timeOrigin + performance.now()]")
        })
      yield* clock.adjust(1000)
      assert.strictEqual(run("frame", "Date.now()"), 2000)
      assert.deepStrictEqual(run("frame", "first"), [2000, 2000])
    })))

  it.effect("moves a document that opened while the declaration was pending", () =>
    Effect.scoped(Effect.gen(function*() {
      const { clock, hooks, open, run } = setup()
      yield* clock.install({ mode: "controlled", at: 1000 })
      hooks.declaring = (register) =>
        Effect.sync(() => {
          open("frame")
          register()
        })
      yield* clock.adjust(1000)
      assert.strictEqual(run("frame", "Date.now()"), 2000)
    })))

  it.effect("brings a document listed only after the operation was sent to it, and reports its timer's error", () =>
    Effect.scoped(Effect.gen(function*() {
      const { clock, open, run } = setup()
      yield* clock.install({ mode: "controlled", at: 1000 })
      open("frame", { listed: false })
      run("frame", "setTimeout(() => { throw new Error('late') }, 500)")
      run("main", "setTimeout(() => list('frame'), 500)")
      const error = yield* Effect.flip(clock.adjust(1000))
      assert(PageClock.isPageClockError(error) && error.reason._tag === "EvaluationThrown", String(error))
      assert.strictEqual(run("frame", "Date.now()"), 2000)
    })))

  it.effect("installs in a document listed only after the install was sent to the others", () =>
    Effect.scoped(Effect.gen(function*() {
      const { clock, hooks, list, open, run } = setup()
      open("frame", { listed: false })
      // The frame is listed once the others have been sent the install
      hooks.evaluating = () => list("frame")
      yield* clock.install({ mode: "controlled", at: 1000 })
      assert.strictEqual(run("frame", "Date.now()"), 1000)
    })))

  it.effect("moves the open documents though the declaration fails", () =>
    Effect.scoped(Effect.gen(function*() {
      const { clock, hooks, run } = setup()
      yield* clock.install({ mode: "controlled", at: 1000 })
      hooks.declaring = () =>
        Effect.fail(
          new AdapterError({
            reason: new Reason.BackendFailure({ kind: "Rejected", method: "declare", hint: "no" })
          })
        )
      const error = yield* Effect.flip(clock.adjust(1000))
      assert(PageClock.isPageClockError(error) && error.reason._tag === "BackendFailure", String(error))
      assert.strictEqual(run("main", "Date.now()"), 2000)
    })))

  it.effect("leaves one script declared when an operation is interrupted while it declares", () =>
    Effect.scoped(Effect.gen(function*() {
      const { clock, declared, hooks } = setup()
      yield* clock.install({ mode: "controlled", at: 1000 })
      const declaring = yield* Deferred.make<void>()
      hooks.declaring = () => Deferred.succeed(declaring, undefined).pipe(Effect.andThen(Effect.never))
      const adjusting = yield* Effect.forkChild(clock.adjust(1000))
      yield* Deferred.await(declaring)
      yield* Fiber.interrupt(adjusting)
      assert.strictEqual(declared(), 1)
    })))

  for (const late of [false, true]) {
    it.effect(`times out when a document${late ? " listed late" : ""} stops waiting before the deadline`, () =>
      Effect.scoped(Effect.gen(function*() {
        const { clock, open, run } = setup()
        yield* clock.install({ mode: "controlled", at: 1000 })
        open("frame", { listed: !late, rate: 20 })
        // Longer than the fast document's budget, and well within the host's deadline. A timer's error doesn't count
        run("frame", "setTimeout(() => { spin(100); throw new Error('slow') }, 500)")
        if (late) run("main", "setTimeout(() => list('frame'), 500)")
        const error = yield* Effect.flip(clock.adjust(1000).pipe(Deadline.within("1 second")))
        assert(Deadline.isTimeout(error), String(error))
      })))
  }

  it.effect("resumes an open document where a new one starts, after a slow declaration", () =>
    Effect.scoped(Effect.gen(function*() {
      const { clock, hooks, open, run } = setup()
      yield* clock.install({ mode: "controlled", at: 1000 })
      hooks.declaring = (register) => real(300).pipe(Effect.andThen(Effect.sync(register)))
      yield* clock.resume
      open("frame")
      const behind = run<number>("frame", "Date.now()") - run<number>("main", "Date.now()")
      assert(Math.abs(behind) < 150, String(behind))
    })))

  it.effect("keeps a timer beyond pauseAt pending while the new script is declared", () =>
    Effect.scoped(Effect.gen(function*() {
      const { clock, hooks, run } = setup()
      yield* clock.install({ mode: "offset", by: 0 })
      hooks.declaring = (register) => real(300).pipe(Effect.andThen(Effect.sync(register)))
      const at = run<number>("main", "var fired = false; setTimeout(() => fired = true, 150); Date.now() + 50")
      yield* clock.pauseAt(at)
      assert.strictEqual(run("main", "Date.now()"), at)
      assert.strictEqual(run("main", "fired"), false)
    })))

  for (const mode of ["controlled", "fixed"] as const) {
    it.effect(`runs a waiting timer and frame in real time while a ${mode} clock resumes`, () =>
      Effect.scoped(Effect.gen(function*() {
        const { clock, hooks, run } = setup()
        yield* clock.install({ mode, at: 1000 })
        hooks.declaring = (register) => real(300).pipe(Effect.andThen(Effect.sync(register)))
        const fired = run<Promise<Array<number>>>(
          "main",
          `
          Promise.all([
            new Promise(resolve => setTimeout(() => resolve(Date.now()), 50)),
            new Promise(resolve => requestAnimationFrame(() => resolve(Date.now())))
          ])
        `
        )
        yield* clock.resume
        // Both fall well inside the declaration, while the wall time runs from 1000 to 1300.
        const times = yield* Effect.promise(() => fired)
        assert(times.every((at) => at > 1000 && at < 1200), String(times))
      })))
  }

  it.effect("advances a blank frame's timers when its own document keeps the window during adjust", () =>
    Effect.scoped(Effect.gen(function*() {
      const { clock, hooks, open, replace, run } = setup()
      yield* clock.install({ mode: "controlled", at: 1000 })
      open("frame")
      run("frame", "var fired = 0; setTimeout(() => fired = Date.now(), 500)")
      hooks.declaring = (register) =>
        Effect.sync(() => {
          register()
          replace("frame")
        })
      yield* clock.adjust(1000)
      assert.strictEqual(run("frame", "Date.now()"), 2000)
      assert.strictEqual(run("frame", "fired"), 1500)
    })))

  it.effect("counts the time spent declaring an adjust as paused for a running document that missed the pause", () =>
    Effect.scoped(Effect.gen(function*() {
      const { clock, hooks, list, open, run } = setup()
      yield* clock.install({ mode: "fixed", at: 1000 })
      open("frame", { listed: false })
      run("frame", "var fired = false; setTimeout(() => fired = true, 10150)")
      yield* clock.pauseAt(11000)
      list("frame")
      hooks.declaring = (register) => real(300).pipe(Effect.andThen(Effect.sync(register)))
      yield* clock.adjust(1)
      assert.deepStrictEqual(run("frame", "[Date.now(), fired]"), [11001, false])
    })))

  it.effect("counts the time spent declaring resume once when a running document missed the pause", () =>
    Effect.scoped(Effect.gen(function*() {
      const { clock, hooks, list, open, run } = setup()
      yield* clock.install({ mode: "fixed", at: 1000 })
      open("frame", { listed: false })
      const fired = run<Promise<number>>(
        "frame",
        "new Promise(resolve => setTimeout(() => resolve(Date.now()), 10150))"
      )
      yield* clock.pauseAt(11000)
      list("frame")
      hooks.declaring = (register) => real(300).pipe(Effect.andThen(Effect.sync(register)))
      yield* clock.resume
      // The pause moved the clock 10 seconds. The timer still has about 150 ms left on resume.
      const at = yield* Effect.promise(() => fired)
      assert(at > 11000, String(at))
    })))

  it.effect("keeps performance time nonnegative in a frame opened between the pause and the jump", () =>
    Effect.scoped(Effect.gen(function*() {
      const { clock, hooks, open, run } = setup()
      yield* clock.install({ mode: "fixed", at: 1000 })
      hooks.declaring = (register) =>
        real(300).pipe(Effect.andThen(Effect.sync(() => {
          // The pause began before the frame existed. Its performance clock only started when it opened.
          open("frame")
          register()
        })))
      yield* clock.pauseAt(1050)
      const elapsed = run<number>("frame", "performance.now()")
      assert(elapsed >= 0, String(elapsed))
      assert.strictEqual(run("frame", "Date.now()"), 1050)
    })))

  it.effect("brings every document to the same time after interrupting a partly delivered pause", () =>
    Effect.scoped(Effect.gen(function*() {
      const { clock, hooks, open, run } = setup()
      yield* clock.install({ mode: "offset", by: 0 })
      open("frame")
      // Neither timer is due in real time. Only the first is due at the target or 100 ms beyond it.
      run("main", "var fired = []; setTimeout(() => fired.push(1), 5000); setTimeout(() => fired.push(2), 10200)")
      // The pause reaches the page after a delay. The frame is still waiting when the caller interrupts.
      const answered = yield* Deferred.make<void>()
      hooks.wait = (id) => id === "frame" ? Effect.never : real(300)
      hooks.answered = () => Deferred.succeed(answered, undefined)
      const task = yield* Effect.forkChild(clock.pauseAt(Date.now() + 10000))
      yield* Deferred.await(answered)
      yield* Fiber.interrupt(task)
      hooks.wait = undefined
      hooks.answered = undefined
      yield* clock.adjust(100)
      const now = open("later")
      assert.deepStrictEqual([run("main", "Date.now()"), run("frame", "Date.now()")], [now, now])
      assert.deepStrictEqual(run("main", "fired"), [1])
      yield* clock.adjust(300)
      assert.deepStrictEqual(run("main", "fired"), [1, 2])
    })))
})
