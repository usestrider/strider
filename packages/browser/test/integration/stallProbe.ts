/**
 * Test-only capture of a `--remote-debugging-pipe` child that stops answering: one that hasn't answered its first pipe
 * command, or one that answered and then stopped. It records the browser's processes, `sample` stacks of each live
 * one, what `spindump` and a sample of WindowServer say the browser may be waiting on, fds 0–4, the profile listing,
 * the runner's load, and every process with the crash database's `settings.dat` open. It observes only; nothing waits
 * on it, and it signals no process of the browser's.
 *
 * After the first reply, a pipe with a command still unanswered and nothing received for `thresholdMs` gets one
 * `Browser.getVersion` of the probe's own, which the browser process answers itself. A byte within `pingMs` means no
 * stack capture, though the ping stays in the trace; silence means the browser is stuck. Any byte puts the capture off,
 * but only the ping's own reply clears the waiting commands.
 */
import type { ChildProcess } from "node:child_process"
import { execFile } from "node:child_process"
import { mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { lstat, readdir } from "node:fs/promises"
import * as path from "node:path"
import { enabled as nativeEnabled } from "./nativeCrash.ts"
import { pipeObserver } from "./tracePipe.ts"

export interface Command {
  readonly command: string
  readonly ok: boolean
  readonly milliseconds: number
  readonly output: string
  readonly truncatedBytes?: number
  readonly error?: string
}
export interface Capture {
  readonly browserPid: number
  readonly started: string
  readonly reason: "no-first-reply" | "stopped-answering"
  /** How long nothing had arrived: since the last byte, or for no first reply since the first send. */
  readonly silentMs: number
  readonly tree: Command
  readonly descendants: ReadonlyArray<number>
  readonly omittedDescendants: number
  /** Descendants that have exited and aren't reaped (`Z`), which have no stacks. */
  readonly exitedDescendants: ReadonlyArray<number>
  readonly samples: ReadonlyArray<Command & { readonly pid: number }>
  readonly spindump: Command
  readonly windowServer: Command
  readonly fds: Command
  readonly profile: { readonly directory?: string; readonly entries: ReadonlyArray<string>; readonly omitted: number }
  readonly uptime: Command
  readonly vmStat: Command
  /** Every Chrome for Testing process, helper and `chrome_crashpad_handler`, whatever its parent. */
  readonly chromeProcesses: Command
  /** Present while a crash database is set: who has its `settings.dat` open, holding or waiting for its lock. */
  readonly crashSettings?: CrashSettings
  readonly artifact?: string
  readonly artifactError?: string
}

export interface Holder {
  readonly pid: number
  readonly ps: Command
  readonly sample: Command
}
export interface CrashSettings {
  readonly file: string
  readonly lsof: Command
  /** The processes `lsof` lists, the browser included. */
  readonly openers: ReadonlyArray<number>
  /** Each opener but the browser, up to `limits.sampledHolders`. */
  readonly holders: ReadonlyArray<Holder>
  readonly omittedHolders: number
}

export const limits = {
  /** Commands' output kept in the artifact, each. */
  outputBytes: 128 * 1024,
  /** A command's output read before it is shortened; `sample` prints the binary images last. */
  bufferBytes: 16 * 1024 * 1024,
  /** A sample kept in the trace event, each. */
  traceSampleBytes: 4 * 1024,
  /** Live descendants sampled besides the browser. */
  sampledDescendants: 32,
  /** Processes with the crash database's `settings.dat` open, besides the browser, sampled. */
  sampledHolders: 4,
  profileEntries: 256,
  /** Probe files in `.data/macos-crash-reports/`, across the run's processes, each one at most `artifactBytes`. */
  artifacts: 8,
  artifactBytes: 1024 * 1024
}

interface Settings {
  enabled: boolean
  thresholdMs: number
  /** How long the probe's own command has to be answered. */
  pingMs: number
  directory: string
  /** Replaces the commands, for tests where the macOS ones don't exist. */
  run?: typeof run | undefined
  /** The Crashpad database every launched Chromium shares; its `settings.dat` is locked while it is written. */
  crashDatabase?: string | undefined
  /** Set while the probe starts its own commands, so the spawn tracing passes them by. */
  spawning: boolean
  onCapture?: ((capture: Capture) => void) | undefined
}
const key = Symbol.for("strider.integration.stallProbe")
// One state across module instances: the runner and a test file can load this module separately.
export const settings: Settings = ((globalThis as typeof globalThis & { [key]?: Settings })[key] ??= {
  enabled: nativeEnabled,
  thresholdMs: 10_000,
  pingMs: 5_000,
  directory: path.resolve(import.meta.dirname, "../../../../.data/macos-crash-reports"),
  crashDatabase: process.env.STRIDER_MACOS_CRASH_DATABASE || undefined,
  spawning: false
})
const frameworkImage = "Google Chrome for Testing Framework"

/** The longest head of `text` within `bytes` UTF-8 bytes. */
const head = (text: string, bytes: number) => {
  const buffer = Buffer.from(text)
  if (buffer.length <= bytes) return text
  let end = Math.max(0, bytes)
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--
  return buffer.toString("utf8", 0, end)
}

/**
 * Shortens a `sample` or `spindump` report to `bytes`: the framework's line among the binary images, without which its
 * unsymbolized frames can't be named, then the report's head, which holds the main thread's stack first.
 */
export const shorten = (text: string, bytes: number) => {
  if (Buffer.byteLength(text) <= bytes) return text
  const at = text.indexOf("\nBinary Images:")
  const images = at < 0 ? [] : text.slice(at).split("\n").filter((line) => line.includes(frameworkImage))
  const tail = images.length === 0 ? "" : `\nBinary Images:\n${images.join("\n")}\n`
  const marker = "\n[... shortened ...]\n"
  const room = bytes - Buffer.byteLength(marker) - Buffer.byteLength(tail)
  return room <= 0 ? head(tail || text, bytes) : head(at < 0 ? text : text.slice(0, at), room) + marker + tail
}

/**
 * Runs one command to its own timeout; `filter` keeps the lines it accepts, and the first, before the output is
 * shortened to `bytes`.
 */
const run = (
  command: string,
  args: ReadonlyArray<string>,
  timeout: number,
  filter?: (line: string) => boolean,
  bytes: number = limits.outputBytes
) =>
  new Promise<Command>((resolve) => {
    const start = performance.now()
    const text = [command, ...args].join(" ")
    let abandon: ReturnType<typeof setTimeout> | undefined
    const done = (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => {
      clearTimeout(abandon)
      const out = filter === undefined ? String(stdout) : String(stdout).split("\n")
        .filter((line, index) => index === 0 || filter(line)).join("\n")
      const output = out + String(stderr)
      const kept = shorten(output, bytes)
      const truncated = Buffer.byteLength(output) - Buffer.byteLength(kept)
      resolve({
        command: text,
        ok: error === null,
        milliseconds: Math.round(performance.now() - start),
        output: kept,
        ...(truncated > 0 ? { truncatedBytes: truncated } : {}),
        ...(error === null ? {} : { error: String(error) })
      })
    }
    settings.spawning = true
    try {
      const child = execFile(command, args, { timeout, killSignal: "SIGKILL", maxBuffer: limits.bufferBytes }, done)
      // Under `sudo`, the command is root's and outlives the kill, holding the pipes open.
      abandon = setTimeout(() => {
        child.stdout?.destroy()
        child.stderr?.destroy()
        child.unref()
        done(new Error(`Abandoned after ${timeout} ms`), "", "")
      }, timeout + 2_000)
    } catch (error) {
      done(error as Error, "", "")
    } finally {
      settings.spawning = false
    }
  })

const command: typeof run = (...args) => (settings.run ?? run)(...args)

const descendantsOf = (root: number, table: string) => {
  const children = new Map<number, Array<number>>()
  for (const line of table.split("\n").slice(1)) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number)
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue
    children.set(ppid!, [...children.get(ppid!) ?? [], pid!])
  }
  const found: Array<number> = []
  const queue = [...children.get(root) ?? []]
  while (queue.length > 0) {
    const pid = queue.shift()!
    if (found.includes(pid)) continue
    found.push(pid)
    queue.push(...children.get(pid) ?? [])
  }
  return found
}

/**
 * From a `ps` table whose first four columns are pid, ppid, pgid and stat: the browser's live descendants, its GPU
 * process first, and those that have exited.
 */
export const selectProcesses = (table: string, browserPid: number) => {
  const rows = new Map(
    table.split("\n").slice(1).map((line) => {
      const columns = line.trim().split(/\s+/)
      return [Number(columns[0]), { stat: columns[3] ?? "", line }] as const
    })
  )
  const found = descendantsOf(browserPid, table)
  const exited = found.filter((pid) => rows.get(pid)!.stat.startsWith("Z"))
  const gpu = (pid: number) => Number(!rows.get(pid)!.line.includes("--type=gpu-process"))
  const live = found.filter((pid) => !exited.includes(pid)).sort((a, b) => gpu(a) - gpu(b))
  return { descendants: found, live, exited }
}

const listProfile = async (root: string | undefined) => {
  const entries: Array<string> = []
  let omitted = 0
  if (root === undefined) return { entries, omitted }
  const visit = async (dir: string, depth: number) => {
    let names: Array<string>
    try {
      names = (await readdir(dir)).sort()
    } catch (error) {
      entries.push(`${path.relative(root, dir) || "."}: ${String(error)}`)
      return
    }
    for (const name of names) {
      if (entries.length >= limits.profileEntries) {
        omitted++
        continue
      }
      const file = path.join(dir, name)
      try {
        const info = await lstat(file)
        const kind = info.isDirectory() ? "d" : info.isSymbolicLink() ? "l" : "f"
        entries.push(`${kind} ${info.size} ${info.mtime.toISOString()} ${path.relative(root, file)}`)
        if (info.isDirectory() && depth < 2) await visit(file, depth + 1)
      } catch (error) {
        entries.push(`${path.relative(root, file)}: ${String(error)}`)
      }
    }
  }
  await visit(root, 1)
  return { directory: root, entries, omitted }
}

const chromeProcess = /Google Chrome for Testing|chrome_crashpad_handler/

/** `lsof` exits 1 when no process has the file open; its listing's second column is the PID. */
const openersOf = (listing: string) => [
  ...new Set(
    listing.split("\n").slice(1).map((line) => Number(line.trim().split(/\s+/)[1])).filter((pid) =>
      Number.isInteger(pid) && pid > 0
    )
  )
]

const crashSettings = async (pid: number, database: string): Promise<CrashSettings> => {
  const file = path.join(database, "settings.dat")
  // Read whole, so no opener is cut off, and shortened for the capture.
  const lsof = await command("/usr/sbin/lsof", ["-nP", file], 10_000, undefined, limits.bufferBytes)
  const openers = openersOf(lsof.output)
  const others = openers.filter((opener) => opener !== pid)
  const sampled = others.slice(0, limits.sampledHolders)
  const holders = await Promise.all(sampled.map(async (holder) => {
    const [ps, sample] = await Promise.all([
      command("/bin/ps", ["-o", "pid,ppid,pgid,stat,etime,time,command", "-p", String(holder)], 5_000),
      command("/usr/bin/sample", [String(holder), "2"], 15_000)
    ])
    return { pid: holder, ps, sample }
  }))
  return {
    file,
    lsof: shortened(limits.outputBytes)(lsof),
    openers,
    holders,
    omittedHolders: others.length - sampled.length
  }
}

/** A command's output shortened to `bytes`, saying by how much. */
const shortened = (bytes: number) => <A extends Command>(report: A): A => {
  const output = shorten(report.output, bytes)
  const cut = Buffer.byteLength(report.output) - Buffer.byteLength(output)
  return cut === 0 ? report : { ...report, output, truncatedBytes: (report.truncatedBytes ?? 0) + cut }
}

const sample = (pid: number) => command("/usr/bin/sample", [String(pid), "2"], 15_000)

const capture = async (
  pid: number,
  args: ReadonlyArray<string>,
  reason: Capture["reason"],
  silentMs: number
): Promise<Capture> => {
  const started = new Date().toISOString()
  const profileDirectory = args.find((arg) => arg.startsWith("--user-data-dir="))?.slice("--user-data-dir=".length)
  const fds = command("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-d", "0-4"], 10_000)
  const uptime = command("/usr/bin/uptime", [], 5_000)
  const vmStat = command("/usr/bin/vm_stat", [], 5_000)
  const chromeProcesses = command(
    "/bin/ps",
    ["-axo", "pid,ppid,pgid,stat,etime,command"],
    5_000,
    (line) => chromeProcess.test(line)
  )
  const database = settings.crashDatabase
  const lock = database === undefined ? undefined : crashSettings(pid, database)
  const profile = listProfile(profileDirectory)
  const browserSample = sample(pid)
  // The hosted runner's `sudo` needs no password; elsewhere `-n` fails at once.
  const spindump = command(
    "/usr/bin/sudo",
    ["-n", "/usr/sbin/spindump", String(pid), "2", "100", "-stdout", "-onlyTarget"],
    10_000
  )
  // Read whole, so the browser's processes are found wherever they are listed, and shortened for the capture.
  const all = await command(
    "/bin/ps",
    ["-axo", "pid,ppid,pgid,stat,etime,time,rss,wchan,command"],
    5_000,
    undefined,
    limits.bufferBytes
  )
  const lines = all.output.split("\n")
  const windowServerPid = lines.find((line) => /\/WindowServer(\s|$)/.test(line))?.trim().split(/\s+/)[0]
  const windowServer = windowServerPid === undefined
    ? Promise.resolve({
      command: "sample WindowServer",
      ok: false,
      milliseconds: 0,
      output: "",
      error: "Not listed by ps"
    })
    : command("/usr/bin/sudo", ["-n", "/usr/bin/sample", windowServerPid, "2"], 10_000)
  const { descendants, exited, live } = selectProcesses(all.output, pid)
  const sampled = live.slice(0, limits.sampledDescendants)
  const keep = new Set([pid, ...descendants])
  const tree = shortened(limits.outputBytes)<Command>({
    ...all,
    output: [lines[0], ...lines.slice(1).filter((line) => keep.has(Number(line.trim().split(/\s+/)[0])))].join("\n")
  })
  const samples = await Promise.all([
    browserSample.then((result) => ({ ...result, pid })),
    ...sampled.map((child) => sample(child).then((result) => ({ ...result, pid: child })))
  ])
  return {
    browserPid: pid,
    started,
    reason,
    silentMs,
    tree,
    descendants,
    omittedDescendants: live.length - sampled.length,
    exitedDescendants: exited,
    samples,
    spindump: await spindump,
    windowServer: await windowServer,
    fds: await fds,
    profile: await profile,
    uptime: await uptime,
    vmStat: await vmStat,
    chromeProcesses: await chromeProcesses,
    ...(lock === undefined ? {} : { crashSettings: await lock })
  }
}

/** The capture with each of its stack reports passed through `f`. */
const withSamples = (result: Capture, f: <A extends Command>(sample: A) => A): Capture => ({
  ...result,
  samples: result.samples.map(f),
  spindump: f(result.spindump),
  windowServer: f(result.windowServer),
  ...(result.crashSettings === undefined ? {} : {
    crashSettings: {
      ...result.crashSettings,
      holders: result.crashSettings.holders.map((holder) => ({ ...holder, sample: f(holder.sample) }))
    }
  })
})

const save = (result: Capture): Capture => {
  const directory = settings.directory
  try {
    mkdirSync(directory, { recursive: true })
    const existing = readdirSync(directory).filter((name) => name.startsWith("stall-probe-")).length
    if (existing >= limits.artifacts) throw new Error(`Stall probe file limit (${limits.artifacts}) reached`)
    const name = `stall-probe-${process.pid}-${result.browserPid}.json`
    let text = JSON.stringify({ ...result, artifact: name }, null, 2) + "\n"
    // Stack reports are the largest part; shorten them evenly rather than drop the smaller records.
    const count = result.samples.length + 2 + (result.crashSettings?.holders.length ?? 0)
    for (
      let each = Math.floor(limits.artifactBytes / (2 * count));
      Buffer.byteLength(text) > limits.artifactBytes && each >= 1024;
      each = Math.floor(each / 2)
    ) text = JSON.stringify({ ...withSamples(result, shortened(each)), artifact: name }, null, 2) + "\n"
    if (Buffer.byteLength(text) > limits.artifactBytes) throw new Error("Stall probe capture over its size limit")
    writeFileSync(path.join(directory, name), text)
    return { ...result, artifact: name }
  } catch (error) {
    return { ...result, artifactError: String(error) }
  }
}

/** The trace's copy: the whole capture but for each stack report, shortened. */
const summary = (result: Capture) =>
  withSamples(result, (report) => {
    const output = shorten(report.output, limits.traceSampleBytes)
    return { ...report, output, retainedInTrace: Buffer.byteLength(output) }
  })

/** The probe's own pipe ids, clear of Strider's and of the other probes'. Strider ignores a reply it can't match. */
export const pingId = 2 ** 28

/** The waiting commands a ping's trace entry lists, the oldest first. */
const listedWaiting = 8

/** A message's id and method; of one cut short, what its start says. */
const messageOf = (text: string) => {
  try {
    const { id, method } = JSON.parse(text) as { id?: unknown; method?: unknown }
    return { id: typeof id === "number" ? id : undefined, method: typeof method === "string" ? method : undefined }
  } catch {
    const id = /^\{"id":(\d+)/.exec(text)?.[1]
    return { id: id === undefined ? undefined : Number(id), method: /"method":"([^"]+)"/.exec(text)?.[1] }
  }
}

/** The whole messages of one direction of the pipe. */
const messages = (each: (message: ReturnType<typeof messageOf>) => void) =>
  pipeObserver((kind, text) => {
    if (kind === "message") each(messageOf(text as string))
  }, "message")

/**
 * Watches one pipe child and captures it once: when nothing has ever arrived `settings.thresholdMs` after its first
 * command, or when, after a reply, a command has waited that long with nothing arriving and `send`'s command then goes
 * unanswered for `settings.pingMs` too. The exit disarms it.
 */
export const watch = (
  child: Pick<ChildProcess, "pid" | "exitCode" | "signalCode">,
  args: ReadonlyArray<string>,
  trace: (kind: string, payload: unknown) => void,
  /**
   * Writes to the pipe without counting as a send, calling `failed` where the write fails; false where the pipe takes
   * no more.
   */
  send?: (message: string, failed: (error: unknown) => void) => boolean
) => {
  let done = false
  let lastByte: number | undefined
  let chunks = 0
  /** The commands sent and not yet answered, in the order sent. */
  const waiting = new Map<number, { readonly method: string | undefined; readonly at: number }>()
  let pinged = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    clearTimeout(timer)
    timer = undefined
    pinged = false
  }
  const disarm = () => {
    done = true
    stop()
  }
  const running = () => child.pid !== undefined && child.exitCode === null && child.signalCode === null
  // A blocked test process runs its timers before it reads what waits in the pipe, so let it read first.
  // The immediate stays ref'd: an unref'd one waits in the poll for something else to wake the loop.
  const after = (milliseconds: number, then: () => void) => {
    const armed = setTimeout(() =>
      setImmediate(() => {
        if (done || timer !== armed || !running()) return
        timer = undefined
        then()
      }), milliseconds)
    armed.unref()
    timer = armed
  }
  /** Counted from the last byte or, if later, the oldest waiting command. */
  const left = (oldest: number) => Math.max(lastByte ?? 0, oldest) + settings.thresholdMs - performance.now()
  const arm = () => {
    const oldest = waiting.values().next().value
    if (done || pinged || timer !== undefined || oldest === undefined) return
    after(Math.max(0, left(oldest.at)), () => {
      const first = waiting.values().next().value
      if (first === undefined) return
      if (left(first.at) > 0) return arm()
      if (lastByte === undefined) take("no-first-reply", first.at)
      else ping()
    })
  }
  const take = (reason: Capture["reason"], since: number) => {
    disarm()
    const pid = child.pid!
    const silentMs = Math.round(performance.now() - since)
    trace("stall-probe-start", { pid, reason, silentMs })
    // Read now: a capture that ends late belongs to whoever was watching when it started.
    const { onCapture } = settings
    capture(pid, args, reason, silentMs).then(save).then(
      (result) => {
        trace("stall-probe", summary(result))
        onCapture?.(result)
      },
      (error) => trace("stall-probe-error", String(error))
    )
  }
  const ping = () => {
    if (send === undefined) return
    const message = { id: pingId, method: "Browser.getVersion" }
    // A browser that closed its pipe is exiting, not stuck.
    const failed = (error: unknown) => {
      trace("stall-probe-ping-error", String(error))
      disarm()
    }
    if (!send(`${JSON.stringify(message)}\0`, failed)) return
    if (done) return
    const now = performance.now()
    trace("stall-probe-ping", {
      ...message,
      silentMs: Math.round(now - lastByte!),
      waitingCount: waiting.size,
      waiting: [...waiting].slice(0, listedWaiting).map(([id, { at, method }]) => ({
        id,
        method,
        waitedMs: Math.round(now - at)
      }))
    })
    pinged = true
    const before = chunks
    after(settings.pingMs, () => {
      if (chunks === before) return take("stopped-answering", lastByte!)
      // Something arrived, but not yet the reply.
      pinged = false
      arm()
    })
  }
  const sent = messages(({ id, method }) => {
    if (id !== undefined) waiting.set(id, { method, at: performance.now() })
  })
  const received = messages(({ id }) => {
    if (id === undefined) return
    if (id !== pingId) return void waiting.delete(id)
    // The browser answers, so what still waits is slow in a page: forgotten, so it costs no other ping.
    waiting.clear()
  })
  return {
    sent: (chunk: string | Uint8Array) => {
      if (done) return
      sent(chunk)
      arm()
    },
    received: (chunk: string | Uint8Array) => {
      if (done) return
      lastByte = performance.now()
      chunks++
      received(chunk)
      if (waiting.size === 0) stop()
    },
    exited: disarm
  }
}
