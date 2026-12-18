/**
 * Test-only macOS stack capture when a Firefox WebDriver BiDi `script.evaluate` or `script.callFunction` call goes
 * unanswered past `settings.thresholdMs`. Runs `ps`, `uptime`, `vm_stat`, and parallel `/usr/bin/sample <pid> 1`
 * across live Firefox parent process(es) and their top-RSS `plugin-container` `tab` children descended from
 * `settings.rootPid`, writes a bounded JSON artifact, and emits a compact trace entry. It observes only; nothing
 * waits on it.
 */
import { execFile } from "node:child_process"
import { mkdirSync, readdirSync, writeFileSync } from "node:fs"
import * as path from "node:path"
import { enabled as nativeEnabled } from "./nativeCrash.ts"
import { settings as stallProbe } from "./stallProbe.ts"

export interface Command {
  readonly command: string
  readonly ok: boolean
  readonly milliseconds: number
  readonly output: string
  readonly truncatedBytes?: number
  readonly error?: string
}

export interface RunOptions {
  /** Invoked with the full untruncated UTF-8 output before `limits.outputBytes` is applied. */
  readonly onOutput?: ((full: string) => void) | undefined
}

export type RunCommand = (
  command: string,
  args: ReadonlyArray<string>,
  timeout: number,
  options?: RunOptions
) => Promise<Command>

export interface CallInfo {
  readonly method: "script.evaluate" | "script.callFunction"
  readonly document?: string | undefined
  readonly context?: string | undefined
  readonly sandbox?: string | undefined
  readonly realm?: string | undefined
  readonly awaitPromise?: boolean | undefined
  readonly expression?: string | undefined
  readonly functionDeclaration?: string | undefined
}

export interface CallPreview {
  readonly method: "script.evaluate" | "script.callFunction"
  readonly document?: string | undefined
  readonly context?: string | undefined
  readonly sandbox?: string | undefined
  readonly realm?: string | undefined
  readonly awaitPromise?: boolean | undefined
  readonly expression?: string | undefined
  readonly expressionLength?: number | undefined
  readonly functionDeclaration?: string | undefined
  readonly functionDeclarationLength?: number | undefined
}

export interface TargetProcess {
  readonly pid: number
  readonly ppid: number
  readonly role: "parent" | "tab"
  readonly stat: string
  readonly cpu: string
  readonly time: string
  readonly rss: number
  readonly elapsed: string
  readonly wchan: string
  readonly command: string
}

export interface TargetSummary {
  readonly pid: number
  readonly ppid: number
  readonly role: "parent" | "tab"
  readonly stat: string
  readonly cpu: string
  readonly time: string
  readonly rss: number
  readonly elapsed: string
}

export interface TargetSelection {
  readonly rootPid: number
  readonly parents: ReadonlyArray<TargetProcess>
  readonly tabs: ReadonlyArray<TargetProcess>
  readonly selected: ReadonlyArray<TargetProcess>
  readonly omittedParents: number
  readonly omittedTabs: number
}

export interface Sample extends Command {
  readonly pid: number
  readonly role: "parent" | "tab"
  readonly rss: number
}

export interface Capture {
  readonly started: string
  readonly call: CallPreview
  readonly unansweredMs: number
  readonly rootPid: number
  readonly parents: ReadonlyArray<number>
  readonly tabs: ReadonlyArray<number>
  readonly targets: ReadonlyArray<TargetSummary>
  readonly omittedParents: number
  readonly omittedTabs: number
  readonly processes: Command
  readonly uptime: Command
  readonly vmStat: Command
  readonly samples: ReadonlyArray<Sample>
  readonly artifact?: string
  readonly artifactError?: string
}

export const limits = {
  /** How long a BiDi script call must stay unanswered before a capture starts. */
  thresholdMs: 10_000,
  /** The least time between two captures in one test process. */
  intervalMs: 60_000,
  /** Probe files in `.data/macos-crash-reports/`, across the run's processes, each one at most `artifactBytes`. */
  artifacts: 8,
  /** Strict UTF-8 byte cap for each written artifact file. */
  artifactBytes: 1024 * 1024,
  /** Commands' output kept in the artifact, each, in UTF-8 bytes. */
  outputBytes: 128 * 1024,
  /** Non-sample commands' head kept in the trace event, each, in UTF-8 bytes. */
  traceOutputBytes: 2 * 1024,
  /** A sample's head kept in the trace event, each, in UTF-8 bytes. */
  traceSampleBytes: 4 * 1024,
  /** Maximum Firefox processes sampled per capture (parents first, then top-RSS `tab` children). */
  sampledProcesses: 8,
  /** Maximum characters kept for `expression` or `functionDeclaration` in call metadata. */
  callPreviewChars: 120,
  /** Maximum UTF-8 bytes kept for each string identifier (`document`, `context`, `sandbox`, `realm`) in call metadata. */
  callMetadataBytes: 256,
  /** Maximum UTF-8 bytes kept for a failed command's error summary. */
  commandErrorBytes: 512
}

/**
 * Slices `text` to the longest prefix whose UTF-8 encoding is at most `maxBytes` bytes without splitting a
 * multi-byte codepoint or UTF-16 surrogate pair.
 */
const sliceUtf8Bytes = (text: string, maxBytes: number): string => {
  if (maxBytes <= 0 || text.length === 0) return ""
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  let bytes = 0
  let index = 0
  while (index < text.length) {
    const code = text.codePointAt(index)!
    const width = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4
    if (bytes + width > maxBytes) break
    bytes += width
    index += code > 0xffff ? 2 : 1
  }
  return text.slice(0, index)
}

/** Slices `text` to at most `maxChars` UTF-16 code units without leaving a trailing unpaired high surrogate. */
const sliceChars = (text: string, maxChars: number): string => {
  if (maxChars <= 0 || text.length === 0) return ""
  if (text.length <= maxChars) return text
  const end = text.charCodeAt(maxChars - 1) >= 0xd800 && text.charCodeAt(maxChars - 1) <= 0xdbff
    ? maxChars - 1
    : maxChars
  return text.slice(0, end)
}

/**
 * Summarizes a failed child command without duplicating stderr (which Node's `execFile` embeds after the first line of
 * `error.message`); stderr stays solely in the bounded `output` field.
 */
const formatCommandError = (error: unknown): string => {
  if (error instanceof Error) {
    const firstLine = (error.message.split(/\r?\n/, 1)[0] ?? "").trim()
    const details: Array<string> = []
    const execError = error as NodeJS.ErrnoException & {
      readonly killed?: boolean | undefined
      readonly signal?: string | null | undefined
    }
    if (execError.code !== undefined && execError.code !== null) details.push(`code=${String(execError.code)}`)
    if (execError.signal !== undefined && execError.signal !== null) details.push(`signal=${String(execError.signal)}`)
    if (execError.killed === true) details.push("killed=true")
    const summary = firstLine === "" ? error.name : `${error.name}: ${firstLine}`
    return sliceUtf8Bytes(
      details.length === 0 ? summary : `${summary} (${details.join(", ")})`,
      limits.commandErrorBytes
    )
  }
  const firstLine = (String(error).split(/\r?\n/, 1)[0] ?? "").trim()
  return sliceUtf8Bytes(firstLine, limits.commandErrorBytes)
}

export const defaultDirectory = path.resolve(import.meta.dirname, "../../../../.data/macos-crash-reports")

export const defaultRun: RunCommand = (command, args, timeout, options) =>
  new Promise<Command>((resolve) => {
    const start = performance.now()
    const text = [command, ...args].join(" ")
    const done = (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => {
      const full = Buffer.concat([Buffer.from(stdout), Buffer.from(stderr)])
      const fullText = full.toString("utf8")
      options?.onOutput?.(fullText)
      const output = sliceUtf8Bytes(fullText, limits.outputBytes)
      const fullBytes = Buffer.byteLength(fullText, "utf8")
      const keptBytes = Buffer.byteLength(output, "utf8")
      resolve({
        command: text,
        ok: error === null,
        milliseconds: Math.round(performance.now() - start),
        output,
        ...(fullBytes > keptBytes ? { truncatedBytes: fullBytes - keptBytes } : {}),
        ...(error === null ? {} : { error: formatCommandError(error) })
      })
    }
    const previous = stallProbe.spawning
    stallProbe.spawning = true
    try {
      execFile(command, args, { timeout, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 }, done)
    } catch (error) {
      done(error as Error, "", "")
    } finally {
      stallProbe.spawning = previous
    }
  })

interface Settings {
  enabled: boolean
  thresholdMs: number
  intervalMs: number
  /** When the last capture started, on `performance.now()`. */
  last: number | undefined
  captures: number
  /** True while a capture runs: a second waits for none, and isn't taken. */
  busy: boolean
  directory: string
  rootPid: number
  run: RunCommand
  onCapture?: ((capture: Capture) => void) | undefined
}

const key = Symbol.for("strider.integration.firefoxScriptStallProbe")
// One state across module instances: the runner and a test file can load this module separately.
export const settings: Settings = ((globalThis as typeof globalThis & { [key]?: Settings })[key] ??= {
  enabled: nativeEnabled,
  thresholdMs: limits.thresholdMs,
  intervalMs: limits.intervalMs,
  last: undefined,
  captures: 0,
  busy: false,
  directory: defaultDirectory,
  rootPid: process.pid,
  run: defaultRun
})

interface ProcessRow {
  readonly pid: number
  readonly ppid: number
  readonly stat: string
  readonly cpu: string
  readonly time: string
  readonly rss: number
  readonly elapsed: string
  readonly wchan: string
  readonly command: string
}

const psRowPattern = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/

const parsePsOutput = (psOutput: string): Array<ProcessRow> => {
  const rows: Array<ProcessRow> = []
  for (const line of psOutput.split(/\r?\n/)) {
    const match = psRowPattern.exec(line)
    if (match === null) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    const rss = Number(match[6])
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || !Number.isFinite(rss)) continue
    rows.push({
      pid,
      ppid,
      stat: match[3]!,
      cpu: match[4]!,
      time: match[5]!,
      rss,
      elapsed: match[7]!,
      wchan: match[8]!,
      command: match[9]!.trimEnd()
    })
  }
  return rows
}

const isLive = (row: ProcessRow): boolean => !row.stat.includes("Z") && !/<defunct>/i.test(row.command)

const isFirefoxParent = (row: ProcessRow): boolean => {
  if (!isLive(row)) return false
  const command = row.command.trim()
  if (/\bplugin-container\b/i.test(command) || /\bcrashhelper\b/i.test(command)) return false
  // Match an executable ending in `firefox` or `firefox-bin`, allowing spaces in parent directory names.
  const match = /^(?:(.+\/))?(firefox(?:-bin)?)(?:$|\s+(?:-|about:|https?:|file:|data:))/i.exec(command)
  if (match === null) return false
  const dir = match[1] ?? ""
  if (dir === "") return true
  // Reject wrapper commands such as `/bin/sh -c /path/firefox` or `node /path/firefox`.
  if (/\s\//.test(dir) || /\s-[a-zA-Z-]/.test(dir) || /["']/.test(dir)) return false
  if (!dir.startsWith("/") && !dir.startsWith("./") && !dir.startsWith("../") && /\s/.test(dir.split("/", 1)[0]!)) {
    return false
  }
  return true
}

const isFirefoxTab = (row: ProcessRow): boolean => {
  if (!isLive(row)) return false
  const command = row.command.trim()
  if (/\bcrashhelper\b/i.test(command)) return false
  return command.includes("plugin-container") && command.endsWith(" tab")
}

const byRssDescPidDesc = (a: TargetProcess, b: TargetProcess): number => b.rss - a.rss || b.pid - a.pid

/**
 * Selects live Firefox parent process(es) strictly descended from `rootPid` and their live `plugin-container` `tab`
 * children, sorting tabs by RSS descending (tie-broken by PID descending) and capping total targets at `limit`
 * (parents first, then top-RSS tabs).
 */
export const selectFirefoxTargets = (
  psOutput: string,
  rootPid: number,
  limit = limits.sampledProcesses
): TargetSelection => {
  const rows = parsePsOutput(psOutput)
  const children = new Map<number, Array<ProcessRow>>()
  for (const row of rows) {
    if (row.pid === row.ppid) continue
    const list = children.get(row.ppid)
    if (list === undefined) children.set(row.ppid, [row])
    else list.push(row)
  }

  // Strict descendants of `rootPid` (never `rootPid` itself).
  const visited = new Set<number>([rootPid])
  const descendants: Array<ProcessRow> = []
  const queue: Array<ProcessRow> = [...children.get(rootPid) ?? []]
  while (queue.length > 0) {
    const row = queue.shift()!
    if (visited.has(row.pid)) continue
    visited.add(row.pid)
    descendants.push(row)
    const next = children.get(row.pid)
    if (next !== undefined) queue.push(...next)
  }

  const parents: Array<TargetProcess> = descendants
    .filter(isFirefoxParent)
    .map((row) => ({ ...row, role: "parent" as const }))
    .sort(byRssDescPidDesc)

  const parentPids = new Set(parents.map((parent) => parent.pid))
  const tabs: Array<TargetProcess> = descendants
    .filter((row) => parentPids.has(row.ppid) && isFirefoxTab(row))
    .map((row) => ({ ...row, role: "tab" as const }))
    .sort(byRssDescPidDesc)

  const cap = Math.max(0, Math.floor(limit))
  const selectedParents = parents.slice(0, cap)
  const selectedTabs = tabs.slice(0, Math.max(0, cap - selectedParents.length))

  return {
    rootPid,
    parents,
    tabs,
    selected: [...selectedParents, ...selectedTabs],
    omittedParents: parents.length - selectedParents.length,
    omittedTabs: tabs.length - selectedTabs.length
  }
}

const previewCall = (call: CallInfo): CallPreview => ({
  method: call.method,
  ...(call.document === undefined ? {} : { document: sliceUtf8Bytes(call.document, limits.callMetadataBytes) }),
  ...(call.context === undefined ? {} : { context: sliceUtf8Bytes(call.context, limits.callMetadataBytes) }),
  ...(call.sandbox === undefined ? {} : { sandbox: sliceUtf8Bytes(call.sandbox, limits.callMetadataBytes) }),
  ...(call.realm === undefined ? {} : { realm: sliceUtf8Bytes(call.realm, limits.callMetadataBytes) }),
  ...(call.awaitPromise === undefined ? {} : { awaitPromise: call.awaitPromise }),
  ...(call.expression === undefined ? {} : {
    expression: sliceChars(call.expression, limits.callPreviewChars),
    ...(call.expression.length > limits.callPreviewChars ? { expressionLength: call.expression.length } : {})
  }),
  ...(call.functionDeclaration === undefined ? {} : {
    functionDeclaration: sliceChars(call.functionDeclaration, limits.callPreviewChars),
    ...(call.functionDeclaration.length > limits.callPreviewChars
      ? { functionDeclarationLength: call.functionDeclaration.length }
      : {})
  })
})

const invoke = (
  command: string,
  args: ReadonlyArray<string>,
  timeout: number,
  options?: RunOptions
): Promise<Command> => {
  const previous = stallProbe.spawning
  stallProbe.spawning = true
  let result: Promise<Command>
  try {
    result = Promise.resolve(settings.run(command, args, timeout, options))
  } catch (error) {
    return Promise.resolve({
      command: [command, ...args].join(" "),
      ok: false,
      milliseconds: 0,
      output: "",
      error: formatCommandError(error)
    })
  } finally {
    stallProbe.spawning = previous
  }
  return result.catch((error) => ({
    command: [command, ...args].join(" "),
    ok: false,
    milliseconds: 0,
    output: "",
    error: formatCommandError(error)
  }))
}

const capture = async (call: CallPreview, unansweredMs: number): Promise<Capture> => {
  const started = new Date().toISOString()
  const rootPid = settings.rootPid
  const uptime = invoke("/usr/bin/uptime", [], 5_000)
  const vmStat = invoke("/usr/bin/vm_stat", [], 5_000)
  // The state and CPU columns come before the command, which is last so its spaces don't split the others.
  // Observe the full listing before `limits.outputBytes` truncation so targets late in a busy runner's `ps` table are
  // still selected.
  let fullProcesses: string | undefined
  const processes = await invoke("/bin/ps", ["-axo", "pid,ppid,stat,%cpu,time,rss,etime,wchan,command"], 5_000, {
    onOutput: (full) => {
      fullProcesses = full
    }
  })
  const selection = selectFirefoxTargets(fullProcesses ?? processes.output, rootPid, limits.sampledProcesses)
  const samples = await Promise.all(
    selection.selected.map((target) =>
      invoke("/usr/bin/sample", [String(target.pid), "1"], 10_000).then((result): Sample => ({
        ...result,
        pid: target.pid,
        role: target.role,
        rss: target.rss
      }))
    )
  )
  return {
    started,
    call,
    unansweredMs,
    rootPid,
    parents: selection.parents.map((parent) => parent.pid),
    tabs: selection.tabs.map((tab) => tab.pid),
    targets: selection.selected.map(({ command: _command, wchan: _wchan, ...summary }) => summary),
    omittedParents: selection.omittedParents,
    omittedTabs: selection.omittedTabs,
    processes,
    uptime: await uptime,
    vmStat: await vmStat,
    samples
  }
}

const shortenCommand = <A extends Command>(entry: A, maxBytes: number): A => {
  const kept = sliceUtf8Bytes(entry.output, maxBytes)
  if (kept.length === entry.output.length) return entry
  const droppedBytes = Buffer.byteLength(entry.output, "utf8") - Buffer.byteLength(kept, "utf8")
  return {
    ...entry,
    output: kept,
    truncatedBytes: (entry.truncatedBytes ?? 0) + Math.max(0, droppedBytes)
  }
}

const save = (result: Capture): Capture => {
  try {
    mkdirSync(settings.directory, { recursive: true })
    const existing = readdirSync(settings.directory).filter((name) => name.startsWith("firefox-script-stall-")).length
    if (existing >= limits.artifacts) {
      throw new Error(`Firefox script stall probe file limit (${limits.artifacts}) reached`)
    }
    const name = `firefox-script-stall-${process.pid}-${++settings.captures}.json`
    const base: Capture = { ...result, artifact: name }
    let samples = result.samples
    let text = JSON.stringify(base, null, 2) + "\n"
    if (Buffer.byteLength(text, "utf8") > limits.artifactBytes) {
      // Samples are the largest part; shorten them evenly first, iterating if JSON escaping or multi-byte UTF-8 still
      // exceeds the byte cap.
      if (result.samples.length > 0) {
        let each = Math.floor(limits.artifactBytes / (2 * (result.samples.length + 1)))
        while (Buffer.byteLength(text, "utf8") > limits.artifactBytes) {
          samples = result.samples.map((sample) => shortenCommand(sample, each))
          text = JSON.stringify({ ...base, samples }, null, 2) + "\n"
          if (each === 0) break
          const bytes = Buffer.byteLength(text, "utf8")
          if (bytes > limits.artifactBytes) {
            each = Math.max(0, Math.min(each - 1, Math.floor(each * (limits.artifactBytes / bytes) * 0.8)))
          }
        }
      }
      // If command outputs alone still exceed 1 MiB (e.g. heavily escaped control characters), shorten them evenly too.
      if (Buffer.byteLength(text, "utf8") > limits.artifactBytes) {
        let each = Math.max(
          Buffer.byteLength(result.processes.output, "utf8"),
          Buffer.byteLength(result.uptime.output, "utf8"),
          Buffer.byteLength(result.vmStat.output, "utf8")
        )
        while (Buffer.byteLength(text, "utf8") > limits.artifactBytes) {
          const bytes = Buffer.byteLength(text, "utf8")
          each = Math.max(0, Math.min(each - 1, Math.floor(each * (limits.artifactBytes / bytes) * 0.8)))
          text = JSON.stringify(
            {
              ...base,
              samples,
              processes: shortenCommand(result.processes, each),
              uptime: shortenCommand(result.uptime, each),
              vmStat: shortenCommand(result.vmStat, each)
            },
            null,
            2
          ) + "\n"
          if (each === 0) break
        }
      }
    }
    const finalBytes = Buffer.byteLength(text, "utf8")
    if (finalBytes > limits.artifactBytes) {
      throw new Error(`Firefox script stall probe artifact exceeds ${limits.artifactBytes} bytes (${finalBytes})`)
    }
    writeFileSync(path.join(settings.directory, name), text)
    return { ...result, artifact: name }
  } catch (error) {
    return { ...result, artifactError: String(error) }
  }
}

const head = <A extends Command>(entry: A, maxBytes: number) => {
  const output = sliceUtf8Bytes(entry.output, maxBytes)
  return {
    ...entry,
    output,
    ...(entry.error === undefined ? {} : { error: sliceUtf8Bytes(entry.error, limits.commandErrorBytes) }),
    retainedInTrace: Buffer.byteLength(output, "utf8")
  }
}

/** The trace's copy: bounded command heads and each sample's head; the artifact has the rest. */
export const summary = (result: Capture) => ({
  ...result,
  processes: head(result.processes, limits.traceOutputBytes),
  uptime: head(result.uptime, limits.traceOutputBytes),
  vmStat: head(result.vmStat, limits.traceOutputBytes),
  samples: result.samples.map((sample) => head(sample, limits.traceSampleBytes))
})

/**
 * Watches one BiDi script call: once it has gone `settings.thresholdMs` without exiting, captures live Firefox
 * parent and top-RSS `tab` process stacks unless a capture is running or one started less than `settings.intervalMs`
 * ago. `getTrace` is called lazily only when a capture starts, so fast calls allocate no trace connection.
 */
export const watch = (
  call: CallInfo,
  getTrace: () => (kind: string, payload: unknown) => void
): () => void => {
  if (!settings.enabled) return () => {}
  const sentAt = performance.now()
  let active = true
  const timer = setTimeout(() => {
    if (!active) return
    active = false
    const now = performance.now()
    if (settings.busy || (settings.last !== undefined && now - settings.last < settings.intervalMs)) return
    settings.busy = true
    settings.last = now
    const unansweredMs = Math.round(now - sentAt)
    const metadata = previewCall(call)
    let trace: (kind: string, payload: unknown) => void
    try {
      trace = getTrace()
    } catch {
      trace = () => {}
    }
    try {
      trace("firefox-script-stall-start", { call: metadata, unansweredMs, thresholdMs: settings.thresholdMs })
    } catch {}
    capture(metadata, unansweredMs).then(save).then(
      (result) => {
        settings.busy = false
        try {
          trace("firefox-script-stall", summary(result))
        } catch {}
        try {
          settings.onCapture?.(result)
        } catch {}
      },
      (error) => {
        settings.busy = false
        try {
          trace("firefox-script-stall-error", String(error))
        } catch {}
      }
    )
  }, settings.thresholdMs)
  timer.unref()
  return () => {
    active = false
    clearTimeout(timer)
  }
}
