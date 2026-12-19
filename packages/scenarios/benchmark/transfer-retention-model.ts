import * as assert from "node:assert/strict"
import { pairedInterval } from "../src/benchmarks/paired.ts"

export interface ProcessSmaps {
  readonly pid: number
  readonly role: "browser" | "networkService" | "renderer"
  readonly rssBytes: number
  readonly pssBytes: number
  readonly anonymousBytes: number
  readonly argv: ReadonlyArray<string>
}

export interface ProcessTreeSnapshot {
  readonly browser: ProcessSmaps
  readonly networkService: ProcessSmaps
  readonly renderers: ReadonlyArray<ProcessSmaps>
  readonly totalRendererRssBytes: number
  readonly totalRendererPssBytes: number
  readonly totalRendererAnonymousBytes: number
}

export interface NodeMemorySnapshot {
  readonly rss: number
  readonly heapTotal: number
  readonly heapUsed: number
  readonly external: number
  readonly arrayBuffers: number
}

export interface MemoryCheckpoint {
  readonly label: string
  readonly nodeBeforeGc: NodeMemorySnapshot
  readonly nodeAfterGc: NodeMemorySnapshot
  readonly processes: ProcessTreeSnapshot
}

export interface DurableBodyArmSample {
  readonly pairIndex: number
  readonly warmup: boolean
  readonly order: readonly ["off", "on"] | readonly ["on", "off"]
  readonly position: 0 | 1
  readonly mode: "off" | "on"
  readonly ms: number
  readonly base64Encoded: boolean
  readonly characters: number
  readonly decodedBytes: number
}

export interface DistributionStats {
  readonly count: number
  readonly median: number
  readonly mean: number
  readonly sd: number
  readonly min: number
  readonly p95: number
  readonly max: number
}

export interface PairedComparisonStats {
  readonly pairs: number
  readonly off: DistributionStats
  readonly on: DistributionStats
  readonly differenceOffMinusOn: DistributionStats
  readonly ratioOnOverOff: ReturnType<typeof pairedInterval>
}

export interface StreamingCheckResult {
  readonly receivedFirstChunk: boolean
  readonly firstChunkText: string | null
  readonly timedOut: boolean
  readonly elapsedMs: number
  readonly error: string | null
}

export interface PublicRetentionExperiment {
  readonly fetchCount: number
  readonly fetchSizeBytes: number
  readonly checkpoints: {
    readonly baseline: MemoryCheckpoint
    readonly afterScopedCollection: MemoryCheckpoint
    readonly afterUncollectedFetches: MemoryCheckpoint
    readonly afterCrossOriginNav: MemoryCheckpoint
  }
  readonly networkServiceAnonymousDeltaAfterFetchesBytes: number
  readonly networkServiceAnonymousDeltaAfterCrossOriginNavBytes: number
  readonly postReleaseStreaming: StreamingCheckResult
}

export interface RawCdpSubcase {
  readonly name: string
  readonly resetParams: Readonly<Record<string, number>> | null
  readonly fetchCount: number
  readonly fetchSizeBytes: number
  readonly checkpoints: Readonly<Record<string, ProcessTreeSnapshot>>
  readonly networkServiceAnonymousDeltaAfterFetchesBytes: number
  readonly networkServiceAnonymousDeltaAfterCrossOriginNavBytes: number
  readonly bodySurvivesAfterCrossOriginNav: boolean
  readonly bodyBytesMatched: boolean
  readonly getBodyError: string | null
}

export interface ReclamationBoundaryExperiment {
  readonly noReset: RawCdpSubcase
  readonly resetStopsSubsequent: RawCdpSubcase
  readonly preResetAlreadyBuffered: {
    readonly empty: RawCdpSubcase
    readonly zero: RawCdpSubcase
    readonly one: RawCdpSubcase
  }
}

export interface TransferRetentionReport {
  readonly schemaVersion: 1
  readonly diagnosticOnly: true
  readonly status: "running" | "completed" | "failed"
  readonly error: string | null
  readonly startedAt: string
  readonly finishedAt: string | null
  readonly command: {
    readonly execPath: string
    readonly execArgv: ReadonlyArray<string>
    readonly argv: ReadonlyArray<string>
    readonly cwd: string
  }
  readonly provenance: {
    readonly sourceHash: string
    readonly browserExecutablePath: string
    readonly browserRealPath: string
    readonly browserHash: string
    readonly browserVersion: string
    readonly chromiumPin: string
    readonly nodeVersion: string
    readonly platform: string
    readonly arch: string
    readonly kernel: string
    readonly cpu: string | undefined
    readonly logicalCpus: number
    readonly memoryBytes: number
  }
  readonly config: {
    readonly durablePairs: number
    readonly durableWarmups: number
    readonly retentionFetchCount: number
    readonly payloadBytes: number
    readonly durableMaxResourceBytes: number
    readonly durableMaxTotalBytes: number
    readonly streamTimeoutMs: number
  }
  readonly durableGetBody: {
    readonly samples: ReadonlyArray<DurableBodyArmSample>
    readonly summary: PairedComparisonStats | null
  }
  readonly publicRetention: PublicRetentionExperiment | null
  readonly reclamationBoundary: ReclamationBoundaryExperiment | null
}

export interface ReclamationClassification {
  readonly stopsSubsequentBuffering: boolean
  readonly evictsPreResetBuffers: {
    readonly empty: boolean
    readonly zero: boolean
    readonly one: boolean
  }
}

export interface ValidationOutcome {
  readonly reclamation: ReclamationClassification
  readonly publicRetainedAfterRelease: boolean
  readonly publicPostReleaseStreamingWorked: boolean
}

const RETENTION_THRESHOLD_RATIO = 0.5

export const parseSmapsRollup = (
  text: string
): { readonly rssBytes: number; readonly pssBytes: number; readonly anonymousBytes: number } => {
  const fields = new Map<string, number>()
  for (const line of text.split(/\r?\n/)) {
    const match = /^(Rss|Pss|Anonymous):\s+(\d+)\s+kB\s*$/.exec(line)
    if (match) fields.set(match[1]!, Number(match[2]!) * 1024)
  }
  const rssBytes = fields.get("Rss")
  const pssBytes = fields.get("Pss")
  const anonymousBytes = fields.get("Anonymous")
  assert.ok(rssBytes !== undefined && Number.isSafeInteger(rssBytes), "Missing Rss in smaps_rollup")
  assert.ok(pssBytes !== undefined && Number.isSafeInteger(pssBytes), "Missing Pss in smaps_rollup")
  assert.ok(anonymousBytes !== undefined && Number.isSafeInteger(anonymousBytes), "Missing Anonymous in smaps_rollup")
  return { rssBytes, pssBytes, anonymousBytes }
}

export const summarizeDistribution = (
  values: ReadonlyArray<number>,
  options?: { readonly allowNonPositive?: boolean }
): DistributionStats => {
  assert.ok(values.length > 0, "Distribution requires at least one value")
  for (const value of values) {
    assert.ok(Number.isFinite(value), "Distribution values must be finite")
    if (!options?.allowNonPositive) assert.ok(value > 0, "Duration values must be positive")
  }
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  const sd = values.length < 2
    ? 0
    : Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1))
  return {
    count: values.length,
    median,
    mean,
    sd,
    min: sorted[0]!,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1]!,
    max: sorted[sorted.length - 1]!
  }
}

export const summarizeDurablePairs = (
  samples: ReadonlyArray<DurableBodyArmSample>,
  expectedMeasuredPairs: number,
  expectedWarmups: number,
  expectedPayloadBytes: number
): PairedComparisonStats => {
  assert.ok(
    Number.isSafeInteger(expectedMeasuredPairs) && expectedMeasuredPairs >= 2,
    "expectedMeasuredPairs must be an integer >= 2"
  )
  assert.ok(
    Number.isSafeInteger(expectedWarmups) && expectedWarmups >= 0,
    "expectedWarmups must be a nonnegative integer"
  )
  const expectedTotalPairs = expectedMeasuredPairs + expectedWarmups
  assert.equal(
    samples.length,
    expectedTotalPairs * 2,
    `Expected ${expectedTotalPairs * 2} durable arm samples, got ${samples.length}`
  )
  const off: Array<number> = []
  const on: Array<number> = []
  const diff: Array<number> = []
  for (let pairOffset = 0; pairOffset < expectedTotalPairs; pairOffset++) {
    const pairIndex = pairOffset - expectedWarmups
    const isWarmup = pairIndex < 0
    const expectedOrder = pairIndex % 2 === 0 ? (["off", "on"] as const) : (["on", "off"] as const)
    const first = samples[pairOffset * 2]!
    const second = samples[pairOffset * 2 + 1]!
    for (const [position, sample] of ([first, second] as const).entries()) {
      assert.equal(sample.pairIndex, pairIndex, `Unexpected pairIndex at sample ${pairOffset * 2 + position}`)
      assert.equal(sample.warmup, isWarmup, `Unexpected warmup flag at pair ${pairIndex}`)
      assert.deepEqual(sample.order, expectedOrder, `Unexpected alternating order at pair ${pairIndex}`)
      assert.equal(sample.position, position, `Unexpected position at pair ${pairIndex}`)
      assert.equal(sample.mode, expectedOrder[position], `Unexpected mode at pair ${pairIndex}`)
      assert.ok(Number.isFinite(sample.ms) && sample.ms > 0, `Invalid timing at pair ${pairIndex}`)
      assert.equal(sample.decodedBytes, expectedPayloadBytes, `Decoded byte mismatch at pair ${pairIndex}`)
      assert.ok(
        Number.isSafeInteger(sample.characters) && sample.characters > 0,
        `Invalid characters at pair ${pairIndex}`
      )
    }
    if (!isWarmup) {
      const offSample = first.mode === "off" ? first : second
      const onSample = first.mode === "on" ? first : second
      off.push(offSample.ms)
      on.push(onSample.ms)
      diff.push(offSample.ms - onSample.ms)
    }
  }
  return {
    pairs: expectedMeasuredPairs,
    off: summarizeDistribution(off),
    on: summarizeDistribution(on),
    differenceOffMinusOn: summarizeDistribution(diff, { allowNonPositive: true }),
    ratioOnOverOff: pairedInterval(on, off)
  }
}

const validateProcessSmaps = (entry: ProcessSmaps, expectedRole: ProcessSmaps["role"]) => {
  assert.equal(entry.role, expectedRole)
  assert.ok(Number.isSafeInteger(entry.pid) && entry.pid > 0, `Invalid PID for ${expectedRole}`)
  for (const metric of [entry.rssBytes, entry.pssBytes, entry.anonymousBytes]) {
    assert.ok(Number.isSafeInteger(metric) && metric > 0, `Non-positive memory metric for ${expectedRole}`)
  }
  assert.ok(entry.argv.length > 0, `Missing argv for ${expectedRole}`)
}

const validateProcessTree = (tree: ProcessTreeSnapshot) => {
  validateProcessSmaps(tree.browser, "browser")
  validateProcessSmaps(tree.networkService, "networkService")
  assert.ok(tree.renderers.length >= 1, "Expected at least one renderer process in snapshot")
  let rss = 0
  let pss = 0
  let anon = 0
  for (const renderer of tree.renderers) {
    validateProcessSmaps(renderer, "renderer")
    rss += renderer.rssBytes
    pss += renderer.pssBytes
    anon += renderer.anonymousBytes
  }
  assert.equal(tree.totalRendererRssBytes, rss, "totalRendererRssBytes mismatch")
  assert.equal(tree.totalRendererPssBytes, pss, "totalRendererPssBytes mismatch")
  assert.equal(tree.totalRendererAnonymousBytes, anon, "totalRendererAnonymousBytes mismatch")
}

const validateNodeMemory = (mem: NodeMemorySnapshot) => {
  for (const value of [mem.rss, mem.heapTotal, mem.heapUsed, mem.external, mem.arrayBuffers]) {
    assert.ok(Number.isSafeInteger(value) && value >= 0, "Invalid Node memory metric")
  }
  assert.ok(mem.rss > 0 && mem.heapTotal > 0 && mem.heapUsed > 0, "Node rss/heap metrics must be positive")
}

const validateCheckpoint = (checkpoint: MemoryCheckpoint, expectedLabel: string) => {
  assert.equal(checkpoint.label, expectedLabel)
  validateNodeMemory(checkpoint.nodeBeforeGc)
  validateNodeMemory(checkpoint.nodeAfterGc)
  validateProcessTree(checkpoint.processes)
}

const validateRawCdpSubcase = (subcase: RawCdpSubcase, requiredCheckpoints: ReadonlyArray<string>) => {
  assert.ok(subcase.fetchCount > 0 && subcase.fetchSizeBytes > 0)
  for (const label of requiredCheckpoints) {
    const tree = subcase.checkpoints[label]
    assert.ok(tree !== undefined, `Missing checkpoint ${label} in ${subcase.name}`)
    validateProcessTree(tree)
  }
  const baseline = subcase.checkpoints["baseline"]!
  const afterFetchesKey = subcase.checkpoints["afterFetches"] !== undefined ? "afterFetches" : "beforeReset"
  const afterFetches = subcase.checkpoints[afterFetchesKey]!
  const afterNav = subcase.checkpoints["afterCrossOriginNav"]!
  assert.equal(
    subcase.networkServiceAnonymousDeltaAfterFetchesBytes,
    afterFetches.networkService.anonymousBytes - baseline.networkService.anonymousBytes,
    `Delta after fetches mismatch in ${subcase.name}`
  )
  assert.equal(
    subcase.networkServiceAnonymousDeltaAfterCrossOriginNavBytes,
    afterNav.networkService.anonymousBytes - baseline.networkService.anonymousBytes,
    `Delta after cross-origin nav mismatch in ${subcase.name}`
  )
  if (subcase.bodySurvivesAfterCrossOriginNav) {
    assert.equal(subcase.bodyBytesMatched, true, `Surviving body must match expected bytes in ${subcase.name}`)
    assert.equal(subcase.getBodyError, null, `Surviving body must not have getBodyError in ${subcase.name}`)
  } else {
    assert.equal(subcase.bodyBytesMatched, false, `Non-surviving body cannot report matched bytes in ${subcase.name}`)
    assert.ok(
      typeof subcase.getBodyError === "string" && subcase.getBodyError.length > 0,
      `Non-surviving body must record getBodyError in ${subcase.name}`
    )
  }
}

export const classifyReclamationBoundary = (
  boundary: ReclamationBoundaryExperiment
): ReclamationClassification => {
  validateRawCdpSubcase(boundary.noReset, ["baseline", "afterFetches", "afterCrossOriginNav"])
  validateRawCdpSubcase(boundary.resetStopsSubsequent, ["baseline", "afterFetches", "afterCrossOriginNav"])
  for (const variant of ["empty", "zero", "one"] as const) {
    validateRawCdpSubcase(boundary.preResetAlreadyBuffered[variant], [
      "baseline",
      "beforeReset",
      "afterReset",
      "afterCrossOriginNav"
    ])
  }
  const totalBytes = boundary.noReset.fetchCount * boundary.noReset.fetchSizeBytes
  const retainedThreshold = totalBytes * RETENTION_THRESHOLD_RATIO
  assert.equal(
    boundary.noReset.bodySurvivesAfterCrossOriginNav,
    true,
    "Control noReset must retain bodies across cross-origin navigation"
  )
  assert.ok(
    boundary.noReset.networkServiceAnonymousDeltaAfterCrossOriginNavBytes >= retainedThreshold,
    "Control noReset must show NetworkService anonymous memory retention"
  )
  const stopsSubsequentBuffering = !boundary.resetStopsSubsequent.bodySurvivesAfterCrossOriginNav &&
    boundary.resetStopsSubsequent.networkServiceAnonymousDeltaAfterCrossOriginNavBytes < retainedThreshold
  const evicted = (subcase: RawCdpSubcase) => {
    const baseline = subcase.checkpoints["baseline"]!.networkService.anonymousBytes
    const afterResetDelta = subcase.checkpoints["afterReset"]!.networkService.anonymousBytes - baseline
    return (
      !subcase.bodySurvivesAfterCrossOriginNav &&
      afterResetDelta < retainedThreshold &&
      subcase.networkServiceAnonymousDeltaAfterCrossOriginNavBytes < retainedThreshold
    )
  }
  return {
    stopsSubsequentBuffering,
    evictsPreResetBuffers: {
      empty: evicted(boundary.preResetAlreadyBuffered.empty),
      zero: evicted(boundary.preResetAlreadyBuffered.zero),
      one: evicted(boundary.preResetAlreadyBuffered.one)
    }
  }
}

export const validateTransferRetentionReport = (report: TransferRetentionReport): ValidationOutcome => {
  assert.equal(report.schemaVersion, 1)
  assert.equal(report.diagnosticOnly, true)
  assert.equal(report.status, "completed", `Report is not completed: ${report.status}`)
  assert.equal(report.error, null)
  assert.ok(report.finishedAt !== null)
  assert.ok(report.command.execArgv.includes("--expose-gc"), "Profile must be run with --expose-gc")
  assert.ok(report.provenance.sourceHash.length === 64, "Invalid sourceHash")
  assert.ok(report.provenance.browserHash.length === 64, "Invalid browserHash")
  assert.ok(
    report.provenance.browserVersion.includes(report.provenance.chromiumPin),
    "Browser version does not match Chromium pin"
  )
  const recomputed = summarizeDurablePairs(
    report.durableGetBody.samples,
    report.config.durablePairs,
    report.config.durableWarmups,
    report.config.payloadBytes
  )
  assert.deepEqual(report.durableGetBody.summary, recomputed, "Durable getResponseBody summary mismatch")
  assert.ok(report.publicRetention !== null, "Missing publicRetention experiment")
  const pub = report.publicRetention
  assert.equal(pub.fetchCount, report.config.retentionFetchCount)
  assert.equal(pub.fetchSizeBytes, report.config.payloadBytes)
  validateCheckpoint(pub.checkpoints.baseline, "baseline")
  validateCheckpoint(pub.checkpoints.afterScopedCollection, "afterScopedCollection")
  validateCheckpoint(pub.checkpoints.afterUncollectedFetches, "afterUncollectedFetches")
  validateCheckpoint(pub.checkpoints.afterCrossOriginNav, "afterCrossOriginNav")
  const pubBaselineAnon = pub.checkpoints.baseline.processes.networkService.anonymousBytes
  assert.equal(
    pub.networkServiceAnonymousDeltaAfterFetchesBytes,
    pub.checkpoints.afterUncollectedFetches.processes.networkService.anonymousBytes - pubBaselineAnon,
    "Public retention after-fetches delta mismatch"
  )
  assert.equal(
    pub.networkServiceAnonymousDeltaAfterCrossOriginNavBytes,
    pub.checkpoints.afterCrossOriginNav.processes.networkService.anonymousBytes - pubBaselineAnon,
    "Public retention after-nav delta mismatch"
  )
  assert.ok(
    Number.isFinite(pub.postReleaseStreaming.elapsedMs) && pub.postReleaseStreaming.elapsedMs > 0,
    "Invalid post-release streaming elapsedMs"
  )
  if (pub.postReleaseStreaming.receivedFirstChunk) {
    assert.equal(pub.postReleaseStreaming.timedOut, false)
    assert.equal(pub.postReleaseStreaming.firstChunkText, "first")
  }
  assert.ok(report.reclamationBoundary !== null, "Missing reclamationBoundary experiment")
  const reclamation = classifyReclamationBoundary(report.reclamationBoundary)
  const totalBytes = pub.fetchCount * pub.fetchSizeBytes
  return {
    reclamation,
    publicRetainedAfterRelease: pub.networkServiceAnonymousDeltaAfterCrossOriginNavBytes >=
      totalBytes * RETENTION_THRESHOLD_RATIO,
    publicPostReleaseStreamingWorked: pub.postReleaseStreaming.receivedFirstChunk
  }
}
