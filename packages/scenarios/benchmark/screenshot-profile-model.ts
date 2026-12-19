// Pure attribution, clock-alignment and validation model for screenshot pipeline profiling.
// Diagnostic tooling only; never imported by @usestrider/browser.
import * as assert from "node:assert/strict"

export type ProfileMode = "uninstrumented" | "wire" | "trace"

export interface PipeFrameRecord {
  readonly replyId: number | null
  readonly firstChunkAt: number
  readonly lastChunkAt: number
  readonly chunkCount: number
  readonly byteLength: number
  readonly utf8DecodeStart: number
  readonly utf8DecodeEnd: number
  readonly utf8DecodeMs: number
}

export interface ParseRecord {
  readonly replyId: number | null
  readonly parseStart: number
  readonly parseEnd: number
  readonly parseMs: number
  readonly textLength: number
}

export interface Base64Record {
  readonly method: string
  readonly start: number
  readonly end: number
  readonly ms: number
  readonly inputChars: number
  readonly decodedBytes: number
}

export interface WireCommandRecord {
  readonly id: number
  readonly phase: string
  readonly method: string
  readonly sessionId?: string | undefined
  readonly sendAt: number
  readonly recvAt: number
  readonly responseBytes: number
}

export interface CalibrationPing {
  readonly id: number
  readonly method: string
  readonly sendAt: number
  readonly recvAt: number
}

export interface NativeTraceEvent {
  readonly name?: string | undefined
  readonly cat?: string | undefined
  readonly ph?: string | undefined
  readonly ts?: number | undefined
  readonly dur?: number | undefined
  readonly pid?: number | undefined
  readonly tid?: number | undefined
  readonly id?: string | number | undefined
  readonly id2?: { readonly local?: string | undefined; readonly global?: string | undefined } | undefined
  readonly args?: Record<string, unknown> | undefined
}

export interface NativeTraceDocument {
  readonly traceEvents: ReadonlyArray<NativeTraceEvent>
  readonly metadata?: {
    readonly "clock-domain"?: string | undefined
    readonly trace_processor_stats?: {
      readonly traced_buf?: ReadonlyArray<Readonly<Record<string, number>>> | undefined
    } | undefined
  } | undefined
}

export interface TracingCompleteSummary {
  readonly dataLossOccurred: boolean
  readonly stream?: string | undefined
}

export interface BoundedInterval {
  readonly min: number
  readonly max: number
  readonly mid: number
  readonly uncertaintyMs: number
}

export type SyncSubSplit =
  | {
    readonly available: true
    readonly browserPreCopyMs: number
    readonly vizSurfaceDrawWaitMs: number
    readonly totalSyncWaitMs: number
    readonly vizCopyReadbackMs: number
    readonly vizResultTransferMs: number
    readonly events: {
      readonly handleStartUs: number
      readonly browserCopyRequestUs: number
      readonly surfaceRequestCopyUs: number
      readonly gpuCopyRequestEndUs: number
      readonly encodeStartUs: number
      readonly encodeEndUs: number
    }
  }
  | {
    readonly available: false
    readonly reason: string
  }

export interface NativeCaptureSplit {
  readonly dispatchMs: BoundedInterval
  readonly syncAndReadbackMs: number
  readonly syncSubSplit: SyncSubSplit
  readonly encodePngMs: number
  readonly postEncodeToFirstChunkMs: BoundedInterval
  readonly handleStartUs: number
  readonly encodeStartUs: number
  readonly encodeEndUs: number
}

export interface CaptureAttribution {
  readonly commandId: number
  readonly sendAt: number
  readonly recvAt: number
  readonly wireMs: number
  readonly responseBytes: number
  readonly decodedBytes: number
  readonly chunkCount: number
  readonly pipeStreamMs: number
  readonly utf8DecodeMs: number
  readonly jsonParseMs: number
  readonly base64DecodeMs: number
  readonly hostGlueMs: number
  readonly native?: NativeCaptureSplit | undefined
}

export interface ClockCalibration {
  readonly offsetMs: readonly [number, number]
  readonly uncertaintyMs: number
  readonly matched: number
  readonly calibrationMatched: number
  readonly alignment: string
}

export interface TraceValidation {
  readonly clockDomain: string
  readonly events: number
  readonly dataLossOccurred: false
  readonly tracedBuf: ReadonlyArray<Readonly<Record<string, number>>>
  readonly calibration: ClockCalibration
}

export interface SampleTotals {
  readonly preCaptureMs: number
  readonly wireCaptureMs: number
  readonly dispatchMs?: BoundedInterval | undefined
  readonly syncAndReadbackMs?: number | undefined
  readonly browserPreCopyMs?: number | null | undefined
  readonly vizSurfaceDrawWaitMs?: number | null | undefined
  readonly totalSyncWaitMs?: number | null | undefined
  readonly vizCopyReadbackMs?: number | null | undefined
  readonly vizResultTransferMs?: number | null | undefined
  readonly encodePngMs?: number | undefined
  readonly postEncodeToFirstChunkMs?: BoundedInterval | undefined
  readonly pipeStreamMs: number
  readonly utf8DecodeMs: number
  readonly jsonParseMs: number
  readonly base64DecodeMs: number
  readonly hostGlueMs: number
  readonly postCaptureMs: number
  readonly interCaptureMs: number
  readonly unresolvedResidualMs: number
}

export interface SampleAttribution {
  readonly caseName: string
  readonly index: number
  readonly warmup: boolean
  readonly mode: ProfileMode
  readonly wallMs: number
  readonly preCommands: ReadonlyArray<{ readonly phase: string; readonly ms: number }>
  readonly interCommands: SampleAttribution["preCommands"]
  readonly postCommands: ReadonlyArray<{ readonly phase: string; readonly ms: number }>
  readonly captures: ReadonlyArray<CaptureAttribution>
  readonly totals: SampleTotals
  readonly traceValidation?: TraceValidation | undefined
}

export interface Distribution {
  readonly count: number
  readonly median: number
  readonly mean: number
  readonly sd: number
  readonly p95: number
  readonly min: number
  readonly max: number
}

const LOSS_KEY = /loss|discard|overwrit|dropped|^abi_violations$|^patches_failed$/

const bounded = (min: number, max: number): BoundedInterval => ({
  min,
  max,
  mid: (min + max) / 2,
  uncertaintyMs: max - min
})

const sumBounded = (intervals: ReadonlyArray<BoundedInterval>): BoundedInterval => {
  const min = intervals.reduce((acc, item) => acc + item.min, 0)
  const max = intervals.reduce((acc, item) => acc + item.max, 0)
  return bounded(min, max)
}

export const summarizeDistribution = (
  values: ReadonlyArray<number>,
  range: "signed" | "nonnegative" | "positive" = "nonnegative"
): Distribution => {
  if (
    values.length === 0 ||
    values.some((n) => !Number.isFinite(n) || (range === "nonnegative" && n < 0) || (range === "positive" && n <= 0))
  ) {
    throw new Error(`Invalid timing distribution: ${JSON.stringify(values.slice(0, 5))}`)
  }
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!
  const mean = values.reduce((sum, n) => sum + n, 0) / values.length
  const sd = values.length < 2
    ? 0
    : Math.sqrt(values.reduce((sum, n) => sum + (n - mean) ** 2, 0) / (values.length - 1))
  return {
    count: values.length,
    median,
    mean,
    sd,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1]!,
    min: sorted[0]!,
    max: sorted[sorted.length - 1]!
  }
}

export const validateNativeTrace = (
  doc: NativeTraceDocument,
  complete: TracingCompleteSummary
): {
  readonly clockDomain: string
  readonly events: number
  readonly dataLossOccurred: false
  readonly tracedBuf: ReadonlyArray<Readonly<Record<string, number>>>
} => {
  assert.equal(complete.dataLossOccurred, false, "Native trace reported dataLossOccurred=true")
  assert.ok(Array.isArray(doc.traceEvents) && doc.traceEvents.length > 0, "Empty native trace")
  assert.equal(
    doc.metadata?.["clock-domain"],
    "LINUX_CLOCK_MONOTONIC",
    `Unsupported native clock-domain: ${String(doc.metadata?.["clock-domain"])}`
  )
  const tracedBuf = doc.metadata?.trace_processor_stats?.traced_buf
  assert.ok(Array.isArray(tracedBuf) && tracedBuf.length > 0, "Missing native trace_processor_stats.traced_buf")
  for (const buffer of tracedBuf) {
    for (const [key, value] of Object.entries(buffer)) {
      if (LOSS_KEY.test(key)) {
        assert.equal(value, 0, `Native trace buffer reported data loss (${key}=${value})`)
      }
    }
  }
  return {
    clockDomain: doc.metadata["clock-domain"],
    events: doc.traceEvents.length,
    dataLossOccurred: false,
    tracedBuf
  }
}

export const calibrateClock = (
  traceEvents: ReadonlyArray<NativeTraceEvent>,
  commands: ReadonlyArray<CalibrationPing>,
  calibrationIds: ReadonlySet<number> = new Set(),
  minCalibrationMatches = 0
): ClockCalibration => {
  const handlers = traceEvents.filter((event) =>
    event.name === "DevToolsSession::HandleCommand in Browser" && event.ph === "X"
  )
  let lower = Number.NEGATIVE_INFINITY
  let upper = Number.POSITIVE_INFINITY
  let matched = 0
  let calibrationMatched = 0
  for (const cmd of commands) {
    assert.ok(
      Number.isFinite(cmd.sendAt) && Number.isFinite(cmd.recvAt) && cmd.recvAt >= cmd.sendAt,
      `Invalid wire timestamps for command ${cmd.id} (${cmd.method})`
    )
    const found = handlers.filter((event) =>
      event.args?.["call_id"] === cmd.id && event.args?.["method"] === cmd.method
    )
    if (found.length === 0) continue
    assert.equal(found.length, 1, `Expected unique HandleCommand for call_id=${cmd.id} (${cmd.method})`)
    const native = found[0]!
    assert.ok(
      typeof native.ts === "number" && Number.isFinite(native.ts) &&
        typeof native.dur === "number" && Number.isFinite(native.dur) && native.dur >= 0,
      `Invalid native HandleCommand timing for call_id=${cmd.id}`
    )
    const nativeMs = native.ts / 1000
    // Causal order: sendAt <= nativeMs + offset <= recvAt
    lower = Math.max(lower, cmd.sendAt - nativeMs)
    upper = Math.min(upper, cmd.recvAt - nativeMs)
    matched++
    if (calibrationIds.has(cmd.id)) calibrationMatched++
  }
  assert.ok(matched > 0, "No matched DevToolsSession::HandleCommand events for clock alignment")
  assert.ok(
    calibrationMatched >= minCalibrationMatches,
    `Expected at least ${minCalibrationMatches} matched calibration pings, got ${calibrationMatched}`
  )
  assert.ok(
    Number.isFinite(lower) && Number.isFinite(upper) && lower <= upper,
    `Inconsistent native/host clock bounds: [${lower}, ${upper}]`
  )
  return {
    offsetMs: [lower, upper],
    uncertaintyMs: upper - lower,
    matched,
    calibrationMatched,
    alignment:
      "hostMs = nativeUs / 1000 + offset. Causal send/HandleCommand/reply intersection over monotonic clocks; bounds include transport and scheduling delay."
  }
}

const processNamesOf = (traceEvents: ReadonlyArray<NativeTraceEvent>): ReadonlyMap<number, string> => {
  const names = new Map<number, string>()
  for (const event of traceEvents) {
    if (event.ph === "M" && event.name === "process_name" && typeof event.pid === "number") {
      const name = event.args?.["name"]
      if (typeof name === "string") names.set(event.pid, name)
    }
  }
  return names
}

const extractSyncSubSplit = (
  traceEvents: ReadonlyArray<NativeTraceEvent>,
  processNames: ReadonlyMap<number, string>,
  handleStartUs: number,
  encodeStartUs: number,
  encodeEndUs: number
): SyncSubSplit => {
  const inWindow = traceEvents.filter((event) =>
    typeof event.ts === "number" && event.ts >= handleStartUs && event.ts <= encodeStartUs
  )
  const browserCopyBegins = inWindow.filter((event) =>
    event.name === "CopyOutputRequest" && event.ph === "b" &&
    typeof event.pid === "number" && processNames.get(event.pid) === "Browser"
  )
  if (browserCopyBegins.length !== 1) {
    return {
      available: false,
      reason: `Expected 1 Browser CopyOutputRequest begin event in capture window, found ${browserCopyBegins.length}`
    }
  }
  const browserCopyReqUs = browserCopyBegins[0]!.ts!

  const gpuCopyBegins = inWindow.filter((event) =>
    event.name === "CopyOutputRequest" && event.ph === "b" &&
    typeof event.pid === "number" && processNames.get(event.pid) === "GPU Process" &&
    event.ts! >= browserCopyReqUs
  )
  const gpuCopyEnds = inWindow.filter((event) =>
    event.name === "CopyOutputRequest" && event.ph === "e" &&
    typeof event.pid === "number" && processNames.get(event.pid) === "GPU Process" &&
    event.ts! >= browserCopyReqUs
  )
  if (gpuCopyBegins.length !== 1 || gpuCopyEnds.length !== 1) {
    return {
      available: false,
      reason: `Expected 1 GPU CopyOutputRequest begin/end pair, found ${gpuCopyBegins.length}/${gpuCopyEnds.length}`
    }
  }
  const gpuBeginId = gpuCopyBegins[0]!.id2?.local ?? gpuCopyBegins[0]!.id
  const gpuEndId = gpuCopyEnds[0]!.id2?.local ?? gpuCopyEnds[0]!.id
  if (gpuBeginId !== undefined && gpuEndId !== undefined && gpuBeginId !== gpuEndId) {
    return {
      available: false,
      reason: `GPU CopyOutputRequest begin/end id mismatch (${String(gpuBeginId)} vs ${String(gpuEndId)})`
    }
  }
  const gpuCopyEndUs = gpuCopyEnds[0]!.ts!

  const surfaceCopies = inWindow.filter((event) =>
    event.name === "Surface::RequestCopyOfOutput" && event.ph === "X" &&
    event.ts! >= browserCopyReqUs && event.ts! <= gpuCopyEndUs
  )
  if (surfaceCopies.length !== 1) {
    return {
      available: false,
      reason: `Expected 1 Surface::RequestCopyOfOutput event, found ${surfaceCopies.length}`
    }
  }
  const surfaceCopyUs = surfaceCopies[0]!.ts!
  if (
    !(handleStartUs <= browserCopyReqUs && browserCopyReqUs <= surfaceCopyUs && surfaceCopyUs <= gpuCopyEndUs &&
      gpuCopyEndUs <= encodeStartUs)
  ) {
    return {
      available: false,
      reason: "Non-monotonic Viz CopyOutputRequest sub-split timestamps"
    }
  }

  const browserPreCopyMs = (browserCopyReqUs - handleStartUs) / 1000
  const vizSurfaceDrawWaitMs = (surfaceCopyUs - browserCopyReqUs) / 1000
  const vizCopyReadbackMs = (gpuCopyEndUs - surfaceCopyUs) / 1000
  const vizResultTransferMs = (encodeStartUs - gpuCopyEndUs) / 1000
  return {
    available: true,
    browserPreCopyMs,
    vizSurfaceDrawWaitMs,
    totalSyncWaitMs: browserPreCopyMs + vizSurfaceDrawWaitMs,
    vizCopyReadbackMs,
    vizResultTransferMs,
    events: {
      handleStartUs,
      browserCopyRequestUs: browserCopyReqUs,
      surfaceRequestCopyUs: surfaceCopyUs,
      gpuCopyRequestEndUs: gpuCopyEndUs,
      encodeStartUs,
      encodeEndUs
    }
  }
}

export interface AttributeSampleInput {
  readonly caseName: string
  readonly index: number
  readonly warmup: boolean
  readonly mode: Exclude<ProfileMode, "uninstrumented">
  readonly sampleStartAt: number
  readonly sampleEndAt: number
  readonly commands: ReadonlyArray<WireCommandRecord>
  readonly pipeFrames: ReadonlyArray<PipeFrameRecord>
  readonly parses: ReadonlyArray<ParseRecord>
  readonly base64Decodes: ReadonlyArray<Base64Record>
  readonly calibrationPings?: ReadonlyArray<CalibrationPing> | undefined
  readonly nativeTrace?: NativeTraceDocument | undefined
  readonly tracingComplete?: TracingCompleteSummary | undefined
  readonly minCalibrationMatches?: number | undefined
}

export const attributeSample = (input: AttributeSampleInput): SampleAttribution => {
  assert.ok(
    Number.isFinite(input.sampleStartAt) && Number.isFinite(input.sampleEndAt) &&
      input.sampleEndAt > input.sampleStartAt,
    "Invalid sample start/end timestamps"
  )
  const wallMs = input.sampleEndAt - input.sampleStartAt
  const captureCommands = input.commands.filter((cmd) => cmd.method === "Page.captureScreenshot")
  assert.ok(captureCommands.length > 0, `No Page.captureScreenshot commands recorded for ${input.caseName}`)

  const firstCapture = captureCommands[0]!
  const lastCapture = captureCommands[captureCommands.length - 1]!

  const preCommands = input.commands
    .filter((cmd) => cmd.sendAt < firstCapture.sendAt)
    .map((cmd) => ({ phase: cmd.phase, ms: cmd.recvAt - cmd.sendAt }))
  const interCommands = input.commands
    .filter((cmd) =>
      cmd.method !== "Page.captureScreenshot" && cmd.sendAt > firstCapture.sendAt && cmd.sendAt < lastCapture.sendAt
    )
    .map((cmd) => ({ phase: cmd.phase, ms: cmd.recvAt - cmd.sendAt }))
  const postCommands = input.commands
    .filter((cmd) => cmd.sendAt > lastCapture.sendAt)
    .map((cmd) => ({ phase: cmd.phase, ms: cmd.recvAt - cmd.sendAt }))

  const screenshotDecodes = input.base64Decodes.filter((rec) => rec.method === "Page.captureScreenshot")
  assert.equal(
    screenshotDecodes.length,
    captureCommands.length,
    `Expected ${captureCommands.length} Page.captureScreenshot base64 decodes, found ${screenshotDecodes.length}`
  )

  let traceValidation: TraceValidation | undefined
  let processNames: ReadonlyMap<number, string> = new Map()
  let nativeHandlers: ReadonlyArray<NativeTraceEvent> = []
  let nativeEncodes: ReadonlyArray<NativeTraceEvent> = []

  if (input.mode === "trace") {
    assert.ok(input.nativeTrace !== undefined && input.tracingComplete !== undefined, "Missing native trace payload")
    const validated = validateNativeTrace(input.nativeTrace, input.tracingComplete)
    const calibrationPings = input.calibrationPings ?? []
    const calibrationIds = new Set(calibrationPings.map((ping) => ping.id))
    const allAlignable: Array<CalibrationPing> = [
      ...calibrationPings,
      ...input.commands.map((cmd) => ({ id: cmd.id, method: cmd.method, sendAt: cmd.sendAt, recvAt: cmd.recvAt }))
    ]
    const calibration = calibrateClock(
      input.nativeTrace.traceEvents,
      allAlignable,
      calibrationIds,
      input.minCalibrationMatches ?? 0
    )
    traceValidation = { ...validated, calibration }
    processNames = processNamesOf(input.nativeTrace.traceEvents)
    nativeHandlers = input.nativeTrace.traceEvents.filter((event) =>
      event.name === "DevToolsSession::HandleCommand in Browser" &&
      event.ph === "X" &&
      event.args?.["method"] === "Page.captureScreenshot"
    )
    nativeEncodes = input.nativeTrace.traceEvents
      .filter((event) => event.name === "EncodeBitmapAsPngSlow" && event.ph === "X")
      .sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0))
  }

  const captures: Array<CaptureAttribution> = []
  const captureEndTimes: Array<number> = []

  for (let i = 0; i < captureCommands.length; i++) {
    const cmd = captureCommands[i]!
    const frameMatches = input.pipeFrames.filter((frame) => frame.replyId === cmd.id)
    assert.equal(
      frameMatches.length,
      1,
      `Expected 1 pipe frame for Page.captureScreenshot id=${cmd.id}, found ${frameMatches.length}`
    )
    const frame = frameMatches[0]!

    const parseMatches = input.parses.filter((parse) => parse.replyId === cmd.id)
    assert.equal(
      parseMatches.length,
      1,
      `Expected 1 protocolClient JSON.parse for id=${cmd.id}, found ${parseMatches.length}`
    )
    const parse = parseMatches[0]!

    const decode = screenshotDecodes[i]!
    assert.ok(
      cmd.sendAt <= frame.firstChunkAt &&
        frame.firstChunkAt <= frame.lastChunkAt &&
        frame.lastChunkAt <= frame.utf8DecodeStart &&
        frame.utf8DecodeStart <= frame.utf8DecodeEnd &&
        frame.utf8DecodeEnd <= parse.parseStart &&
        parse.parseStart <= parse.parseEnd &&
        parse.parseEnd <= decode.start &&
        decode.start <= decode.end &&
        decode.end <= input.sampleEndAt,
      `Non-monotonic host pipeline timestamps for capture command id=${cmd.id}`
    )

    const pipeStreamMs = frame.lastChunkAt - frame.firstChunkAt
    const utf8DecodeMs = frame.utf8DecodeEnd - frame.utf8DecodeStart
    const jsonParseMs = parse.parseEnd - parse.parseStart
    const base64DecodeMs = decode.end - decode.start
    const hostGlueMs = (frame.utf8DecodeStart - frame.lastChunkAt) +
      (parse.parseStart - frame.utf8DecodeEnd) +
      (decode.start - parse.parseEnd)

    let native: NativeCaptureSplit | undefined
    if (input.mode === "trace") {
      const [lower, upper] = traceValidation!.calibration.offsetMs
      const matchedHandlers = nativeHandlers.filter((event) => event.args?.["call_id"] === cmd.id)
      assert.equal(
        matchedHandlers.length,
        1,
        `Expected 1 native HandleCommand for Page.captureScreenshot call_id=${cmd.id}, found ${matchedHandlers.length}`
      )
      const handler = matchedHandlers[0]!
      assert.ok(typeof handler.ts === "number" && Number.isFinite(handler.ts), "Invalid native HandleCommand ts")
      const handleStartUs = handler.ts

      const nextHandlerUs = i + 1 < captureCommands.length
        ? nativeHandlers.find((event) => event.args?.["call_id"] === captureCommands[i + 1]!.id)?.ts ??
          Number.POSITIVE_INFINITY
        : Number.POSITIVE_INFINITY

      // Bracket EncodeBitmapAsPngSlow causally between this capture's HandleCommand and reply arrival (and before the next capture).
      const replyMaxNativeUs = (frame.firstChunkAt - lower) * 1000
      const bracketedEncodes = nativeEncodes.filter((event) =>
        typeof event.ts === "number" &&
        typeof event.dur === "number" &&
        event.dur >= 0 &&
        event.ts >= handleStartUs &&
        event.ts + event.dur <= Math.min(nextHandlerUs, replyMaxNativeUs + 1)
      )
      assert.equal(
        bracketedEncodes.length,
        1,
        `Expected 1 EncodeBitmapAsPngSlow for call_id=${cmd.id}, found ${bracketedEncodes.length}`
      )
      const encode = bracketedEncodes[0]!
      const encodeStartUs = encode.ts!
      const encodeDurUs = encode.dur!
      const encodeEndUs = encodeStartUs + encodeDurUs

      const dispatchMin = handleStartUs / 1000 + lower - cmd.sendAt
      const dispatchMax = handleStartUs / 1000 + upper - cmd.sendAt
      assert.ok(dispatchMin >= -1e-6, `Impossible negative dispatch lower bound (${dispatchMin}) for call_id=${cmd.id}`)
      assert.ok(dispatchMax >= -1e-6, `Impossible negative dispatch upper bound (${dispatchMax}) for call_id=${cmd.id}`)

      const postMin = frame.firstChunkAt - (encodeEndUs / 1000 + upper)
      const postMax = frame.firstChunkAt - (encodeEndUs / 1000 + lower)
      assert.ok(postMax >= -1e-6, `Impossible negative post-encode upper bound (${postMax}) for call_id=${cmd.id}`)

      const syncSubSplit = extractSyncSubSplit(
        input.nativeTrace!.traceEvents,
        processNames,
        handleStartUs,
        encodeStartUs,
        encodeEndUs
      )

      native = {
        dispatchMs: bounded(dispatchMin, dispatchMax),
        syncAndReadbackMs: (encodeStartUs - handleStartUs) / 1000,
        syncSubSplit,
        encodePngMs: encodeDurUs / 1000,
        postEncodeToFirstChunkMs: bounded(postMin, postMax),
        handleStartUs,
        encodeStartUs,
        encodeEndUs
      }
    }

    captures.push({
      commandId: cmd.id,
      sendAt: cmd.sendAt,
      recvAt: cmd.recvAt,
      wireMs: cmd.recvAt - cmd.sendAt,
      responseBytes: frame.byteLength,
      decodedBytes: decode.decodedBytes,
      chunkCount: frame.chunkCount,
      pipeStreamMs,
      utf8DecodeMs,
      jsonParseMs,
      base64DecodeMs,
      hostGlueMs,
      native
    })
    captureEndTimes.push(decode.end)
  }

  const preCaptureMs = firstCapture.sendAt - input.sampleStartAt
  const postCaptureMs = input.sampleEndAt - captureEndTimes[captureEndTimes.length - 1]!
  let interCaptureMs = 0
  for (let i = 1; i < captures.length; i++) {
    interCaptureMs += captures[i]!.sendAt - captureEndTimes[i - 1]!
  }

  const pipeStreamMs = captures.reduce((sum, c) => sum + c.pipeStreamMs, 0)
  const utf8DecodeMs = captures.reduce((sum, c) => sum + c.utf8DecodeMs, 0)
  const jsonParseMs = captures.reduce((sum, c) => sum + c.jsonParseMs, 0)
  const base64DecodeMs = captures.reduce((sum, c) => sum + c.base64DecodeMs, 0)
  const hostGlueMs = captures.reduce((sum, c) => sum + c.hostGlueMs, 0)
  const wireCaptureMs = captures.reduce((sum, c) => sum + c.wireMs, 0)

  let totals: SampleTotals
  if (input.mode === "trace") {
    const dispatchMs = sumBounded(captures.map((c) => c.native!.dispatchMs))
    const syncAndReadbackMs = captures.reduce((sum, c) => sum + c.native!.syncAndReadbackMs, 0)
    const encodePngMs = captures.reduce((sum, c) => sum + c.native!.encodePngMs, 0)
    const postEncodeToFirstChunkMs = sumBounded(captures.map((c) => c.native!.postEncodeToFirstChunkMs))
    const allSubSplits = captures.every((c) => c.native!.syncSubSplit.available)
    const accounted = preCaptureMs +
      dispatchMs.mid +
      syncAndReadbackMs +
      encodePngMs +
      postEncodeToFirstChunkMs.mid +
      pipeStreamMs +
      utf8DecodeMs +
      jsonParseMs +
      base64DecodeMs +
      hostGlueMs +
      interCaptureMs +
      postCaptureMs
    totals = {
      preCaptureMs,
      wireCaptureMs,
      dispatchMs,
      syncAndReadbackMs,
      browserPreCopyMs: allSubSplits
        ? captures.reduce(
          (sum, c) => sum + (c.native!.syncSubSplit.available ? c.native!.syncSubSplit.browserPreCopyMs : 0),
          0
        )
        : null,
      vizSurfaceDrawWaitMs: allSubSplits
        ? captures.reduce(
          (sum, c) => sum + (c.native!.syncSubSplit.available ? c.native!.syncSubSplit.vizSurfaceDrawWaitMs : 0),
          0
        )
        : null,
      totalSyncWaitMs: allSubSplits
        ? captures.reduce(
          (sum, c) => sum + (c.native!.syncSubSplit.available ? c.native!.syncSubSplit.totalSyncWaitMs : 0),
          0
        )
        : null,
      vizCopyReadbackMs: allSubSplits
        ? captures.reduce(
          (sum, c) => sum + (c.native!.syncSubSplit.available ? c.native!.syncSubSplit.vizCopyReadbackMs : 0),
          0
        )
        : null,
      vizResultTransferMs: allSubSplits
        ? captures.reduce(
          (sum, c) => sum + (c.native!.syncSubSplit.available ? c.native!.syncSubSplit.vizResultTransferMs : 0),
          0
        )
        : null,
      encodePngMs,
      postEncodeToFirstChunkMs,
      pipeStreamMs,
      utf8DecodeMs,
      jsonParseMs,
      base64DecodeMs,
      hostGlueMs,
      postCaptureMs,
      interCaptureMs,
      unresolvedResidualMs: wallMs - accounted
    }
  } else {
    const sendToFirstChunkMs = captures.reduce((sum, c, idx) => {
      const frame = input.pipeFrames.find((f) => f.replyId === c.commandId)!
      return sum + (frame.firstChunkAt - captureCommands[idx]!.sendAt)
    }, 0)
    const accounted = preCaptureMs +
      sendToFirstChunkMs +
      pipeStreamMs +
      utf8DecodeMs +
      jsonParseMs +
      base64DecodeMs +
      hostGlueMs +
      interCaptureMs +
      postCaptureMs
    totals = {
      preCaptureMs,
      wireCaptureMs,
      pipeStreamMs,
      utf8DecodeMs,
      jsonParseMs,
      base64DecodeMs,
      hostGlueMs,
      postCaptureMs,
      interCaptureMs,
      unresolvedResidualMs: wallMs - accounted
    }
  }

  return {
    caseName: input.caseName,
    index: input.index,
    warmup: input.warmup,
    mode: input.mode,
    wallMs,
    preCommands,
    interCommands,
    postCommands,
    captures,
    totals,
    traceValidation
  }
}

export interface OverheadDelta {
  readonly medianMs: number
  readonly medianPct: number
  readonly meanMs: number
  readonly meanPct: number
  readonly sdMs: number
  readonly p95Ms: number
  readonly p95Pct: number
}

const delta = (instrumented: Distribution, baseline: Distribution): OverheadDelta => ({
  medianMs: instrumented.median - baseline.median,
  medianPct: ((instrumented.median - baseline.median) / baseline.median) * 100,
  meanMs: instrumented.mean - baseline.mean,
  meanPct: ((instrumented.mean - baseline.mean) / baseline.mean) * 100,
  sdMs: instrumented.sd - baseline.sd,
  p95Ms: instrumented.p95 - baseline.p95,
  p95Pct: ((instrumented.p95 - baseline.p95) / baseline.p95) * 100
})

export interface ModeComparison {
  readonly caseName: string
  readonly uninstrumented: Distribution
  readonly wire?: Distribution | undefined
  readonly trace?: Distribution | undefined
  readonly wireOverhead?: OverheadDelta | undefined
  readonly traceOverhead?: OverheadDelta | undefined
  readonly traceVsWireOverhead?: OverheadDelta | undefined
}

export const compareObserverOverhead = (input: {
  readonly uninstrumented: Readonly<Record<string, ReadonlyArray<number>>>
  readonly wire?: Readonly<Record<string, ReadonlyArray<number>>> | undefined
  readonly trace?: Readonly<Record<string, ReadonlyArray<number>>> | undefined
}): ReadonlyArray<ModeComparison> => {
  const names = Object.keys(input.uninstrumented)
  return names.map((caseName) => {
    const base = summarizeDistribution(input.uninstrumented[caseName]!, "positive")
    const wireDist = input.wire?.[caseName] !== undefined
      ? summarizeDistribution(input.wire[caseName]!, "positive")
      : undefined
    const traceDist = input.trace?.[caseName] !== undefined
      ? summarizeDistribution(input.trace[caseName]!, "positive")
      : undefined
    return {
      caseName,
      uninstrumented: base,
      wire: wireDist,
      trace: traceDist,
      wireOverhead: wireDist === undefined ? undefined : delta(wireDist, base),
      traceOverhead: traceDist === undefined ? undefined : delta(traceDist, base),
      traceVsWireOverhead: wireDist !== undefined && traceDist !== undefined ? delta(traceDist, wireDist) : undefined
    }
  })
}

export const summarizeCaseAttribution = (samples: ReadonlyArray<SampleAttribution>) => {
  const measured = samples.filter((s) => !s.warmup)
  assert.ok(measured.length > 0, "No measured samples to summarize")
  const mode = measured[0]!.mode
  const wall = summarizeDistribution(measured.map((s) => s.wallMs), "positive")
  const preCapture = summarizeDistribution(measured.map((s) => s.totals.preCaptureMs))
  const wireCapture = summarizeDistribution(measured.map((s) => s.totals.wireCaptureMs), "positive")
  const pipeStream = summarizeDistribution(measured.map((s) => s.totals.pipeStreamMs))
  const utf8Decode = summarizeDistribution(measured.map((s) => s.totals.utf8DecodeMs))
  const jsonParse = summarizeDistribution(measured.map((s) => s.totals.jsonParseMs))
  const base64Decode = summarizeDistribution(measured.map((s) => s.totals.base64DecodeMs))
  const hostGlue = summarizeDistribution(measured.map((s) => s.totals.hostGlueMs))
  const postCapture = summarizeDistribution(measured.map((s) => s.totals.postCaptureMs))
  const interCapture = summarizeDistribution(measured.map((s) => s.totals.interCaptureMs))
  const maxAbsResidualMs = Math.max(...measured.map((s) => Math.abs(s.totals.unresolvedResidualMs)))
  const responseBytes = summarizeDistribution(
    measured.map((s) => s.captures.reduce((sum, c) => sum + c.responseBytes, 0)),
    "positive"
  )
  const chunkCount = summarizeDistribution(
    measured.map((s) => s.captures.reduce((sum, c) => sum + c.chunkCount, 0)),
    "positive"
  )

  if (mode !== "trace") {
    return {
      caseName: measured[0]!.caseName,
      mode: mode as Exclude<ProfileMode, "trace">,
      count: measured.length,
      wall,
      preCapture,
      wireCapture,
      pipeStream,
      utf8Decode,
      jsonParse,
      base64Decode,
      hostGlue,
      postCapture,
      interCapture,
      responseBytes,
      chunkCount,
      maxAbsResidualMs
    } as const
  }

  const subSplitAvailableCount =
    measured.filter((s) => s.totals.browserPreCopyMs !== null && s.totals.browserPreCopyMs !== undefined).length
  const allSubSplit = subSplitAvailableCount === measured.length
  return {
    caseName: measured[0]!.caseName,
    mode: "trace" as const,
    count: measured.length,
    wall,
    preCapture,
    wireCapture,
    dispatchMin: summarizeDistribution(measured.map((s) => s.totals.dispatchMs!.min), "signed"),
    dispatchMid: summarizeDistribution(measured.map((s) => s.totals.dispatchMs!.mid), "signed"),
    dispatchMax: summarizeDistribution(measured.map((s) => s.totals.dispatchMs!.max), "signed"),
    syncAndReadback: summarizeDistribution(measured.map((s) => s.totals.syncAndReadbackMs!)),
    subSplitAvailableCount,
    browserPreCopy: allSubSplit ? summarizeDistribution(measured.map((s) => s.totals.browserPreCopyMs!)) : null,
    vizSurfaceDrawWait: allSubSplit ? summarizeDistribution(measured.map((s) => s.totals.vizSurfaceDrawWaitMs!)) : null,
    totalSyncWait: allSubSplit ? summarizeDistribution(measured.map((s) => s.totals.totalSyncWaitMs!)) : null,
    vizCopyReadback: allSubSplit ? summarizeDistribution(measured.map((s) => s.totals.vizCopyReadbackMs!)) : null,
    vizResultTransfer: allSubSplit ? summarizeDistribution(measured.map((s) => s.totals.vizResultTransferMs!)) : null,
    encodePng: summarizeDistribution(measured.map((s) => s.totals.encodePngMs!)),
    postEncodeToFirstChunkMin: summarizeDistribution(
      measured.map((s) => s.totals.postEncodeToFirstChunkMs!.min),
      "signed"
    ),
    postEncodeToFirstChunkMid: summarizeDistribution(
      measured.map((s) => s.totals.postEncodeToFirstChunkMs!.mid),
      "signed"
    ),
    postEncodeToFirstChunkMax: summarizeDistribution(
      measured.map((s) => s.totals.postEncodeToFirstChunkMs!.max),
      "signed"
    ),
    pipeStream,
    utf8Decode,
    jsonParse,
    base64Decode,
    hostGlue,
    postCapture,
    interCapture,
    responseBytes,
    chunkCount,
    clockUncertaintyMs: summarizeDistribution(measured.map((s) => s.traceValidation!.calibration.uncertaintyMs)),
    maxAbsResidualMs
  } as const
}
