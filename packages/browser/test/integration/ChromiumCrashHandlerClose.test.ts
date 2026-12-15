/**
 * Closing Chromium while its crash handler is writing a renderer's dump, on Linux. `chrome_crashpad_handler`, which
 * runs outside the browser's process group, attaches to the renderer's threads one at a time. When the browser closes
 * between two of them, the renderer is killed, and the last of its threads to exit waits in the kernel
 * (`zap_pid_ns_processes`) until the handler has reaped those it attached to. If that thread is the one the handler
 * attaches to next, the handler waits for it in turn, so neither ends, nor does the sandbox's first process, whose
 * child the renderer is.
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
import type { Member } from "./groupProbe.ts"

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

/** Waits until a process traces the third thread of one of the group's renderers, and stops that process there. */
const stopTracer = async (group: number) => {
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
      if (tracer !== 0) {
        signal(tracer, "SIGSTOP")
        return tracer
      }
    }
    await immediate()
  }
  return undefined
}

/**
 * Waits for the browser to exit, and then lets a handler stopped before go on, once the browser's renderers have been
 * killed; after half a second in any case, since the browser sometimes waits for the handler before it exits. When
 * the browser exited.
 */
const exitOf = async (browser: number, handler: number | undefined) => {
  const started = performance.now()
  let stopped = handler
  while (true) {
    const state = statOf(browser)?.state
    if (state === undefined || state === "Z") break
    if (stopped !== undefined && performance.now() - started > 500) {
      signal(stopped, "SIGCONT")
      stopped = undefined
    }
    await sleep(1)
  }
  const exited = performance.now()
  if (stopped !== undefined) {
    await sleep(20)
    signal(stopped, "SIGCONT")
  }
  return exited
}

/** About one close in 23 stalls (9 of 204, on Chromium 155.0.8059.79), so this many miss it about once in 90 runs. */
const attempts = 100

describe.runIf(process.platform === "linux")("closing Chromium while its crash handler traces a renderer", () => {
  it.live(
    "ends within two seconds of the browser's exit",
    () =>
      Effect.gen(function*() {
        let traced = 0
        for (let attempt = 1; attempt <= attempts; attempt++) {
          const before = new Set(handlers())
          const scope = yield* Scope.make()
          const result = yield* Effect.gen(function*() {
            const context = yield* Layer.buildWithScope(layer, scope)
            // With no handler to attach to a renderer, there's nothing to wait for
            if (handlers().every((pid) => before.has(pid))) return "no handler" as const
            const browser = pids().find((pid) => {
              const stat = statOf(pid)
              return stat?.parent === process.pid && stat.group === pid
            })
            assert(browser !== undefined)
            const page = yield* Browser.newPage().pipe(Effect.provide(context), Scope.provide(scope))
            // A dump without a crash: the renderer waits for the handler, and the navigation never commits
            yield* page.goto("chrome://crashdump").pipe(Effect.ignore, Effect.forkIn(scope))
            const handler = yield* Effect.promise(() => stopTracer(browser))
            if (handler !== undefined) traced++
            let left: ReadonlyArray<Member> = []
            let look: NodeJS.Timeout | undefined
            const exiting = exitOf(browser, handler).then((exited) => {
              look = setTimeout(() => (left = members(browser)), 1_500)
              return exited
            })
            yield* Scope.close(scope, Exit.void)
            const closed = performance.now()
            const exited = yield* Effect.promise(() => exiting)
            clearTimeout(look)
            return { closedIn: Math.round(closed - exited), left }
          }).pipe(
            Effect.ensuring(Scope.close(scope, Exit.void)),
            // A handler that waits for a renderer outlives the close, and holds the renderer
            Effect.ensuring(Effect.sync(() => {
              for (const pid of handlers()) if (!before.has(pid)) signal(pid, "SIGKILL")
            }))
          )
          if (result === "no handler") return
          const left = result.left.map(({ pid, state, status, threads }) => ({
            pid,
            state,
            tracer: status?.TracerPid,
            threads: threads?.map(({ comm, wchan }) => `${comm}: ${wchan}`)
          }))
          assert.isBelow(
            result.closedIn,
            2_000,
            `close ${attempt} ended ${result.closedIn} ms after the browser's exit; what was left of its process group: ${
              JSON.stringify(left)
            }`
          )
        }
        assert.isAbove(traced, attempts / 2, "the crash handler was rarely seen tracing a renderer")
      }),
    180_000
  )
})
