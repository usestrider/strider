import { fork } from "node:child_process"
import { EventEmitter, once } from "node:events"
import { afterEach, expect, it, vi } from "vitest"
import { comparisonDeadline, killWorkers, lifecycleRunners, workerMessages } from "../src/benchmarks/lifecycle.ts"

afterEach(() => vi.useRealTimers())

it("rejects an already pending waiter on child error without waiting for exit", async () => {
  const child = new EventEmitter()
  const worker = workerMessages(child, "base")
  const waiting = worker.next()
  const failed = expect(waiting).rejects.toThrow("IPC failed")
  child.emit("error", new Error("IPC failed"))
  await failed
  await expect(worker.next()).rejects.toThrow("IPC failed")
})

it("keeps timeout as the first cause when killing workers immediately emits an exit failure", async () => {
  vi.useFakeTimers()
  const child = new EventEmitter()
  const worker = workerMessages(child, "head")
  const waiting = worker.next()
  const failed = expect(waiting).rejects.toThrow("Comparison exceeded 90 minutes")
  const deadline = comparisonDeadline((error) => {
    worker.fail(error)
    child.emit("exit", null)
  })
  vi.advanceTimersByTime(90 * 60 * 1000)
  await failed
  await expect(worker.next()).rejects.toThrow("Comparison exceeded 90 minutes")
  expect(String(deadline.failure(new Error("head worker failed (null)")))).toContain("Comparison exceeded 90 minutes")
  deadline.close()
})

it("clears a completed deadline and retains the first non-timeout failure", () => {
  vi.useFakeTimers()
  const abort = vi.fn()
  const deadline = comparisonDeadline(abort)
  const error = new Error("setup failed")
  expect(deadline.failure(error)).toBe(error)
  deadline.close()
  vi.advanceTimersByTime(90 * 60 * 1000)
  expect(abort).not.toHaveBeenCalled()
  expect(deadline.failure(new Error("later"))).toBe(error)
})

it("ends a worker that outlives SIGTERM", async () => {
  const child = fork("--eval", [
    "process.on('SIGTERM', () => {}); process.on('message', () => {}); process.send('ready')"
  ], { execArgv: [] })
  await once(child, "message")
  const exited = once(child, "exit")
  killWorkers([child])
  expect(await exited).toEqual([null, "SIGKILL"])
})

it("records launch arguments outside timed regions for first-page and shutdown", async () => {
  for (const name of ["first-page", "shutdown"] as const) {
    const events: Array<string> = []
    const captured: Array<string> = []
    let timedActive = false
    const makeSession = (library: string) => () => ({
      acquire: async () => {
        expect(timedActive).toBe(false)
        events.push(`${library}:acquire`)
      },
      firstPage: async () => {
        expect(timedActive).toBe(true)
        events.push(`${library}:firstPage`)
        return `${library}-page`
      },
      readUrl: async (page: string) => {
        expect(timedActive).toBe(false)
        expect(page).toBe(`${library}-page`)
        events.push(`${library}:readUrl`)
        return "about:blank"
      },
      ...(library === "strider"
        ? {
          closePage: async () => {
            expect(timedActive).toBe(false)
            events.push(`${library}:closePage`)
          }
        }
        : {}),
      shutdown: async () => {
        events.push(`${library}:shutdown:${timedActive ? "timed" : "cleanup"}`)
      }
    })
    const runners = lifecycleRunners(name, {
      strider: makeSession("strider"),
      playwright: makeSession("playwright"),
      captureArguments: (library) => {
        expect(timedActive).toBe(false)
        captured.push(library)
        events.push(`${library}:captureArguments`)
      },
      time: async (run) => {
        timedActive = true
        try {
          return { ms: 12.5, value: await run() }
        } finally {
          timedActive = false
        }
      }
    })

    expect(await runners.strider()).toBe(12.5)
    expect(await runners.playwright()).toBe(12.5)
    expect(captured).toEqual(["strider", "playwright"])
    if (name === "first-page") {
      expect(events).toEqual([
        "strider:acquire",
        "strider:firstPage",
        "strider:readUrl",
        "strider:captureArguments",
        "strider:closePage",
        "strider:shutdown:cleanup",
        "playwright:acquire",
        "playwright:firstPage",
        "playwright:readUrl",
        "playwright:captureArguments",
        "playwright:shutdown:cleanup"
      ])
    } else {
      expect(events).toEqual([
        "strider:acquire",
        "strider:captureArguments",
        "strider:shutdown:timed",
        "strider:shutdown:cleanup",
        "playwright:acquire",
        "playwright:captureArguments",
        "playwright:shutdown:timed",
        "playwright:shutdown:cleanup"
      ])
    }
  }
})

it("still cleans up resources if captureArguments throws on first-page or shutdown", async () => {
  for (const name of ["first-page", "shutdown"] as const) {
    const cleaned: Array<string> = []
    const runners = lifecycleRunners(name, {
      strider: () => ({
        acquire: async () => {},
        firstPage: async () => "p",
        readUrl: async () => "about:blank",
        closePage: async () => {
          cleaned.push("closePage")
        },
        shutdown: async () => {
          cleaned.push("shutdown")
        }
      }),
      playwright: () => ({
        acquire: async () => {},
        firstPage: async () => "p",
        readUrl: async () => "about:blank",
        shutdown: async () => {
          cleaned.push("pw-shutdown")
        }
      }),
      captureArguments: () => {
        throw new Error("proc unavailable")
      }
    })
    await expect(runners.strider()).rejects.toThrow("proc unavailable")
    await expect(runners.playwright()).rejects.toThrow("proc unavailable")
    expect(cleaned).toEqual(
      name === "first-page" ? ["closePage", "shutdown", "pw-shutdown"] : ["shutdown", "pw-shutdown"]
    )
  }
})
