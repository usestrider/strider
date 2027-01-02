/**
 * What a document that was out of reach, as one in the back/forward cache is, gets of its clock when it is restored,
 * without a browser: each document is a JavaScript realm of its own, which the clock's shim runs in.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as vm from "node:vm"
import * as Deadline from "../src/Deadline.ts"
import * as Clock from "../src/internal/clock.ts"
import type * as Model from "../src/internal/model.ts"
import type * as Runtime from "../src/internal/runtime.ts"
import type * as PageClock from "../src/PageClock.ts"

/** A document: a realm with the timers, `performance` and channels the shim takes. */
const makeDocument = () => {
  class Performance {
    now() {
      return globalThis.performance.now()
    }
    get timeOrigin() {
      return globalThis.performance.timeOrigin
    }
  }
  const errors: Array<unknown> = []
  const context = vm.createContext({
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    MessageChannel,
    performance: new Performance(),
    reportError: (error: unknown) => errors.push(error)
  })
  return { errors, run: <A = unknown>(source: string): A => vm.runInContext(source, context) as A }
}

/** A page with one document, and its clock. The page lists the document unless it is cached. */
const setup = (options?: { readonly declaring?: Effect.Effect<void> }) => {
  const document = makeDocument()
  let isCached = false
  const adapter = {
    info: { product: "Fake", protocol: "fake" },
    declare: () => options?.declaring ?? Effect.void,
    realm: () => Effect.succeed("realm"),
    evaluate: (_realm: string, options: { readonly functionDeclaration: string; readonly awaitPromise: boolean }) =>
      Effect.promise(async () => {
        const result = document.run(`(${options.functionDeclaration})()`)
        const value = options.awaitPromise ? await result : "sent"
        return { _tag: "Value", value: { type: "string", value } }
      })
  }
  const runtime = {
    model: { adapter, inPage: (_page: unknown, effect: unknown) => effect },
    timelines: Clock.makeTimelines()
  } as unknown as Runtime.Runtime
  const page = {
    contextEntry: {},
    state: {
      get: Effect.sync(() => ({
        status: isCached ? { _tag: "Opening" } : { _tag: "Open", document: { id: "document" }, url: "page" },
        frames: [],
        workers: []
      }))
    }
  } as unknown as Model.PageEntry
  const clock = Clock.make({
    runtime,
    scope: { _tag: "Browser" },
    context: {} as Model.ContextEntry,
    pages: () => [page],
    name: "clock",
    conflicting: Option.none
  }, page)
  return {
    clock,
    document,
    cache: Effect.sync(() => {
      isCached = true
    }),
    /** Lists the document again, without the restore step. */
    list: Effect.sync(() => {
      isCached = false
    }),
    restore: Effect.suspend(() => {
      isCached = false
      return Clock.restoreStep(runtime.timelines)(page)
    }),
    /** A timeout and an interval, counted, and where the clock stands. */
    setTimers: () =>
      document.run(`
        var fired = [0, 0]
        var from = [Date.now(), performance.now()]
        setTimeout(() => fired[0]++, 60000)
        setInterval(() => fired[1]++, 30000)
      `),
    /** The wall time and `performance.now()` passed since, and how often each timer fired. */
    passed: () =>
      document.run<Array<number>>(`[Date.now() - from[0], Math.round(performance.now() - from[1]), ...fired]`)
  }
}

const now = "[Date.now(), performance.now()]"

describe("PageClock restore", () => {
  /** Real time passing, which a running clock counts, cached or not. */
  const real = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 500)))

  it.effect("installs a clock in a document that was cached when it was installed", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, document, restore } = setup()
      yield* cache
      yield* clock.install({ mode: "controlled", at: 1000 })
      yield* restore
      assert.strictEqual(document.run("Date.now()"), 1000)
    })))

  for (const mode of ["controlled", "offset", "fixed"] as const) {
    it.effect(`moves a cached document's ${mode} clock by what it missed, firing each due timer once`, () =>
      Effect.scoped(Effect.gen(function*() {
        const { cache, clock, passed, restore, setTimers } = setup()
        yield* clock.install(mode === "offset" ? { mode, by: 0 } : { mode, at: 1000 })
        setTimers()
        yield* cache
        yield* clock.adjust("2 minutes")
        yield* restore
        const [wall, performed, ...fired] = passed()
        if (mode === "fixed") assert.strictEqual(wall, 0)
        else assert(wall! >= 120_000 && wall! < 150_000, String(wall))
        assert(performed! >= 120_000 && performed! < 150_000, String(performed))
        assert.deepStrictEqual(fired, [1, 1])
      })))
  }

  it.effect("fires the timers a move passed, though the time was set back after", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, passed, restore, setTimers } = setup()
      yield* clock.install({ mode: "controlled", at: 1000 })
      setTimers()
      yield* cache
      yield* clock.adjust("2 minutes")
      yield* clock.setTime(1000)
      yield* restore
      assert.deepStrictEqual(passed(), [0, 120_000, 1, 1])
    })))

  it.effect("a timeout due on restore sees the time passed to pauseAt on a fixed clock", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, document, restore } = setup()
      yield* clock.install({ mode: "fixed", at: 1000 })
      document.run("var seen; setTimeout(() => { seen = Date.now() }, 60000)")
      yield* cache
      yield* clock.pauseAt(121_000)
      yield* restore
      assert.strictEqual(document.run("Date.now()"), 121_000)
      assert.strictEqual(document.run("seen"), 121_000)
    })))

  it.effect("runs a pending animation frame when a cached running clock pauses past its next frame", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, document, restore } = setup()
      // No real frame arrives while the document is cached.
      document.run("globalThis.requestAnimationFrame = () => 1; globalThis.cancelAnimationFrame = () => {}")
      yield* clock.install({ mode: "fixed", at: 1000 })
      document.run("var fired = false; requestAnimationFrame(() => { fired = true })")
      yield* cache
      yield* clock.pauseAt(121_000)
      yield* restore
      assert.strictEqual(document.run("fired"), true)
    })))

  it.effect("runs a pending frame when a missed pause lasted longer than its jump", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, document, restore } = setup()
      // No real frame arrives while the document is cached.
      document.run("globalThis.requestAnimationFrame = () => 1; globalThis.cancelAnimationFrame = () => {}")
      yield* clock.install({ mode: "fixed", at: 1000 })
      document.run("var seen; requestAnimationFrame(() => { seen = Date.now() })")
      yield* cache
      yield* clock.pauseAt(1100)
      // The clock was paused for longer than 100 ms, but the jump still passed the next frame.
      yield* real
      yield* restore
      assert.strictEqual(document.run("seen"), 1100)
    })))

  it.effect("runs a controlled frame that came due before the cached page's clock resumed", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, document, restore } = setup()
      // A hidden frame gets no real animation frames.
      document.run("globalThis.requestAnimationFrame = () => 1; globalThis.cancelAnimationFrame = () => {}")
      yield* clock.install({ mode: "controlled", at: 1000 })
      document.run("var count = 0; requestAnimationFrame(() => count++)")
      yield* cache
      yield* clock.adjust("1 minute")
      yield* clock.resume
      yield* restore
      assert.strictEqual(document.run("count"), 1)
    })))

  it.effect("lets an earlier timer cancel a due frame when a cached clock moved and resumed", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, document, restore } = setup()
      document.run(`
        const later = setTimeout
        globalThis.requestAnimationFrame = f => later(() => f(performance.now()), 16)
        globalThis.cancelAnimationFrame = clearTimeout
      `)
      yield* clock.install({ mode: "controlled", at: 1000 })
      document.run(`
        var fired = false
        const id = requestAnimationFrame(() => { fired = true })
        // A real frame can arrive while the clock yields to the page between these timers.
        for (let i = 0; i < 40; i++) setTimeout(() => {}, 1)
        setTimeout(() => cancelAnimationFrame(id), 2)
      `)
      yield* cache
      yield* clock.adjust(1000)
      yield* clock.resume
      yield* restore
      assert.strictEqual(document.run("fired"), false)
    })))

  /** A document whose real frames arrive after 16 ms, with 40 timers to yield between before one cancels a frame. */
  const cancelling = (document: ReturnType<typeof makeDocument>) =>
    document.run(`
      const later = setTimeout
      globalThis.requestAnimationFrame = f => later(() => f(performance.now()), 16)
      globalThis.cancelAnimationFrame = clearTimeout
    `)
  const frameCases = [
    [
      "a frame not yet due",
      10,
      `id = requestAnimationFrame(() => cancelled++); requestAnimationFrame(() => kept++)`
    ],
    [
      "a frame a due timer requests",
      1000,
      `setTimeout(() => { id = requestAnimationFrame(() => cancelled++); requestAnimationFrame(() => kept++) }, 1)`
    ]
  ] as const
  for (const [what, by, request] of frameCases) {
    it.live(`lets a due timer cancel ${what} while a cached clock catches up`, () =>
      Effect.scoped(Effect.gen(function*() {
        const { cache, clock, document, restore } = setup()
        cancelling(document)
        yield* clock.install({ mode: "controlled", at: 1000 })
        document.run(`
          var cancelled = 0, kept = 0, id
          ${request}
          for (let i = 0; i < 40; i++) setTimeout(() => {}, 1)
          setTimeout(() => cancelAnimationFrame(id), 2)
        `)
        yield* cache
        yield* clock.adjust(by)
        yield* clock.resume
        yield* restore
        // The frames still waiting get a real one once the clock has caught up
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 100)))
        assert.deepStrictEqual(document.run("[cancelled, kept]"), [0, 1])
      })))
  }

  it.effect("runs a frame once when the cached clock passed its boundary before it paused", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, document, restore } = setup()
      // A fixed clock's adjustment doesn't drive a real frame.
      document.run("globalThis.requestAnimationFrame = () => 1; globalThis.cancelAnimationFrame = () => {}")
      yield* clock.install({ mode: "fixed", at: 1000 })
      document.run("var count = 0; requestAnimationFrame(() => count++)")
      yield* cache
      yield* clock.adjust("1 minute")
      yield* clock.pauseAt(1000)
      yield* restore
      // On an open page that renders, the next real frame would have run it before the pause. Only a frame that isn't
      // rendered would keep it waiting, which the clock can't tell apart, so it runs on the restore
      assert.strictEqual(document.run("count"), 1)
      yield* clock.adjust(16)
      assert.strictEqual(document.run("count"), 1)
    })))

  const fixed = { mode: "fixed", at: 1000 } as const
  const controlled = { mode: "controlled", at: 1000 } as const
  const offset = { mode: "offset", by: 0 } as const

  it.effect("gives a timer set after reinstall on an open page the time set by the next jump", () =>
    Effect.scoped(Effect.gen(function*() {
      const { clock, document } = setup()
      const first = yield* clock.install(fixed)
      yield* first.remove
      yield* clock.install(controlled)
      document.run("var seen; setTimeout(() => { seen = Date.now() }, 0)")
      yield* clock.setTime(61_000)
      assert.strictEqual(document.run("seen"), 61_000)
    })))

  const rows = [
    [
      "a fixed clock moved and set on",
      fixed,
      (clock) => Effect.andThen(clock.adjust("2 minutes"), clock.setTime(501_000))
    ],
    [
      "a fixed clock moved, resumed and moved",
      fixed,
      (clock) => clock.adjust("2 minutes").pipe(Effect.andThen(clock.resume), Effect.andThen(clock.adjust("1 minute")))
    ],
    [
      "a controlled clock moved and set back",
      controlled,
      (clock) => Effect.andThen(clock.adjust("2 minutes"), clock.setTime(1000))
    ],
    [
      "an offset clock moved and set back",
      offset,
      (clock) => Effect.andThen(clock.adjust("2 minutes"), Effect.suspend(() => clock.setTime(Date.now())))
    ]
  ] satisfies Array<[string, PageClock.Mode, (clock: PageClock.PageClock) => Effect.Effect<unknown, unknown>]>
  for (const [what, mode, change] of rows) {
    it.effect(`gives a timeout due on restore the date of ${what}`, () =>
      Effect.scoped(Effect.gen(function*() {
        const { cache, clock, document, restore } = setup()
        yield* clock.install(mode)
        document.run("var seen; setTimeout(() => { seen = Date.now() }, 60000)")
        yield* cache
        yield* change(clock)
        yield* restore
        const behind = document.run<number>("Date.now() - seen")
        assert(behind >= 0 && behind < 100, String(behind))
      })))
  }

  it.effect("gives a timeout due on restore the date of a clock installed again while a paused one was cached", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, document, restore } = setup()
      const first = yield* clock.install(controlled)
      document.run("var seen; setTimeout(() => { seen = Date.now() }, 60000)")
      yield* cache
      yield* first.remove
      yield* clock.install(offset)
      yield* clock.adjust("2 minutes")
      yield* real
      yield* restore
      const behind = document.run<number>("Date.now() - seen")
      assert(behind >= 0 && behind < 100, String(behind))
    })))

  it.effect("fires timers that came due before a missed pause in the order they came due", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, document, restore } = setup()
      // As in a cached document, no timer of the page's runs until the restore
      document.run("const later = setTimeout; globalThis.setTimeout = (f, ms) => ms === 0 ? later(f, 0) : 0")
      yield* clock.install(fixed)
      document.run(
        `var order = []; setTimeout(() => order.push("second"), 200); setTimeout(() => order.push("first"), 100)`
      )
      yield* cache
      yield* real
      yield* clock.pauseAt(121_000)
      yield* restore
      assert.strictEqual(document.run("order.join()"), "first,second")
    })))

  it.effect("fires an overdue interval once when a clock installed again while cached hasn't moved", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, document, restore } = setup()
      // As in a cached document, no timer of the page's runs until the restore
      document.run("const later = setTimeout; globalThis.setTimeout = (f, ms) => ms === 0 ? later(f, 0) : 0")
      const first = yield* clock.install(fixed)
      document.run("var count = 0; setInterval(() => count++, 50)")
      yield* cache
      yield* real
      yield* first.remove
      yield* clock.install(controlled)
      yield* restore
      assert.strictEqual(document.run("count"), 1)
      yield* clock.adjust(50)
      assert.strictEqual(document.run("count"), 2)
    })))

  it.effect("pauses a cached document's running clock, performance.now() carrying on", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, document, restore } = setup()
      yield* clock.install({ mode: "offset", by: 0 })
      const [, before] = document.run<Array<number>>(now)
      yield* cache
      yield* clock.pauseAt(Date.now() + 60_000)
      yield* restore
      const [wall, performed] = document.run<Array<number>>(now)
      assert(performed! >= before! + 59_000, String(performed))
      assert.deepStrictEqual(document.run(now), [wall, performed])
    })))

  it.effect("keeps the time origin of the last of two pauses missed while cached", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, document, restore } = setup()
      yield* clock.install(fixed)
      yield* cache
      yield* clock.pauseAt(121_000)
      yield* clock.resume
      yield* clock.pauseAt(500_000)
      yield* clock.setTime(1000)
      yield* restore
      assert.deepStrictEqual(document.run("[Date.now(), performance.timeOrigin + performance.now()]"), [1000, 500_000])
    })))

  /**
   * Channels of the document's own, which the shim counts the posts of, and two timers due at once: the first posts
   * messages until the second has run, unless it runs once an operation is under way.
   */
  const postingTimers = (document: ReturnType<typeof makeDocument>) =>
    document.run(`
      const later = setTimeout
      globalThis.MessagePort = class {
        postMessage() { later(() => this.other.onmessage && this.other.onmessage({}), 0) }
        close() {}
      }
      globalThis.MessageChannel = class {
        constructor() {
          this.port1 = new MessagePort()
          this.port2 = new MessagePort()
          this.port1.other = this.port2
          this.port2.other = this.port1
        }
      }
      var adjusting = false, finished = false
      var post = () => {
        const channel = new MessageChannel()
        channel.port1.onmessage = () => { if (!finished) channel.port2.postMessage(null) }
        setTimeout(() => { if (!adjusting) channel.port2.postMessage(null) }, 0)
        setTimeout(() => { finished = true }, 0)
      }
    `)
  for (const mode of ["controlled", "offset"] as const) {
    it.live(`installs a ${mode} clock again over a paused one on an open page without running its timers`, () =>
      Effect.scoped(Effect.gen(function*() {
        // Time between the install and its delivery, which a running clock counts as missed
        const { clock, document } = setup({ declaring: Effect.sleep("10 millis") })
        postingTimers(document)
        const first = yield* clock.install(controlled)
        document.run("post()")
        yield* first.remove
        yield* clock.install(mode === "offset" ? offset : controlled)
        document.run("adjusting = true")
        yield* clock.adjust(1).pipe(Deadline.within("2 seconds"))
        assert.strictEqual(document.run("finished"), true)
      })))
  }

  it.effect("keeps the time origin of a pause when the clock resumes while cached", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, document, restore } = setup()
      yield* clock.install(fixed)
      yield* cache
      yield* clock.pauseAt(121_000)
      yield* clock.resume
      yield* restore
      // The fixed clock read 1000 when it paused, so its origin was at or before 1000.
      const origin = document.run<number>("performance.timeOrigin")
      assert(origin <= 1000, String(origin))
    })))

  it.effect("keeps the time origin of a pause when the wall time is set back while cached", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, document, restore } = setup()
      yield* clock.install(fixed)
      yield* cache
      yield* clock.pauseAt(121_000)
      yield* clock.setTime(1000)
      yield* restore
      // Setting the time back moves only Date, leaving the performance timeline at the pause.
      assert.deepStrictEqual(document.run("[Date.now(), performance.timeOrigin + performance.now()]"), [1000, 121_000])
    })))

  for (const mode of ["offset", "fixed"] as const) {
    for (const resumed of [false, true]) {
      it.effect(
        `takes no time for a cached ${mode} clock's pause${resumed ? ", resumed after" : ""}`,
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { cache, clock, passed, restore, setTimers } = setup()
            yield* clock.install(mode === "offset" ? { mode, by: 0 } : { mode, at: 1000 })
            setTimers()
            yield* cache
            yield* clock.pauseAt(mode === "offset" ? Date.now() + 50 : 1000)
            yield* real
            if (resumed) yield* clock.resume
            yield* restore
            const [wall, performed, ...fired] = passed()
            assert(performed! < 300, String(performed))
            // A fixed clock's wall time is put until it resumes
            if (mode === "offset" || resumed) assert(Math.abs(performed! - wall!) < 100, String([wall, performed]))
            assert.deepStrictEqual(fired, [0, 0])
          }))
      )
    }
  }

  it.effect("keeps the delay of a timer set between a restore and the catch-up that takes time back", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, document, restore } = setup()
      yield* clock.install({ mode: "offset", by: 0 })
      yield* cache
      yield* clock.pauseAt(Date.now() + 50)
      yield* real
      yield* clock.resume
      // A restored page runs its own code before the step reaches it
      document.run(`var fired = 0; setTimeout(() => fired++, 100); setInterval(() => fired++, 200)`)
      yield* restore
      yield* real
      assert(document.run<number>("fired") >= 2, String(document.run("fired")))
    })))

  it.effect("preserves a running timer's delay through time spent cached after a controlled reinstall", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, document, restore } = setup()
      const first = yield* clock.install(fixed)
      document.run("var fired = false; setTimeout(() => { fired = true }, 60000)")
      yield* cache
      yield* first.remove
      yield* clock.install(controlled)
      // None of this real time passes on the new clock.
      yield* real
      yield* restore
      yield* clock.adjust(59_700)
      assert.strictEqual(document.run("fired"), false)
      yield* clock.adjust(300)
      assert.strictEqual(document.run("fired"), true)
    })))

  it.effect("keeps a pageshow timer's delay when a controlled clock replaced a running one while cached", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, document, list, restore } = setup()
      const first = yield* clock.install(fixed)
      yield* cache
      yield* first.remove
      yield* clock.install(controlled)
      yield* real
      yield* list
      // The restored page runs pageshow before the clock reaches it.
      document.run("var fired = false; setTimeout(() => { fired = true }, 5000)")
      yield* restore
      yield* clock.adjust(5000)
      assert.strictEqual(document.run("fired"), true)
    })))

  it.effect("keeps a pageshow interval's period when a controlled clock replaced a running one while cached", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, document, list, restore } = setup()
      const first = yield* clock.install(fixed)
      yield* cache
      yield* first.remove
      yield* clock.install(controlled)
      yield* real
      yield* list
      document.run("var count = 0; setInterval(() => count++, 5000)")
      yield* restore
      yield* clock.adjust(5000)
      assert.strictEqual(document.run("count"), 1)
    })))

  it.effect("takes no time for the pause of a clock installed again while cached", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, passed, restore, setTimers } = setup()
      const first = yield* clock.install({ mode: "offset", by: 0 })
      setTimers()
      yield* cache
      yield* first.remove
      yield* clock.install({ mode: "offset", by: 0 })
      yield* clock.pauseAt(Date.now() + 50)
      yield* real
      yield* restore
      const [, performed] = passed()
      assert(performed! < 300, String(performed))
    })))

  it.effect("counts the real time a paused document missed of a running clock installed again", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, passed, restore, setTimers } = setup()
      const first = yield* clock.install({ mode: "controlled", at: 1000 })
      setTimers()
      yield* cache
      yield* first.remove
      yield* clock.install({ mode: "offset", by: 0 })
      yield* real
      yield* restore
      const [, performed] = passed()
      assert(performed! >= 450, String(performed))
    })))

  for (const first of ["operation", "restore"] as const) {
    it.effect(`gives a restored document the same when the ${first} reaches it first`, () =>
      Effect.scoped(Effect.gen(function*() {
        const { cache, clock, list, passed, restore, setTimers } = setup()
        yield* clock.install({ mode: "controlled", at: 1000 })
        setTimers()
        yield* cache
        yield* clock.adjust("2 minutes")
        yield* first === "operation"
          ? Effect.andThen(list, clock.adjust("2 minutes")).pipe(Effect.andThen(restore))
          : Effect.andThen(restore, clock.adjust("2 minutes"))
        // Once each for what was missed, then the interval every 30 s of the move made while it was listed
        assert.deepStrictEqual(passed(), [240_000, 240_000, 1, 5])
      })))
  }

  it.effect("takes a clock installed again while cached as it is, then what passed since", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, document, passed, restore, setTimers } = setup()
      const first = yield* clock.install({ mode: "controlled", at: 1000 })
      setTimers()
      yield* cache
      yield* first.remove
      yield* clock.install({ mode: "controlled", at: 10_000_000 })
      yield* clock.adjust("10 seconds")
      yield* restore
      assert.strictEqual(document.run("Date.now()"), 10_010_000)
      assert.deepStrictEqual(passed().slice(1), [10_000, 0, 0])
      yield* clock.adjust("50 seconds")
      assert.deepStrictEqual(passed().slice(1), [60_000, 1, 2])
    })))

  it.effect("leaves a cached document as it was when its clock was removed", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, passed, restore, setTimers } = setup()
      const installed = yield* clock.install({ mode: "controlled", at: 1000 })
      setTimers()
      yield* cache
      yield* clock.adjust("2 minutes")
      yield* installed.remove
      yield* restore
      assert.deepStrictEqual(passed(), [0, 0, 0, 0])
    })))

  for (const mode of ["controlled", "offset"] as const) {
    it.effect(`leaves a document that missed nothing of its ${mode} clock as it is`, () =>
      Effect.scoped(Effect.gen(function*() {
        const { cache, clock, passed, restore, setTimers } = setup()
        yield* clock.install(mode === "offset" ? { mode, by: 0 } : { mode, at: 1000 })
        setTimers()
        yield* cache
        yield* restore
        const [wall, performed, ...fired] = passed()
        assert(wall! < 1000 && performed! < 1000, String([wall, performed]))
        assert.deepStrictEqual(fired, [0, 0])
      })))
  }

  it.effect("reports a timer that throws while catching up to the page", () =>
    Effect.scoped(Effect.gen(function*() {
      const { cache, clock, document, restore } = setup()
      yield* clock.install({ mode: "controlled", at: 1000 })
      document.run(`setTimeout(() => { throw new Error("late") }, 1000)`)
      yield* cache
      yield* clock.adjust("1 minute")
      yield* restore
      assert.strictEqual(document.errors.length, 1)
      assert.strictEqual(document.run("Date.now()"), 61_000)
    })))
})
