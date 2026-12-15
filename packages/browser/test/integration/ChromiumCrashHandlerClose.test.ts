/**
 * Closing Chromium while its crash handler is writing a renderer's dump, on Linux. `chrome_crashpad_handler`, which
 * runs outside the browser's process group, attaches to the renderer's threads one at a time. When the browser closes
 * between two of them, the renderer is killed, and the last of its threads to exit waits in the kernel
 * (`zap_pid_ns_processes`) until the handler has reaped those it attached to. If that thread is the one the handler
 * attaches to next, the handler waits for it in turn, so neither ends, nor does the sandbox's first process, whose
 * child the renderer is. Only the handler's end frees them.
 *
 * Left to run, the handler waits for that thread in about one close in 23. The test stops it once it has attached to
 * some of the threads, and never lets it go on, which holds the browser's process group the same way at every close.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Browser } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Scope from "effect/Scope"
import { readdirSync, readFileSync } from "node:fs"
import { setImmediate as immediate, setTimeout as sleep } from "node:timers/promises"
import { chromium } from "./browsers.ts"
import { members } from "./groupProbe.ts"

const layer = Chromium.layer({ executablePath: chromium.executable }).pipe(Layer.provide(NodeServices.layer))

const read = (file: string) => {
  try {
    return readFileSync(file, "utf8")
  } catch {
    // Exited
    return ""
  }
}

const tracerOf = (status: string) => Number(/^TracerPid:\s+(\d+)/m.exec(read(status))?.[1] ?? 0)

/** The state, parent and group of a process, from `/proc/<pid>/stat`, or `undefined` once it's gone. */
const statOf = (pid: number) => {
  const text = read(`/proc/${pid}/stat`)
  if (text === "") return undefined
  const [state, parent, group] = text.slice(text.lastIndexOf(")") + 2).split(" ")
  return { state: state!, parent: Number(parent), group: Number(group) }
}

const pids = () => readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map(Number)

/** The crash handlers whose database is in this run's home, so never one of another browser on the machine. */
const handlers = () => {
  const home = `--database=${process.env.HOME}/`
  return pids().filter((pid) =>
    read(`/proc/${pid}/comm`).startsWith("chrome_crashpad") && read(`/proc/${pid}/cmdline`).includes(home)
  )
}

const signal = (pid: number, name: NodeJS.Signals) => {
  try {
    process.kill(pid, name)
  } catch {
    // Exited
  }
}

/**
 * Waits until one of `own`, the crash handlers this launch started, traces the third thread of one of the group's
 * renderers, and stops it there. Any other tracer, such as a debugger, is left alone.
 */
const stopTracer = async (group: number, own: ReadonlyArray<number>) => {
  // The zygote rewrites a renderer's command line as one string
  const renderers = members(group).filter(({ cmdline }) => cmdline?.some((arg) => arg.includes("--type=renderer")))
  const threads = renderers.map(({ pid }) => {
    const tids = readdirSync(`/proc/${pid}/task`).map(Number).sort((a, b) => a - b)
    return `/proc/${pid}/task/${tids[2] ?? pid}/status`
  })
  const started = performance.now()
  while (performance.now() - started < 2_000) {
    for (const thread of threads) {
      const tracer = tracerOf(thread)
      if (own.includes(tracer)) {
        signal(tracer, "SIGSTOP")
        return tracer
      }
    }
    await immediate()
  }
  return undefined
}

/**
 * Waits for the browser to exit, and returns when it did, and whether the stopped handler still traced a process of its
 * group then. The browser sometimes waits for the handler before it exits: after half a second the handler goes on, and
 * that close doesn't count.
 */
const exitOf = async (browser: number, handler: number) => {
  const started = performance.now()
  let stopped = true
  while (true) {
    const state = statOf(browser)?.state
    if (state === undefined || state === "Z") break
    if (stopped && performance.now() - started > 500) {
      signal(handler, "SIGCONT")
      stopped = false
    }
    await sleep(1)
  }
  const exited = performance.now()
  return { exited, held: stopped && members(browser).some(({ status }) => status?.TracerPid === String(handler)) }
}

/** Waits up to a second for the processes to be gone, and returns those that aren't. */
const leftOf = async (found: () => ReadonlyArray<number>) => {
  const started = performance.now()
  while (found().length > 0 && performance.now() - started < 1_000) await sleep(10)
  return found()
}

/** The most closes tried until the handler holds one's process group; the first nearly always does. */
const attempts = 10

describe.runIf(process.platform === "linux")("closing Chromium while its crash handler traces a renderer", () => {
  it.live(
    "ends within two seconds of the browser's exit, and leaves neither the handler nor the process group",
    () =>
      Effect.gen(function*() {
        for (let attempt = 1; attempt <= attempts; attempt++) {
          const before = new Set(handlers())
          const started = () => handlers().filter((pid) => !before.has(pid))
          const scope = yield* Scope.make()
          const held = yield* Effect.gen(function*() {
            const context = yield* Layer.buildWithScope(layer, scope)
            assert.isNotEmpty(started(), "Chromium started no crash handler, so the close has nothing to end")
            const browser = pids().find((pid) => {
              const stat = statOf(pid)
              return stat?.parent === process.pid && stat.group === pid
            })
            assert(browser !== undefined)
            const page = yield* Browser.newPage().pipe(Effect.provide(context), Scope.provide(scope))
            // A dump without a crash: the renderer waits for the handler, and the navigation never commits
            yield* page.goto("chrome://crashdump").pipe(Effect.ignore, Effect.forkIn(scope))
            const handler = yield* Effect.promise(() => stopTracer(browser, started()))
            if (handler === undefined) return false
            const exiting = exitOf(browser, handler)
            yield* Scope.close(scope, Exit.void)
            const closed = performance.now()
            const { exited, held } = yield* Effect.promise(() => exiting)
            if (!held) return false
            const closedIn = Math.round(closed - exited)
            assert.isBelow(closedIn, 2_000, `the close ended ${closedIn} ms after the browser's exit`)
            assert.deepStrictEqual(members(browser), [], "the browser's process group outlived the close")
            assert.deepStrictEqual(
              yield* Effect.promise(() => leftOf(started)),
              [],
              "a crash handler outlived the close"
            )
            return true
          }).pipe(
            Effect.ensuring(Scope.close(scope, Exit.void)),
            // A stopped handler outlives a close that doesn't end it, and holds the renderer
            Effect.ensuring(Effect.sync(() => {
              for (const pid of started()) signal(pid, "SIGKILL")
            }))
          )
          if (held) return
        }
        assert.fail(`no crash handler held the browser's process group in ${attempts} closes`)
      }),
    60_000
  )
})
