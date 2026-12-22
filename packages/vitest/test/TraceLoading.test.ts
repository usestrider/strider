/**
 * Failure tracing loads Browser's experimental Trace module only when a context is enrolled with `trace`, and only on
 * a tested Browser version; where it can't, the test keeps its result, identity and attachments, with one warning.
 */
import type { TestRun } from "@usestrider/browser/test"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import { execFileSync } from "node:child_process"
import { afterEach, assert, beforeEach, describe, it, type TestContext, vi } from "vitest"
import { testedBrowserVersion } from "../src/internal/testedBrowser.ts"
import { isTested, testedRange } from "../src/internal/traceLoader.ts"

vi.mock("node:fs/promises", () => ({ rm: vi.fn(async () => {}) }))

const traceFactory = vi.fn()
const record = vi.fn()

/** Trace as the installed Browser has it: a factory that runs only when the module is imported. */
const mockTrace = (module: () => unknown) => {
  traceFactory.mockImplementation(module)
  vi.doMock("@usestrider/browser/Trace", () => traceFactory())
}

const mockVersion = (version: string) =>
  vi.doMock("@usestrider/browser/package.json", () => ({ default: { name: "@usestrider/browser", version } }))

const recording = {
  remove: Effect.void,
  exportTrace: (_path: string) => Effect.succeed("test/TraceLoading.test.ts")
}

beforeEach(() => {
  vi.resetModules()
  traceFactory.mockReset()
  record.mockReset()
  record.mockImplementation(() => Effect.succeed(recording))
})

afterEach(() => {
  vi.doUnmock("@usestrider/browser/Trace")
  vi.doUnmock("@usestrider/browser/package.json")
})

/**
 * Runs `effect` in a bound callback over a fresh copy of the adapter, whose backend's `newContext` succeeds, opening
 * `contexts` contexts first, and returns its exit, the warnings logged and the test's own attachments.
 */
const run = async <A, E>(
  context: TestContext,
  effect: Effect.Effect<A, E, TestRun.TestRun>,
  options: { readonly trace?: boolean; readonly bound?: boolean; readonly contexts?: number } = {}
) => {
  const { VitestBrowser } = await import("@usestrider/vitest")
  const { Browser } = await import("@usestrider/browser/Browser").then((Browser) => ({ Browser }))
  const warnings: Array<string> = []
  const logger = Logger.make((entry) => {
    if (entry.logLevel === "Warn") warnings.push((entry.message as ReadonlyArray<unknown>).map(String).join(" "))
  })
  const backend = Layer.succeed(Browser.Browser, { newContext: () => Effect.succeed({}) } as never)
  const body = Effect.scoped(Effect.gen(function*() {
    for (let i = 0; i < (options.contexts ?? 1); i++) yield* Browser.newContext()
    return yield* effect
  }))
  const exit = await Effect.runPromiseExit(
    (options.bound === false ? body : body.pipe(VitestBrowser.withTest(context))).pipe(
      Effect.provide(
        VitestBrowser.layer(backend, options.trace === false ? undefined : { trace: { directory: ".data/traces" } })
      ),
      Effect.provideService(Logger.CurrentLoggers, new Set([logger]))
    )
  )
  const attachments = context.task.artifacts.filter((artifact) => artifact.type === "@usestrider/browser")
  return { exit, warnings, attachments }
}

const failure = new Error("assertion")

describe("VitestBrowser failure tracing", () => {
  it("never imports Trace on the trace-free path", async (context) => {
    mockVersion(testedBrowserVersion)
    mockTrace(() => ({ record }))
    const { VitestBrowser } = await import("@usestrider/vitest")
    assert.isFunction(VitestBrowser.layer)
    const withoutTrace = await run(context, Effect.die(failure), { trace: false })
    const unbound = await run(context, Effect.die(failure), { bound: false })
    assert.isTrue(Exit.isFailure(withoutTrace.exit))
    assert.isTrue(Exit.isFailure(unbound.exit))
    assert.strictEqual(traceFactory.mock.calls.length, 0)
    assert.deepStrictEqual([...withoutTrace.warnings, ...unbound.warnings], [])
  })

  it("records and attaches a failure on the tested version", async (context) => {
    mockVersion(testedBrowserVersion)
    mockTrace(() => ({ record }))
    const { exit, warnings, attachments } = await run(context, Effect.die(failure))
    assert.deepStrictEqual(exit, Exit.die(failure))
    assert.strictEqual(traceFactory.mock.calls.length, 1)
    assert.strictEqual(record.mock.calls.length, 1)
    assert.deepStrictEqual(warnings, [])
    assert.strictEqual(attachments.length, 1)
  })

  for (
    const [name, setup, reason] of [
      [
        "an untested version",
        () => {
          mockVersion("0.0.1")
          mockTrace(() => ({ record }))
        },
        `@usestrider/browser 0.0.1 is outside the tested range ${testedRange()}`
      ],
      [
        "a missing module",
        () => {
          mockVersion(testedBrowserVersion)
          mockTrace(() => {
            throw new Error("Cannot find module '@usestrider/browser/Trace'")
          })
        },
        "could not load @usestrider/browser/Trace: "
      ],
      [
        "a module that fails to load",
        () => {
          mockVersion(testedBrowserVersion)
          mockTrace(() => {
            throw new SyntaxError("Unexpected token")
          })
        },
        "could not load @usestrider/browser/Trace: "
      ],
      [
        "a module without record",
        () => {
          mockVersion(testedBrowserVersion)
          mockTrace(() => ({}))
        },
        "@usestrider/browser/Trace has no record function"
      ]
    ] as const
  ) {
    it(`warns once on ${name} and keeps the test's result, identity and attachments`, async (context) => {
      setup()
      const { exit, warnings, attachments } = await run(
        context,
        Effect.gen(function*() {
          const { TestRun } = yield* Effect.promise(() => import("@usestrider/browser/test/TestRun"))
          const testRun = yield* TestRun
          yield* testRun.attach({ screenshot: "test/TraceLoading.test.ts" as never })
          assert.include(testRun.info.id, name)
          return yield* Effect.fail("failed")
        }),
        { contexts: 2 }
      )
      assert.deepStrictEqual(exit, Exit.fail("failed"))
      assert.strictEqual(record.mock.calls.length, 0)
      assert.strictEqual(warnings.length, 1)
      assert.include(warnings[0], `VitestBrowser: failure tracing is unavailable: ${reason}`)
      // The test's own screenshot, and no trace.
      assert.deepStrictEqual(attachments.map((artifact) => artifact.artifact), ["Screenshot"])
      if (name === "an untested version") assert.strictEqual(traceFactory.mock.calls.length, 0)
      const again = await run(context, Effect.void)
      assert.isTrue(Exit.isSuccess(again.exit))
      assert.deepStrictEqual(again.warnings, [], "one warning per process")
    })
  }

  it("keeps running when a native Trace import rejects with a value that cannot be converted to text", () => {
    // Vitest wraps a thrown mock-factory value in an Error. Use Node to retain the actual import rejection.
    const script = `
      import { registerHooks } from "node:module"
      import * as Effect from "effect/Effect"
      import { tracer } from "./src/internal/traceLoader.ts"
      registerHooks({
        resolve(specifier, context, next) {
          if (specifier === "@usestrider/browser/Trace") {
            return { shortCircuit: true, url: "data:text/javascript,throw Object.create(null)" }
          }
          return next(specifier, context)
        }
      })
      const value = await Effect.runPromise(tracer)
      console.log("continued without tracer", value === undefined)
    `
    const output = execFileSync(process.execPath, ["--input-type=module", "--eval", script], {
      cwd: new URL("../", import.meta.url),
      encoding: "utf8"
    })
    assert.include(output, "VitestBrowser: failure tracing is unavailable")
    assert.include(output, "continued without tracer true")
  })

  it("still interrupts when tracing is unavailable", async (context) => {
    mockVersion("0.0.1")
    const { exit, warnings } = await run(context, Effect.interrupt)
    assert.isTrue(Exit.hasInterrupts(exit))
    assert.strictEqual(warnings.length, 1)
  })
})

describe("the tested Browser range", () => {
  it("is the built version's major and minor, from that version up", () => {
    assert.isTrue(isTested("0.19.0", "0.19.0"))
    assert.isTrue(isTested("0.19.4", "0.19.0"))
    assert.isFalse(isTested("0.18.9", "0.19.0"))
    assert.isFalse(isTested("0.20.0", "0.19.0"))
    assert.isFalse(isTested("1.19.0", "0.19.0"))
    assert.isFalse(isTested("0.19.0", "0.19.1"))
    assert.isFalse(isTested("not a version", "0.19.0"))
    assert.strictEqual(testedRange("0.19.0"), ">=0.19.0 <0.20.0")
  })

  it.each([
    "1.0.1-rc.01",
    "1.0.1-rc..2",
    "1.0.1+build."
  ])("does not enable tracing on invalid version %s", (installed) => {
    assert.isFalse(isTested(installed, "1.0.0"))
  })

  it("compares large numeric prerelease identifiers exactly", () => {
    assert.isFalse(isTested("1.0.0-rc.9007199254740992", "1.0.0-rc.9007199254740993"))
  })

  it("orders prereleases as semver does", () => {
    assert.isTrue(isTested("1.0.0", "1.0.0-rc.1"))
    assert.isTrue(isTested("1.0.0-rc.2", "1.0.0-rc.1"))
    assert.isTrue(isTested("1.0.0-rc.10", "1.0.0-rc.2"))
    assert.isTrue(isTested("1.0.0-rc.1.1", "1.0.0-rc.1"))
    assert.isTrue(isTested("1.0.0-rc", "1.0.0-beta"))
    assert.isTrue(isTested("1.0.0-rc.1", "1.0.0-rc.1+build.5"))
    assert.isFalse(isTested("1.0.0-rc.0", "1.0.0-rc.1"))
    assert.isFalse(isTested("1.0.0-rc.1", "1.0.0"))
    assert.isFalse(isTested("1.0.0-1", "1.0.0-alpha"))
  })
})
