import * as assert from "node:assert/strict"
import type { EventEmitter } from "node:events"
import { elapsed } from "./measure.ts"

export type Message = {
  type: string
  name: string
  library?: string
  ms?: number
  warmup?: boolean
  repetition?: number
  transferTiming?: {
    releaseMs: number
    reset: {
      id: number
      sendOffsetMs: number
      replyOffsetMs: number
      sendToReplyMs: number
    } | null
  }
}

/**
 * How long a worker has to answer. The slowest samples take seconds, and the libraries' own timeouts, whose errors say
 * more, pass within it. Some of Playwright's calls, such as `evaluate` and `close`, have none.
 */
const answerMinutes = 5

export interface SampleRequest {
  readonly library: string
  readonly repetition: number
  readonly warmup: boolean
}

/** A terminal failure rejects both pending and future reads, even if no exit follows. */
export const workerMessages = (child: EventEmitter, role: string) => {
  const queue: Array<Message> = []
  let waiter: { resolve: (message: Message) => void; reject: (error: Error) => void } | undefined
  let failure: Error | undefined
  let caseName = ""
  const fail = (error: Error) => {
    failure ??= error
    waiter?.reject(failure)
    waiter = undefined
  }
  const receive = (message: Message) => {
    if (failure) return
    // The scenarios' workers name a case only as they get ready
    if (message.type === "ready") caseName = message.name
    if (waiter) {
      waiter.resolve(message)
      waiter = undefined
    } else queue.push(message)
  }
  child.on("message", (message: Message) => {
    if (message.type === "case") {
      caseName = message.name
      return
    }
    receive(message.name === "benchmark" ? { ...message, name: caseName } : message)
  })
  child.on("error", fail)
  child.on("exit", (code: number | null) => {
    if (code !== 0) fail(new Error(`${role} worker failed (${code}); see worker.log`))
    else receive({ type: "exit", name: String(code) })
  })
  return {
    fail,
    /** The next answer: the sample `request` asked for, or without one the next case or the exit */
    next: async (request?: SampleRequest): Promise<Message> => {
      if (failure) throw failure
      return queue.shift() ?? await new Promise<Message>((resolve, reject) => {
        const timer = setTimeout(() => {
          const awaited = request === undefined
            ? `: no next case or exit (last case: ${caseName || "none"})`
            : ` to the sample of ${caseName || "its first case"} (${request.library}, ${
              request.warmup ? "warmup " : ""
            }repetition ${request.repetition})`
          fail(new Error(`${role} worker gave no answer in ${answerMinutes} minutes${awaited}`))
        }, answerMinutes * 60 * 1000)
        waiter = {
          resolve: (message) => {
            clearTimeout(timer)
            resolve(message)
          },
          reject: (error) => {
            clearTimeout(timer)
            reject(error)
          }
        }
      })
    }
  }
}

/**
 * Ends workers with a signal they can't handle. While Playwright has a browser open, its `SIGTERM` handler closes it
 * and leaves the process running, where it waits for the driver as the driver waits for it to exit.
 */
export const killWorkers = (children: Iterable<{ kill: (signal: "SIGKILL") => unknown }>) => {
  for (const child of children) child.kill("SIGKILL")
}

/** Keep the original cause when shutdown generates secondary child errors. */
export const comparisonDeadline = (abort: (error: Error) => void) => {
  let cause: unknown
  const failure = (error: unknown) => cause ??= error
  const timer = setTimeout(() => {
    const error = new Error("Comparison exceeded 90 minutes")
    failure(error)
    abort(error)
  }, 90 * 60 * 1000)
  return { failure, close: () => clearTimeout(timer) }
}

export interface LifecycleSession<Page> {
  readonly acquire: () => Promise<void>
  readonly firstPage: () => Promise<Page>
  readonly readUrl: (page: Page) => Promise<string>
  readonly closePage?: () => Promise<void>
  readonly shutdown: () => Promise<void>
}

/**
 * Runs a single `first-page` or `shutdown` benchmark sample while recording launch arguments strictly outside
 * `elapsed(...)`: after page acquisition on `first-page` (preserving initial-page overlap) and before closing on
 * `shutdown` (while the browser process is still running).
 */
export const lifecycleRunners = <StriderPage, PlaywrightPage>(
  name: "first-page" | "shutdown",
  deps: {
    readonly strider: () => LifecycleSession<StriderPage>
    readonly playwright: () => LifecycleSession<PlaywrightPage>
    readonly captureArguments: (library: "strider" | "playwright") => void
    readonly time?: typeof elapsed
  }
) => {
  const time = deps.time ?? elapsed
  const run = <Page>(library: "strider" | "playwright", create: () => LifecycleSession<Page>) => async () => {
    const session = create()
    try {
      await session.acquire()
      if (name === "shutdown") {
        deps.captureArguments(library)
        return (await time(session.shutdown)).ms
      }
      const sample = await time(session.firstPage)
      assert.equal(await session.readUrl(sample.value), "about:blank")
      deps.captureArguments(library)
      return sample.ms
    } finally {
      try {
        if (name !== "shutdown" && session.closePage !== undefined) await session.closePage()
      } finally {
        await session.shutdown()
      }
    }
  }
  return {
    strider: run("strider", deps.strider),
    playwright: run("playwright", deps.playwright)
  }
}
