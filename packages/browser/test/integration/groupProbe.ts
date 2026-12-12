/**
 * Test-only record, on Linux, of what is left in an exited child's process group. The launcher spawns a browser
 * detached, so its pid is its group's id, and closing it ends the group: a SIGTERM once it has exited cleanly, then
 * the release's SIGTERM and, five seconds later, SIGKILL. When the group still has members `settings.firstMs` after
 * the child's exit, `group-left` records each of them from `/proc`, again at `settings.secondMs` and, if it is still
 * there, at `settings.lastMs`, when the probe stops; `group-empty` records when it empties. A group that empties
 * within `settings.firstMs` records nothing. It observes only: its one signal is 0, which checks the group exists,
 * and nothing waits on it.
 */
import { readdirSync, readFileSync } from "node:fs"

export interface Member {
  readonly pid: number
  readonly ppid?: number
  /** `R`, `S`, `D`, `Z`, `T` and so on, from `/proc/<pid>/stat`. */
  readonly state?: string
  readonly comm?: string
  readonly cmdline?: ReadonlyArray<string>
  /** The kernel function it sleeps in, or `0` when it runs. */
  readonly wchan?: string
  /** `/proc/<pid>/status`'s threads and signal masks, as hexadecimal. */
  readonly status?: Readonly<Record<string, string>>
  /** Set when a file couldn't be read, as when the process exited while it was read. */
  readonly error?: string
}
export interface Snapshot {
  readonly pgid: number
  /** Milliseconds since the child's exit. */
  readonly afterMs: number
  readonly members: ReadonlyArray<Member>
}

interface Settings {
  enabled: boolean
  firstMs: number
  secondMs: number
  lastMs: number
  pollMs: number
  onRecord?: ((kind: "group-left" | "group-empty", record: Snapshot) => void) | undefined
}
const key = Symbol.for("strider.integration.groupProbe")
// One state across module instances: the runner and a test file can load this module separately.
export const settings: Settings = ((globalThis as typeof globalThis & { [key]?: Settings })[key] ??= {
  enabled: process.platform === "linux",
  firstMs: 1_000,
  secondMs: 6_000,
  lastMs: 30_000,
  pollMs: 100,
  onRecord: undefined
})

const statusFields = new Set(["Threads", "SigQ", "SigPnd", "ShdPnd", "SigBlk", "SigIgn", "SigCgt"])

/** Whether the group has a member, a zombie included; a group of another user's processes counts too. */
const exists = (pgid: number) => {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

/** `/proc/<pid>/stat`'s fields after the command, which may itself hold spaces and parentheses. */
const statOf = (pid: string) => {
  const text = readFileSync(`/proc/${pid}/stat`, "utf8")
  const close = text.lastIndexOf(")")
  return { comm: text.slice(text.indexOf("(") + 1, close), fields: text.slice(close + 2).split(" ") }
}

const member = (pid: string, comm: string, fields: ReadonlyArray<string>): Member => {
  const read = (file: string) => readFileSync(`/proc/${pid}/${file}`, "utf8")
  try {
    const status: { [name: string]: string } = {}
    for (const line of read("status").split("\n")) {
      const [name, value] = line.split(":\t")
      if (name !== undefined && value !== undefined && statusFields.has(name)) status[name] = value.trim()
    }
    return {
      pid: Number(pid),
      ppid: Number(fields[1]),
      state: fields[0]!,
      comm,
      cmdline: read("cmdline").split("\0").filter((arg) => arg !== ""),
      wchan: read("wchan"),
      status
    }
  } catch (error) {
    return { pid: Number(pid), ppid: Number(fields[1]), state: fields[0]!, comm, error: String(error) }
  }
}

/** Every process whose group is `pgid`, read from `/proc`. */
export const members = (pgid: number): Array<Member> => {
  const found: Array<Member> = []
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue
    try {
      const { comm, fields } = statOf(pid)
      if (Number(fields[2]) === pgid) found.push(member(pid, comm, fields))
    } catch {
      // Exited between the listing and the read
    }
  }
  return found
}

/** Starts watching the group of a child that has just exited; does nothing off Linux or for a group already gone. */
export const watch = (pgid: number | undefined, trace: (kind: string, payload: unknown) => void) => {
  if (!settings.enabled || pgid === undefined || !exists(pgid)) return
  const exited = performance.now()
  const after = () => Math.round(performance.now() - exited)
  const emit = (kind: "group-left" | "group-empty", record: Snapshot) => {
    trace(kind, record)
    settings.onRecord?.(kind, record)
  }
  const { firstMs, secondMs, lastMs, pollMs } = settings
  let recorded = false
  let next = firstMs
  const poll = () => {
    const elapsed = after()
    if (!exists(pgid)) {
      if (recorded) emit("group-empty", { pgid, afterMs: elapsed, members: [] })
      return
    }
    if (elapsed >= next) {
      const found = members(pgid)
      recorded = true
      emit("group-left", { pgid, afterMs: elapsed, members: found })
      if (next === lastMs) return
      next = next === firstMs ? secondMs : lastMs
    }
    setTimeout(poll, pollMs).unref()
  }
  setTimeout(poll, pollMs).unref()
}
