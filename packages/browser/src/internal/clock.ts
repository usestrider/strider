/**
 * The page clock: no backend has an application clock to drive, so it is a shim of
 * ours, installed in each document's main world before its scripts by an environment-phase init script, and
 * driven by evaluation there.
 *
 * - **One timeline per scope** (CONCEPTS.md §7): a page's, or a context's for every page in it. L1 keeps its
 *   state, which is all a later document needs to start: the mode, and the wall time or offset. Each
 *   operation is applied to every current document of the scope, every frame's included, and declares the init
 *   script again with the new state. What moves the clock (`adjust`, `setTime`, and `pauseAt` on a paused one) is
 *   declared first: its timers open documents, such as an iframe or the page they redirect to, which then start at the
 *   new time, ahead of the page that opened them until the operation returns, and a timer they set counts from there.
 *   What stops or starts the clock (`resume`, and the pause `pauseAt` makes of a running or fixed one before it moves
 *   it) is sent first: declaring takes time, in which the open documents would go on as they were. A document listed
 *   only after the operation was sent is brought to the timeline before it returns. The newer declaration carries a
 *   higher version, and a shim keeps the newest state it is given, so no document takes an operation twice.
 * - **The engine is untouched**: it runs in its own world, which keeps the real timers and frames, so
 *   actionability and expectations run on native rendering. Where it shares the page's world, as on
 *   stock WebKit, the shim leaves the real ones under a symbol the engine takes them from (QUIRKS.md, Q222).
 * - **What it covers**: `Date`, `performance.now`, `setTimeout`, `setInterval`, `requestAnimationFrame` and their
 *   clears, `Temporal.Now`'s readings of the time, `AbortSignal.timeout`, and `performance.timeOrigin`: in
 *   controlled mode the timeline's wall time where the clock reached the document; on a fixed or offset clock the
 *   real origin of the document the clock started in, which a frame keeps when its own document replaces its blank
 *   first one. A clock that was paused keeps the origin of its last pause after `resume`, unlike one that started as
 *   offset. Not CSS animations or `document.timeline`.
 * - **It owns every timer in every mode**, so any clock can be moved or paused. A fixed or offset clock's timers
 *   are due on a running timeline, real time plus a skew that `adjust`, and `setTime` on an offset clock, move, which
 *   `performance.now()` reads, and one real timer drives the earliest; its animation frames wait on one real
 *   frame. An offset clock's wall time is on the same timeline, a whole-millisecond base plus `performance.now()`,
 *   so a timer set in controlled time is due when `Date.now()` reaches the time it was set for. Only its anchor, an
 *   install or a newer state, reads the real `Date.now()`, which drifts a millisecond either way from the real
 *   `performance.now()` on Firefox and WebKit; `resume` anchors it to the controlled wall time instead. `pauseAt`
 *   moves the timers into controlled time, rounding the timeline and the wall time with it up to a whole
 *   millisecond, so each keeps its place, and `resume` back. A timer set while the clock runs is due at a fractional
 *   time where `performance.now()` is (Chromium's counts tenths of a millisecond), and controlled time moves by
 *   whole ones, so if it's still pending when `pauseAt` takes it into controlled time, it's due at the first whole
 *   millisecond at or after its deadline, never before: `Date.now()`, truncated, can then read 1 ms past the time it
 *   was set plus its delay.
 * - **The timeline's rules** are Playwright's clock's: controlled time moves by whole milliseconds, and
 *   `performance.now()` counts it from 0 where the clock reaches a document, or where a later install makes a
 *   document's clock controlled; after `pauseAt` it carries on from where it was. An operation runs one due timer at a time, then lets the page's queued tasks run, so the evaluation
 *   that drives it awaits a promise: it waits on its own port while the document keeps posting messages, not for other documents' work, counted by
 *   wrapping `postMessage`, until the host's deadline, then for one real timer. A document whose time ran out says so,
 *   and the operation fails with its `Timeout`. A timer set during that turn with
 *   no delay waits 1 ms. After `resume`, animation frames carry times on the timeline `performance.now()` reads. A timer that throws is reported to the page and the rest still run;
 *   the operation then fails with the first error. A document runs its controls one after another, since a host
 *   deadline can leave one running when the next arrives.
 * - **A page restored from the back/forward cache** ran nothing while it was cached and runs no init script again, so a
 *   restore step brings its documents to the timeline: they take its mode and time, moved by what they missed, then
 *   each timer that came due fires once, reading the clock as it is now. For that the timeline counts what operations
 *   have moved it forward and the real time it has spent running and paused, and each document records how much of
 *   each it has had. A document whose clock was running counts real time while cached, so what the timeline spent
 *   paused is taken off it, which can take its `performance.now()` back. An operation carries what its documents
 *   should have had before it, so one that reaches a restored document before the step does catches it up first.
 *   Only the restore step and operations, which both have a budget, catch a document up and run what is due. An
 *   install or a declaration gives a document the state and runs nothing. A clock removed and installed again while
 *   a page was cached is taken as the new one, its time counted from that install; what the removed one did
 *   meanwhile isn't applied. An animation frame still waiting as the page was left runs once on the restore if the
 *   clock has passed its next 16 ms boundary since, whichever mode the clock ends in.
 *   A due timer can still cancel it, as it can a frame a due timer requests: real frames wait for the whole catch-up,
 *   which lets the page's tasks run between timers. A timer the page sets before the clock reaches it, as in
 *   `pageshow`, moves with the others, but once the clock is at its time it waits no longer than its delay.
 * - **Workers**, when installed with `workers: true`: the init script runs in the scope's dedicated
 *   workers too, and each operation reaches the current ones as it reaches documents.
 */
import * as DateTime from "effect/DateTime"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import * as Deadline from "../Deadline.ts"
import * as Declaration from "../Declaration.ts"
import type * as Diagnostics from "../Diagnostics.ts"
import * as PageClock from "../PageClock.ts"
import * as Reason from "../Reason.ts"
import type * as Adapter from "./adapter.ts"
import * as DurationInput from "./durationInput.ts"
import * as InitScripts from "./initScripts.ts"
import type * as Model from "./model.ts"
import * as Operation from "./operation.ts"
import * as Restoration from "./restoration.ts"
import * as Runtime from "./runtime.ts"
import * as SetupWait from "./setupWait.ts"
import * as Spans from "./spans.ts"

/** A timeline's state, as a document needs it to start. */
export type State =
  | { readonly mode: "fixed"; readonly wall: number }
  | { readonly mode: "offset"; readonly by: number }
  /** `wall` is the timeline's wall time now; a document counts what passes after it starts. */
  | { readonly mode: "controlled"; readonly wall: number }

/** What a document records of the timeline's past, to tell what it has missed. */
export interface Marks {
  /** The version the install the document follows started at. */
  readonly install: number
  /** The state that install started with. */
  readonly from: State
  /** The milliseconds operations have moved the timeline forward since then. */
  readonly skipped: number
  /** The real milliseconds the timeline has spent running since then, and paused. */
  readonly ran: number
  readonly paused: number
  /**
   * The last time it went from running to controlled: the version, the wall time then, and the milliseconds it had
   * moved and run by then. A document counts `performance.timeOrigin` from there.
   */
  readonly pause: { readonly at: number; readonly wall: number; readonly passed: number } | null
}

/** What an operation carries to a document: its version, and the timeline before it and after. */
interface Sync {
  readonly at: number
  readonly state: State
  readonly before: Marks
  readonly after: Marks
}

/**
 * The message of the `TimeoutError` a browser's own `AbortSignal.timeout` aborts with: Chromium's, over CDP or
 * WebDriver BiDi, says "signal timed out", where Firefox's and WebKit's say "The operation timed out.". The host
 * chooses it from what the backend reported, since nothing a page can read tells the engines apart reliably.
 */
export const timeoutMessage = (info: { readonly product: string; readonly protocol: string }): string =>
  info.protocol === "cdp" || /chrom|edge/i.test(info.product) ? "signal timed out" : "The operation timed out."

/**
 * The shim: installed once per document under a symbol, it keeps the newest state it is given. It must be
 * self-contained, since it is sent as its source. `timedOut` is the message of the `TimeoutError` an
 * `AbortSignal.timeout` signal aborts with, the browser's own.
 */
const shim = (
  key: string,
  initial: State,
  version: number,
  timedOut: string,
  marks: Marks,
  budget?: number
): string | Promise<string> => {
  const global = globalThis as any
  const symbol = Symbol.for(key)
  const existing = global[symbol]
  if (existing !== undefined) {
    const caughtUp: Promise<string> = existing.set(initial, version, marks, budget)
    // A host that gave a budget waits for it
    return budget === undefined ? "installed" : caughtUp
  }
  const RealDate = Date
  const realNow = () => RealDate.now()
  // A realm can outlive its document: a frame given a same-origin address as it is attached keeps its window when
  // its own document replaces the blank first one, and the clock started in the blank one carries on, but the new
  // document has a new `performance`, whose time counts from its own origin. So the clock reads whichever
  // `performance` the realm has now through the platform's own accessor, which a page that replaces
  // `window.performance` leaves in place, carries its time onto the first one's origin, and defines its `now` and
  // `timeOrigin` on each `performance` it finds, and on their prototype for a document it hasn't read yet.
  let accessor: (() => unknown) | undefined
  for (let at: unknown = global; at !== null && accessor === undefined; at = Object.getPrototypeOf(at)) {
    accessor = Object.getOwnPropertyDescriptor(at, "performance")?.get
  }
  const first: object = global.performance
  const readPerformance = accessor === undefined ? () => first : () => accessor!.call(global) as object
  const Proto = Object.getPrototypeOf(first)
  const nativeNow: (this: unknown) => number = Proto.now
  const nativeOrigin = Object.getOwnPropertyDescriptor(Proto, "timeOrigin")!.get as (this: unknown) => number
  /** The real `performance.timeOrigin` of the document the clock started in. */
  const realOrigin = nativeOrigin.call(first)
  /** The `performance` the clock last read, and its origin's distance from `realOrigin`, exact and 0 in the first. */
  let known: object | undefined
  let shift = 0
  /** Defines the clock's `now` and `timeOrigin` on a `performance`, once the shim has made them. */
  let adopt = (_target: object) => {}
  /** The realm's `performance` now, with the clock's readings and `shift` brought up to date for it. */
  const sync = (): object => {
    const current = readPerformance()
    if (current !== known) {
      known = current
      shift = nativeOrigin.call(current) - realOrigin
      adopt(current)
    }
    return current
  }
  /** The real time since `realOrigin`, also once another document replaces that one in this realm. */
  const realPerf = (): number => {
    const current = sync()
    return nativeNow.call(current) + shift
  }
  const realSetTimeout = global.setTimeout.bind(global)
  const realClearTimeout = global.clearTimeout.bind(global)
  const realClearInterval = global.clearInterval.bind(global)
  // A worker may have no animation frames
  const frames = typeof global.requestAnimationFrame === "function"
  const realFrame = frames ? global.requestAnimationFrame.bind(global) : () => 0
  const realCancelFrame = frames ? global.cancelAnimationFrame.bind(global) : () => {}
  const report = (error: unknown) => {
    if (typeof global.reportError === "function") global.reportError(error)
  }
  /**
   * The messages the page has posted, to a port or to this window: the evidence that it has tasks queued. Counting
   * leaves what each call does unchanged.
   */
  let posted = 0
  const Port = global.MessagePort
  const realPortPost: ((...args: Array<unknown>) => void) | undefined = typeof Port === "function"
    ? Port.prototype.postMessage
    : undefined
  if (realPortPost !== undefined) {
    Port.prototype.postMessage = function postMessage(this: unknown, ...args: Array<unknown>) {
      posted++
      return realPortPost.apply(this, args)
    }
  }
  // A worker's `postMessage` goes to the page that made it, not to its own queue
  if (typeof global.Window === "function" && global instanceof global.Window) {
    const realWindowPost = global.postMessage
    global.postMessage = function postMessage(this: unknown, ...args: Array<unknown>) {
      posted++
      return realWindowPost.apply(this, args)
    }
  }
  // The real timers, for the engine where it shares this world (`engine.ts`): the first shim's, which found them
  const real = Symbol.for("@usestrider/browser/clock/real")
  if (global[real] === undefined) {
    Object.defineProperty(global, real, {
      value: {
        setTimeout: realSetTimeout,
        clearTimeout: realClearTimeout,
        requestAnimationFrame: realFrame,
        cancelAnimationFrame: realCancelFrame,
        now: realPerf
      },
      enumerable: false
    })
  }

  interface Timer {
    readonly id: number
    at: number
    readonly callback: (...args: Array<unknown>) => void
    readonly args: Array<unknown>
    readonly every: number | undefined
    /** How long it was set to wait: it is never due later than that from now. */
    readonly wait: number
    readonly frame: boolean
  }
  let state: State = initial
  let current = version
  let had = marks
  /** The real time at which the document last took them: it has counted no more of a pause than passed since. */
  let hadAt = realPerf()
  /** Controlled time that passed in this document, in milliseconds. */
  let ticks = 0
  /**
   * On a running clock, what `performance.now()` adds to the real one: 0 until the clock is moved, or until it
   * resumes, when it carries on from `ticks`.
   */
  let skew = 0
  /**
   * On a running clock, the wall time where `performance.now()` reads 0, a whole millisecond: its wall time is on the
   * same timeline as its timers, so a timer set in controlled time is due when `Date.now()` reaches the time it was
   * set for, and one set while the clock runs at most 1 ms after. Only the clock's anchor, where it starts running,
   * reads the real `Date.now()`, which can drift a millisecond either way from the real `performance.now()`.
   */
  let base = initial.mode === "offset" ? Math.round(realNow() + initial.by - realPerf()) : 0
  /** When `skew` last changed, on the timeline: no animation frame of the running clock is earlier. */
  let floor = 0
  /** A controlled clock's `performance.timeOrigin`: the timeline's wall time where it reached this document. */
  let origin: number | undefined = initial.mode === "controlled" ? initial.wall : undefined
  /** Whether a timer is running, or the page's tasks after it: a timer set then waits at least 1 ms. */
  let duringTick = false
  /** Whether a control is running: the real timer that drives a running clock's timers leaves them to it. */
  let busy = false
  /** The controls run one after another: a host deadline can leave one running when the next arrives. */
  let chain: Promise<unknown> = Promise.resolve()
  /** How many controls are running or waiting. */
  let pending = 0
  /**
   * The timers, by an id real timers never reach, each due at a time on the timeline `performance.now()` reads.
   * On a controlled clock this includes its animation frames.
   */
  const timers = new Map<number, Timer>()
  /** A running clock's animation frames, which the next real frame runs. */
  const frameQueue = new Map<number, Timer>()
  let nextId = 1_000_000_000
  /** The real timer set for a running clock's earliest timer, and the real frame set for its frames. */
  let driver: unknown = undefined
  let frameDriver: number | undefined = undefined
  /** Whether a catch-up is running: real frames wait for it, so a due timer can still cancel a frame. */
  let catchingUp = false

  const wall = (): number =>
    state.mode === "fixed" ? state.wall : state.mode === "offset" ? Math.floor(base + perf()) : state.wall + ticks
  const perf = (): number => state.mode === "controlled" ? ticks : realPerf() + skew
  /**
   * Moves a running clock forward by `by`: its `performance.now()`, and so an offset clock's wall time, which
   * reads the same timeline.
   */
  const skip = (by: number) => {
    skew += by
    floor = perf()
    if (state.mode === "offset") state = { mode: "offset", by: state.by + by }
  }

  const callable = (callback: unknown): (...args: Array<unknown>) => void =>
    typeof callback === "function"
      ? callback as (...args: Array<unknown>) => void
      // oxlint-disable-next-line no-eval -- a string is a script, as the platform's own timers run it
      : () => (0, eval)(String(callback))
  /**
   * A real animation frame's time on the timeline `performance.now()` reads: not before the running clock last
   * moved, nor after now, which Firefox's coarser `performance.now()` can otherwise read as earlier than the frame.
   */
  const frameTime = (at: number): number => {
    // The frame's time is on the current document's timeline, which `shift` carries onto the clock's
    sync()
    return Math.min(perf(), Math.max(floor, at + shift + skew))
  }
  /** Runs a timer, reporting what it throws to the page, and returns that. */
  const run = (timer: Timer, frameAt?: number): { readonly error: unknown } | undefined => {
    try {
      timer.callback.apply(global, timer.frame ? [frameAt ?? perf()] : timer.args)
      return undefined
    } catch (error) {
      report(error)
      return { error }
    }
  }
  /**
   * Until when, on the real monotonic clock, the current control lets the page's tasks run: the host's deadline.
   * Past it, the remaining timers run without waiting, so a page that posts messages without end can't keep its
   * clock busy after the operation timed out.
   */
  let until = Infinity
  /** Whether the current control left a wait out, or ended one, because that time was up. */
  let cut = false
  /**
   * Lets the page's queued tasks run: a message through a channel of our own, which arrives after the ones the page
   * posted before it, again while the page posted more since, then a real timer.
   */
  const yieldToPage = async () => {
    if (realPortPost !== undefined && typeof global.MessageChannel === "function") {
      const channel = new global.MessageChannel()
      let seen: number
      do {
        seen = posted
        await new Promise((resolve) => {
          channel.port1.onmessage = resolve
          realPortPost.call(channel.port2, null)
        })
      } while (posted !== seen && realPerf() < until)
      channel.port1.close()
    }
    if (realPerf() < until) await new Promise((resolve) => realSetTimeout(resolve, 0))
    else cut = true
  }
  /** The first error the timers of one control threw, as the host reads it. */
  let thrown: { readonly error: unknown } | undefined = undefined
  /**
   * Runs one timer of `advance` or `jump`, then lets the page's tasks run, such as the messages it posted, through
   * one real timer: a timer they set counts from the time it fired at.
   */
  const step = async (timer: Timer) => {
    duringTick = true
    try {
      const result = run(timer)
      if (thrown === undefined) thrown = result
      if (realPerf() < until) await yieldToPage()
      else cut = true
    } finally {
      duringTick = false
    }
  }
  const due = (to: number) => {
    let next: Timer | undefined
    for (const timer of timers.values()) {
      if (
        timer.at <= to && (next === undefined || timer.at < next.at || (timer.at === next.at && timer.id < next.id))
      ) {
        next = timer
      }
    }
    return next
  }
  /** The longest delay a real timer takes: a later timer is driven again when it fires. */
  const longest = 2_147_483_647
  /** The time the real timer that drives a running clock is set for. */
  let armedAt = Infinity
  const armAt = (at: number) => {
    if (driver !== undefined) realClearTimeout(driver)
    armedAt = at
    driver = realSetTimeout(drive, Math.min(longest, Math.max(0, at - perf())))
  }
  /** Sets the real timer that drives a running clock for its earliest timer, replacing the one before. */
  const arm = () => {
    if (driver !== undefined) realClearTimeout(driver)
    driver = undefined
    armedAt = Infinity
    if (state.mode === "controlled" || busy || timers.size === 0) return
    let earliest = Infinity
    for (const timer of timers.values()) earliest = Math.min(earliest, timer.at)
    armAt(earliest)
  }
  /** Runs a running clock's earliest due timer, as its own task, as a real timer would. */
  const drive = () => {
    driver = undefined
    armedAt = Infinity
    if (state.mode === "controlled" || busy) return
    const timer = due(perf())
    if (timer !== undefined) {
      if (timer.every === undefined) timers.delete(timer.id)
      else timer.at = Math.max(timer.at + timer.every, perf())
      run(timer)
    }
    arm()
  }
  /** Runs the animation frames a running clock queued before this real one, with its time. */
  const runFrames = (at: number) => {
    frameDriver = undefined
    if (catchingUp) return
    const time = frameTime(at)
    for (const id of Array.from(frameQueue.keys())) {
      const timer = frameQueue.get(id)
      // One an earlier frame canceled doesn't run
      if (timer === undefined) continue
      frameQueue.delete(id)
      run(timer, time)
    }
  }
  /** Sets the real frame that runs a running clock's frames, if any wait. */
  const armFrame = () => {
    if (frameDriver === undefined && !catchingUp && frameQueue.size > 0) frameDriver = realFrame(runFrames)
  }
  const queueFrame = (timer: Timer) => {
    frameQueue.set(timer.id, timer)
    armFrame()
  }
  const schedule = (callback: unknown, delay: unknown, args: Array<unknown>, every: boolean, frame: boolean) => {
    const id = nextId++
    const wait = Math.max(duringTick ? 1 : 0, Math.floor(Number(delay) || 0))
    const timer: Timer = {
      id,
      // A frame's time is the next 16 ms boundary, which a running clock paused before a real frame keeps
      at: frame ? (Math.floor(perf() / 16) + 1) * 16 : perf() + wait,
      callback: callable(callback),
      args,
      every: every ? Math.max(1, wait) : undefined,
      wait: every ? Math.max(1, wait) : wait,
      frame
    }
    if (frame && state.mode !== "controlled") queueFrame(timer)
    else {
      timers.set(id, timer)
      if (state.mode !== "controlled" && !busy && timer.at < armedAt) armAt(timer.at)
    }
    return id
  }
  /**
   * Advances the timeline by `by`: each timer due by where the timeline was plus `by` runs in order, an interval as
   * often as it falls due by then. On a running clock, the real time its timers take passes on the timeline too, and
   * a timer that falls due only through that time is left to the real timer that drives the clock.
   */
  const advance = async (by: number) => {
    const end = perf() + by
    let moved = 0
    for (let timer = due(end); timer !== undefined; timer = due(end)) {
      const gap = Math.max(0, timer.at - perf())
      moved += gap
      if (state.mode === "controlled") ticks += gap
      else skip(gap)
      if (timer.every === undefined) timers.delete(timer.id)
      else timer.at += timer.every
      await step(timer)
    }
    if (state.mode === "controlled") ticks = Math.max(ticks, end)
    else skip(Math.max(0, by - moved))
  }
  /** Moves the timeline by `by`, running nothing. */
  const move = (by: number) => {
    if (state.mode === "controlled") ticks += by
    else skip(by)
  }
  /** Runs each due timer once, in the order they came due. */
  const fire = async (waiting: ReadonlyArray<Timer> = []) => {
    const to = perf()
    const list = [...timers.values(), ...waiting].filter((timer) => timer.at <= to).sort((a, b) =>
      a.at - b.at || a.id - b.id
    )
    for (const timer of list) {
      // One an earlier timer cleared doesn't run
      if (timers.get(timer.id) !== timer && frameQueue.get(timer.id) !== timer) continue
      frameQueue.delete(timer.id)
      if (timer.every === undefined) timers.delete(timer.id)
      else timer.at = perf() + timer.every
      await step(timer)
    }
  }
  /** Jumps the timeline forward by `by`: each due timer runs once, as on waking from sleep. */
  const jump = async (by: number) => {
    move(by)
    await fire()
  }
  const clear = (id: unknown) => {
    const key = Number(id)
    if (timers.delete(key) || frameQueue.delete(key)) return
    realClearTimeout(id)
  }
  /** Real time again, `performance.now()` carrying on from `ticks`: the waiting frames go to real ones. */
  const toRunning = () => {
    skew = ticks - realPerf()
    floor = ticks
    for (const timer of Array.from(timers.values())) {
      if (!timer.frame) continue
      timers.delete(timer.id)
      queueFrame(timer)
    }
  }
  /**
   * Controlled time from `at`, the timeline moved by `shift`: each timer keeps the delay it has left, rounded up to
   * a whole millisecond, and the running clock's frames wait for the next frame of controlled time. One already due is
   * due at `at`, or with `keepDue` stays where it came due, so that those a catch-up fires keep their order. A frame
   * waiting keeps an earlier time too when a catch-up pauses the clock, so that a pause it missed reaches it.
   */
  const toControlled = (at: number, shift: number, keepDue = false) => {
    if (driver !== undefined) realClearTimeout(driver)
    driver = undefined
    armedAt = Infinity
    if (frameDriver !== undefined) realCancelFrame(frameDriver)
    frameDriver = undefined
    ticks = at
    skew = 0
    for (const timer of timers.values()) {
      const due = timer.at + shift
      timer.at = due > at ? Math.ceil(due) : keepDue ? due : at
    }
    for (const timer of frameQueue.values()) {
      const next = (Math.floor(at / 16) + 1) * 16
      timer.at = keepDue ? Math.min(timer.at + shift, next) : next
      timers.set(timer.id, timer)
    }
    frameQueue.clear()
  }

  function FakeDate(this: unknown, ...args: Array<unknown>) {
    if (new.target === undefined) return new RealDate(wall()).toString()
    return args.length === 0
      ? Reflect.construct(RealDate, [wall()], new.target)
      : Reflect.construct(RealDate, args, new.target)
  }
  FakeDate.prototype = RealDate.prototype
  FakeDate.now = () => wall()
  FakeDate.parse = RealDate.parse
  FakeDate.UTC = RealDate.UTC
  Object.defineProperty(FakeDate, "name", { value: "Date" })
  global.Date = FakeDate
  global.setTimeout = (callback: unknown, delay?: unknown, ...args: Array<unknown>) =>
    schedule(callback, delay, args, false, false)
  global.setInterval = (callback: unknown, delay?: unknown, ...args: Array<unknown>) =>
    schedule(callback, delay, args, true, false)
  global.clearTimeout = clear
  global.clearInterval = (id: unknown) => {
    if (timers.has(Number(id))) clear(id)
    else realClearInterval(id)
  }
  if (frames) {
    global.requestAnimationFrame = (callback: unknown) => schedule(callback, 0, [], false, true)
    global.cancelAnimationFrame = (id: unknown) => {
      if (timers.has(Number(id)) || frameQueue.has(Number(id))) clear(id)
      else realCancelFrame(id)
    }
  }
  /** A method's descriptor, as the platform's own are: writable, configurable, and not enumerable. */
  const method = (value: (...args: Array<any>) => unknown) => ({ value, writable: true, configurable: true })
  // Methods and getters, so neither can be constructed; each calls the platform's own first, which refuses a
  // receiver that isn't a `performance`
  const readings = {
    now(this: unknown) {
      nativeNow.call(this)
      return perf()
    },
    get timeOrigin() {
      nativeOrigin.call(this)
      return origin === undefined ? realOrigin : origin
    }
  }
  const descriptors = {
    now: method(readings.now),
    timeOrigin: {
      get: Object.getOwnPropertyDescriptor(readings, "timeOrigin")!.get!,
      configurable: true,
      enumerable: true
    }
  }
  // On each `performance` itself, where they win over a page's own readings, as on the prototype a replaced
  // document's reads before the clock next looks
  adopt = (target) => Object.defineProperties(target, descriptors)
  Object.defineProperties(Proto, descriptors)
  adopt(sync())
  // `Temporal.Now` reads the clock's wall time, in the page's own time zone unless given one; the rest of
  // `Temporal` stays the browser's
  const RealTemporal = global.Temporal
  if (typeof RealTemporal === "object" && RealTemporal !== null && typeof RealTemporal.Now === "object") {
    const RealNow = RealTemporal.Now
    const at = () => RealTemporal.Instant.fromEpochMilliseconds(Math.trunc(wall()))
    const zoned = (zone: unknown) => at().toZonedDateTimeISO(zone === undefined ? RealNow.timeZoneId() : zone)
    const Now = Object.create(Object.getPrototypeOf(RealNow), Object.getOwnPropertyDescriptors(RealNow))
    Object.defineProperties(Now, {
      instant: method(function instant() {
        return at()
      }),
      zonedDateTimeISO: method(function zonedDateTimeISO(zone?: unknown) {
        return zoned(zone)
      }),
      plainDateTimeISO: method(function plainDateTimeISO(zone?: unknown) {
        return zoned(zone).toPlainDateTime()
      }),
      plainDateISO: method(function plainDateISO(zone?: unknown) {
        return zoned(zone).toPlainDate()
      }),
      plainTimeISO: method(function plainTimeISO(zone?: unknown) {
        return zoned(zone).toPlainTime()
      })
    })
    const FakeTemporal = Object.create(
      Object.getPrototypeOf(RealTemporal),
      Object.getOwnPropertyDescriptors(RealTemporal)
    )
    Object.defineProperty(FakeTemporal, "Now", { value: Now, writable: true, configurable: true })
    global.Temporal = FakeTemporal
  }
  // `AbortSignal.timeout` sets its timer on the clock's timeline, and aborts with the browser's own `TimeoutError`
  const RealAbortSignal = global.AbortSignal
  if (typeof RealAbortSignal === "function" && typeof RealAbortSignal.timeout === "function") {
    Object.defineProperty(
      RealAbortSignal,
      "timeout",
      method(function timeout(ms: unknown) {
        // As Web IDL converts an `[EnforceRange] unsigned long long`: a BigInt throws, as does what isn't finite,
        // and the range is checked after truncation, so -0.5 is 0
        const delay = Math.trunc(+(ms as number))
        if (!Number.isFinite(delay) || delay < 0 || delay > Number.MAX_SAFE_INTEGER) {
          throw new TypeError("AbortSignal.timeout: the delay is outside the range of an unsigned long long")
        }
        const controller = new global.AbortController()
        // Aborting reports what an abort listener throws to the page itself, so the timer never throws
        schedule(() => controller.abort(new global.DOMException(timedOut, "TimeoutError")), delay, [], false, false)
        return controller.signal
      })
    )
  }
  // A running clock's timers wait on the real timer that drives them
  if (initial.mode !== "controlled") arm()

  /**
   * What the host can read of a thrown value, whatever it is: a property read, a conversion and even `instanceof`
   * can run the page's getters or a proxy's traps, so each runs guarded, and what throws or isn't a string is left
   * out.
   */
  const describe = (error: unknown) => {
    const attempt = <A>(read: () => A): A | undefined => {
      try {
        return read()
      } catch {
        return undefined
      }
    }
    const text = (read: () => unknown) => {
      const value = attempt(read)
      return typeof value === "string" ? value : undefined
    }
    if (typeof error !== "object" && typeof error !== "function") {
      return { name: "Error", message: typeof error === "symbol" ? error.toString() : String(error), stack: null }
    }
    if (error === null) return { name: "Error", message: "null", stack: null }
    const isError = attempt(() => error instanceof Error) === true
    return {
      name: (isError ? text(() => (error as Error).name) : undefined) ?? "Error",
      message: (isError ? text(() => (error as Error).message) : undefined)
        ?? text(() => Object.prototype.toString.call(error))
        ?? "a value that can't be read",
      stack: (isError ? text(() => (error as Error).stack) : undefined) ?? null
    }
  }
  /**
   * Runs a control after the ones before it. It resolves to `"stopped"` if its time was up before it was done waiting
   * for the page, and else to `"done"`, or to the first error a timer threw, as `"threw "` and the JSON of its name,
   * message, and stack.
   */
  const queue = (control: () => void | Promise<void>, budget = Infinity): Promise<string> => {
    // The budget counts from when the host sent the control, not from when the ones before it finish
    const stop = realPerf() + budget
    pending++
    const next = chain.then(async () => {
      thrown = undefined
      until = stop
      cut = false
      busy = true
      try {
        await control()
      } finally {
        busy = false
        pending--
        arm()
      }
      // `thrown` is set inside `control`, which narrowing can't see
      const result = thrown as { readonly error: unknown } | undefined
      thrown = undefined
      // The page can answer before the host's deadline, so it says that it didn't finish
      if (cut) return "stopped"
      if (result === undefined) return "done"
      return "threw " + JSON.stringify(describe(result.error))
    })
    chain = next.catch(() => undefined)
    return next
  }
  /**
   * Moves the clock forward to the wall time `to`, each due timer firing once; back, it moves only the wall time. An
   * offset clock moves to the offset `by` the host declared, its wall time and `performance.now()` by the same jump,
   * so the time its timers take passes on both.
   */
  const jumpTo = async (to: number, by: number | null) => {
    if (state.mode === "offset" && by !== null) {
      if (by > state.by) await jump(by - state.by)
      else {
        // Back moves only the wall time, whole milliseconds both
        base += by - state.by
        state = { mode: "offset", by }
      }
      return
    }
    const delta = to - wall()
    if (delta > 0 && state.mode !== "fixed") await jump(delta)
    if (state.mode === "controlled") state = { mode: "controlled", wall: to - ticks }
    else if (state.mode === "fixed") state = { mode: "fixed", wall: to }
  }

  /** Takes `next` at the time the document's clock shows now. */
  const anchor = (next: State) => {
    // A controlled document keeps the time that passed in it: the timeline's wall time is now `next.wall`
    state = next.mode === "controlled" ? { mode: "controlled", wall: next.wall - ticks } : next
    // An offset clock's wall time is anchored to the real one here, then runs on its timeline
    if (next.mode === "offset") base = Math.round(realNow() + next.by - perf())
  }
  /**
   * The timeline is `next` from here. A clock that becomes controlled carries on from where it is, or for another
   * install counts from 0, `shift` being minus where the document's time was then. `keepDue` is `toControlled`'s.
   */
  const become = (next: State, shift: number | undefined, keepDue: boolean) => {
    if (state.mode === "controlled" && next.mode !== "controlled") toRunning()
    if (state.mode !== "controlled" && next.mode === "controlled") {
      if (shift === undefined) toControlled(Math.ceil(perf()), 0, keepDue)
      else toControlled(0, shift, keepDue)
      origin = next.wall - ticks
    }
    anchor(next)
  }
  /**
   * Brings the document to a newer state of the timeline: it takes the state's mode, and what it missed passes in one
   * jump. It then fires each due timer once. A later install's time is taken as it is, then
   * what passed since that install. A running document counted the real time itself, a pause's included, which is
   * taken off again: back, if the timeline moved less than it paused.
   */
  const catchUp = async (next: State, at: number, to: Marks) => {
    if (at <= current) return
    bring(next, at, to)
    catchingUp = true
    try {
      await fire([...frameQueue.values()])
    } finally {
      catchingUp = false
      armFrame()
    }
  }
  /** `catchUp`, up to where it runs what is due. */
  const bring = (next: State, at: number, to: Marks) => {
    current = at
    // Whether this document's time went on with real time while it was out of reach
    let counted = state.mode !== "controlled"
    if (to.install !== had.install) {
      // A controlled install has a running document count from 0 here, whatever it counted before
      const since = counted ? to.ran + to.paused : 0
      counted &&= to.from.mode !== "controlled"
      become(to.from, since - perf(), true)
      had = { install: to.install, from: to.from, skipped: 0, ran: 0, paused: 0, pause: null }
    }
    // A running document takes off the pause it counted, which for one that opened partway through is not all of it
    const paused = Math.min(to.paused - had.paused, realPerf() - hadAt)
    const missed = to.skipped - had.skipped + (counted ? -paused : to.ran - had.ran)
    const pause = to.pause !== null && to.pause.at !== had.pause?.at ? to.pause : null
    had = to
    hadAt = realPerf()
    // Back goes before the mode changes, or a timer not due yet would be taken as due, and lose the delay it has left
    if (missed < 0) move(missed)
    become(next, undefined, true)
    if (missed > 0) {
      move(missed)
      // The time the state gives is where the document's clock is after the move, not before it
      anchor(next)
    }
    // `timeOrigin` counts from the last pause, whatever moved the clock or set its time after
    if (pause !== null) origin = pause.wall - (perf() - (to.skipped + to.ran - pause.passed))
    // A timer set or rearmed since the restore, before the clock got here, would also wait a pause taken off here, or
    // the time that passed since a later install
    const now = perf()
    for (const timer of timers.values()) if (!timer.frame) timer.at = Math.min(timer.at, now + timer.wait)
  }
  /**
   * Takes the state of an install or a declaration, running nothing. A newer state of the same install reaches a
   * window that has a clock already where it keeps its window for another document, or runs both scripts. With timers
   * or frames waiting it was open before the operation, which it is sent as any other is, so it is left for that. With
   * none, it is brought to the state now, its `performance.now()` moving with its wall time.
   */
  const take = (next: State, at: number, to: Marks) => {
    if (at <= current) return
    if (to.install === had.install) {
      if (timers.size === 0 && frameQueue.size === 0) bring(next, at, to)
      return
    }
    current = at
    had = to
    hadAt = realPerf()
    become(next, -perf(), false)
  }
  /** Runs an operation, in a document that first takes what it missed before it. */
  const operate = (sync: Sync, control: () => void | Promise<void>, budget: number) =>
    queue(async () => {
      // A document that started from this operation's declaration, or a later one, is there already
      if (current >= sync.at) return
      await catchUp(sync.state, sync.at - 1, sync.before)
      current = sync.at
      had = sync.after
      hadAt = realPerf()
      await control()
    }, budget)

  const controls = {
    get version() {
      return current
    },
    /** A newer state of the timeline, from another declaration or a restore. */
    set: (next: State, at: number, to: Marks, budget?: number): Promise<string> => {
      if (budget !== undefined) return queue(() => catchUp(next, at, to), budget)
      // With nothing to wait for it is taken at once: a document can run its scripts right after this one
      if (pending > 0) return queue(() => take(next, at, to))
      take(next, at, to)
      arm()
      return Promise.resolve("done")
    },
    adjust: (by: number, sync: Sync, budget: number) => operate(sync, () => advance(by), budget),
    setTime: (to: number, by: number | null, sync: Sync, budget: number) => operate(sync, () => jumpTo(to, by), budget),
    /**
     * Pauses a running or fixed clock, running nothing, before `setTime` moves it to `to`, `by` being how far that
     * moves the timeline.
     */
    pause: (to: number, by: number, sync: Sync, budget: number) =>
      operate(sync, () => {
        // `performance.now()` and the timers carry on from where they are, the timeline rounded up to a whole
        // millisecond and the wall time with it, so a timer set in controlled time stays due at the wall time it was
        // due at, and one set while running at the first whole millisecond at or after its delay
        const from = Math.ceil(perf())
        const now = state.mode === "offset" ? base + from : state.wall
        toControlled(from, 0)
        origin = now - ticks
        state = { mode: "controlled", wall: now - ticks }
        // A running document has had part of the move by the time this reaches it, so what it records is what it has
        // had: all but what is still ahead of it. One that misses the move is then brought no further
        had = { ...had, skipped: had.skipped + by - Math.max(0, to - now) }
      }, budget),
    resume: (sync: Sync, budget: number) =>
      operate(sync, () => {
        const now = wall()
        // The wall time carries on from the controlled one, on the timeline that carries on from `ticks`; a fixed
        // clock's runs from its fixed time
        if (state.mode === "controlled") {
          base = state.wall
          toRunning()
        } else if (state.mode === "fixed") base = Math.ceil(now - perf())
        state = { mode: "offset", by: now - realNow() }
      }, budget)
  }
  Object.defineProperty(global, symbol, { value: controls, enumerable: false })
  return "installed"
}

/** The script that installs the shim with a state: for a document's start, and for evaluation in one now. */
const installer = (
  key: string,
  state: State,
  version: number,
  timedOut: string,
  marks: Marks,
  budget?: number
) =>
  `(${shim.toString()})(${JSON.stringify(key)}, ${JSON.stringify(state)}, ${version}, ${JSON.stringify(timedOut)}, ${
    JSON.stringify(marks)
  }${budget === undefined ? "" : `, ${budget}`})`

/**
 * Runs an operation in a document that has the shim: a function declaration for `evaluate`, whose promise
 * resolves to `"missing"`, `"done"`, `"stopped"`, or `"threw "` and the JSON of the first error a timer threw.
 */
const operationSource =
  (
    key: string,
    name: "adjust" | "setTime" | "pause" | "resume",
    args: ReadonlyArray<number | null>
  ) =>
  (sync: Sync, budget: number) => `function() {
  const clock = globalThis[Symbol.for(${JSON.stringify(key)})];
  if (clock === undefined) return "missing";
  return clock.${name}(${[...args.map(String), JSON.stringify(sync), String(budget)].join(", ")});
}`

/** A timer's error in one document, from the JSON the shim resolved to. */
interface Thrown {
  readonly url: string
  readonly exception: typeof ThrownException.Type
}

/** What the shim reads of a thrown value. */
const ThrownException = Schema.Struct({
  name: Schema.String,
  message: Schema.String,
  stack: Schema.NullOr(Schema.String)
})

/**
 * The thrown value the shim described. The page's world runs the shim, so a page that replaced `JSON.stringify`
 * can send anything; what doesn't decode is still a timer's error, one that can't be read.
 */
const decodeThrown = (text: string): typeof ThrownException.Type =>
  Option.getOrElse(
    Schema.decodeUnknownOption(Schema.fromJsonString(ThrownException))(text),
    () => ({ name: "Error", message: "a value that can't be read", stack: null })
  )

/** A timeline, kept by its owner while a clock is installed. */
interface Installed {
  state: State
  version: number
  /** The version this install started at, and the state it started with. */
  readonly install: number
  readonly from: State
  /** The milliseconds operations have moved the timeline forward. */
  skipped: number
  /** The real milliseconds it had spent running and paused when it last went from one to the other, and when. */
  ran: number
  paused: number
  pause: Marks["pause"]
  since: number
  /** Whether the scope's dedicated workers get it too. */
  readonly workers: boolean
  /** The scope `install` returned the registration of. */
  readonly scope: Scope.Closeable
  /** The current init script's scope, replaced with each operation. */
  script: Scope.Closeable
}

export interface Owner {
  readonly runtime: Runtime.Runtime
  readonly scope: Adapter.DeclarationScope
  /** The context whose restored pages are brought to the timeline: the one it covers, or its page's. */
  readonly context: Model.ContextEntry
  /** The pages the timeline covers, now. */
  readonly pages: () => ReadonlyArray<Model.PageEntry>
  /** `Page.clock` or `UserContext.clock`. */
  readonly name: string
  /** Another timeline that covers some of the same pages, which can't be installed beside this one. */
  readonly conflicting: () => Option.Option<string>
}

/** The timeline's marks as of `now`. */
const marksAt = (installed: Installed, now: number): Marks => {
  const paused = installed.state.mode === "controlled"
  return {
    install: installed.install,
    from: installed.from,
    skipped: installed.skipped,
    ran: installed.ran + (paused ? 0 : now - installed.since),
    paused: installed.paused + (paused ? now - installed.since : 0),
    pause: installed.pause
  }
}

/** Every timeline of a connection, by what owns it: a page's entry or a context's. The runtime holds them. */
export type Timelines = WeakMap<object, {
  /** The clock every handle of the owner shares. */
  readonly clock: PageClock.PageClock
  installed: Option.Option<Installed>
  /** Brings the documents of a page restored from the back/forward cache to the timeline. */
  readonly restore: (page: Model.PageEntry) => Effect.Effect<void>
}>

/** A connection's timelines, none yet. */
export const makeTimelines = (): Timelines => new WeakMap()

const restoreSteps = new WeakMap<Timelines, Restoration.Step>()

/**
 * The restore step for a context's pages: each page's own clock, or the context's. The same function each time, so a
 * context has it once.
 */
export const restoreStep = (timelines: Timelines): Restoration.Step => {
  let step = restoreSteps.get(timelines)
  if (step === undefined) {
    step = (page) =>
      Effect.forEach([page, page.contextEntry], (owner) => timelines.get(owner)?.restore(page) ?? Effect.void, {
        discard: true
      })
    restoreSteps.set(timelines, step)
  }
  return step
}

/** Whether a page's or a context's clock is installed. */
export const isInstalled = (timelines: Timelines, owner: object): boolean =>
  Option.isSome(timelines.get(owner)?.installed ?? Option.none())

const stateOf = (mode: PageClock.Mode): State | string => {
  const time = (input: DateTime.DateTime.Input) => Option.map(DateTime.make(input), DateTime.toEpochMillis)
  switch (mode.mode) {
    case "fixed": {
      const wall = time(mode.at)
      return Option.isSome(wall) ? { mode: "fixed", wall: wall.value } : `${String(mode.at)} isn't a time`
    }
    case "controlled": {
      const wall = time(mode.at)
      return Option.isSome(wall) ? { mode: "controlled", wall: wall.value } : `${String(mode.at)} isn't a time`
    }
    case "offset": {
      // A whole millisecond, as `Date.now()` is, truncated toward zero
      const by = DurationInput.toFiniteMillis(mode.by)
      return Option.isSome(by)
        ? { mode: "offset", by: Math.trunc(by.value) }
        : `${String(mode.by)} isn't a finite duration`
    }
  }
}

/** The page clock of a page's or a context's timeline: the same one for each handle of it. */
export const make = (owner: Owner, key: object): PageClock.PageClock => {
  const held = owner.runtime.timelines.get(key)
  if (held !== undefined) return held.clock
  const timeline = {
    installed: Option.none<Installed>(),
    restore: (page: Model.PageEntry) => restore(page)
  }
  const token = `@usestrider/browser/clock/${crypto.randomUUID()}`
  /**
   * The newest version any install of this clock declared: a document keeps the shim of an earlier install, under
   * the same symbol, and takes only a newer state.
   */
  let latest = 0
  const adapter = owner.runtime.model.adapter
  const timedOut = timeoutMessage(adapter.info)
  // One operation at a time reads the timeline and replaces its init script, so each closes the one it replaced
  const permit = Semaphore.makeUnsafe(1)
  /**
   * Runs an operation's body holding the permit. Waiting for it is bounded by the operation's deadline, on the
   * browser's clock, and fails with the operation's `Timeout`; the body, once it holds the permit, keeps it to its end.
   */
  const exclusive = <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.flatMap(Operation.record, (record) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.andThen(
          restore(record.bound(permit.take(1), () => Option.some("another operation of this clock was still running"))),
          restore(self).pipe(Effect.ensuring(permit.release(1)))
        )
      ))

  /**
   * Evaluates in the main world of every current document of the timeline's pages, and with `workers` in their
   * dedicated workers; a document or worker that ends is skipped. Every one runs to its end, and the errors their
   * timers threw are returned, by where they threw, with `"stopped"` for each that stopped waiting for its page as its
   * time ran out; then it fails with the first that failed, if any did.
   */
  const broadcast = (
    functionDeclaration: string,
    workers: boolean,
    awaitPromise: boolean,
    /** The documents and workers sent to already, which are skipped and added to. */
    reached = new Set<unknown>(),
    pages = owner.pages
  ) =>
    Effect.flatMap(
      Effect.suspend(() => Effect.forEach(pages(), (page) => page.state.get)),
      (states) =>
        Effect.forEach(
          [
            // Each page's document and its frames'
            ...states.flatMap((state) => [
              ...(state.status._tag === "Open" ? [{ id: state.status.document.id, url: state.status.url }] : []),
              ...state.frames.flatMap((frame) =>
                Option.toArray(Option.map(frame.document, (id) => ({ id, url: frame.url })))
              )
            ]).map((document) => ({
              key: document.id as unknown,
              url: document.url,
              realm: adapter.realm(document.id, { _tag: "Main" })
            })),
            ...(workers ? states.flatMap((state) => state.workers) : []).map((worker) => ({
              key: worker.realm as unknown,
              url: worker.url,
              realm: Effect.succeed(worker.realm)
            }))
          ].filter((where) => !reached.has(where.key) && reached.add(where.key)),
          (where) =>
            where.realm.pipe(
              Effect.flatMap((realm) =>
                adapter.evaluate(realm, {
                  functionDeclaration,
                  arguments: [],
                  awaitPromise,
                  result: "value",
                  userActivation: false
                })
              ),
              Effect.flatMap((result): Effect.Effect<Array<Thrown | "stopped">, string> => {
                if (result._tag === "Exception") {
                  return Effect.fail(`the clock threw in ${where.url}: ${result.text}`)
                }
                const value = result.value
                if (value.type === "string" && value.value === "stopped") return Effect.succeed(["stopped" as const])
                return Effect.succeed(
                  value.type === "string" && value.value.startsWith("threw ")
                    ? [{ url: where.url, exception: decodeThrown(value.value.slice("threw ".length)) }]
                    : []
                )
              }),
              Effect.catch((error) =>
                typeof error === "string" || Deadline.isTimeout(error)
                  ? Effect.fail(error)
                  : error.reason._tag === "Gone"
                  ? Effect.succeed([])
                  : Effect.fail(error.message)
              ),
              Effect.exit
            ),
          { concurrency: "unbounded" }
        )
    ).pipe(Effect.flatMap((exits) => {
      const failed = exits.find(Exit.isFailure)
      return failed === undefined
        ? Effect.succeed(exits.flatMap((exit) => Exit.isSuccess(exit) ? exit.value : []))
        : Effect.failCause(failed.cause)
    }))

  /**
   * Holds the permit, so it runs after an operation or an install under way and sees what that left. A document that
   * is up to date is left as it is, and errors its timers throw are the page's alone.
   */
  const restore = (page: Model.PageEntry) =>
    permit.withPermit(Effect.gen(function*() {
      if (Option.isNone(timeline.installed)) return
      const installed = timeline.installed.value
      const budget = Duration.toMillis(yield* Deadline.DefaultBudget)
      const source = installer(
        token,
        installed.state,
        installed.version,
        timedOut,
        marksAt(installed, Date.now()),
        budget
      )
      yield* owner.runtime.model.inPage(
        page,
        broadcast(`function() { return ${source} }`, installed.workers, true, new Set(), () => [page])
      )
    })).pipe(Effect.orDie)

  /** A declaration's failure as this clock's operation reports it, with `failed` making its own error of a reason. */
  const declareFailure =
    <E>(
      id: Diagnostics.OperationId,
      failed: (reason: Extract<Operation.Failure, { _tag: "Reason" }>["reason"]) => E
    ) =>
    (error: Adapter.AdapterError | Deadline.Timeout) => {
      const mapped = Operation.fromAdapter(error, id, owner.runtime.backend)
      return mapped._tag === "Reason" ? failed(mapped.reason) : mapped.error
    }

  const declare = Effect.fnUntraced(function*(installed: Installed) {
    const script = yield* Scope.fork(installed.scope)
    yield* adapter.declare(owner.scope, {
      _tag: "InitScript",
      source: installer(token, installed.state, installed.version, timedOut, marksAt(installed, Date.now())),
      world: { _tag: "Main" },
      phase: "environment",
      workers: installed.workers,
      timing: "beforeAuthorScript",
      after: []
    }).pipe(Scope.provide(script), Effect.onError(() => Scope.close(script, Exit.void)))
    return script
  })

  const clockError = (operation: string, reason: PageClock.PageClockErrorReason, id = Operation.idNow()) =>
    new PageClock.PageClockError({ operation, reason, diagnostics: Operation.diagnostics(id) })

  const backendFailure = (method: string, hint: string) => new Reason.BackendFailure({ kind: "Rejected", method, hint })

  /** The installed timeline, or why an operation can't run on it. */
  const require = (operation: string) =>
    Effect.suspend(() => {
      if (Option.isNone(timeline.installed)) {
        return Effect.fail(clockError(
          operation,
          new PageClock.NotInstalled({ hint: `Call ${owner.name}.install first` })
        ))
      }
      const installed = timeline.installed.value
      return Effect.succeed(installed)
    })

  /**
   * Applies an operation to every current document and declares the timeline's new state for later ones; the timeline
   * has the new state whether or not either worked. What moves the clock is declared first, so a document its timers
   * open starts at the new time. What stops or starts it reaches the open documents first, so they have it no later
   * than the timeline does. Fails with the first error a page's timer threw. `step` reads the timeline under the
   * permit, so an operation waiting on another sees what that one left.
   */
  const apply = (
    operation: string,
    step: (
      installed: Installed
    ) =>
      | {
        readonly next: State
        /** The milliseconds it moves the timeline forward. */
        readonly skipped: number
        readonly run: (sync: Sync, budget: number) => string
        /** Sends the operation before declaring its state, as one that starts the clock must. */
        readonly sendFirst?: boolean
        /**
         * For a running or fixed clock: the state it is paused at, firing nothing, before it is moved to the wall
         * time `to`.
         */
        readonly pause?: { readonly state: State; readonly to: number }
      }
      | PageClock.PageClockErrorReason
  ) =>
    exclusive(Effect.gen(function*() {
      const installed = yield* require(operation)
      const stepped = step(installed)
      if (!("next" in stepped)) return yield* Effect.fail(clockError(operation, stepped))
      const { next, run, skipped } = stepped
      yield* Effect.annotateCurrentSpan("browser.clock.mode", next.mode)
      /** Moves the timeline to `next`, and gives what carries that to a document. */
      const commit = (next: State, skipped: number): Sync => {
        const now = Date.now()
        const state = installed.state
        const before = marksAt(installed, now)
        installed.version++
        latest = installed.version
        if ((state.mode === "controlled") !== (next.mode === "controlled")) {
          installed.ran = before.ran
          installed.paused = before.paused
          installed.since = now
          if (next.mode === "controlled") {
            installed.pause = { at: installed.version, wall: next.wall - skipped, passed: before.skipped + before.ran }
          }
        }
        installed.state = next
        installed.skipped += skipped
        return { at: installed.version, state, before, after: marksAt(installed, now) }
      }
      // The page stops waiting for its own tasks once the operation's time is up, so its clock stays usable
      const budget = Effect.map(
        Deadline.remaining,
        Option.match({
          onNone: () => Infinity,
          onSome: (left) => Math.max(0, Duration.toMillis(left))
        })
      )
      const send = (source: string, reached: Set<unknown>) =>
        broadcast(source, installed.workers, true, reached).pipe(
          Effect.mapError((hint) =>
            Deadline.isTimeout(hint) ? hint : clockError(operation, backendFailure("evaluate", hint))
          )
        )
      // The timeline has both parts before either is sent: a document stops at its own time, so one interrupted
      // between them would leave the documents apart under one version
      const pause = stepped.pause === undefined ? undefined : commit(stepped.pause.state, 0)
      const committed = commit(next, skipped)
      const paused = pause === undefined ? undefined : yield* Effect.exit(Effect.flatMap(
        budget,
        (budget) => send(operationSource(token, "pause", [stepped.pause!.to, skipped])(pause, budget), new Set())
      ))
      const reached = new Set<unknown>()
      const sendStep = (sync: Sync) => Effect.exit(Effect.flatMap(budget, (budget) => send(run(sync, budget), reached)))
      const sentFirst = stepped.sendFirst === true ? yield* sendStep(committed) : undefined
      const previous = installed.script
      const record = yield* Operation.record
      const { id } = record
      const declared = yield* Effect.exit(Effect.uninterruptibleMask((restore) =>
        restore(declare(installed)).pipe(
          Effect.mapError(
            declareFailure(id, (reason) =>
              clockError(
                operation,
                reason._tag === "Unsupported" ? backendFailure("declare", reason.hint) : reason,
                id
              ))
          ),
          Effect.tap((script) => {
            installed.script = script
            return Scope.close(previous, Exit.void)
          })
        )
      ))
      // What follows goes through the pages the model lists. Waited for only once the clock owns the new script, so
      // that an interruption leaves the one that matches the timeline
      if (Exit.isSuccess(declared)) yield* Runtime.announcedPages(owner.runtime, owner.scope)
      // Sent after the declaration, it carries the marks as of now: a document that missed a pause has counted the
      // time the declaration took as well. What is sent in this order leaves the clock running or paused as it was
      const sent = sentFirst ?? (yield* Effect.suspend(() => {
        const after = marksAt(installed, Date.now())
        return sendStep({ ...committed, before: { ...after, skipped: committed.before.skipped }, after })
      }))
      const applied = yield* Effect.exit(Effect.gen(function*() {
        const before = paused === undefined ? [] : yield* paused
        const thrown = yield* sent
        // A document that opened before the declaration can be listed only by now: it is brought to the timeline
        const late = installer(
          token,
          installed.state,
          installed.version,
          timedOut,
          marksAt(installed, Date.now()),
          yield* budget
        )
        const answers = [...before, ...thrown, ...yield* send(`function() { return ${late} }`, reached)]
        // A page that stopped waiting can answer before the deadline: the operation still ran out of time
        if (answers.includes("stopped")) {
          return yield* record.bound(Effect.never, () => Option.some("a page was still waiting for its own tasks"))
        }
        return answers.filter((answer) => answer !== "stopped")
      }))
      const thrown = yield* applied
      yield* declared
      if (thrown.length > 0) {
        const first = thrown[0]!
        return yield* Effect.fail(clockError(
          operation,
          new Reason.EvaluationThrown({
            exception: { ...first.exception, stack: Option.fromNullishOr(first.exception.stack) },
            hint: `A timer threw in ${first.url}${
              thrown.length > 1 ? `, and in ${thrown.length - 1} more documents` : ""
            }; the clock still reached its time, and the page saw each error`
          })
        ))
      }
    })).pipe(Operation.named(operation, { attributes: Spans.scopeAttributes(owner.scope) }))

  const clock: PageClock.PageClock = {
    install: (mode, options) =>
      exclusive(Effect.gen(function*() {
        const operation = `${owner.name}.install`
        const { id } = yield* Operation.record
        const fail = (reason: Declaration.DeclarationErrorReason) =>
          new Declaration.DeclarationError({ declaration: operation, reason, diagnostics: Operation.diagnostics(id) })
        if (Option.isSome(timeline.installed)) {
          return yield* Effect.fail(fail(
            new Declaration.Conflict({ with: owner.name, hint: "This clock is installed already; remove it first" })
          ))
        }
        const other = owner.conflicting()
        if (Option.isSome(other)) {
          return yield* Effect.fail(fail(
            new Declaration.Conflict({ with: other.value, hint: "One timeline covers a page; remove the other first" })
          ))
        }
        const state = stateOf(mode)
        if (typeof state === "string") {
          return yield* Effect.fail(
            fail(new Reason.InvalidInput({ input: "mode", expected: "a time or a duration", hint: state }))
          )
        }
        // A page restored from the back/forward cache is brought to its clock's time, last: the timers that fire then
        // run the page's code, which may use what the other steps restore. Added before anything is declared or sent,
        // so a page restored during the install waits for it
        Restoration.addStep(owner.context, restoreStep(owner.runtime.timelines), { last: true })
        const workers = options?.workers === true
        if (workers) yield* InitScripts.inWorkers(owner.runtime).pipe(Effect.mapError(fail))
        // Pages attached while already running may still have workers to list, which run already too. Waited for
        // before anything is declared, since a document that gets the declaration keeps the clock however install ends
        if (workers) {
          const record = yield* Operation.record
          yield* record.bound(
            SetupWait.awaitingAttachedBy(
              record,
              Effect.suspend(() =>
                Effect.forEach(
                  owner.pages(),
                  (page) =>
                    page.state.changes.pipe(
                      Stream.takeWhile((state) => state.workersPending === true),
                      Stream.runDrain
                    ),
                  { concurrency: "unbounded", discard: true }
                )
              )
            ),
            () => Option.some("a page's dedicated workers were still to be listed")
          )
        }
        const scope = yield* Scope.fork(yield* Effect.scope)
        const version = ++latest
        const installed: Installed = {
          state,
          version,
          install: version,
          from: state,
          skipped: 0,
          ran: 0,
          paused: 0,
          pause: null,
          since: Date.now(),
          workers,
          scope,
          script: scope
        }
        installed.script = yield* declare(installed).pipe(
          Effect.mapError(declareFailure(id, fail)),
          Effect.onError(() => Scope.close(scope, Exit.void))
        )
        // The documents loaded already get it now; what their scripts captured before keeps real time. Listed again,
        // to reach one that opened before the declaration and wasn't listed yet
        const reached = new Set<unknown>()
        const send = Effect.suspend(() =>
          broadcast(
            `function() { return ${
              installer(token, state, installed.version, timedOut, marksAt(installed, Date.now()))
            } }`,
            workers,
            false,
            reached
          )
        )
        yield* Runtime.announcedPages(owner.runtime, owner.scope).pipe(
          Effect.andThen(send),
          Effect.andThen(send),
          Effect.mapError((hint) => Deadline.isTimeout(hint) ? hint : fail(backendFailure("evaluate", hint))),
          Effect.onError(() => Scope.close(scope, Exit.void))
        )
        timeline.installed = Option.some(installed)
        // Removing it affects later documents only: those it reached keep the shim (CONCEPTS.md §7)
        yield* Scope.addFinalizer(scope, Effect.sync(() => (timeline.installed = Option.none())))
        return { remove: Scope.close(scope, Exit.void) } satisfies Declaration.Registration
      })).pipe(Operation.named(`${owner.name}.install`, {
        attributes: { ...Spans.scopeAttributes(owner.scope), "browser.clock.mode": mode.mode }
      })),
    adjust: Effect.fnUntraced(function*(duration: Duration.Input) {
      const operation = `${owner.name}.adjust`
      const by = Option.filter(DurationInput.toFiniteMillis(duration), (ms) => ms >= 0)
      if (Option.isNone(by)) {
        return yield* Effect.fail(clockError(
          operation,
          new Reason.InvalidInput({
            input: "duration",
            expected: "a finite duration of zero or more",
            hint: `${String(duration)} isn't one`
          })
        ))
      }
      // Up to a whole millisecond, as timers and `Date.now()` count
      const ms = Math.ceil(by.value)
      yield* apply(operation, (installed) => ({
        // A fixed clock's timers move, and its wall time stays put
        next: installed.state.mode === "offset"
          ? { mode: "offset", by: installed.state.by + ms }
          : installed.state.mode === "fixed"
          ? installed.state
          : { mode: "controlled", wall: installed.state.wall + ms },
        skipped: ms,
        run: operationSource(token, "adjust", [ms])
      }))
    }),
    setTime: Effect.fnUntraced(function*(at: DateTime.DateTime.Input) {
      const operation = `${owner.name}.setTime`
      const wall = Option.map(DateTime.make(at), DateTime.toEpochMillis)
      if (Option.isNone(wall)) {
        return yield* Effect.fail(clockError(
          operation,
          new Reason.InvalidInput({ input: "at", expected: "a time", hint: `${String(at)} isn't one` })
        ))
      }
      yield* apply(operation, (installed) => {
        // An offset clock's documents take the offset declared for later ones
        const by = installed.state.mode === "offset" ? wall.value - Date.now() : null
        // Forward, it moves the timers as far; back, or on a fixed clock, only the wall time
        const forward = installed.state.mode === "offset"
          ? by! - installed.state.by
          : installed.state.mode === "controlled"
          ? wall.value - installed.state.wall
          : 0
        return {
          next: by !== null
            ? { mode: "offset", by }
            : { mode: installed.state.mode as "fixed" | "controlled", wall: wall.value },
          skipped: Math.max(0, forward),
          run: operationSource(token, "setTime", [wall.value, by])
        }
      })
    }),
    pauseAt: Effect.fnUntraced(function*(at: DateTime.DateTime.Input) {
      const operation = `${owner.name}.pauseAt`
      const wall = Option.map(DateTime.make(at), DateTime.toEpochMillis)
      if (Option.isNone(wall)) {
        return yield* Effect.fail(clockError(
          operation,
          new Reason.InvalidInput({ input: "at", expected: "a time", hint: `${String(at)} isn't one` })
        ))
      }
      yield* apply(operation, (installed) => {
        const now = installed.state.mode === "offset" ? Date.now() + installed.state.by : installed.state.wall
        if (wall.value < now) {
          return new Reason.InvalidInput({
            input: "at",
            expected: "a time no earlier than the clock's",
            hint: `${new Date(wall.value).toISOString()} is before the clock's time, ${new Date(now).toISOString()}`
          })
        }
        return {
          next: { mode: "controlled", wall: wall.value },
          // A clock that isn't paused is paused first, and moved from there
          ...installed.state.mode === "controlled"
            ? {}
            : { pause: { state: { mode: "controlled" as const, wall: now }, to: wall.value } },
          skipped: wall.value - now,
          // Its documents' clocks are paused by the time they are sent it, so it is a jump as `setTime`'s is
          run: operationSource(token, "setTime", [wall.value, null])
        }
      })
    }),
    resume: apply(`${owner.name}.resume`, (installed) => {
      const now = Date.now()
      const wall = installed.state.mode === "offset" ? now + installed.state.by : installed.state.wall
      return {
        next: { mode: "offset", by: wall - now },
        skipped: 0,
        sendFirst: true,
        run: operationSource(token, "resume", [])
      }
    })
  }
  owner.runtime.timelines.set(key, Object.assign(timeline, { clock }))
  return clock
}
