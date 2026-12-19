// Standalone Chromium retention and durable-messages attribution diagnostic.
// Run under `node --expose-gc` inside the pinned Nix integration environment, separate from parity benchmarks.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Browser, Deadline, NetworkResponse } from "@usestrider/browser"
import { Browser as CdpBrowser, Network, Page as CdpPage, Runtime, Target } from "@usestrider/browser/cdp"
import { Chromium } from "@usestrider/browser/chromium"
import { CdpConnection, Protocol } from "@usestrider/browser/protocol"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import * as assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import * as ChromiumLauncher from "../../browser/src/internal/chromiumLauncher.ts"
import { responseBody } from "../src/site.ts"
import {
  type DurableBodyArmSample,
  type MemoryCheckpoint,
  type NodeMemorySnapshot,
  parseSmapsRollup,
  type ProcessSmaps,
  type ProcessTreeSnapshot,
  type PublicRetentionExperiment,
  type RawCdpSubcase,
  type ReclamationBoundaryExperiment,
  summarizeDurablePairs,
  type TransferRetentionReport,
  validateTransferRetentionReport
} from "./transfer-retention-model.ts"

assert.equal(
  process.env["STRIDER_ENVIRONMENT"],
  "nix-integration",
  "Run inside the pinned Nix integration environment"
)
const executablePath = process.env["STRIDER_CHROMIUM"]
assert.ok(executablePath, "STRIDER_CHROMIUM must be set")
assert.equal(typeof globalThis.gc, "function", "Run with node --expose-gc")
const outputArg = process.argv[2]
assert.ok(outputArg && outputArg.endsWith(".json"), "First argument must be an output .json path")
const output = path.resolve(outputArg)

const root = path.resolve(import.meta.dirname, "../../..")
const pins = JSON.parse(
  fs.readFileSync(path.join(root, "packages/browser/test/integration/browsers.json"), "utf8")
) as { readonly chromium: { readonly version: string } }
const browserRealPath = fs.realpathSync(executablePath)
const browserHash = createHash("sha256").update(fs.readFileSync(browserRealPath)).digest("hex")
const browserVersion = execFileSync(executablePath, ["--version"], { encoding: "utf8", timeout: 30_000 }).trim()
assert.ok(
  browserVersion.split(/\s+/).includes(pins.chromium.version),
  `Browser version mismatch: expected ${pins.chromium.version}, got ${browserVersion}`
)

const hashSources = () => {
  const hash = createHash("sha256")
  for (const directory of ["packages/browser/src", "packages/scenarios/src"]) {
    const absolute = path.join(root, directory)
    for (const file of fs.readdirSync(absolute, { recursive: true, encoding: "utf8" }).sort()) {
      if (!file.endsWith(".ts")) continue
      hash.update(`${directory}/${file}\0`).update(fs.readFileSync(path.join(absolute, file)))
    }
  }
  for (
    const file of [
      "packages/scenarios/benchmark/transfer-retention-model.ts",
      "packages/scenarios/benchmark/transfer-retention-profile.ts",
      "pnpm-lock.yaml"
    ]
  ) {
    hash.update(`${file}\0`).update(fs.readFileSync(path.join(root, file)))
  }
  return hash.digest("hex")
}

const DURABLE_PAIRS = 20
const DURABLE_WARMUPS = 3
const RETENTION_FETCH_COUNT = 15
const PAYLOAD_BYTES = 4 * 1024 * 1024
const DURABLE_MAX_RESOURCE_BYTES = 10 * 1024 * 1024
const DURABLE_MAX_TOTAL_BYTES = 10 * DURABLE_MAX_RESOURCE_BYTES
const STREAM_TIMEOUT_MS = 3000
const VIEWPORT = { width: 1280, height: 720 }

const payload4MiB = responseBody(PAYLOAD_BYTES, 0)

interface FixtureServer {
  readonly primaryOrigin: string
  readonly crossOrigin: string
  readonly releaseHeldStreams: () => void
  readonly close: () => Promise<void>
}

const startFixtureServer = (): Promise<FixtureServer> =>
  new Promise((resolve) => {
    const heldResponses = new Set<http.ServerResponse>()
    const releaseHeldStreams = () => {
      for (const response of heldResponses) {
        if (!response.writableEnded) response.end()
      }
      heldResponses.clear()
    }
    const server = http.createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1")
      request.resume()
      request.on("end", () => {
        if (url.pathname === "/benchmark") {
          response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
          response.end(
            "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Transfer</title></head><body><h1>Transfer</h1></body></html>"
          )
          return
        }
        if (url.pathname === "/cross") {
          response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
          response.end(
            "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Cross</title></head><body><h1>Cross</h1></body></html>"
          )
          return
        }
        if (url.pathname === "/tiny") {
          response.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" })
          response.end("hello world!")
          return
        }
        if (url.pathname === "/body") {
          response.writeHead(200, {
            "content-type": "application/octet-stream",
            "cache-control": "no-store",
            "content-length": String(payload4MiB.length)
          })
          response.end(payload4MiB)
          return
        }
        if (url.pathname === "/stream") {
          response.writeHead(200, {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store",
            "x-content-type-options": "nosniff"
          })
          response.flushHeaders()
          response.write("first")
          heldResponses.add(response)
          response.on("close", () => {
            heldResponses.delete(response)
          })
          return
        }
        response.writeHead(404, { "content-type": "text/plain" })
        response.end("not found")
      })
    })
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo
      resolve({
        // 127.0.0.1 and localhost are cross-site in Chromium, forcing a renderer process swap on navigation.
        primaryOrigin: `http://127.0.0.1:${port}`,
        crossOrigin: `http://localhost:${port}`,
        releaseHeldStreams,
        close: () =>
          new Promise((done) => {
            releaseHeldStreams()
            server.closeAllConnections()
            server.close(() => done())
          })
      })
    })
  })

const snapshotProcessTree = (): ProcessTreeSnapshot => {
  const byPid = new Map<number, { pid: number; parent: number; argv: Array<string> }>()
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    try {
      const status = fs.readFileSync(`/proc/${pid}/status`, "utf8")
      const ppidMatch = /^PPid:\s+(\d+)/m.exec(status)
      if (!ppidMatch) continue
      const rawCmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8")
      const argv = rawCmdline.split("\0").filter(Boolean)
      byPid.set(pid, { pid, parent: Number(ppidMatch[1]!), argv })
    } catch {
      // Process exited or belongs to another user.
    }
  }
  const collectDescendants = (rootPid: number) => {
    const descendants = new Set<number>([rootPid])
    let grew = true
    while (grew) {
      grew = false
      for (const proc of byPid.values()) {
        if (!descendants.has(proc.pid) && descendants.has(proc.parent)) {
          descendants.add(proc.pid)
          grew = true
        }
      }
    }
    return [...descendants].map((pid) => byPid.get(pid)).filter((proc): proc is NonNullable<typeof proc> =>
      proc !== undefined
    )
  }
  const ownTree = collectDescendants(process.pid)
  const mainCandidates = ownTree.filter((entry) =>
    entry.argv.includes("--remote-debugging-pipe") && !entry.argv.some((arg) => arg.startsWith("--type="))
  )
  assert.equal(mainCandidates.length, 1, `Expected 1 live Chromium browser process, found ${mainCandidates.length}`)
  const main = mainCandidates[0]!
  const tree = collectDescendants(main.pid)
  const readSmaps = (entry: { pid: number; argv: Array<string> }, role: ProcessSmaps["role"]): ProcessSmaps => {
    const metrics = parseSmapsRollup(fs.readFileSync(`/proc/${entry.pid}/smaps_rollup`, "utf8"))
    return { pid: entry.pid, role, ...metrics, argv: entry.argv }
  }
  const networkServices = tree.filter((entry) => entry.argv.some((arg) => arg.includes("network.mojom.NetworkService")))
  assert.equal(
    networkServices.length,
    1,
    `Expected 1 NetworkService process, found ${networkServices.length}; tree=${
      tree.map((entry) => `${entry.pid}:${entry.argv.slice(0, 4).join(" ")}`).join(" | ")
    }`
  )
  const renderers = tree
    .filter((entry) => entry.argv.some((arg) => arg.includes("--type=renderer")))
    .map((entry) => readSmaps(entry, "renderer"))
  assert.ok(
    renderers.length >= 1,
    `Expected at least 1 renderer process; tree=${
      tree.map((entry) => `${entry.pid}:${entry.argv.slice(0, 4).join(" ")}`).join(" | ")
    }`
  )
  return {
    browser: readSmaps(main, "browser"),
    networkService: readSmaps(networkServices[0]!, "networkService"),
    renderers,
    totalRendererRssBytes: renderers.reduce((sum, r) => sum + r.rssBytes, 0),
    totalRendererPssBytes: renderers.reduce((sum, r) => sum + r.pssBytes, 0),
    totalRendererAnonymousBytes: renderers.reduce((sum, r) => sum + r.anonymousBytes, 0)
  }
}

const snapshotNodeMemory = (): NodeMemorySnapshot => {
  const mem = process.memoryUsage()
  return {
    rss: mem.rss,
    heapTotal: mem.heapTotal,
    heapUsed: mem.heapUsed,
    external: mem.external,
    arrayBuffers: mem.arrayBuffers
  }
}

const captureMemoryCheckpoint = (label: string): MemoryCheckpoint => {
  const nodeBeforeGc = snapshotNodeMemory()
  globalThis.gc!()
  const nodeAfterGc = snapshotNodeMemory()
  const processes = snapshotProcessTree()
  return { label, nodeBeforeGc, nodeAfterGc, processes }
}

const withRawChromium = <A, E>(
  run: (cdp: CdpConnection.CdpConnection) => Effect.Effect<A, E>
) =>
  Effect.scoped(Effect.gen(function*() {
    const { transport } = yield* ChromiumLauncher.launch({
      executablePath,
      headless: true,
      startupWindow: false
    })
    const cdp = yield* CdpConnection.make(transport)
    const version = yield* CdpBrowser.getVersion().pipe(Protocol.on(cdp.browser))
    assert.ok(version.product.includes(pins.chromium.version), `CDP product mismatch: ${version.product}`)
    return yield* run(cdp)
  })).pipe(Effect.provide(NodeServices.layer))

const rawFetchAndWait = Effect.fnUntraced(function*(
  session: Protocol.ProtocolSession,
  url: string,
  expectedByteLength: number
) {
  const responses = yield* session.subscribe(Network.responseReceived)
  const finished = yield* session.subscribe(Network.loadingFinished)
  const evalResult = yield* Runtime.evaluate({
    expression: `fetch(${JSON.stringify(url)}).then((r) => r.arrayBuffer()).then((b) => b.byteLength)`,
    awaitPromise: true,
    returnByValue: true
  }).pipe(Protocol.on(session))
  assert.equal(evalResult.exceptionDetails, undefined, `Fetch failed in page for ${url}`)
  assert.equal(evalResult.result.value, expectedByteLength, `Page fetch length mismatch for ${url}`)
  const received = yield* Stream.runHead(responses.pipe(Stream.filter((event) => event.response.url === url)))
  assert.ok(Option.isSome(received), `Missing Network.responseReceived for ${url}`)
  const requestId = received.value.requestId
  const done = yield* Stream.runHead(finished.pipe(Stream.filter((event) => event.requestId === requestId)))
  assert.ok(Option.isSome(done), `Missing Network.loadingFinished for ${url}`)
  return requestId
})

const rawNavigate = Effect.fnUntraced(function*(session: Protocol.ProtocolSession, url: string) {
  const loads = yield* session.subscribe(CdpPage.loadEventFired)
  yield* CdpPage.navigate({ url }).pipe(Protocol.on(session))
  const loaded = yield* Stream.runHead(loads)
  assert.ok(Option.isSome(loaded), `Missing Page.loadEventFired for ${url}`)
})

const runDurableGetBodyExperiment = (server: FixtureServer) =>
  withRawChromium((cdp) =>
    Effect.gen(function*() {
      const samples: Array<DurableBodyArmSample> = []
      for (let pairIndex = -DURABLE_WARMUPS; pairIndex < DURABLE_PAIRS; pairIndex++) {
        const warmup = pairIndex < 0
        const order = pairIndex % 2 === 0 ? (["off", "on"] as const) : (["on", "off"] as const)
        for (const [position, mode] of order.entries()) {
          const sample = yield* Effect.scoped(Effect.gen(function*() {
            const { browserContextId } = yield* Effect.acquireRelease(
              Target.createBrowserContext({}).pipe(Protocol.on(cdp.browser)),
              ({ browserContextId }) =>
                Target.disposeBrowserContext({ browserContextId }).pipe(
                  Protocol.on(cdp.browser),
                  Effect.ignore
                )
            )
            const { targetId } = yield* Target.createTarget({ url: "about:blank", browserContextId }).pipe(
              Protocol.on(cdp.browser)
            )
            const { sessionId } = yield* Target.attachToTarget({ targetId, flatten: true }).pipe(
              Protocol.on(cdp.browser)
            )
            const session = yield* cdp.session(sessionId)
            yield* CdpPage.enable({}).pipe(Protocol.on(session))
            yield* Network.enable({}).pipe(Protocol.on(session))
            yield* rawNavigate(session, `${server.primaryOrigin}/benchmark`)
            if (mode === "on") {
              yield* Network.configureDurableMessages({
                maxTotalBufferSize: DURABLE_MAX_TOTAL_BYTES,
                maxResourceBufferSize: DURABLE_MAX_RESOURCE_BYTES
              }).pipe(Protocol.on(session))
            }
            const bodyUrl = `${server.primaryOrigin}/body?pair=${pairIndex}&mode=${mode}`
            const requestId = yield* rawFetchAndWait(session, bodyUrl, PAYLOAD_BYTES)
            const started = performance.now()
            const { base64Encoded, body } = yield* Network.getResponseBody({ requestId }).pipe(Protocol.on(session))
            const ms = performance.now() - started
            const decoded = Buffer.from(body, base64Encoded ? "base64" : "utf8")
            assert.ok(
              decoded.equals(payload4MiB),
              `Durable ${mode} getResponseBody bytes differed at pair ${pairIndex}`
            )
            return {
              pairIndex,
              warmup,
              order,
              position: position as 0 | 1,
              mode,
              ms,
              base64Encoded,
              characters: body.length,
              decodedBytes: decoded.length
            } satisfies DurableBodyArmSample
          }))
          samples.push(sample)
        }
      }
      const summary = summarizeDurablePairs(samples, DURABLE_PAIRS, DURABLE_WARMUPS, PAYLOAD_BYTES)
      return { samples, summary }
    })
  )

const runPublicRetentionExperiment = async (server: FixtureServer): Promise<PublicRetentionExperiment> => {
  const runtime = ManagedRuntime.make(
    Chromium.layer({ executablePath, headless: true }).pipe(Layer.provideMerge(NodeServices.layer))
  )
  try {
    return await runtime.runPromise(Effect.scoped(Effect.gen(function*() {
      const browser = yield* Browser.Browser
      assert.ok(browser.info.product.includes(pins.chromium.version))
      const page = yield* Browser.newPage({ emulation: { viewport: VIEWPORT } })
      yield* page.goto(`${server.primaryOrigin}/benchmark`, { waitUntil: "load" })
      const baseline = captureMemoryCheckpoint("baseline")

      const tinyUrl = `${server.primaryOrigin}/tiny`
      const tiny = yield* Effect.scoped(Effect.gen(function*() {
        const next = yield* NetworkResponse.next(page, {
          url: tinyUrl,
          body: (message) => message.text
        })
        yield* page.evaluateInMainWorld((url: string) => {
          void fetch(url).then((r) => r.text())
        }, tinyUrl)
        return yield* next.pipe(Deadline.within("10 seconds"))
      }))
      assert.equal(tiny.body, "hello world!")
      const afterScopedCollection = captureMemoryCheckpoint("afterScopedCollection")

      for (let i = 0; i < RETENTION_FETCH_COUNT; i++) {
        const url = `${server.primaryOrigin}/body?public=${i}`
        const byteLength = yield* page.evaluateInMainWorld(
          (fetchUrl: string) => fetch(fetchUrl).then((r) => r.arrayBuffer()).then((b) => b.byteLength),
          url
        )
        assert.equal(byteLength, PAYLOAD_BYTES)
      }
      const afterUncollectedFetches = captureMemoryCheckpoint("afterUncollectedFetches")

      // Check post-release incremental streaming on the same document while the server holds the response open.
      const streamUrl = `${server.primaryOrigin}/stream`
      const streamStarted = performance.now()
      let receivedFirstChunk = false
      let firstChunkText: string | null = null
      let timedOut = false
      let streamError: string | null = null
      try {
        yield* Effect.scoped(Effect.gen(function*() {
          const next = yield* NetworkResponse.next(page, { url: streamUrl, body: "stream" })
          // Start consuming the fetch body while the server holds it open, as in a page reading a streamed response.
          yield* page.evaluateInMainWorld((url: string) => {
            void fetch(url).then((response) => response.text()).catch(() => {})
          }, streamUrl)
          const response = yield* next.pipe(Deadline.within("5 seconds"))
          const head = yield* Stream.runHead(response.body.pipe(Stream.filter((chunk) => chunk.length > 0))).pipe(
            Effect.timeoutOption(`${STREAM_TIMEOUT_MS} millis`)
          )
          if (Option.isNone(head)) {
            timedOut = true
          } else if (Option.isSome(head.value)) {
            firstChunkText = new TextDecoder().decode(head.value.value)
            receivedFirstChunk = firstChunkText === "first"
          }
        })).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              streamError = String(error)
            })
          ),
          Effect.ensuring(Effect.sync(() => server.releaseHeldStreams()))
        )
      } finally {
        server.releaseHeldStreams()
      }
      const streamElapsedMs = performance.now() - streamStarted

      yield* page.goto(`${server.crossOrigin}/cross`, { waitUntil: "load" })
      const afterCrossOriginNav = captureMemoryCheckpoint("afterCrossOriginNav")

      const baselineAnon = baseline.processes.networkService.anonymousBytes
      return {
        fetchCount: RETENTION_FETCH_COUNT,
        fetchSizeBytes: PAYLOAD_BYTES,
        checkpoints: {
          baseline,
          afterScopedCollection,
          afterUncollectedFetches,
          afterCrossOriginNav
        },
        networkServiceAnonymousDeltaAfterFetchesBytes: afterUncollectedFetches.processes.networkService.anonymousBytes -
          baselineAnon,
        networkServiceAnonymousDeltaAfterCrossOriginNavBytes:
          afterCrossOriginNav.processes.networkService.anonymousBytes - baselineAnon,
        postReleaseStreaming: {
          receivedFirstChunk,
          firstChunkText,
          timedOut,
          elapsedMs: streamElapsedMs,
          error: streamError
        }
      }
    })))
  } finally {
    await runtime.dispose()
  }
}

const runRawCdpPostReleaseSubcase = (
  server: FixtureServer,
  name: string,
  resetBeforeFetches: boolean
): Effect.Effect<RawCdpSubcase, unknown> =>
  withRawChromium((cdp) =>
    Effect.scoped(Effect.gen(function*() {
      const { browserContextId } = yield* Effect.acquireRelease(
        Target.createBrowserContext({}).pipe(Protocol.on(cdp.browser)),
        ({ browserContextId }) =>
          Target.disposeBrowserContext({ browserContextId }).pipe(Protocol.on(cdp.browser), Effect.ignore)
      )
      const { targetId } = yield* Target.createTarget({ url: "about:blank", browserContextId }).pipe(
        Protocol.on(cdp.browser)
      )
      const { sessionId } = yield* Target.attachToTarget({ targetId, flatten: true }).pipe(Protocol.on(cdp.browser))
      const session = yield* cdp.session(sessionId)
      yield* CdpPage.enable({}).pipe(Protocol.on(session))
      yield* Network.enable({}).pipe(Protocol.on(session))
      yield* rawNavigate(session, `${server.primaryOrigin}/benchmark`)
      const baseline = snapshotProcessTree()

      yield* Network.configureDurableMessages({
        maxTotalBufferSize: DURABLE_MAX_TOTAL_BYTES,
        maxResourceBufferSize: DURABLE_MAX_RESOURCE_BYTES
      }).pipe(Protocol.on(session))
      yield* rawFetchAndWait(session, `${server.primaryOrigin}/tiny`, 12)
      if (resetBeforeFetches) {
        yield* Network.configureDurableMessages({}).pipe(Protocol.on(session))
      }

      let lastRequestId: Network.RequestId | undefined
      for (let i = 0; i < RETENTION_FETCH_COUNT; i++) {
        lastRequestId = yield* rawFetchAndWait(
          session,
          `${server.primaryOrigin}/body?cdp=${name}&i=${i}`,
          PAYLOAD_BYTES
        )
      }
      assert.ok(lastRequestId !== undefined)
      const afterFetches = snapshotProcessTree()

      yield* rawNavigate(session, `${server.crossOrigin}/cross`)
      const afterCrossOriginNav = snapshotProcessTree()

      const bodyCheck = yield* Network.getResponseBody({ requestId: lastRequestId }).pipe(
        Protocol.on(session),
        Effect.map(({ base64Encoded, body }) => {
          const decoded = Buffer.from(body, base64Encoded ? "base64" : "utf8")
          return {
            bodySurvivesAfterCrossOriginNav: true,
            bodyBytesMatched: decoded.equals(payload4MiB),
            getBodyError: null as string | null
          }
        }),
        Effect.catch((error) =>
          Effect.succeed({
            bodySurvivesAfterCrossOriginNav: false,
            bodyBytesMatched: false,
            getBodyError: String(error)
          })
        )
      )

      const baselineAnon = baseline.networkService.anonymousBytes
      return {
        name,
        resetParams: resetBeforeFetches ? {} : null,
        fetchCount: RETENTION_FETCH_COUNT,
        fetchSizeBytes: PAYLOAD_BYTES,
        checkpoints: {
          baseline,
          afterFetches,
          afterCrossOriginNav
        },
        networkServiceAnonymousDeltaAfterFetchesBytes: afterFetches.networkService.anonymousBytes - baselineAnon,
        networkServiceAnonymousDeltaAfterCrossOriginNavBytes: afterCrossOriginNav.networkService.anonymousBytes -
          baselineAnon,
        ...bodyCheck
      }
    }))
  )

const runRawCdpPreResetSubcase = (
  server: FixtureServer,
  name: string,
  resetParams: Readonly<Record<string, number>>
): Effect.Effect<RawCdpSubcase, unknown> =>
  withRawChromium((cdp) =>
    Effect.scoped(Effect.gen(function*() {
      const { browserContextId } = yield* Effect.acquireRelease(
        Target.createBrowserContext({}).pipe(Protocol.on(cdp.browser)),
        ({ browserContextId }) =>
          Target.disposeBrowserContext({ browserContextId }).pipe(Protocol.on(cdp.browser), Effect.ignore)
      )
      const { targetId } = yield* Target.createTarget({ url: "about:blank", browserContextId }).pipe(
        Protocol.on(cdp.browser)
      )
      const { sessionId } = yield* Target.attachToTarget({ targetId, flatten: true }).pipe(Protocol.on(cdp.browser))
      const session = yield* cdp.session(sessionId)
      yield* CdpPage.enable({}).pipe(Protocol.on(session))
      yield* Network.enable({}).pipe(Protocol.on(session))
      yield* rawNavigate(session, `${server.primaryOrigin}/benchmark`)
      const baseline = snapshotProcessTree()

      yield* Network.configureDurableMessages({
        maxTotalBufferSize: DURABLE_MAX_TOTAL_BYTES,
        maxResourceBufferSize: DURABLE_MAX_RESOURCE_BYTES
      }).pipe(Protocol.on(session))

      let lastRequestId: Network.RequestId | undefined
      for (let i = 0; i < RETENTION_FETCH_COUNT; i++) {
        lastRequestId = yield* rawFetchAndWait(
          session,
          `${server.primaryOrigin}/body?pre=${name}&i=${i}`,
          PAYLOAD_BYTES
        )
      }
      assert.ok(lastRequestId !== undefined)
      const beforeReset = snapshotProcessTree()

      yield* Network.configureDurableMessages(resetParams).pipe(Protocol.on(session))
      const afterReset = snapshotProcessTree()

      yield* rawNavigate(session, `${server.crossOrigin}/cross`)
      const afterCrossOriginNav = snapshotProcessTree()

      const bodyCheck = yield* Network.getResponseBody({ requestId: lastRequestId }).pipe(
        Protocol.on(session),
        Effect.map(({ base64Encoded, body }) => {
          const decoded = Buffer.from(body, base64Encoded ? "base64" : "utf8")
          return {
            bodySurvivesAfterCrossOriginNav: true,
            bodyBytesMatched: decoded.equals(payload4MiB),
            getBodyError: null as string | null
          }
        }),
        Effect.catch((error) =>
          Effect.succeed({
            bodySurvivesAfterCrossOriginNav: false,
            bodyBytesMatched: false,
            getBodyError: String(error)
          })
        )
      )

      const baselineAnon = baseline.networkService.anonymousBytes
      return {
        name,
        resetParams,
        fetchCount: RETENTION_FETCH_COUNT,
        fetchSizeBytes: PAYLOAD_BYTES,
        checkpoints: {
          baseline,
          beforeReset,
          afterReset,
          afterCrossOriginNav
        },
        networkServiceAnonymousDeltaAfterFetchesBytes: beforeReset.networkService.anonymousBytes - baselineAnon,
        networkServiceAnonymousDeltaAfterCrossOriginNavBytes: afterCrossOriginNav.networkService.anonymousBytes -
          baselineAnon,
        ...bodyCheck
      }
    }))
  )

const runReclamationBoundaryExperiment = async (server: FixtureServer): Promise<ReclamationBoundaryExperiment> => {
  const noReset = await Effect.runPromise(runRawCdpPostReleaseSubcase(server, "noReset", false))
  const resetStopsSubsequent = await Effect.runPromise(
    runRawCdpPostReleaseSubcase(server, "resetStopsSubsequent", true)
  )
  const empty = await Effect.runPromise(runRawCdpPreResetSubcase(server, "preResetEmpty", {}))
  const zero = await Effect.runPromise(
    runRawCdpPreResetSubcase(server, "preResetZero", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 })
  )
  const one = await Effect.runPromise(
    runRawCdpPreResetSubcase(server, "preResetOne", { maxTotalBufferSize: 1, maxResourceBufferSize: 1 })
  )
  return {
    noReset,
    resetStopsSubsequent,
    preResetAlreadyBuffered: { empty, zero, one }
  }
}

const report: {
  -readonly [K in keyof TransferRetentionReport]: TransferRetentionReport[K]
} = {
  schemaVersion: 1,
  diagnosticOnly: true,
  status: "running",
  error: null,
  startedAt: new Date().toISOString(),
  finishedAt: null,
  command: {
    execPath: process.execPath,
    execArgv: process.execArgv,
    argv: process.argv,
    cwd: process.cwd()
  },
  provenance: {
    sourceHash: hashSources(),
    browserExecutablePath: executablePath,
    browserRealPath,
    browserHash,
    browserVersion,
    chromiumPin: pins.chromium.version,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    kernel: os.release(),
    cpu: os.cpus()[0]?.model,
    logicalCpus: os.cpus().length,
    memoryBytes: os.totalmem()
  },
  config: {
    durablePairs: DURABLE_PAIRS,
    durableWarmups: DURABLE_WARMUPS,
    retentionFetchCount: RETENTION_FETCH_COUNT,
    payloadBytes: PAYLOAD_BYTES,
    durableMaxResourceBytes: DURABLE_MAX_RESOURCE_BYTES,
    durableMaxTotalBytes: DURABLE_MAX_TOTAL_BYTES,
    streamTimeoutMs: STREAM_TIMEOUT_MS
  },
  durableGetBody: {
    samples: [],
    summary: null
  },
  publicRetention: null,
  reclamationBoundary: null
}

const save = () => {
  fs.mkdirSync(path.dirname(output), { recursive: true })
  fs.writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`)
}

const mib = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(2)} MiB`

save()
const server = await startFixtureServer()
try {
  process.stdout.write("[1/3] Running durable OFF/ON Network.getResponseBody alternating pairs (4 MiB)...\n")
  report.durableGetBody = await Effect.runPromise(runDurableGetBodyExperiment(server))
  save()
  const s = report.durableGetBody.summary!
  process.stdout.write(
    `  durable OFF median=${s.off.median.toFixed(2)} ms (p95=${s.off.p95.toFixed(2)}), ` +
      `durable ON median=${s.on.median.toFixed(2)} ms (p95=${s.on.p95.toFixed(2)}), ` +
      `diff(OFF-ON) median=${s.differenceOffMinusOn.median.toFixed(2)} ms, ` +
      `ratio(ON/OFF)=${s.ratioOnOverOff.ratio.toFixed(3)} [${s.ratioOnOverOff.low.toFixed(3)}, ${
        s.ratioOnOverOff.high.toFixed(3)
      }]\n`
  )

  process.stdout.write("[2/3] Running public-API post-release retention, memory/GC, and streaming check...\n")
  report.publicRetention = await runPublicRetentionExperiment(server)
  save()
  const pub = report.publicRetention
  process.stdout.write(
    `  NetworkService Anonymous delta: after 15x4MiB=${mib(pub.networkServiceAnonymousDeltaAfterFetchesBytes)}, ` +
      `after cross-origin nav=${mib(pub.networkServiceAnonymousDeltaAfterCrossOriginNavBytes)}\n`
  )
  process.stdout.write(
    `  Node rss/heapUsed/arrayBuffers after GC: baseline=${mib(pub.checkpoints.baseline.nodeAfterGc.rss)}/${
      mib(pub.checkpoints.baseline.nodeAfterGc.heapUsed)
    }/${mib(pub.checkpoints.baseline.nodeAfterGc.arrayBuffers)}, ` +
      `afterNav=${mib(pub.checkpoints.afterCrossOriginNav.nodeAfterGc.rss)}/${
        mib(pub.checkpoints.afterCrossOriginNav.nodeAfterGc.heapUsed)
      }/${mib(pub.checkpoints.afterCrossOriginNav.nodeAfterGc.arrayBuffers)}\n`
  )
  process.stdout.write(
    `  Post-release body:"stream": receivedFirstChunk=${pub.postReleaseStreaming.receivedFirstChunk}, ` +
      `firstChunkText=${JSON.stringify(pub.postReleaseStreaming.firstChunkText)}, ` +
      `timedOut=${pub.postReleaseStreaming.timedOut}, elapsed=${pub.postReleaseStreaming.elapsedMs.toFixed(1)} ms\n`
  )

  process.stdout.write("[3/3] Running raw-CDP reclamation boundary checks...\n")
  report.reclamationBoundary = await runReclamationBoundaryExperiment(server)
  report.status = "completed"
  report.finishedAt = new Date().toISOString()
  save()

  const outcome = validateTransferRetentionReport(report)
  const rb = report.reclamationBoundary
  process.stdout.write(
    `  noReset: deltaAfterNav=${mib(rb.noReset.networkServiceAnonymousDeltaAfterCrossOriginNavBytes)}, ` +
      `bodySurvives=${rb.noReset.bodySurvivesAfterCrossOriginNav}\n`
  )
  process.stdout.write(
    `  resetStopsSubsequent: deltaAfterNav=${
      mib(rb.resetStopsSubsequent.networkServiceAnonymousDeltaAfterCrossOriginNavBytes)
    }, bodySurvives=${rb.resetStopsSubsequent.bodySurvivesAfterCrossOriginNav}\n`
  )
  for (const variant of ["empty", "zero", "one"] as const) {
    const sub = rb.preResetAlreadyBuffered[variant]
    process.stdout.write(
      `  preReset(${variant}): deltaAfterNav=${mib(sub.networkServiceAnonymousDeltaAfterCrossOriginNavBytes)}, ` +
        `bodySurvives=${sub.bodySurvivesAfterCrossOriginNav}, evicted=${
          outcome.reclamation.evictsPreResetBuffers[variant]
        }\n`
    )
  }
  process.stdout.write(`Saved validated report: ${output}\n`)
} catch (error) {
  report.status = "failed"
  report.error = error instanceof Error ? error.stack ?? error.message : String(error)
  report.finishedAt = new Date().toISOString()
  save()
  process.stderr.write(`${report.error}\n`)
  process.exitCode = 1
} finally {
  await server.close()
}
