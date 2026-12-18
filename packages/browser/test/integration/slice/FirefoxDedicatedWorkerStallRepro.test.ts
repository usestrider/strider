/**
 * Temporary bounded reproduction suite for the macOS Firefox dedicated-worker cacheable-URL script stall.
 *
 * Exercises the `declarations.ts` context-route Blob dedicated-worker cacheable-URL sequence across:
 * - fresh-origin iterations in a scoped `Browser.newContext()` (with an idle `about:blank` keeper tab and a fresh
 *   ephemeral `site` per iteration so every iteration starts a fresh Fission content process): exact 0 ms
 *   route-continue, 0/1/2/4/8 ms route-continue jitter with 1-2 Blob workers, and 2-3 concurrent pages per round;
 * - one `SharedContext.newPage` batch on a shared `site` alternating `origin` and `crossSite`.
 *
 * Keeps the default 30-second operation budget on `Expect.that` and `Locator.readText` so both the 10-second live
 * stack probe (`firefoxScriptStallProbe`) and Firefox's 10-second `MessageHandlerFrameParent` `Warn` ping complete
 * before teardown closes any stalled tab.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Condition, Expect, type Page, Route, type UserContext } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { afterAll, type TestContext } from "vitest"
import { type Served, site } from "../adapter/harness.ts"
import { assertPinned, firefox } from "../browsers.ts"
import * as FirefoxCrashReports from "../firefoxCrashReports.ts"
import * as FirefoxScriptStallProbe from "../firefoxScriptStallProbe.ts"
import { workerFetchesBypassCache } from "./capabilities.ts"
import { recycling } from "./recycledBrowser.ts"
import * as SharedContext from "./sharedContext.ts"

afterAll(FirefoxCrashReports.optIn())

const isMac = process.platform === "darwin"
const layerTimeout = 60_000
const batchTimeout = isMac ? 10 * 60_000 : 2 * 60_000
const wallBudgetMs = isMac ? 9 * 60_000 : 4 * 60_000
const probeDrainMs = 12_000
const jitterDelays = [0, 1, 2, 4, 8] as const

const recyclePages = Number(process.env["STRIDER_FIREFOX_RECYCLE_PAGES"] ?? 100)
const backend = recycling(
  Firefox.layer({ executablePath: firefox.executable, prefs: { "remote.log.level": "Warn" } }).pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))
  ),
  recyclePages > 0 ? recyclePages : Number.POSITIVE_INFINITY
)

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`

const workerScript =
  `onmessage = async ({ data }) => { const read = () => fetch(data).then((r) => r.status); postMessage([await read(), await read()]) }`

/** Runs `code` in a page of the site and reads its JSON result through `#out`, keeping the default 30 s budget. */
const run = Effect.fnUntraced(function*(page: Page.Page, origin: string, code: string) {
  yield* page.goto(fixtureUrl(
    origin,
    `<pre id="out">pending</pre><script>(async () => { ${code} })().then((value) => { document.getElementById('out').textContent = JSON.stringify(value) }, (error) => { document.getElementById('out').textContent = JSON.stringify('error: ' + error.message) })</script>`
  ))
  const out = page.locator("#out")
  yield* Expect.that(out.readText, Condition.make("finished", (text: string) => text !== "pending"))
  return JSON.parse(yield* out.readText) as unknown
})

const singleWorkerCode = (query: string) =>
  `return new Promise((resolve, reject) => { const worker = new Worker(URL.createObjectURL(new Blob([${
    JSON.stringify(workerScript)
  }], { type: 'text/javascript' }))); worker.onmessage = ({ data }) => { worker.terminate(); resolve(data) }; worker.onerror = reject; worker.postMessage(location.origin + ${
    JSON.stringify(`/cached.js?${query}`)
  }) })`

const multiWorkerCode = (queries: ReadonlyArray<string>) =>
  `return Promise.all(${
    JSON.stringify(queries)
  }.map((query) => new Promise((resolve, reject) => { const worker = new Worker(URL.createObjectURL(new Blob([${
    JSON.stringify(workerScript)
  }], { type: 'text/javascript' }))); worker.onmessage = ({ data }) => { worker.terminate(); resolve(data) }; worker.onerror = reject; worker.postMessage(location.origin + '/cached.js?' + query) })))`

const expectedServedCount = workerFetchesBypassCache.Firefox ? 2 : 1

const runWorkers = Effect.fnUntraced(function*(
  page: Page.Page,
  origin: string,
  served: ReadonlyArray<Served>,
  queries: ReadonlyArray<string>
) {
  if (queries.length === 1) {
    const query = queries[0]!
    const result = yield* run(page, origin, singleWorkerCode(query))
    assert.deepStrictEqual(result, [200, 200])
    assert.strictEqual(
      served.filter((request) => request.path === `/cached.js?${query}`).length,
      expectedServedCount
    )
    return
  }
  const result = yield* run(page, origin, multiWorkerCode(queries))
  assert.deepStrictEqual(result, queries.map(() => [200, 200]))
  for (const query of queries) {
    assert.strictEqual(
      served.filter((request) => request.path === `/cached.js?${query}`).length,
      expectedServedCount
    )
  }
})

/** Waits briefly for an in-flight `firefoxScriptStallProbe` capture to finish writing its artifact before teardown. */
const waitForProbe = Effect.gen(function*() {
  if (!FirefoxScriptStallProbe.settings.busy) return
  const deadline = Date.now() + probeDrainMs
  while (FirefoxScriptStallProbe.settings.busy && Date.now() < deadline) {
    yield* Effect.sleep(100)
  }
})

describe("Firefox dedicated-worker stall repro", () => {
  let startedAt: number | undefined
  let stoppedReason: string | undefined
  let pinnedChecked = false
  const baselineCaptures = FirefoxScriptStallProbe.settings.captures
  const baselineLast = FirefoxScriptStallProbe.settings.last

  const ensureStarted = () => {
    if (startedAt === undefined) startedAt = Date.now()
  }

  const budgetExhausted = () => startedAt !== undefined && Date.now() - startedAt >= wallBudgetMs

  const probeTriggered = () =>
    FirefoxScriptStallProbe.settings.captures > baselineCaptures ||
    FirefoxScriptStallProbe.settings.last !== baselineLast

  const assertNoCapture = Effect.fnUntraced(function*(batchName: string, stepLabel: string) {
    yield* waitForProbe
    if (probeTriggered()) {
      const reason =
        `Firefox script stall probe captured during ${batchName} (${stepLabel}): captures=${FirefoxScriptStallProbe.settings.captures}`
      stoppedReason = reason
      assert.fail(reason)
    }
  })

  const freshOriginIteration = Effect.fnUntraced(function*(
    context: UserContext.UserContext,
    options: {
      readonly batchName: string
      readonly stepLabel: string
      readonly delayMs: number
      readonly workerCount: 1 | 2
    }
  ) {
    yield* Effect.scoped(Effect.gen(function*() {
      const { origin, served } = yield* site
      const page = yield* context.newPage
      yield* context.route(
        `${origin}/cached.js*`,
        () =>
          options.delayMs === 0 ? Route.continue : Effect.sleep(options.delayMs).pipe(Effect.andThen(Route.continue))
      )
      const queries = options.workerCount === 1
        ? ["worker-context"]
        : ["worker-context-0", "worker-context-1"]
      yield* runWorkers(page, origin, served, queries).pipe(Effect.ensuring(waitForProbe))
      yield* assertNoCapture(options.batchName, options.stepLabel)
    }))
  })

  layer(SharedContext.layer(backend), { excludeTestServices: true, timeout: layerTimeout })((suite) => {
    const it = SharedContext.guard(suite)

    const guardBatch = Effect.fnUntraced(function*<E, R>(
      batchName: string,
      testContext: TestContext,
      body: Effect.Effect<void, E, R>
    ) {
      if (stoppedReason !== undefined) testContext.skip(stoppedReason)
      if (probeTriggered()) {
        stoppedReason = `Firefox script stall probe already captured (${FirefoxScriptStallProbe.settings.captures})`
        testContext.skip(stoppedReason)
      }
      ensureStarted()
      if (budgetExhausted()) testContext.skip("Shared wall-clock budget exhausted")
      if (!pinnedChecked) {
        const browser = yield* Browser.Browser
        assertPinned("Firefox", browser.info.version, firefox.version)
        pinnedChecked = true
      }
      yield* body.pipe(
        Effect.tapCause((cause) =>
          waitForProbe.pipe(
            Effect.andThen(Effect.sync(() => {
              if (stoppedReason === undefined) {
                stoppedReason = `${batchName} failed: ${Cause.pretty(cause).split("\n")[0] ?? "unknown error"}`
              }
            }))
          )
        )
      )
    })

    const runFreshOriginBatch = (
      batchName: string,
      testContext: TestContext,
      iterations: number,
      configure: (index: number) => { readonly delayMs: number; readonly workerCount: 1 | 2 }
    ) =>
      guardBatch(
        batchName,
        testContext,
        Effect.scoped(Effect.gen(function*() {
          const context = yield* Browser.newContext()
          // Keep one idle about:blank tab in the batch's context so subsequent pages open as tabs with referenceContext.
          const keeper = yield* context.newPage
          yield* keeper.url
          for (let index = 0; index < iterations; index++) {
            if (budgetExhausted()) break
            const config = configure(index)
            yield* freshOriginIteration(context, {
              batchName,
              stepLabel: `iter ${index + 1}/${iterations}`,
              delayMs: config.delayMs,
              workerCount: config.workerCount
            })
          }
        }))
      )

    it.effect(
      "batch 1: fresh-origin exact 0 ms route-continue (1/2)",
      (testContext) =>
        runFreshOriginBatch(
          "batch 1",
          testContext,
          isMac ? 100 : 25,
          () => ({ delayMs: 0, workerCount: 1 })
        ),
      batchTimeout
    )

    it.effect(
      "batch 2: fresh-origin exact 0 ms route-continue (2/2)",
      (testContext) =>
        runFreshOriginBatch(
          "batch 2",
          testContext,
          isMac ? 100 : 15,
          () => ({ delayMs: 0, workerCount: 1 })
        ),
      batchTimeout
    )

    it.effect(
      "batch 3: fresh-origin route-continue jitter 0-8 ms and 1-2 workers (1/2)",
      (testContext) =>
        runFreshOriginBatch(
          "batch 3",
          testContext,
          isMac ? 100 : 15,
          (index) => ({
            delayMs: jitterDelays[index % jitterDelays.length]!,
            workerCount: index % 2 === 0 ? 1 : 2
          })
        ),
      batchTimeout
    )

    it.effect(
      "batch 4: fresh-origin route-continue jitter 0-8 ms and 1-2 workers (2/2)",
      (testContext) =>
        runFreshOriginBatch(
          "batch 4",
          testContext,
          isMac ? 100 : 15,
          (index) => ({
            delayMs: jitterDelays[index % jitterDelays.length]!,
            workerCount: index % 2 === 0 ? 2 : 1
          })
        ),
      batchTimeout
    )

    it.effect(
      "batch 5: fresh-origin 2-3 concurrent pages per round",
      (testContext) =>
        guardBatch(
          "batch 5",
          testContext,
          Effect.scoped(Effect.gen(function*() {
            const context = yield* Browser.newContext()
            const keeper = yield* context.newPage
            yield* keeper.url
            const rounds = isMac ? 40 : 8
            for (let round = 0; round < rounds; round++) {
              if (budgetExhausted()) break
              const concurrency = round % 2 === 0 ? 2 : 3
              yield* Effect.forEach(
                Array.from({ length: concurrency }, (_, slot) => slot),
                (slot) =>
                  freshOriginIteration(context, {
                    batchName: "batch 5",
                    stepLabel: `round ${round + 1}/${rounds} page ${slot + 1}/${concurrency}`,
                    delayMs: round % 2 === 0 ? 0 : jitterDelays[(round + slot) % jitterDelays.length]!,
                    workerCount: (round + slot) % 2 === 0 ? 1 : 2
                  }),
                { concurrency: "unbounded" }
              )
            }
          }))
        ),
      batchTimeout
    )

    it.effect(
      "batch 6: SharedContext shared-site alternating origin and crossSite",
      (testContext) =>
        guardBatch(
          "batch 6",
          testContext,
          Effect.scoped(Effect.gen(function*() {
            const { crossSite, origin, served } = yield* site
            const iterations = isMac ? 100 : 10
            for (let index = 0; index < iterations; index++) {
              if (budgetExhausted()) break
              const targetOrigin = index % 2 === 0 ? origin : crossSite
              const label = index % 2 === 0 ? "origin" : "crossSite"
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                yield* page.context.route(`${targetOrigin}/cached.js*`, () => Route.continue)
                yield* runWorkers(page, targetOrigin, served, [`worker-context-${index}`]).pipe(
                  Effect.ensuring(waitForProbe)
                )
                yield* assertNoCapture("batch 6", `iter ${index + 1}/${iterations} (${label})`)
              }))
            }
          }))
        ),
      batchTimeout
    )
  })
})
