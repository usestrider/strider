import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Cause from "effect/Cause"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { keepingFailure } from "../src/failures.ts"
import { runScenarios } from "../src/runner.ts"
import type { Scenario } from "../src/scenarios.ts"

class ReplayFailed extends Data.TaggedError("ReplayFailed")<{ readonly url: string }> {}

// A program as a scenario's is: it writes a temporary file, which its scope deletes, then ends as told
const program = Effect.fnUntraced(function*(end: Effect.Effect<string, ReplayFailed>, made: Array<string> = []) {
  const fileSystem = yield* FileSystem.FileSystem
  const file = yield* fileSystem.makeTempFileScoped({ suffix: ".har" })
  made.push(file)
  yield* fileSystem.writeFileString(file, "the recording")
  return yield* end
})

describe("a failed attempt's files", () => {
  let directory: string
  const logged: Array<string> = []
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-failures-"))
    logged.length = 0
  })
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }))

  const run = (effect: ReturnType<typeof program>, kept: string) =>
    Effect.runPromise(
      keepingFailure(effect, kept, (line) => logged.push(line)).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
    )

  const failed = Effect.fail(new ReplayFailed({ url: "https://report.test/api/report" }))

  it("keeps the temporary file and the whole error of a program that fails, which fails as it did", async () => {
    const made: Array<string> = []
    const kept = path.join(directory, "failures", "har-1")

    await expect(run(program(failed, made), kept)).rejects.toMatchObject({ _tag: "ReplayFailed" })

    expect(fs.existsSync(made[0]!)).toBe(false)
    expect(fs.readdirSync(kept).sort()).toEqual([path.basename(made[0]!), "error.txt"].sort())
    expect(fs.readFileSync(path.join(kept, path.basename(made[0]!)), "utf8")).toBe("the recording")
    const error = fs.readFileSync(path.join(kept, "error.txt"), "utf8")
    expect(error).toContain("ReplayFailed")
    expect(error).toContain("https://report.test/api/report")
    expect(logged).toEqual([])
  })

  it("keeps the fields of every failure and defect when a program fails in parallel", async () => {
    const kept = path.join(directory, "parallel-tests-1")
    const urls = ["https://report.test/first", "https://report.test/second", "https://report.test/defect"] as const
    const cause = Cause.combine(
      Cause.combine(
        Cause.fail(new ReplayFailed({ url: urls[0] })),
        Cause.fail(new ReplayFailed({ url: urls[1] }))
      ),
      Cause.die(new ReplayFailed({ url: urls[2] }))
    )

    await expect(run(program(Effect.failCause(cause)), kept)).rejects.toBeDefined()

    const error = fs.readFileSync(path.join(kept, "error.txt"), "utf8")
    for (const url of urls) expect(error).toContain(url)
  })

  it("keeps nothing of a program that passes", async () => {
    const kept = path.join(directory, "har-1")

    await expect(run(program(Effect.succeed("42 sold")), kept)).resolves.toBe("42 sold")

    expect(fs.existsSync(kept)).toBe(false)
  })

  it("logs a copy that fails, and still fails with the program's error", async () => {
    // A file where the directory should go
    const kept = path.join(directory, "taken")
    fs.writeFileSync(kept, "")

    await expect(run(program(failed), kept)).rejects.toMatchObject({ _tag: "ReplayFailed" })

    expect(logged[0]).toContain("could not keep the error")
  })

  it("names each attempt apart, the untimed one included", async () => {
    const attempts: Array<string> = []
    await runScenarios([{ name: "har", expected: "42 sold" } as Scenario], 2, () => ({
      strider: async (attempt) => {
        attempts.push(attempt)
        return "42 sold"
      }
    }), () => {})

    expect(attempts).toEqual(["initial", "1", "2"])
  })
})
