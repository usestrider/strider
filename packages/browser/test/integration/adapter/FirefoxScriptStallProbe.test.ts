/**
 * The macOS Firefox script-stall probe captures live Firefox parent and `plugin-container` `tab` stacks when a
 * `page.evaluate` stays unanswered past the threshold, and captures nothing for a fast call.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, layer } from "@effect/vitest"
import { Browser } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { existsSync, readFileSync, rmSync, statSync } from "node:fs"
import * as path from "node:path"
import { afterEach } from "vitest"
import { assertPinned, firefox } from "../browsers.ts"
import { type Capture, limits, settings } from "../firefoxScriptStallProbe.ts"
import { site } from "./harness.ts"

const thresholdMs = 300
const timeout = 30_000

const backend = Firefox.layer({ executablePath: firefox.executable }).pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))
)

describe.runIf(process.platform === "darwin")("Firefox script stall probe", () => {
  const saved = { ...settings }
  const artifacts: Array<string> = []

  afterEach(() => {
    Object.assign(settings, {
      enabled: saved.enabled,
      thresholdMs: saved.thresholdMs,
      intervalMs: saved.intervalMs,
      last: saved.last,
      busy: false,
      directory: saved.directory,
      rootPid: saved.rootPid,
      run: saved.run,
      onCapture: saved.onCapture
    })
    for (const file of artifacts.splice(0)) rmSync(file, { force: true })
  })

  const observe = (wait: number) => {
    const captures: Array<Capture> = []
    let resolve: (capture: Capture) => void = () => {}
    const first = new Promise<Capture | undefined>((done) => {
      resolve = done
      const timer = setTimeout(() => done(undefined), wait)
      timer.unref()
    })
    Object.assign(settings, {
      enabled: true,
      thresholdMs,
      intervalMs: limits.intervalMs,
      last: undefined,
      busy: false,
      onCapture: (capture: Capture) => {
        if (capture.artifact !== undefined) artifacts.push(path.join(settings.directory, capture.artifact))
        captures.push(capture)
        resolve(capture)
      }
    })
    return { first, captures }
  }

  layer(backend, { excludeTestServices: true })((it) => {
    it.effect(
      "captures live Firefox parent and tab stacks on a slow page.evaluate",
      () =>
        Effect.gen(function*() {
          const served = yield* site
          const browser = yield* Browser.Browser
          assertPinned("Firefox", browser.info.version, firefox.version)
          const context = yield* browser.defaultContext.control
          const page = yield* context.newPage
          yield* page.goto(`${served.origin}/hello`, { waitUntil: "load" })

          const { first } = observe(20_000)
          const answer = yield* page.evaluate(
            () => new Promise<string>((resolve) => setTimeout(() => resolve("done"), 1_500))
          )
          assert.strictEqual(answer, "done")

          const capture = yield* Effect.promise(() => first)
          assert.isDefined(capture)
          assert.strictEqual(capture.call.method, "script.callFunction")
          assert.isAtLeast(capture.unansweredMs, thresholdMs)
          assert.isAtLeast(capture.parents.length, 1)
          assert.isAtLeast(capture.tabs.length, 1)
          assert.isTrue(capture.processes.ok, capture.processes.error)
          assert.isTrue(capture.uptime.ok, capture.uptime.error)
          assert.isTrue(capture.vmStat.ok, capture.vmStat.error)

          const parentSample = capture.samples.find((sample) => sample.role === "parent")
          assert.isDefined(parentSample)
          assert.isTrue(parentSample.ok, parentSample.error)
          assert.include(parentSample.output, "Call graph")

          const tabSample = capture.samples.find((sample) => sample.role === "tab")
          assert.isDefined(tabSample)
          assert.isTrue(tabSample.ok, tabSample.error)
          assert.include(tabSample.output, "Call graph")

          assert.isDefined(capture.artifact, capture.artifactError)
          assert.match(capture.artifact, /^firefox-script-stall-\d+-\d+\.json$/)
          const file = path.join(settings.directory, capture.artifact)
          assert.isTrue(existsSync(file))
          assert.isAtMost(statSync(file).size, limits.artifactBytes)
          assert.strictEqual(JSON.parse(readFileSync(file, "utf8")).artifact, capture.artifact)
        }),
      timeout
    )

    it.effect(
      "captures nothing on a fast page.evaluate",
      () =>
        Effect.gen(function*() {
          const served = yield* site
          const browser = yield* Browser.Browser
          assertPinned("Firefox", browser.info.version, firefox.version)
          const context = yield* browser.defaultContext.control
          const page = yield* context.newPage
          yield* page.goto(`${served.origin}/hello`, { waitUntil: "load" })

          const { captures, first } = observe(4 * thresholdMs)
          const sum = yield* page.evaluate(() => 1 + 1)
          assert.strictEqual(sum, 2)

          const capture = yield* Effect.promise(() => first)
          assert.isUndefined(capture)
          assert.lengthOf(captures, 0)
          assert.isUndefined(settings.last)
          assert.isFalse(settings.busy)
        }),
      timeout
    )
  })
})
