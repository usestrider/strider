/** Temporary: times a short Firefox program on macOS with and without `startupCacheDirectory`. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { layer } from "@effect/vitest"
import { Browser } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import { site } from "../adapter/harness.ts"
import { firefox } from "../browsers.ts"

const platform = Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor)

const program = Effect.fnUntraced(function*(origin: string, startupCacheDirectory: string | undefined) {
  const started = performance.now()
  yield* Effect.gen(function*() {
    const page = yield* Browser.newPage()
    yield* page.goto(`${origin}/fixture?html=${encodeURIComponent("<p id=count>0</p>")}`, { waitUntil: "load" })
    yield* page.locator("#count").readText
  }).pipe(
    Effect.provide(Firefox.layer({ executablePath: firefox.executable, startupCacheDirectory })),
    Effect.scoped
  )
  return performance.now() - started
})

const median = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((a, b) => a - b)
  return (sorted[(sorted.length - 1) >> 1]! + sorted[sorted.length >> 1]!) / 2
}

const report = (name: string, rounds: ReadonlyArray<readonly [number, number]>, t: number) => {
  const deltas = rounds.map(([plain, other]) => other - plain)
  const mean = deltas.reduce((a, b) => a + b, 0) / deltas.length
  const variance = deltas.reduce((sum, d) => sum + (d - mean) ** 2, 0) / (deltas.length - 1)
  const half = t * Math.sqrt(variance / deltas.length)
  process.stdout.write(
    `TIMING ${name}: plain median ${median(rounds.map((r) => r[0])).toFixed(1)} ms, other median ${
      median(rounds.map((r) => r[1])).toFixed(1)
    } ms, other - plain ${mean.toFixed(1)} [${(mean - half).toFixed(1)}, ${
      (mean + half).toFixed(1)
    }], ${rounds.length} pairs\n` +
      `TIMING ${name} samples ${JSON.stringify(rounds.map((r) => r.map(Math.round)))}\n`
  )
}

layer(platform, { excludeTestServices: true, timeout: 600_000 })((it) => {
  it.effect.runIf(process.platform === "darwin")("times the startup cache", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const { origin } = yield* site
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "strider-startup-timing-" })
      const run = (cache: string | undefined) => program(origin, cache)
      yield* run(`${root}/filled`)
      for (let i = 0; i < 3; i++) yield* run(undefined)
      const pair = Effect.fnUntraced(function*(round: number, cache: string) {
        if (round % 2 === 0) {
          const plain = yield* run(undefined)
          return [plain, yield* run(cache)] as const
        }
        const other = yield* run(cache)
        return [yield* run(undefined), other] as const
      })
      const reused: Array<readonly [number, number]> = []
      for (let round = 0; round < 40; round++) reused.push(yield* pair(round, `${root}/filled`))
      report("reuse", reused, 2.023)
      const filling: Array<readonly [number, number]> = []
      for (let round = 0; round < 5; round++) filling.push(yield* pair(round, `${root}/empty-${round}`))
      report("fill", filling, 2.776)
    }), 600_000)
})
