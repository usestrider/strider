import * as fs from "node:fs"
import * as path from "node:path"
import { describe, expect, it } from "vitest"
import {
  attributeSample,
  calibrateClock,
  compareObserverOverhead,
  type NativeTraceDocument,
  summarizeCaseAttribution,
  summarizeDistribution,
  validateNativeTrace
} from "../benchmark/screenshot-profile-model.ts"

const makeBaseTrace = (): NativeTraceDocument => ({
  metadata: {
    "clock-domain": "LINUX_CLOCK_MONOTONIC",
    trace_processor_stats: {
      traced_buf: [{ bytes_overwritten: 0, chunks_discarded: 0, abi_violations: 0, patches_failed: 0 }]
    }
  },
  traceEvents: [
    { ph: "M", name: "process_name", pid: 100, args: { name: "Browser" } },
    { ph: "M", name: "process_name", pid: 200, args: { name: "GPU Process" } },
    // Calibration ping 900000001: host [10.0, 10.2], native 1_010_100 us -> offset in [-1000.1, -999.9]
    {
      name: "DevToolsSession::HandleCommand in Browser",
      ph: "X",
      cat: "devtools",
      pid: 100,
      ts: 1_010_100,
      dur: 20,
      args: { call_id: 900_000_001, method: "Browser.getVersion" }
    },
    // Capture command id=29: host send=20.0, native HandleCommand=1_020_050 us
    {
      name: "DevToolsSession::HandleCommand in Browser",
      ph: "X",
      cat: "devtools",
      pid: 100,
      ts: 1_020_050,
      dur: 80,
      args: { call_id: 29, method: "Page.captureScreenshot" }
    },
    // Browser CopyOutputRequest begin at +30.0 ms (1_050_050 us)
    { name: "CopyOutputRequest", ph: "b", cat: "viz", pid: 100, ts: 1_050_050, id2: { local: "0x1" } },
    // GPU CopyOutputRequest begin at +30.1 ms, Surface::RequestCopyOfOutput at +30.5 ms, GPU end at +31.8 ms
    { name: "CopyOutputRequest", ph: "b", cat: "viz", pid: 200, ts: 1_050_150, id2: { local: "0x2" } },
    { name: "Surface::RequestCopyOfOutput", ph: "X", cat: "viz", pid: 200, ts: 1_050_550, dur: 3 },
    { name: "CopyOutputRequest", ph: "e", cat: "viz", pid: 200, ts: 1_051_850, id2: { local: "0x2" } },
    // EncodeBitmapAsPngSlow at +33.0 ms (1_053_050 us), dur=4.0 ms (4000 us) -> end at 1_057_050 us (+37.0 ms)
    { name: "EncodeBitmapAsPngSlow", ph: "X", cat: "devtools", pid: 100, ts: 1_053_050, dur: 4_000 },
    // Post-sample calibration ping 900000002: host [64.0, 64.2], native 1_064_100 us
    {
      name: "DevToolsSession::HandleCommand in Browser",
      ph: "X",
      cat: "devtools",
      pid: 100,
      ts: 1_064_100,
      dur: 20,
      args: { call_id: 900_000_002, method: "Browser.getVersion" }
    }
  ]
})

const makeBaseInput = () => ({
  caseName: "screenshot",
  index: 0,
  warmup: false,
  mode: "trace" as const,
  sampleStartAt: 15,
  sampleEndAt: 62,
  commands: [
    {
      id: 28,
      phase: "Page.getLayoutMetrics",
      method: "Page.getLayoutMetrics",
      sendAt: 16,
      recvAt: 17,
      responseBytes: 500
    },
    {
      id: 29,
      phase: "Page.captureScreenshot",
      method: "Page.captureScreenshot",
      sendAt: 20,
      recvAt: 59,
      responseBytes: 12_000
    },
    {
      id: 30,
      phase: "engine.unstyle",
      method: "Runtime.callFunctionOn",
      sendAt: 60.5,
      recvAt: 61.5,
      responseBytes: 200
    }
  ],
  pipeFrames: [
    {
      replyId: 29,
      firstChunkAt: 57.5,
      lastChunkAt: 58.5,
      chunkCount: 3,
      byteLength: 12_000,
      utf8DecodeStart: 58.6,
      utf8DecodeEnd: 58.9,
      utf8DecodeMs: 0.3
    }
  ],
  parses: [
    { replyId: 29, parseStart: 59.0, parseEnd: 59.4, parseMs: 0.4, textLength: 12_000 }
  ],
  base64Decodes: [
    { method: "Page.captureScreenshot", start: 59.6, end: 60.2, ms: 0.6, inputChars: 11_900, decodedBytes: 8_925 }
  ],
  calibrationPings: [
    { id: 900_000_001, method: "Browser.getVersion", sendAt: 10.0, recvAt: 10.2 },
    { id: 900_000_002, method: "Browser.getVersion", sendAt: 64.0, recvAt: 64.2 }
  ],
  nativeTrace: makeBaseTrace(),
  tracingComplete: { dataLossOccurred: false, stream: "1" },
  minCalibrationMatches: 2
})

describe("screenshot profile native trace validation", () => {
  it("accepts complete LINUX_CLOCK_MONOTONIC traces with zero data loss", () => {
    const validated = validateNativeTrace(makeBaseTrace(), { dataLossOccurred: false, stream: "1" })
    expect(validated.clockDomain).toBe("LINUX_CLOCK_MONOTONIC")
    expect(validated.dataLossOccurred).toBe(false)
    expect(validated.events).toBeGreaterThan(0)
  })

  it("rejects dataLossOccurred=true, wrong clock domain, missing buffer stats, and loss/corrupt counters", () => {
    expect(() => validateNativeTrace(makeBaseTrace(), { dataLossOccurred: true, stream: "1" })).toThrow(
      /dataLossOccurred/
    )
    expect(() => validateNativeTrace({ ...makeBaseTrace(), traceEvents: [] }, { dataLossOccurred: false })).toThrow(
      /Empty/
    )
    const badClock = structuredClone(makeBaseTrace()) as {
      metadata: { "clock-domain": string }
      traceEvents: NativeTraceDocument["traceEvents"]
    }
    badClock.metadata["clock-domain"] = "UNKNOWN"
    expect(() => validateNativeTrace(badClock, { dataLossOccurred: false })).toThrow(/clock-domain/)

    for (const counter of ["bytes_overwritten", "chunks_discarded", "abi_violations", "patches_failed"]) {
      const corrupted = structuredClone(makeBaseTrace()) as {
        metadata: { "clock-domain": string; trace_processor_stats: { traced_buf: Array<Record<string, number>> } }
        traceEvents: NativeTraceDocument["traceEvents"]
      }
      corrupted.metadata.trace_processor_stats.traced_buf[0]![counter] = 1
      expect(() => validateNativeTrace(corrupted, { dataLossOccurred: false }), counter).toThrow(/data loss/)
    }
  })

  it("rejects inconsistent clock alignment bounds and missing calibration pings", () => {
    const trace = makeBaseTrace()
    const badTrace = structuredClone(trace) as { traceEvents: Array<{ args?: Record<string, unknown>; ts?: number }> }
    // Move second ping backward by 50ms so causal intervals do not intersect
    const ping2 = badTrace.traceEvents.find((e) => e.args?.["call_id"] === 900_000_002)!
    ping2.ts = 1_014_100
    expect(() =>
      calibrateClock(
        badTrace.traceEvents,
        [
          { id: 900_000_001, method: "Browser.getVersion", sendAt: 10.0, recvAt: 10.2 },
          { id: 900_000_002, method: "Browser.getVersion", sendAt: 64.0, recvAt: 64.2 }
        ],
        new Set([900_000_001, 900_000_002]),
        2
      )
    ).toThrow(/Inconsistent native\/host clock bounds/)

    expect(() =>
      calibrateClock(
        trace.traceEvents,
        [{ id: 900_000_001, method: "Browser.getVersion", sendAt: 10.0, recvAt: 10.2 }],
        new Set([900_000_001]),
        2
      )
    ).toThrow(/at least 2 matched calibration pings/)
  })
})

describe("screenshot pipeline attribution", () => {
  it("attributes full single-capture pipeline with exact SyncSubSplit and zero unresolved residual", () => {
    const result = attributeSample(makeBaseInput())
    expect(result.wallMs).toBeCloseTo(47, 6)
    expect(result.totals.preCaptureMs).toBeCloseTo(5, 6)
    expect(result.totals.syncAndReadbackMs).toBeCloseTo(33.0, 6)
    expect(result.totals.browserPreCopyMs).toBeCloseTo(30.0, 6)
    expect(result.totals.vizSurfaceDrawWaitMs).toBeCloseTo(0.5, 6)
    expect(result.totals.totalSyncWaitMs).toBeCloseTo(30.5, 6)
    expect(result.totals.vizCopyReadbackMs).toBeCloseTo(1.3, 6)
    expect(result.totals.vizResultTransferMs).toBeCloseTo(1.2, 6)
    expect(result.totals.encodePngMs).toBeCloseTo(4.0, 6)
    expect(result.totals.pipeStreamMs).toBeCloseTo(1.0, 6)
    expect(result.totals.utf8DecodeMs).toBeCloseTo(0.3, 6)
    expect(result.totals.jsonParseMs).toBeCloseTo(0.4, 6)
    expect(result.totals.base64DecodeMs).toBeCloseTo(0.6, 6)
    expect(result.totals.hostGlueMs).toBeCloseTo(0.4, 6)
    expect(result.totals.postCaptureMs).toBeCloseTo(1.8, 6)
    expect(Math.abs(result.totals.unresolvedResidualMs)).toBeLessThan(1e-9)
    expect(result.traceValidation?.calibration.uncertaintyMs).toBeCloseTo(0.15, 6)
    expect(result.captures[0]!.native!.dispatchMs.min).toBeGreaterThanOrEqual(-1e-9)
    expect(result.captures[0]!.native!.postEncodeToFirstChunkMs.min).toBeCloseTo(0.35, 6)
    expect(result.captures[0]!.native!.postEncodeToFirstChunkMs.max).toBeCloseTo(0.50, 6)
  })

  it("preserves signed clock bounds when the post-encode midpoint is negative", () => {
    const input = makeBaseInput()
    input.pipeFrames[0]!.firstChunkAt = 57.02
    const summary = summarizeCaseAttribution([attributeSample(input)])
    expect(summary.mode).toBe("trace")
    if (summary.mode !== "trace") throw new Error("Expected a trace summary")
    expect(summary.dispatchMin.median).toBeCloseTo(0, 6)
    expect(summary.dispatchMax.median).toBeCloseTo(0.15, 6)
    expect(summary.postEncodeToFirstChunkMin.median).toBeCloseTo(-0.13, 6)
    expect(summary.postEncodeToFirstChunkMid.median).toBeCloseTo(-0.055, 6)
    expect(summary.postEncodeToFirstChunkMax.median).toBeCloseTo(0.02, 6)
  })

  it("explicitly marks syncSubSplit unavailable instead of guessing when Viz CopyOutputRequest events are absent", () => {
    const input = makeBaseInput()
    const stripped: NativeTraceDocument = {
      ...input.nativeTrace,
      traceEvents: input.nativeTrace.traceEvents.filter((e) => e.name !== "Surface::RequestCopyOfOutput")
    }
    const result = attributeSample({ ...input, nativeTrace: stripped })
    expect(result.captures[0]!.native!.syncSubSplit.available).toBe(false)
    expect(result.totals.syncAndReadbackMs).toBeCloseTo(33.0, 6)
    expect(result.totals.browserPreCopyMs).toBeNull()
    expect(Math.abs(result.totals.unresolvedResidualMs)).toBeLessThan(1e-9)
  })

  it("rejects missing required spans, bad timestamps, and missing host hook records", () => {
    const noEncode = makeBaseInput()
    expect(() =>
      attributeSample({
        ...noEncode,
        nativeTrace: {
          ...noEncode.nativeTrace,
          traceEvents: noEncode.nativeTrace.traceEvents.filter((e) => e.name !== "EncodeBitmapAsPngSlow")
        }
      })
    ).toThrow(/EncodeBitmapAsPngSlow/)

    const noHandler = makeBaseInput()
    expect(() =>
      attributeSample({
        ...noHandler,
        nativeTrace: {
          ...noHandler.nativeTrace,
          traceEvents: noHandler.nativeTrace.traceEvents.filter(
            (e) => !(e.name === "DevToolsSession::HandleCommand in Browser" && e.args?.["call_id"] === 29)
          )
        }
      })
    ).toThrow(/HandleCommand/)

    const noPipeFrame = makeBaseInput()
    expect(() => attributeSample({ ...noPipeFrame, pipeFrames: [] })).toThrow(/pipe frame/)

    const noParse = makeBaseInput()
    expect(() => attributeSample({ ...noParse, parses: [] })).toThrow(/JSON\.parse/)

    const noBase64 = makeBaseInput()
    expect(() => attributeSample({ ...noBase64, base64Decodes: [] })).toThrow(/base64/)

    const badOrder = makeBaseInput()
    badOrder.pipeFrames[0]!.firstChunkAt = 19.0 // before sendAt=20
    expect(() => attributeSample(badOrder)).toThrow(/Non-monotonic/)
  })

  it("attributes multi-capture batches (screenshot-repeated) and conserves inter-capture gaps", () => {
    const base = makeBaseTrace()
    const multiTrace: NativeTraceDocument = {
      ...base,
      traceEvents: [
        ...base.traceEvents.filter((e) => e.args?.["call_id"] !== 900_000_002),
        {
          name: "DevToolsSession::HandleCommand in Browser",
          ph: "X",
          cat: "devtools",
          pid: 100,
          ts: 1_070_050,
          dur: 70,
          args: { call_id: 35, method: "Page.captureScreenshot" }
        },
        { name: "CopyOutputRequest", ph: "b", cat: "viz", pid: 100, ts: 1_080_050, id2: { local: "0x3" } },
        { name: "CopyOutputRequest", ph: "b", cat: "viz", pid: 200, ts: 1_080_150, id2: { local: "0x4" } },
        { name: "Surface::RequestCopyOfOutput", ph: "X", cat: "viz", pid: 200, ts: 1_080_450, dur: 2 },
        { name: "CopyOutputRequest", ph: "e", cat: "viz", pid: 200, ts: 1_081_450, id2: { local: "0x4" } },
        { name: "EncodeBitmapAsPngSlow", ph: "X", cat: "devtools", pid: 100, ts: 1_082_050, dur: 3_500 },
        {
          name: "DevToolsSession::HandleCommand in Browser",
          ph: "X",
          cat: "devtools",
          pid: 100,
          ts: 1_100_100,
          dur: 20,
          args: { call_id: 900_000_002, method: "Browser.getVersion" }
        }
      ]
    }
    const result = attributeSample({
      caseName: "screenshot-repeated",
      index: 0,
      warmup: false,
      mode: "trace",
      sampleStartAt: 15,
      sampleEndAt: 92,
      commands: [
        {
          id: 29,
          phase: "Page.captureScreenshot",
          method: "Page.captureScreenshot",
          sendAt: 20,
          recvAt: 59,
          responseBytes: 12_000
        },
        {
          id: 34,
          phase: "Page.getLayoutMetrics",
          method: "Page.getLayoutMetrics",
          sendAt: 68,
          recvAt: 69,
          responseBytes: 500
        },
        {
          id: 35,
          phase: "Page.captureScreenshot",
          method: "Page.captureScreenshot",
          sendAt: 70,
          recvAt: 87,
          responseBytes: 12_000
        }
      ],
      pipeFrames: [
        {
          replyId: 29,
          firstChunkAt: 57.5,
          lastChunkAt: 58.5,
          chunkCount: 2,
          byteLength: 12_000,
          utf8DecodeStart: 58.6,
          utf8DecodeEnd: 58.9,
          utf8DecodeMs: 0.3
        },
        {
          replyId: 35,
          firstChunkAt: 86.0,
          lastChunkAt: 86.4,
          chunkCount: 2,
          byteLength: 12_000,
          utf8DecodeStart: 86.5,
          utf8DecodeEnd: 86.7,
          utf8DecodeMs: 0.2
        }
      ],
      parses: [
        { replyId: 29, parseStart: 59.0, parseEnd: 59.4, parseMs: 0.4, textLength: 12_000 },
        { replyId: 35, parseStart: 86.8, parseEnd: 87.1, parseMs: 0.3, textLength: 12_000 }
      ],
      base64Decodes: [
        { method: "Page.captureScreenshot", start: 59.6, end: 60.2, ms: 0.6, inputChars: 11_900, decodedBytes: 8_925 },
        { method: "Page.captureScreenshot", start: 87.3, end: 87.8, ms: 0.5, inputChars: 11_900, decodedBytes: 8_925 }
      ],
      calibrationPings: [
        { id: 900_000_001, method: "Browser.getVersion", sendAt: 10.0, recvAt: 10.2 },
        { id: 900_000_002, method: "Browser.getVersion", sendAt: 100.0, recvAt: 100.2 }
      ],
      nativeTrace: multiTrace,
      tracingComplete: { dataLossOccurred: false, stream: "1" },
      minCalibrationMatches: 2
    })
    expect(result.captures).toHaveLength(2)
    expect(result.interCommands).toEqual([{ phase: "Page.getLayoutMetrics", ms: 1 }])
    expect(result.totals.syncAndReadbackMs).toBeCloseTo(33.0 + 12.0, 6)
    expect(result.totals.encodePngMs).toBeCloseTo(4.0 + 3.5, 6)
    expect(result.totals.interCaptureMs).toBeCloseTo(70 - 60.2, 6)
    expect(Math.abs(result.totals.unresolvedResidualMs)).toBeLessThan(1e-9)

    const summary = summarizeCaseAttribution([result])
    expect(summary.count).toBe(1)
    expect(summary.maxAbsResidualMs).toBeLessThan(1e-9)
  })

  it("quantifies observer overhead across uninstrumented, wire, and trace modes", () => {
    const comparison = compareObserverOverhead({
      uninstrumented: { screenshot: [40, 42, 44] },
      wire: { screenshot: [41, 43, 45] },
      trace: { screenshot: [45, 48, 51] }
    })
    expect(comparison).toHaveLength(1)
    const row = comparison[0]!
    expect(row.uninstrumented.median).toBe(42)
    expect(row.wireOverhead?.medianMs).toBeCloseTo(1, 6)
    expect(row.traceOverhead?.medianMs).toBeCloseTo(6, 6)
    expect(row.traceVsWireOverhead?.medianMs).toBeCloseTo(5, 6)
    expect(summarizeDistribution([0, 1, 2]).min).toBe(0)
    expect(() => summarizeDistribution([-0.1])).toThrow()
  })

  it("keeps all loader hook anchors unique in the current browser sources", () => {
    const root = path.resolve(import.meta.dirname, "../../..")
    const check = (relativePath: string, anchors: ReadonlyArray<string>) => {
      const source = fs.readFileSync(path.join(root, relativePath), "utf8")
      for (const anchor of anchors) {
        expect(source.split(anchor).length - 1, `${relativePath}: ${anchor}`).toBe(1)
      }
    }
    check("packages/browser/src/protocol/Transport.ts", [
      "let size = 0",
      "const total = size + last.length",
      "return decoder.decode(bytes)",
      "let start = 0",
      "emit(decode(chunk.subarray(start, end)))",
      "pieces.push(chunk.slice(start))"
    ])
    check("packages/browser/src/internal/protocolClient.ts", [
      "envelope = JSON.parse(message)"
    ])
    check("packages/browser/src/internal/adapterKit.ts", [
      "export const decodeBase64 = (text: string, method: string): Effect.Effect<Uint8Array, Adapter.AdapterError> => {\n  const decoded = Encoding.decode(text)"
    ])
  })
})
