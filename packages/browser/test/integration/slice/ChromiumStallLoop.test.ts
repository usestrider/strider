/**
 * Temporary, never to be merged: launches Chromium, opens a context and a tab, and closes it all, over and over, to
 * catch a browser that stops answering while its first tab is set up.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Browser } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import { chromium } from "../browsers.ts"
import { settings } from "../stallProbe.ts"
import type { Capture } from "../stallProbe.ts"

const backend = Chromium.layer({ executablePath: chromium.executable }).pipe(Layer.provide(NodeServices.layer))

const darwin = process.platform === "darwin"
const caseMs = darwin ? 60_000 : 3_000
const phases = [
  { phase: "one at a time", cases: darwin ? 5 : 1, side: 1 },
  { phase: "three side by side", cases: darwin ? 10 : 1, side: 3 }
]

const captures: Array<Capture> = []
let stopped = false
const totals = new Map<string, number>()

const captured = Effect.promise(async () => {
  const end = performance.now() + 60_000
  while (captures.length === 0 && performance.now() < end) await new Promise((done) => setTimeout(done, 250))
})

describe("Chromium launch loop", () => {
  for (const { cases, phase, side } of phases) {
    for (let index = 1; index <= cases; index++) {
      it.live(
        `${phase}, case ${index}`,
        (ctx) =>
          Effect.gen(function*() {
            if (stopped) ctx.skip()
            if (darwin) assert.isTrue(settings.enabled)
            settings.onCapture = (capture) => {
              captures.push(capture)
              console.log(`capture: pid ${capture.browserPid} ${capture.reason} ${capture.artifact}`)
            }
            const end = performance.now() + caseMs
            let launches = 0
            let slowest = 0
            const failures: Array<string> = []
            const once = Effect.scoped(
              Effect.gen(function*() {
                launches++
                const context = yield* Browser.newContext()
                const start = performance.now()
                yield* context.newPage.pipe(
                  Effect.ensuring(Effect.sync(() => void (slowest = Math.max(slowest, performance.now() - start))))
                )
              }).pipe(
                // While the browser is still open, so the probe can take its stacks
                Effect.tapCause((cause) =>
                  Effect.suspend(() => {
                    stopped = true
                    failures.push(Cause.pretty(cause))
                    console.log(`failure at ${new Date().toISOString()}: ${Cause.pretty(cause)}`)
                    return captured
                  })
                )
              )
            ).pipe(Effect.provide(backend, { local: true }))
            const worker = Effect.gen(function*() {
              while (!stopped && performance.now() < end) {
                const exit = yield* Effect.exit(once)
                // A failed launch or close, which the handler above doesn't see
                if (Exit.isFailure(exit) && failures.length === 0) {
                  stopped = true
                  failures.push(Cause.pretty(exit.cause))
                  console.log(`failure at ${new Date().toISOString()}: ${Cause.pretty(exit.cause)}`)
                  yield* captured
                }
              }
            })
            yield* Effect.all(Array.from({ length: side }, () => worker), { concurrency: "unbounded" })
            totals.set(phase, (totals.get(phase) ?? 0) + launches)
            console.log(
              `${phase}, case ${index}: ${launches} launches (${totals.get(phase)} in phase), ` +
                `slowest newPage ${Math.round(slowest)} ms, ${captures.length} captures`
            )
            assert.deepStrictEqual(failures, [])
          }),
        { timeout: 300_000 }
      )
    }
  }
})
