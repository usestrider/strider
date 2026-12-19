import { describe, expect, it } from "vitest"
import {
  classifyReclamationBoundary,
  type DurableBodyArmSample,
  type MemoryCheckpoint,
  parseSmapsRollup,
  type ProcessTreeSnapshot,
  type RawCdpSubcase,
  summarizeDistribution,
  summarizeDurablePairs,
  type TransferRetentionReport,
  validateTransferRetentionReport
} from "../benchmark/transfer-retention-model.ts"

const MIB = 1024 * 1024
const PAYLOAD_BYTES = 4 * MIB

const makeTree = (netAnonBytes: number, rendererAnonBytes = 10 * MIB): ProcessTreeSnapshot => ({
  browser: {
    pid: 100,
    role: "browser",
    rssBytes: 40 * MIB,
    pssBytes: 35 * MIB,
    anonymousBytes: 20 * MIB,
    argv: ["/usr/bin/chromium", "--remote-debugging-pipe"]
  },
  networkService: {
    pid: 101,
    role: "networkService",
    rssBytes: netAnonBytes + 10 * MIB,
    pssBytes: netAnonBytes + 5 * MIB,
    anonymousBytes: netAnonBytes,
    argv: ["/usr/bin/chromium", "--type=utility", "--utility-sub-type=network.mojom.NetworkService"]
  },
  renderers: [{
    pid: 102,
    role: "renderer",
    rssBytes: rendererAnonBytes + 8 * MIB,
    pssBytes: rendererAnonBytes + 4 * MIB,
    anonymousBytes: rendererAnonBytes,
    argv: ["/usr/bin/chromium", "--type=renderer"]
  }],
  totalRendererRssBytes: rendererAnonBytes + 8 * MIB,
  totalRendererPssBytes: rendererAnonBytes + 4 * MIB,
  totalRendererAnonymousBytes: rendererAnonBytes
})

const makeCheckpoint = (label: string, netAnonBytes: number): MemoryCheckpoint => ({
  label,
  nodeBeforeGc: { rss: 80 * MIB, heapTotal: 30 * MIB, heapUsed: 20 * MIB, external: 2 * MIB, arrayBuffers: 1 * MIB },
  nodeAfterGc: { rss: 78 * MIB, heapTotal: 28 * MIB, heapUsed: 16 * MIB, external: 1 * MIB, arrayBuffers: 0 },
  processes: makeTree(netAnonBytes)
})

const makeDurableSamples = (pairs = 20, warmups = 3): Array<DurableBodyArmSample> => {
  const samples: Array<DurableBodyArmSample> = []
  for (let pairIndex = -warmups; pairIndex < pairs; pairIndex++) {
    const order = pairIndex % 2 === 0 ? (["off", "on"] as const) : (["on", "off"] as const)
    for (const [position, mode] of order.entries()) {
      samples.push({
        pairIndex,
        warmup: pairIndex < 0,
        order,
        position: position as 0 | 1,
        mode,
        ms: mode === "off" ? 30 + (pairIndex % 3) : 16 + (pairIndex % 2),
        base64Encoded: true,
        characters: 5592408,
        decodedBytes: PAYLOAD_BYTES
      })
    }
  }
  return samples
}

const makePreResetSubcase = (name: string, resetParams: Record<string, number>): RawCdpSubcase => ({
  name,
  resetParams,
  fetchCount: 15,
  fetchSizeBytes: PAYLOAD_BYTES,
  checkpoints: {
    baseline: makeTree(18 * MIB),
    beforeReset: makeTree(79 * MIB),
    afterReset: makeTree(79 * MIB),
    afterCrossOriginNav: makeTree(79 * MIB)
  },
  networkServiceAnonymousDeltaAfterFetchesBytes: 61 * MIB,
  networkServiceAnonymousDeltaAfterCrossOriginNavBytes: 61 * MIB,
  bodySurvivesAfterCrossOriginNav: true,
  bodyBytesMatched: true,
  getBodyError: null
})

const makeValidReport = (options?: { readonly publicFixed?: boolean }): TransferRetentionReport => {
  const fixed = options?.publicFixed ?? false
  const samples = makeDurableSamples(20, 3)
  const summary = summarizeDurablePairs(samples, 20, 3, PAYLOAD_BYTES)
  const baselineAnon = 18 * MIB
  const pubAfterAnon = fixed ? 18 * MIB : 79 * MIB
  return {
    schemaVersion: 1,
    diagnosticOnly: true,
    status: "completed",
    error: null,
    startedAt: "2026-12-19T00:00:00.000Z",
    finishedAt: "2026-12-19T00:00:20.000Z",
    command: {
      execPath: "/nix/store/node/bin/node",
      execArgv: ["--expose-gc"],
      argv: ["node", "transfer-retention-profile.ts", "/tmp/retention.json"],
      cwd: "/repo"
    },
    provenance: {
      sourceHash: "a".repeat(64),
      browserExecutablePath: "/nix/store/chromium/bin/chromium",
      browserRealPath: "/nix/store/chromium/bin/chromium",
      browserHash: "b".repeat(64),
      browserVersion: "Chromium 155.0.8059.79",
      chromiumPin: "155.0.8059.79",
      nodeVersion: "v24.21.0",
      platform: "linux",
      arch: "x64",
      kernel: "6.12.0",
      cpu: "Test CPU",
      logicalCpus: 8,
      memoryBytes: 16 * 1024 * MIB
    },
    config: {
      durablePairs: 20,
      durableWarmups: 3,
      retentionFetchCount: 15,
      payloadBytes: PAYLOAD_BYTES,
      durableMaxResourceBytes: 10 * MIB,
      durableMaxTotalBytes: 100 * MIB,
      streamTimeoutMs: 3000
    },
    durableGetBody: { samples, summary },
    publicRetention: {
      fetchCount: 15,
      fetchSizeBytes: PAYLOAD_BYTES,
      checkpoints: {
        baseline: makeCheckpoint("baseline", baselineAnon),
        afterScopedCollection: makeCheckpoint("afterScopedCollection", baselineAnon),
        afterUncollectedFetches: makeCheckpoint("afterUncollectedFetches", pubAfterAnon),
        afterCrossOriginNav: makeCheckpoint("afterCrossOriginNav", pubAfterAnon)
      },
      networkServiceAnonymousDeltaAfterFetchesBytes: pubAfterAnon - baselineAnon,
      networkServiceAnonymousDeltaAfterCrossOriginNavBytes: pubAfterAnon - baselineAnon,
      postReleaseStreaming: fixed
        ? { receivedFirstChunk: true, firstChunkText: "first", timedOut: false, elapsedMs: 12.4, error: null }
        : { receivedFirstChunk: false, firstChunkText: null, timedOut: true, elapsedMs: 3001.2, error: null }
    },
    reclamationBoundary: {
      noReset: {
        name: "noReset",
        resetParams: null,
        fetchCount: 15,
        fetchSizeBytes: PAYLOAD_BYTES,
        checkpoints: {
          baseline: makeTree(18 * MIB),
          afterFetches: makeTree(79 * MIB),
          afterCrossOriginNav: makeTree(79 * MIB)
        },
        networkServiceAnonymousDeltaAfterFetchesBytes: 61 * MIB,
        networkServiceAnonymousDeltaAfterCrossOriginNavBytes: 61 * MIB,
        bodySurvivesAfterCrossOriginNav: true,
        bodyBytesMatched: true,
        getBodyError: null
      },
      resetStopsSubsequent: {
        name: "resetStopsSubsequent",
        resetParams: {},
        fetchCount: 15,
        fetchSizeBytes: PAYLOAD_BYTES,
        checkpoints: {
          baseline: makeTree(18 * MIB),
          afterFetches: makeTree(18 * MIB),
          afterCrossOriginNav: makeTree(18 * MIB)
        },
        networkServiceAnonymousDeltaAfterFetchesBytes: 0,
        networkServiceAnonymousDeltaAfterCrossOriginNavBytes: 0,
        bodySurvivesAfterCrossOriginNav: false,
        bodyBytesMatched: false,
        getBodyError: "No resource with given identifier found"
      },
      preResetAlreadyBuffered: {
        empty: makePreResetSubcase("preResetEmpty", {}),
        zero: makePreResetSubcase("preResetZero", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 }),
        one: makePreResetSubcase("preResetOne", { maxTotalBufferSize: 1, maxResourceBufferSize: 1 })
      }
    }
  }
}

describe("transfer retention diagnostic model", () => {
  it("parses Linux smaps_rollup Rss, Pss and Anonymous in bytes and rejects missing fields", () => {
    const parsed = parseSmapsRollup([
      "55aa00000000-7fff00000000 ---p 00000000 00:00 0 [rollup]",
      "Rss:               24576 kB",
      "Pss:               20480 kB",
      "Anonymous:         17920 kB"
    ].join("\n"))
    expect(parsed).toEqual({
      rssBytes: 24576 * 1024,
      pssBytes: 20480 * 1024,
      anonymousBytes: 17920 * 1024
    })
    expect(() => parseSmapsRollup("Rss: 100 kB\nPss: 80 kB\n")).toThrow("Anonymous")
  })

  it("summarizes distributions and rejects empty or non-positive durations", () => {
    expect(summarizeDistribution([10, 20, 30, 40])).toMatchObject({
      count: 4,
      median: 25,
      mean: 25,
      min: 10,
      p95: 40,
      max: 40
    })
    expect(summarizeDistribution([-5, 0, 5], { allowNonPositive: true }).median).toBe(0)
    expect(() => summarizeDistribution([])).toThrow()
    expect(() => summarizeDistribution([0, 1])).toThrow()
    expect(() => summarizeDistribution([Number.NaN])).toThrow()
  })

  it("excludes warmups and enforces alternating order in durable OFF/ON pairs", () => {
    const samples = makeDurableSamples(4, 2)
    // Put extreme values in warmups to verify they are excluded from measured statistics.
    samples[0] = { ...samples[0]!, ms: 999 }
    samples[1] = { ...samples[1]!, ms: 999 }
    const summary = summarizeDurablePairs(samples, 4, 2, PAYLOAD_BYTES)
    expect(summary.pairs).toBe(4)
    expect(summary.off.max).toBeLessThan(100)
    expect(summary.on.max).toBeLessThan(100)
    expect(summary.differenceOffMinusOn.median).toBeGreaterThan(10)
    expect(summary.ratioOnOverOff.ratio).toBeLessThan(0.7)

    const badOrder = makeDurableSamples(4, 2)
    badOrder[4] = { ...badOrder[4]!, mode: "on" }
    expect(() => summarizeDurablePairs(badOrder, 4, 2, PAYLOAD_BYTES)).toThrow("Unexpected mode")

    const badBytes = makeDurableSamples(4, 2)
    badBytes[5] = { ...badBytes[5]!, decodedBytes: PAYLOAD_BYTES - 1 }
    expect(() => summarizeDurablePairs(badBytes, 4, 2, PAYLOAD_BYTES)).toThrow("Decoded byte mismatch")
  })

  it("validates complete baseline and fixed reports and classifies reclamation boundaries", () => {
    const baselineOutcome = validateTransferRetentionReport(makeValidReport({ publicFixed: false }))
    expect(baselineOutcome).toEqual({
      reclamation: {
        stopsSubsequentBuffering: true,
        evictsPreResetBuffers: { empty: false, zero: false, one: false }
      },
      publicRetainedAfterRelease: true,
      publicPostReleaseStreamingWorked: false
    })

    const fixedOutcome = validateTransferRetentionReport(makeValidReport({ publicFixed: true }))
    expect(fixedOutcome).toEqual({
      reclamation: {
        stopsSubsequentBuffering: true,
        evictsPreResetBuffers: { empty: false, zero: false, one: false }
      },
      publicRetainedAfterRelease: false,
      publicPostReleaseStreamingWorked: true
    })
  })

  it("rejects incomplete, un-GC-exposed, or inconsistent reports", () => {
    expect(() => validateTransferRetentionReport({ ...makeValidReport(), status: "running" })).toThrow("not completed")
    const noGc = makeValidReport()
    expect(() => validateTransferRetentionReport({ ...noGc, command: { ...noGc.command, execArgv: [] } })).toThrow(
      "--expose-gc"
    )

    const badDelta = makeValidReport()
    expect(() =>
      validateTransferRetentionReport({
        ...badDelta,
        publicRetention: {
          ...badDelta.publicRetention!,
          networkServiceAnonymousDeltaAfterFetchesBytes: 123
        }
      })
    ).toThrow("delta mismatch")

    const badSurvive = makeValidReport()
    expect(() =>
      classifyReclamationBoundary({
        ...badSurvive.reclamationBoundary!,
        resetStopsSubsequent: {
          ...badSurvive.reclamationBoundary!.resetStopsSubsequent,
          bodySurvivesAfterCrossOriginNav: false,
          getBodyError: null
        }
      })
    ).toThrow("getBodyError")

    const noRenderers = makeValidReport()
    expect(() =>
      validateTransferRetentionReport({
        ...noRenderers,
        publicRetention: {
          ...noRenderers.publicRetention!,
          checkpoints: {
            ...noRenderers.publicRetention!.checkpoints,
            baseline: {
              ...noRenderers.publicRetention!.checkpoints.baseline,
              processes: {
                ...noRenderers.publicRetention!.checkpoints.baseline.processes,
                renderers: [],
                totalRendererRssBytes: 0,
                totalRendererPssBytes: 0,
                totalRendererAnonymousBytes: 0
              }
            }
          }
        }
      })
    ).toThrow("renderer process")

    const badControl = makeValidReport()
    expect(() =>
      classifyReclamationBoundary({
        ...badControl.reclamationBoundary!,
        noReset: {
          ...badControl.reclamationBoundary!.noReset,
          bodySurvivesAfterCrossOriginNav: false,
          bodyBytesMatched: false,
          getBodyError: "missing"
        }
      })
    ).toThrow("Control noReset")
  })
})
