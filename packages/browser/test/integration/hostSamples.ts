/**
 * Test-only samples, on Linux, of the machine and of the test process and its descendants while a slow case runs.
 * `failureTrace.ts` says what each field holds and how the causes of a slow case look in them. A sampler reads `/proc`
 * alone, none of it a file that can wait on another process's memory lock, as `cmdline` can. It sends the browser
 * nothing, changes no case's result, and its timer doesn't keep the process alive.
 */
import { readdirSync } from "node:fs"
import { readOr, statOf } from "./groupProbe.ts"

export interface ProcessSample {
  readonly pid: number
  readonly ppid: number
  readonly comm: string
  /** The main thread's `R`, `S`, `D`, `T`, `Z` and so on. */
  readonly state: string
  /** When the process started, in clock ticks since boot: it dates a new process and shows a reused pid. */
  readonly startTicks: number
  /** The whole process's user and system CPU time. */
  readonly cpuMs: number
  /** The whole process's major page faults. */
  readonly majorFaults: number
  /** The main thread's nanoseconds running and waiting to run, and its time slices, or why they couldn't be read. */
  readonly schedstat: string
  /** The kernel function the main thread sleeps in; `0` when it runs or may not be inspected. */
  readonly wchan: string
}

/** The microseconds stalled that a `/proc/pressure` file totals, or why it couldn't be read. */
export type Pressure = { readonly some?: number; readonly full?: number } | string

export interface Sample {
  readonly timestamp: string
  /** When the sample was due and when it ran, in milliseconds on the test process's monotonic clock. */
  readonly dueMs: number
  readonly ranMs: number
  /** The test process's CPU time since the sample before, or since the case started. */
  readonly cpuMs: number
  /** `/proc/stat`'s `cpu` line, or why it couldn't be read. */
  readonly stat: string
  readonly pressure: { readonly cpu: Pressure; readonly io: Pressure; readonly memory: Pressure }
  /** The test process, then its descendants, nearest first. */
  readonly processes: ReadonlyArray<ProcessSample>
  /** The descendants left out of `processes`. */
  readonly omitted: number
}

/** What sampling cost and couldn't read, summed over the samplers that share it. */
export interface Tally {
  samples: number
  totalMs: number
  longestMs: number
  /** How often each file couldn't be read, keyed by the file and the error's code. */
  unreadable: Record<string, number>
}

export interface Settings {
  readonly enabled: boolean
  /** How long a case runs before its first sample. */
  readonly afterMs: number
  readonly everyMs: number
  /** How many of the latest samples are kept. */
  readonly samples: number
  /** How many processes a sample holds. */
  readonly processes: number
}

const defaults: Settings = {
  enabled: process.platform === "linux",
  afterMs: 1_000,
  everyMs: 500,
  samples: 64,
  processes: 64
}

// Taken as the module loads, so a case that fakes timers or the clock doesn't stop or skew its samples
const later = globalThis.setTimeout
const cancel = globalThis.clearTimeout
const monotonic = performance.now.bind(performance)
const WallClock = Date

export const emptyTally = (): Tally => ({ samples: 0, totalMs: 0, longestMs: 0, unreadable: {} })

const unreadablePrefix = "unreadable: "

/** Reads a file, counting one that can't be read, unless it is a process's and the process has just exited. */
const reader = (tally: Tally) => (file: string, pid?: number) => {
  const text = readOr(file)
  if (text.startsWith(unreadablePrefix)) {
    const code = text.slice(unreadablePrefix.length)
    if (pid === undefined || (code !== "ENOENT" && code !== "ESRCH")) {
      const key = `${pid === undefined ? file : file.replace(`/${pid}/`, "/<pid>/")}: ${code}`
      tally.unreadable[key] = (tally.unreadable[key] ?? 0) + 1
    }
  }
  return text.trim()
}

const pressureOf = (text: string): Pressure =>
  text.startsWith(unreadablePrefix)
    ? text
    : Object.fromEntries(
      text.split("\n").map((line) => [line.slice(0, line.indexOf(" ")), Number(line.split("total=")[1])])
    )

const statIfRunning = (pid: string) => {
  try {
    return statOf(`/proc/${pid}`)
  } catch {
    // Exited between the listing and the read
    return undefined
  }
}

/** The test process and its descendants, breadth first, and how many didn't fit. */
const tree = (limit: number, read: ReturnType<typeof reader>, tally: Tally) => {
  const stats = new Map<number, ReturnType<typeof statOf>>()
  const children = new Map<number, Array<number>>()
  let pids: ReadonlyArray<string> = []
  try {
    pids = readdirSync("/proc")
  } catch (error) {
    const key = `/proc: ${(error as NodeJS.ErrnoException).code}`
    tally.unreadable[key] = (tally.unreadable[key] ?? 0) + 1
  }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue
    const stat = statIfRunning(pid)
    if (stat === undefined) continue
    stats.set(Number(pid), stat)
    const ppid = Number(stat.fields[1])
    const siblings = children.get(ppid)
    if (siblings === undefined) children.set(ppid, [Number(pid)])
    else siblings.push(Number(pid))
  }
  const found = stats.has(process.pid) ? [process.pid] : []
  // Grows as it is walked, so each generation follows the one before
  for (const pid of found) found.push(...children.get(pid) ?? [])
  const processes = found.slice(0, limit).map((pid): ProcessSample => {
    const { comm, fields } = stats.get(pid)!
    return {
      pid,
      ppid: Number(fields[1]),
      comm,
      state: fields[0]!,
      startTicks: Number(fields[19]),
      // Ticks of `USER_HZ`, which is 100 on Linux's x86-64 and arm64
      cpuMs: (Number(fields[11]) + Number(fields[12])) * 10,
      majorFaults: Number(fields[9]),
      schedstat: read(`/proc/${pid}/schedstat`, pid),
      wchan: read(`/proc/${pid}/wchan`, pid)
    }
  })
  return { processes, omitted: found.length - processes.length }
}

/**
 * Starts sampling for a case that has just started, adding each sample's cost to `tally`. The returned function stops
 * it and gives the samples kept, oldest first.
 */
export const start = (tally: Tally, options: Partial<Settings> = {}): () => ReadonlyArray<Sample> => {
  const settings = { ...defaults, ...options }
  const kept: Array<Sample> = []
  if (!settings.enabled) return () => kept
  // Nothing of `/proc` is read before the first sample: a short case costs a timer
  let cpu = process.cpuUsage()
  let due = monotonic() + settings.afterMs
  let timer: ReturnType<typeof later>
  const schedule = () => {
    timer = later(sample, Math.max(0, due - monotonic()))
    timer.unref()
  }
  const sample = () => {
    const ran = monotonic()
    const used = process.cpuUsage(cpu)
    cpu = process.cpuUsage()
    // A throw here would be an unhandled error of whichever case is running
    try {
      const read = reader(tally)
      const taken: Sample = {
        timestamp: new WallClock().toISOString(),
        dueMs: Math.round(due),
        ranMs: Math.round(ran),
        cpuMs: Math.round((used.user + used.system) / 1000),
        stat: read("/proc/stat").split("\n", 1)[0]!,
        pressure: {
          cpu: pressureOf(read("/proc/pressure/cpu")),
          io: pressureOf(read("/proc/pressure/io")),
          memory: pressureOf(read("/proc/pressure/memory"))
        },
        ...tree(settings.processes, read, tally)
      }
      kept.push(taken)
      if (kept.length > settings.samples) kept.shift()
      const cost = monotonic() - ran
      tally.samples++
      tally.totalMs += cost
      tally.longestMs = Math.max(tally.longestMs, cost)
    } catch (error) {
      console.error("Couldn't sample the machine", error)
    }
    // From when this one ran, so a late one causes no burst
    due = ran + settings.everyMs
    schedule()
  }
  schedule()
  return () => {
    cancel(timer)
    return kept
  }
}
