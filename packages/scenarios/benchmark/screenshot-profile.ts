// Diagnostic screenshot pipeline profiler.
// Supports separate `uninstrumented`, `wire`, and `trace` modes to attribute Chromium pipeline stages
// and quantify observer overhead without modifying production browser source.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Browser, Deadline, LaunchProfile } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"
import * as assert from "node:assert/strict"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { parseArgs } from "node:util"
import * as BrowserImpl from "../../browser/src/internal/browser.ts"
import * as CdpAdapter from "../../browser/src/internal/cdpAdapter.ts"
import * as ChromiumLauncher from "../../browser/src/internal/chromiumLauncher.ts"
import * as Engine from "../../browser/src/internal/engine.ts"
import { chromiumArgs } from "../../browser/src/internal/profiles.ts"
import type * as Transport from "../../browser/src/protocol/Transport.ts"
import browsers from "../../browser/test/integration/browsers.json" with { type: "json" }
import { captureCases, cases, viewport } from "../src/benchmarks/cases.ts"
import { start } from "../src/site.ts"
import {
  attributeSample,
  type Base64Record,
  type CalibrationPing,
  type NativeTraceDocument,
  type ParseRecord,
  type PipeFrameRecord,
  type ProfileMode,
  type SampleAttribution,
  summarizeCaseAttribution,
  summarizeDistribution,
  type TracingCompleteSummary,
  type WireCommandRecord
} from "./screenshot-profile-model.ts"

const LOADER_KEY = Symbol.for("strider.screenshotProfile.loader")
const HOOKS_KEY = Symbol.for("strider.screenshotProfile.hooks")

interface LoaderState {
  readonly installed: ReadonlySet<string>
  readonly sources: Readonly<Record<string, string>>
  readonly loaderHash: string
  readonly requiredSuffixes: ReadonlyArray<string>
}

interface ActiveHookCollector {
  active: boolean
  pipeFrames: Array<PipeFrameRecord>
  parses: Array<ParseRecord>
  base64Decodes: Array<Base64Record>
  onPipeFrame: (
    msg: string,
    firstChunkAt: number,
    lastChunkAt: number,
    chunkCount: number,
    byteLength: number,
    utf8DecodeStart: number,
    utf8DecodeEnd: number
  ) => void
  onJsonParse: (envelope: unknown, parseStart: number, parseEnd: number, textLength: number) => void
  onBase64Decode: (method: string, start: number, end: number, inputChars: number, decodedBytes: number) => void
}

const allScreenshotCases = [...cases, ...captureCases].filter((entry) => entry.name.startsWith("screenshot"))
const allCaseNames = allScreenshotCases.map((entry) => entry.name)

const parseCli = (argv: ReadonlyArray<string>) => {
  const { positionals, values } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      mode: { type: "string" },
      runs: { type: "string", default: "20" },
      warmup: { type: "string", default: "3" },
      profile: { type: "string", default: "automation" },
      "screenshot-surface": { type: "string", default: "default" },
      arg: { type: "string", multiple: true, default: [] },
      only: { type: "string", multiple: true, default: [] },
      "trace-categories": { type: "string", default: "devtools,viz" },
      "traces-dir": { type: "string" },
      output: { type: "string" },
      help: { type: "boolean", default: false }
    }
  })

  if (values.help) {
    process.stdout.write(
      `Usage: node [--import packages/scenarios/benchmark/screenshot-profile-loader.mjs] packages/scenarios/benchmark/screenshot-profile.ts [options]
  --mode MODE                uninstrumented | wire | trace (defaults to wire when loader is active, else uninstrumented)
  --runs N                   measured samples per case (default 20)
  --warmup N                 warmup samples per case (default 3)
  --profile NAME             automation (default) or concurrent
  --screenshot-surface MODE  default | off | on (default: default)
  --arg ARG                  extra Chromium launch arg (repeatable)
  --only CASE                screenshot case name (repeatable/comma-separated; default: all 5)
  --trace-categories LIST    Chromium native trace categories in trace mode (default: devtools,viz)
  --traces-dir DIR           retain raw Chromium trace JSON files in trace mode
  --output PATH              JSON output path (default: .data/benchmarks/screenshot-profile.json)
`
    )
    process.exit(0)
  }

  const loader = (globalThis as Record<PropertyKey, unknown>)[LOADER_KEY] as LoaderState | undefined
  const mode = (values.mode ?? (loader !== undefined ? "wire" : "uninstrumented")) as ProfileMode
  if (!["uninstrumented", "wire", "trace"].includes(mode)) {
    throw new Error(`--mode must be uninstrumented, wire, or trace (got ${mode})`)
  }
  const runs = Number(values.runs)
  const warmup = Number(values.warmup)
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error("--runs must be a positive integer")
  if (!Number.isSafeInteger(warmup) || warmup < 0) throw new Error("--warmup must be a nonnegative integer")
  if (!["automation", "concurrent"].includes(values.profile)) {
    throw new Error(`--profile must be automation or concurrent (got ${values.profile})`)
  }
  const profile = values.profile as "automation" | "concurrent"
  if (!["default", "off", "on"].includes(values["screenshot-surface"])) {
    throw new Error("--screenshot-surface must be default, off, or on")
  }
  const screenshotSurface = values["screenshot-surface"] as "default" | "off" | "on"
  const disabled = chromiumArgs[profile]
    .filter((arg) => arg.startsWith("--disable-features="))
    .map((arg) => arg.slice("--disable-features=".length))
    .join(",")
  const surfaceArgs = screenshotSurface === "default"
    ? []
    : [
      screenshotSurface === "on"
        ? "--enable-features=CDPScreenshotNewSurface"
        : `--disable-features=${disabled ? `${disabled},` : ""}CDPScreenshotNewSurface`
    ]

  const selectedNames = values.only.length === 0
    ? allCaseNames
    : values.only.flatMap((entry) => entry.split(",").map((part) => part.trim()).filter(Boolean))
  for (const name of selectedNames) {
    if (!allCaseNames.includes(name)) {
      throw new Error(`Unknown screenshot case: ${name} (available: ${allCaseNames.join(", ")})`)
    }
  }
  const output = path.resolve(values.output ?? positionals[0] ?? ".data/benchmarks/screenshot-profile.json")
  const tracesDir = values["traces-dir"] === undefined ? undefined : path.resolve(values["traces-dir"])
  const traceCategories = values["trace-categories"].split(",").map((c) => c.trim()).filter(Boolean)
  if (traceCategories.length === 0) throw new Error("--trace-categories must be nonempty")

  return {
    mode,
    runs,
    warmup,
    profile,
    screenshotSurface,
    extraArgs: [...surfaceArgs, ...values.arg],
    selectedNames,
    traceCategories,
    tracesDir,
    output,
    loader
  }
}

const config = parseCli(process.argv.slice(2))
const executablePath = process.env["STRIDER_CHROMIUM"]
if (process.env["STRIDER_ENVIRONMENT"] !== "nix-integration" || executablePath === undefined) {
  throw new Error("Run `screenshot-profile.ts` inside the pinned Nix integration environment")
}

if (config.mode === "uninstrumented") {
  assert.equal(
    config.loader,
    undefined,
    "Uninstrumented mode must run without --import screenshot-profile-loader.mjs"
  )
} else {
  assert.ok(
    config.loader !== undefined,
    `Mode "${config.mode}" requires --import packages/scenarios/benchmark/screenshot-profile-loader.mjs`
  )
  const missing = config.loader.requiredSuffixes.filter((suffix) => !config.loader!.installed.has(suffix))
  assert.deepEqual(missing, [], `Missing screenshot profiler loader hooks: ${missing.join(", ")}`)
}

const captureChromiumArguments = () => {
  const processes: Array<{ pid: number; parent: number; argv: Array<string> }> = []
  const visit = (pid: number, parent: number) => {
    try {
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean)
      if (path.basename(fs.readlinkSync(`/proc/${pid}/exe`)).includes("chromium")) {
        processes.push({ pid, parent, argv })
      }
      const children = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim()
      for (const child of children.split(/\s+/).filter(Boolean)) visit(Number(child), pid)
    } catch {
      // Child process may exit between directory reads.
    }
  }
  visit(process.pid, 0)
  const main = processes.filter((entry) =>
    entry.argv.includes("--remote-debugging-pipe") &&
    !entry.argv.some((arg) => arg.startsWith("--type="))
  )
  assert.equal(main.length, 1, `Expected 1 launched Chromium browser process, found ${main.length}`)
  const browser = main[0]!
  const descendants = new Set([browser.pid])
  for (const entry of processes) if (descendants.has(entry.parent)) descendants.add(entry.pid)
  return {
    pid: browser.pid,
    argv: browser.argv,
    renderers: processes
      .filter((entry) => descendants.has(entry.pid) && entry.argv.includes("--type=renderer"))
      .map((entry) => entry.argv)
  }
}

const selectedCases = config.selectedNames.map((name) => allScreenshotCases.find((entry) => entry.name === name)!)
const startedAt = new Date().toISOString()
const pageOptions = { emulation: { viewport } }
const overallTimeoutSeconds = Math.max(300, selectedCases.length * (config.runs + config.warmup) * 15)

const extractReplyId = (message: string): number | null => {
  const match = /^\{"id":(\d+)[,}]/.exec(message.slice(0, 64))
  return match === null ? null : Number(match[1])
}

let launchRecord: ReturnType<typeof captureChromiumArguments> | undefined

if (config.mode === "uninstrumented") {
  const layer = Chromium.layer({
    executablePath,
    headless: true,
    startupWindow: false,
    profile: config.profile === "automation" ? LaunchProfile.automation : LaunchProfile.concurrent,
    args: config.extraArgs
  }).pipe(Layer.provideMerge(NodeServices.layer))

  const samples: Array<{ caseName: string; index: number; warmup: boolean; wallMs: number }> = []
  const site = await start()
  try {
    await Effect.runPromise(
      Effect.gen(function*() {
        const browser = yield* Browser.Browser
        assert.equal(browser.info.version, browsers.chromium.version)
        for (const entry of selectedCases) {
          for (let i = -config.warmup; i < config.runs; i++) {
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage(pageOptions)
              yield* page.goto(`${site.origin}${entry.fixture ?? "/benchmark"}`, { waitUntil: "load" })
              if (entry.prepareStrider) yield* entry.prepareStrider(page)
              if (launchRecord === undefined) launchRecord = captureChromiumArguments()
              const t0 = performance.now()
              const value = yield* entry.strider(page, site.origin)
              const wallMs = performance.now() - t0
              entry.verify(value)
              samples.push({ caseName: entry.name, index: i, warmup: i < 0, wallMs })
            }))
          }
        }
      }).pipe(Deadline.within(`${overallTimeoutSeconds} seconds`), Effect.provide(layer))
    )
  } finally {
    await site.close()
  }

  const byCase = Object.fromEntries(
    selectedCases.map((entry) => {
      const measured = samples.filter((s) => s.caseName === entry.name && !s.warmup).map((s) => s.wallMs)
      return [entry.name, {
        count: measured.length,
        wall: summarizeDistribution(measured, "positive"),
        samples: measured
      }]
    })
  )
  const payload = {
    schemaVersion: 2,
    kind: "screenshot-profile",
    mode: "uninstrumented" as const,
    startedAt,
    chromium: browsers.chromium.version,
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      kernel: os.release(),
      cpu: os.cpus()[0]?.model,
      logicalCpus: os.cpus().length,
      viewport
    },
    config: {
      mode: config.mode,
      runs: config.runs,
      warmup: config.warmup,
      profile: config.profile,
      screenshotSurface: config.screenshotSurface,
      extraArgs: config.extraArgs,
      cases: config.selectedNames,
      startupWindow: false
    },
    launchArguments: launchRecord,
    summary: byCase,
    samples
  }
  fs.mkdirSync(path.dirname(config.output), { recursive: true })
  fs.writeFileSync(config.output, `${JSON.stringify(payload, null, 2)}\n`)
  for (const [name, stats] of Object.entries(byCase)) {
    process.stdout.write(
      `[uninstrumented] ${name}: median=${stats.wall.median.toFixed(2)} ms mean=${stats.wall.mean.toFixed(2)} ms p95=${
        stats.wall.p95.toFixed(2)
      } ms\n`
    )
  }
  process.stdout.write(`Report: ${config.output}\n`)
} else {
  // Instrumented wire or trace mode
  const instrumentedMode: Exclude<ProfileMode, "uninstrumented"> = config.mode
  const collector: ActiveHookCollector = {
    active: false,
    pipeFrames: [],
    parses: [],
    base64Decodes: [],
    onPipeFrame: (msg, firstChunkAt, lastChunkAt, chunkCount, byteLength, utf8DecodeStart, utf8DecodeEnd) => {
      collector.pipeFrames.push({
        replyId: extractReplyId(msg),
        firstChunkAt,
        lastChunkAt,
        chunkCount,
        byteLength,
        utf8DecodeStart,
        utf8DecodeEnd,
        utf8DecodeMs: utf8DecodeEnd - utf8DecodeStart
      })
    },
    onJsonParse: (envelope, parseStart, parseEnd, textLength) => {
      const id =
        envelope !== null && typeof envelope === "object" && typeof (envelope as { id?: unknown }).id === "number"
          ? (envelope as { id: number }).id
          : null
      collector.parses.push({
        replyId: id,
        parseStart,
        parseEnd,
        parseMs: parseEnd - parseStart,
        textLength
      })
    },
    onBase64Decode: (method, start, end, inputChars, decodedBytes) => {
      collector.base64Decodes.push({
        method,
        start,
        end,
        ms: end - start,
        inputChars,
        decodedBytes
      })
    }
  }
  Object.assign(globalThis, { [HOOKS_KEY]: collector })

  let rawSend: Transport.Transport["send"] | undefined
  let nextSidecarId = 900_000_000
  const sidecarPending = new Map<
    number,
    {
      readonly method: string
      readonly sendAt: number
      readonly resolve: (result: unknown) => void
      readonly reject: (error: Error) => void
      readonly onRecv?: (recvAt: number) => void
    }
  >()
  let tracingCompleteResolver: ((params: TracingCompleteSummary) => void) | undefined

  let activeCommands: Array<WireCommandRecord> | undefined
  const activePending = new Map<
    number,
    {
      readonly phase: string
      readonly method: string
      readonly sessionId?: string | undefined
      readonly sendAt: number
    }
  >()

  const sidecarSend = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<{ readonly id: number; readonly sendAt: number; readonly recvAt: number; readonly result: unknown }>(
      (resolve, reject) => {
        assert.ok(rawSend !== undefined, "Transport not connected")
        const id = nextSidecarId++
        const sendAt = performance.now()
        let recvAt = sendAt
        sidecarPending.set(id, {
          method,
          sendAt,
          onRecv: (at) => {
            recvAt = at
          },
          resolve: (result) => resolve({ id, sendAt, recvAt, result }),
          reject
        })
        Effect.runPromise(rawSend(JSON.stringify({ id, method, params }))).catch((error) => {
          sidecarPending.delete(id)
          reject(error instanceof Error ? error : new Error(String(error)))
        })
      }
    )

  const classifyCommand = (wire: {
    readonly method?: string
    readonly params?: { readonly functionDeclaration?: unknown; readonly arguments?: ReadonlyArray<{ value?: string }> }
  }): string => {
    const method = wire.method ?? "unknown"
    if (wire.params?.functionDeclaration === Engine.install) return "engine.install"
    if (wire.params?.functionDeclaration === Engine.run) {
      try {
        const arg = wire.params.arguments?.[0]?.value
        if (typeof arg === "string") return `engine.${String((JSON.parse(arg) as { op?: unknown }).op)}`
      } catch {
        // Fallback to raw method name if argument isn't JSON.
      }
    }
    return method
  }

  const wrapTransport = (transport: Transport.Transport): Transport.Transport => {
    rawSend = transport.send
    return {
      closed: transport.closed,
      send: (message) =>
        Effect.suspend(() => {
          if (activeCommands !== undefined) {
            const wire = JSON.parse(message) as {
              id: number
              method: string
              sessionId?: string
              params?: { functionDeclaration?: unknown; arguments?: ReadonlyArray<{ value?: string }> }
            }
            activePending.set(wire.id, {
              phase: classifyCommand(wire),
              method: wire.method,
              sessionId: wire.sessionId,
              sendAt: performance.now()
            })
          }
          return transport.send(message)
        }),
      messages: transport.messages.pipe(
        Stream.filter((message) => {
          const recvAt = performance.now()
          const id = extractReplyId(message)
          if (id !== null) {
            const sidecar = sidecarPending.get(id)
            if (sidecar !== undefined) {
              sidecarPending.delete(id)
              sidecar.onRecv?.(recvAt)
              const parsed = JSON.parse(message) as { result?: unknown; error?: unknown }
              if (parsed.error !== undefined) sidecar.reject(new Error(JSON.stringify(parsed.error)))
              else sidecar.resolve(parsed.result)
              return false
            }
            const pending = activePending.get(id)
            if (pending !== undefined && activeCommands !== undefined) {
              activePending.delete(id)
              activeCommands.push({
                id,
                phase: pending.phase,
                method: pending.method,
                sessionId: pending.sessionId,
                sendAt: pending.sendAt,
                recvAt,
                responseBytes: message.length
              })
            }
            return true
          }
          if (message.length < 4096 && message.slice(0, 96).includes("\"Tracing.tracingComplete\"")) {
            const parsed = JSON.parse(message) as { method?: string; params?: TracingCompleteSummary }
            if (
              parsed.method === "Tracing.tracingComplete" && tracingCompleteResolver !== undefined &&
              parsed.params !== undefined
            ) {
              const resolver = tracingCompleteResolver
              tracingCompleteResolver = undefined
              resolver(parsed.params)
              return false
            }
          }
          return true
        })
      )
    }
  }

  const layer = BrowserImpl.layer(
    Effect.fnUntraced(function*(sink) {
      const { launched, transport } = yield* ChromiumLauncher.launch({
        startupWindow: false,
        executablePath,
        headless: true,
        profile: config.profile,
        args: config.extraArgs
      })
      return yield* CdpAdapter.connect(wrapTransport(transport), {
        sink,
        ownership: "launched",
        exited: launched.handle.exitCode
      })
    })
  ).pipe(Layer.provideMerge(NodeServices.layer))

  if (config.tracesDir !== undefined) fs.mkdirSync(config.tracesDir, { recursive: true })
  const samples: Array<SampleAttribution> = []
  const traceFiles: Array<{ caseName: string; index: number; file: string; bytes: number; sha256: string }> = []

  const site = await start()
  try {
    await Effect.runPromise(
      Effect.gen(function*() {
        const browser = yield* Browser.Browser
        assert.equal(browser.info.version, browsers.chromium.version)
        for (const entry of selectedCases) {
          for (let i = -config.warmup; i < config.runs; i++) {
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage(pageOptions)
              yield* page.goto(`${site.origin}${entry.fixture ?? "/benchmark"}`, { waitUntil: "load" })
              if (entry.prepareStrider) yield* entry.prepareStrider(page)
              if (launchRecord === undefined) launchRecord = captureChromiumArguments()

              const calibrationPings: Array<CalibrationPing> = []
              if (config.mode === "trace") {
                yield* Effect.promise(() =>
                  sidecarSend("Tracing.start", {
                    transferMode: "ReturnAsStream",
                    traceConfig: {
                      recordMode: "recordUntilFull",
                      traceBufferSizeInKb: 204_800,
                      includedCategories: config.traceCategories
                    }
                  })
                )
                for (let ping = 0; ping < 3; ping++) {
                  const res = yield* Effect.promise(() => sidecarSend("Browser.getVersion"))
                  calibrationPings.push({
                    id: res.id,
                    method: "Browser.getVersion",
                    sendAt: res.sendAt,
                    recvAt: res.recvAt
                  })
                }
              }

              collector.pipeFrames = []
              collector.parses = []
              collector.base64Decodes = []
              activeCommands = []
              activePending.clear()
              collector.active = true
              const sampleStartAt = performance.now()
              let sampleEndAt = sampleStartAt
              let value: unknown
              try {
                value = yield* entry.strider(page, site.origin)
              } finally {
                sampleEndAt = performance.now()
                collector.active = false
              }
              const recordedCommands = activeCommands
              activeCommands = undefined
              entry.verify(value)

              let nativeTrace: NativeTraceDocument | undefined
              let tracingComplete: TracingCompleteSummary | undefined
              if (config.mode === "trace") {
                const postPing = yield* Effect.promise(() => sidecarSend("Browser.getVersion"))
                calibrationPings.push({
                  id: postPing.id,
                  method: "Browser.getVersion",
                  sendAt: postPing.sendAt,
                  recvAt: postPing.recvAt
                })
                const completePromise = new Promise<TracingCompleteSummary>((resolve) => {
                  tracingCompleteResolver = resolve
                })
                yield* Effect.promise(() => sidecarSend("Tracing.end"))
                tracingComplete = yield* Effect.promise(() => completePromise)
                assert.equal(tracingComplete.dataLossOccurred, false, `Trace data loss on ${entry.name}#${i}`)
                assert.ok(tracingComplete.stream !== undefined, `Missing trace stream handle on ${entry.name}#${i}`)
                const chunks: Array<string> = []
                while (true) {
                  const part =
                    (yield* Effect.promise(() => sidecarSend("IO.read", { handle: tracingComplete!.stream })))
                      .result as { data?: string; eof?: boolean }
                  if (part.data !== undefined && part.data.length > 0) chunks.push(part.data)
                  if (part.eof === true) break
                }
                yield* Effect.promise(() => sidecarSend("IO.close", { handle: tracingComplete!.stream }))
                const rawJson = chunks.join("")
                if (config.tracesDir !== undefined && i >= 0) {
                  const file = path.join(config.tracesDir, `${entry.name}-sample-${i}.trace.json`)
                  fs.writeFileSync(file, rawJson)
                  traceFiles.push({
                    caseName: entry.name,
                    index: i,
                    file,
                    bytes: Buffer.byteLength(rawJson),
                    sha256: createHash("sha256").update(rawJson).digest("hex")
                  })
                }
                nativeTrace = JSON.parse(rawJson) as NativeTraceDocument
              }

              const attributed = attributeSample({
                caseName: entry.name,
                index: i,
                warmup: i < 0,
                mode: instrumentedMode,
                sampleStartAt,
                sampleEndAt,
                commands: recordedCommands,
                pipeFrames: collector.pipeFrames,
                parses: collector.parses,
                base64Decodes: collector.base64Decodes,
                calibrationPings,
                nativeTrace,
                tracingComplete,
                minCalibrationMatches: instrumentedMode === "trace" ? 4 : 0
              })
              samples.push(attributed)
            }))
          }
        }
      }).pipe(Deadline.within(`${overallTimeoutSeconds} seconds`), Effect.provide(layer))
    )
  } finally {
    await site.close()
  }

  const summary = Object.fromEntries(
    selectedCases.map((entry) => [
      entry.name,
      summarizeCaseAttribution(samples.filter((s) => s.caseName === entry.name))
    ])
  )

  const payload = {
    schemaVersion: 2,
    kind: "screenshot-profile",
    mode: config.mode,
    startedAt,
    chromium: browsers.chromium.version,
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      kernel: os.release(),
      cpu: os.cpus()[0]?.model,
      logicalCpus: os.cpus().length,
      viewport
    },
    config: {
      mode: config.mode,
      runs: config.runs,
      warmup: config.warmup,
      profile: config.profile,
      screenshotSurface: config.screenshotSurface,
      extraArgs: config.extraArgs,
      cases: config.selectedNames,
      traceCategories: config.mode === "trace" ? config.traceCategories : undefined,
      startupWindow: false
    },
    instrumentation: {
      loaderHash: config.loader!.loaderHash,
      installed: [...config.loader!.installed],
      sources: config.loader!.sources
    },
    launchArguments: launchRecord,
    traceFiles,
    summary,
    samples
  }

  fs.mkdirSync(path.dirname(config.output), { recursive: true })
  fs.writeFileSync(config.output, `${JSON.stringify(payload, null, 2)}\n`)

  for (const [name, stats] of Object.entries(summary)) {
    if (stats.mode === "trace") {
      process.stdout.write(
        `[trace] ${name}: wall=${stats.wall.median.toFixed(2)} ms | pre=${
          stats.preCapture.median.toFixed(2)
        } | sync+readback=${stats.syncAndReadback.median.toFixed(2)} | encode=${
          stats.encodePng.median.toFixed(2)
        } | postEnc->fd4=${stats.postEncodeToFirstChunkMid.median.toFixed(2)} | pipe=${
          stats.pipeStream.median.toFixed(2)
        } | utf8=${stats.utf8Decode.median.toFixed(2)} | parse=${stats.jsonParse.median.toFixed(2)} | b64=${
          stats.base64Decode.median.toFixed(2)
        } | post=${stats.postCapture.median.toFixed(2)} | unc=${stats.clockUncertaintyMs.median.toFixed(3)} ms\n`
      )
    } else {
      process.stdout.write(
        `[wire] ${name}: wall=${stats.wall.median.toFixed(2)} ms | wire=${stats.wireCapture.median.toFixed(2)} | pipe=${
          stats.pipeStream.median.toFixed(2)
        } | utf8=${stats.utf8Decode.median.toFixed(2)} | parse=${stats.jsonParse.median.toFixed(2)} | b64=${
          stats.base64Decode.median.toFixed(2)
        } ms\n`
      )
    }
  }
  process.stdout.write(`Report: ${config.output}\n`)
}
