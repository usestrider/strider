/**
 * Test-only samples, on Linux, of the machine and of the test process and its descendants while a slow case runs.
 * `failureTrace.ts` says what each field holds and what it can tell of a slow case. A sampler reads `/proc` alone, on
 * the test thread. It leaves out `cmdline`, which waits on the process's memory lock, but from Linux 7.2 reading
 * `stat` can wait too, during an exec, so each sample says how long it took. It sends the browser nothing, changes no
 * case's result, and its timer doesn't keep the process alive.
 */
import { existsSync, readdirSync } from "node:fs"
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
  /** The test process, then its descendants, nearest first; one whose `stat` couldn't be read is missing. */
  readonly processes: ReadonlyArray<ProcessSample>
  /** The descendants left out of `processes` by its limit. */
  readonly omitted: number
  /** How often each file couldn't be read in this sample, keyed by the file and the error's code. */
  readonly unreadable: Readonly<Record<string, number>>
  /** How long taking it took, in milliseconds. */
  readonly tookMs: number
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
  /** Whether the case has ended in a way that needs no samples, checked before each one. */
  readonly over: () => boolean
}

const defaults: Settings = {
  enabled: process.platform === "linux",
  afterMs: 1_000,
  everyMs: 500,
  samples: 64,
  processes: 64,
  over: () => false
}

// Taken as the module loads, so a case that fakes timers or the clock doesn't stop or skew its samples
const later = globalThis.setTimeout
const cancel = globalThis.clearTimeout
const monotonic = performance.now.bind(performance)
const WallClock = Date

export const emptyTally = (): Tally => ({ samples: 0, totalMs: 0, longestMs: 0, unreadable: {} })

const unreadablePrefix = "unreadable: "

/** Counts a file of the machine's, or of a process `pid`, that couldn't be read, unless the process has exited. */
const miss = (unreadable: Record<string, number>, file: string, code: string | undefined, pid?: number | string) => {
  if (pid !== undefined && (code === "ESRCH" || (code === "ENOENT" && !existsSync(`/proc/${pid}`)))) return
  const key = `${pid === undefined ? file : file.replace(`/${pid}/`, "/<pid>/")}: ${code}`
  unreadable[key] = (unreadable[key] ?? 0) + 1
}

const reader = (unreadable: Record<string, number>) => (file: string, pid?: number) => {
  const text = readOr(file)
  if (text.startsWith(unreadablePrefix)) miss(unreadable, file, text.slice(unreadablePrefix.length), pid)
  return text.trim()
}

const pressureOf = (text: string): Pressure =>
  text.startsWith(unreadablePrefix)
    ? text
    : Object.fromEntries(
      text.split("\n").map((line) => [line.slice(0, line.indexOf(" ")), Number(line.split("total=")[1])])
    )

/** The test process and its descendants, breadth first, and how many didn't fit. */
const tree = (limit: number, read: ReturnType<typeof reader>, unreadable: Record<string, number>) => {
  const stats = new Map<number, ReturnType<typeof statOf>>()
  const children = new Map<number, Array<number>>()
  let pids: ReadonlyArray<string> = []
  try {
    pids = readdirSync("/proc")
  } catch (error) {
    miss(unreadable, "/proc", (error as NodeJS.ErrnoException).code)
  }
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue
    let stat: ReturnType<typeof statOf>
    try {
      stat = statOf(`/proc/${pid}`)
    } catch (error) {
      miss(unreadable, `/proc/${pid}/stat`, (error as NodeJS.ErrnoException).code, pid)
      continue
    }
    stats.set(Number(pid), stat)
    const ppid = Number(stat.fields[1])
    const siblings = children.get(ppid)
    if (siblings === undefined) children.set(ppid, [Number(pid)])
    else siblings.push(Number(pid))
  }
  // The test process's children are known by their own `stat`, so its own needn't be readable to find them
  const walked = [process.pid]
  // Grows as it is walked, so each generation follows the one before
  for (const pid of walked) walked.push(...children.get(pid) ?? [])
  const found = walked.filter((pid) => stats.has(pid))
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
    if (settings.over()) return
    const ran = monotonic()
    const used = process.cpuUsage(cpu)
    cpu = process.cpuUsage()
    // A throw here would be an unhandled error of whichever case is running
    try {
      const unreadable: Record<string, number> = {}
      const read = reader(unreadable)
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
        ...tree(settings.processes, read, unreadable),
        unreadable,
        // Last, so it is read once everything else has been
        tookMs: Math.round((monotonic() - ran) * 10) / 10
      }
      kept.push(taken)
      if (kept.length > settings.samples) kept.shift()
      tally.samples++
      tally.totalMs += taken.tookMs
      tally.longestMs = Math.max(tally.longestMs, taken.tookMs)
      for (const [key, count] of Object.entries(unreadable)) {
        tally.unreadable[key] = (tally.unreadable[key] ?? 0) + count
      }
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
