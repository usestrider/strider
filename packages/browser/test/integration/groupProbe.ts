/**
 * Test-only record, on Linux, of what is left in an exited child's process group. The launcher spawns a browser
 * detached, so its pid is its group's id, and closing it ends the group: a SIGTERM once it has exited cleanly, then
 * the release's SIGTERM and, five seconds later, SIGKILL. When the group still has members at the first of
 * `settings.atMs` after the child's exit, `group-left` records each of them, its threads and any process tracing it
 * from `/proc`, and again at each later one, after the last of which the probe stops; `group-empty` records when it
 * empties. A group that empties before the first records nothing. It observes only: its one signal is 0, which checks
 * the group exists, and nothing waits on it.
 */
import { readdirSync, readFileSync } from "node:fs"
import { sharedAcquisition } from "./failureTrace.ts"

export interface Thread {
  readonly tid: number
  readonly comm?: string
  readonly state?: string
  readonly wchan?: string
  /** The kernel stack, or why it couldn't be read: only root may. */
  readonly stack?: string
  /** Set when the thread's state couldn't be read, as when it ended while it was read. */
  readonly error?: string
}

export interface Member {
  readonly pid: number
  readonly ppid?: number
  /** `R`, `S`, `D`, `Z`, `T` and so on, from `/proc/<pid>/stat`. */
  readonly state?: string
  readonly comm?: string
  readonly cmdline?: ReadonlyArray<string>
  /** The kernel function it sleeps in; `0` when it runs, has exited, or may not be inspected. */
  readonly wchan?: string
  /**
   * `/proc/<pid>/status`'s thread count, tracer, ids in each PID namespace, outermost first (a last `NSpid` of 1 is
   * its namespace's init), and signal masks, as hexadecimal.
   */
  readonly status?: Readonly<Record<string, string>>
  readonly threads?: ReadonlyArray<Thread>
  /** Set when a file couldn't be read, as when the process exited while it was read. */
  readonly error?: string
}
export interface Snapshot {
  readonly pgid: number
  /** Milliseconds since the child's exit. */
  readonly afterMs: number
  readonly members: ReadonlyArray<Member>
  /** The processes outside the group that trace a member: a traced zombie isn't reaped until its tracer lets it go. */
  readonly tracers: ReadonlyArray<Member>
}

interface Settings {
  enabled: boolean
  /** When to record a group that still has members, in milliseconds since the child's exit, ascending. */
  atMs: ReadonlyArray<number>
  pollMs: number
  onRecord?: ((kind: "group-left" | "group-empty", record: Snapshot) => void) | undefined
}
const key = Symbol.for("strider.integration.groupProbe")
// One state across module instances: the runner and a test file can load this module separately.
export const settings: Settings = ((globalThis as typeof globalThis & { [key]?: Settings })[key] ??= {
  enabled: process.platform === "linux",
  atMs: [1_000, 6_000, 9_000, 30_000],
  pollMs: 100,
  onRecord: undefined
})

const statusFields = new Set([
  "TracerPid",
  "NStgid",
  "NSpid",
  "Threads",
  "SigQ",
  "SigPnd",
  "ShdPnd",
  "SigBlk",
  "SigIgn",
  "SigCgt"
])

/** Whether the group has a member, a zombie included; a group of another user's processes counts too. */
const exists = (pgid: number) => {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

/** A `stat` file's fields after the command, which may itself hold spaces and parentheses. */
const statOf = (directory: string) => {
  const text = readFileSync(`${directory}/stat`, "utf8")
  const close = text.lastIndexOf(")")
  return { comm: text.slice(text.indexOf("(") + 1, close), fields: text.slice(close + 2).split(" ") }
}

/** A file's text, or why it couldn't be read, so that one unreadable file loses no other. */
const readOr = (file: string) => {
  try {
    return readFileSync(file, "utf8")
  } catch (error) {
    return `unreadable: ${(error as NodeJS.ErrnoException).code}`
  }
}

const threadsOf = (pid: string): Array<Thread> =>
  readdirSync(`/proc/${pid}/task`).map((tid) => {
    const directory = `/proc/${pid}/task/${tid}`
    try {
      const { comm, fields } = statOf(directory)
      return {
        tid: Number(tid),
        comm,
        state: fields[0]!,
        wchan: readOr(`${directory}/wchan`),
        stack: readOr(`${directory}/stack`)
      }
    } catch (error) {
      return { tid: Number(tid), error: String(error) }
    }
  })

const member = (pid: string, comm: string, fields: ReadonlyArray<string>): Member => {
  const known = { pid: Number(pid), ppid: Number(fields[1]), state: fields[0]!, comm }
  try {
    const status: { [name: string]: string } = {}
    for (const line of readFileSync(`/proc/${pid}/status`, "utf8").split("\n")) {
      const [name, ...values] = line.split(/:?\t/)
      if (name !== undefined && statusFields.has(name)) status[name] = values.join(" ").trim()
    }
    return {
      ...known,
      cmdline: readOr(`/proc/${pid}/cmdline`).split("\0").filter((arg) => arg !== ""),
      wchan: readOr(`/proc/${pid}/wchan`),
      status,
      threads: threadsOf(pid)
    }
  } catch (error) {
    return { ...known, error: String(error) }
  }
}

/** Every process whose group is `pgid`, read from `/proc`. */
export const members = (pgid: number): Array<Member> => {
  const found: Array<Member> = []
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue
    try {
      const { comm, fields } = statOf(`/proc/${pid}`)
      if (Number(fields[2]) === pgid) found.push(member(pid, comm, fields))
    } catch {
      // Exited between the listing and the read
    }
  }
  return found
}

/** The processes outside the group that trace one of `found`. */
const tracersOf = (found: ReadonlyArray<Member>): Array<Member> => {
  const pids = new Set(found.map((entry) => entry.status?.TracerPid).filter((pid) => pid !== undefined && pid !== "0"))
  for (const entry of found) pids.delete(String(entry.pid))
  return [...pids].map((pid) => {
    try {
      const { comm, fields } = statOf(`/proc/${pid}`)
      return member(pid!, comm, fields)
    } catch (error) {
      return { pid: Number(pid), error: String(error) }
    }
  })
}

/** Starts watching the group of a child that has just exited; does nothing off Linux or for a group already gone. */
export const watch = (pgid: number | undefined, trace: (kind: string, payload: unknown) => void) => {
  if (!settings.enabled || pgid === undefined || !exists(pgid)) return
  const exited = performance.now()
  const after = () => Math.round(performance.now() - exited)
  const emit = (kind: "group-left" | "group-empty", record: Snapshot) => {
    // Otherwise a record made while a later case runs goes to that case's trace, which is discarded when it passes
    const release = sharedAcquisition()
    try {
      trace(kind, record)
    } finally {
      release()
    }
    settings.onRecord?.(kind, record)
  }
  const { atMs, pollMs } = settings
  let recorded = 0
  const poll = () => {
    const elapsed = after()
    if (!exists(pgid)) {
      if (recorded > 0) emit("group-empty", { pgid, afterMs: elapsed, members: [], tracers: [] })
      return
    }
    if (elapsed >= atMs[recorded]!) {
      const found = members(pgid)
      emit("group-left", { pgid, afterMs: elapsed, members: found, tracers: tracersOf(found) })
      if (++recorded === atMs.length) return
    }
    setTimeout(poll, pollMs).unref()
  }
  setTimeout(poll, pollMs).unref()
}
