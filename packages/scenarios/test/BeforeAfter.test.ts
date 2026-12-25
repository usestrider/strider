import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, expect, it } from "vitest"
import { beforeAfter } from "../src/before-after.ts"
import type { Measurements } from "../src/report.ts"

const temporary: Array<string> = []
afterEach(() => {
  for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

interface Case {
  readonly name: string
  /** Strider's time over Playwright's */
  readonly ratio: number
  /** How far the ratio moves between successive pairs */
  readonly spread?: number
  readonly playwright?: number
  readonly error?: string
}

// Only what the section reads of a run
const run = (commit: string, cases: ReadonlyArray<Case>, program = "one", engine = "chromium"): Measurements => ({
  metadata: { engine, sourceCommit: commit },
  runs: 4,
  source: `// #region login/strider\n${program}\n// #endregion\n`,
  scenarios: cases.map(({ error, name, playwright = 100, ratio, spread = 0 }) => ({
    scenario: { name, title: name },
    outcome: { strider: { _tag: "Read", text: "" }, playwright: { _tag: "Read", text: "" } },
    attempts: { strider: 4, playwright: 4 },
    failures: error === undefined ? [] : [1, 2].map((repetition) => ({ library: "strider", repetition, error })),
    samples: [1, 2, 3, 4].flatMap((repetition) =>
      (["strider", "playwright"] as const).map((library) => ({
        library,
        repetition,
        ms: library === "playwright" ? playwright : playwright * (ratio + (repetition % 2 ? spread : -spread)),
        outcome: error !== undefined && library === "strider" && repetition < 3
          ? { _tag: "Failed", error }
          : { _tag: "Read", text: "" }
      }))
    ),
    times: {
      strider: { runs: 4, median: playwright * ratio, p90: playwright * ratio, min: 0 },
      playwright: { runs: 4, median: playwright, p90: playwright, min: 0 }
    }
  }))
} as unknown as Measurements)

const row = (written: string, name: string) =>
  written.split("\n").find((line) => line.startsWith(`| chromium | ${name}`))

it("sets both commits' paired gaps and intervals side by side, with Playwright's drift", () => {
  const written = beforeAfter({
    main: [run("new", [{ name: "steady", ratio: 1.2, playwright: 110 }])],
    baseline: [run("old", [{ name: "steady", ratio: 1.5 }])]
  }).join("\n")
  expect(row(written, "steady")).toBe(
    "| chromium | steady | +50.0% [+50.0%, +50.0%] | +20.0% [+20.0%, +20.0%] | -20.0% [-20.0%, -20.0%] | +10.0% / +10.0% | behind |"
  )
})

it("calls a gap behind only when its whole interval is above 1.10", () => {
  const written = beforeAfter({
    main: [run("new", [{ name: "noisy", ratio: 1.15, spread: 0.2 }, { name: "close", ratio: 1.05 }])],
    baseline: [run("old", [{ name: "noisy", ratio: 1.15 }, { name: "close", ratio: 1.05 }])]
  }).join("\n")
  expect(row(written, "noisy")).toContain("| inconclusive |")
  expect(row(written, "close")).toContain("| – |")
})

it("calls a regression only when it shows with the commits run in both orders", () => {
  const runs = {
    main: [
      run("new", [{ name: "slower", ratio: 1.08 }, { name: "once", ratio: 1.08 }, { name: "only-swapped", ratio: 1 }])
    ],
    baseline: [
      run("old", [{ name: "slower", ratio: 1 }, { name: "once", ratio: 1 }, { name: "only-swapped", ratio: 1 }])
    ]
  }
  expect(row(beforeAfter(runs).join("\n"), "slower")).toContain("| higher, not run swapped |")
  const written = beforeAfter({
    ...runs,
    swapped: [
      run("new", [{ name: "slower", ratio: 1.08 }, { name: "once", ratio: 1 }, { name: "only-swapped", ratio: 1.08 }]),
      run("old", [{ name: "slower", ratio: 1 }, { name: "once", ratio: 1 }, { name: "only-swapped", ratio: 1 }])
    ]
  }).join("\n")
  expect(written).toContain("Run a second time in the opposite order: chromium.")
  expect(row(written, "slower")).toContain("| regressed |")
  expect(row(written, "once")).toContain("| higher in one order only |")
  expect(row(written, "only-swapped")).toContain("| higher in one order only |")
})

// Firefox launch with the commits swapped: each gap's interval reaches into the other's, yet the gap clearly grew
it("calls a regression from the change's own interval, though the two gaps' intervals overlap", () => {
  const commits = (main: number, spread: number) => ({
    main: [run("new", [{ name: "launch", ratio: main, spread }])],
    baseline: [run("old", [{ name: "launch", ratio: 1, spread }])]
  })
  const grown = commits(1.2, 0.08)
  const written = row(beforeAfter({ ...grown, swapped: [...grown.main, ...grown.baseline] }).join("\n"), "launch")
  // The baseline's interval ends above where main's begins
  expect(written).toContain("| -0.3% [-14.0%, +15.5%] | +19.7% [+5.9%, +35.4%] | +20.1% [+2.9%, +40.2%] |")
  expect(written).toContain("| inconclusive; regressed |")
  const unclear = commits(1.05, 0.08)
  expect(row(beforeAfter(unclear).join("\n"), "launch")).toContain("| – |")
})

it("marks scenarios at one commit and changed programs, and lists failures at either", () => {
  const written = beforeAfter({
    main: [run("new", [{ name: "login", ratio: 1 }, { name: "added", ratio: 1 }], "two")],
    baseline: [run("old", [{ name: "login", ratio: 1, error: "it broke" }, { name: "removed", ratio: 1 }])]
  }).join("\n")
  expect(row(written, "login †")).toContain("| incomplete | +0.0% [+0.0%, +0.0%] | – |")
  expect(row(written, "added")).toContain("| main only |")
  expect(row(written, "removed")).toContain("| baseline only |")
  expect(written).toContain("- chromium, `old`, login, strider, timed repetitions 1, 2: it broke")
})

it("is added to the combined report from saved measurements", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "before-after-"))
  temporary.push(directory)
  const save = (name: string, measurements: Measurements) => {
    const file = path.join(directory, `${name}.json`)
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...measurements,
        browser: name,
        date: "2026-01-01",
        launch: { strider: {}, playwright: {} },
        q82: [],
        q103: [],
        tells: { strider: {}, playwright: {} },
        flags: { strider: [], playwright: [] }
      })
    )
    return file
  }
  const at = (commit: string, engine: string) =>
    save(`${commit}-${engine}`, run(commit, [{ name: "login", ratio: 1 }], "one", engine))
  const output = path.join(directory, "RESULTS.md")
  const child = spawnSync(process.execPath, [
    new URL("../src/report-bin.ts", import.meta.url).pathname,
    "--output",
    output,
    "--baseline",
    at("old", "chromium"),
    "--baseline",
    at("old", "firefox"),
    at("new", "chromium"),
    at("new", "firefox")
  ], { encoding: "utf8" })
  expect(child.stderr).toBe("")
  const written = fs.readFileSync(output, "utf8")
  expect(written).toContain("## Before and after")
  expect(written).toContain("| firefox | login | +0.0% [+0.0%, +0.0%] |")
})

it("reports failures seen only with the commits in the opposite order", () => {
  const baseline = run("old", [{ name: "login", ratio: 1 }])
  const written = beforeAfter({
    main: [run("new", [{ name: "login", ratio: 1 }])],
    baseline: [baseline],
    swapped: [run("new", [{ name: "login", ratio: 1, error: "missing login confirmation" }]), baseline]
  }).join("\n")
  expect(written).toContain("missing login confirmation")
})

it("does not claim a second run when only one half matches the compared commits", () => {
  const login = [{ name: "login", ratio: 1 }]
  expect(() =>
    beforeAfter({
      main: [run("new", login)],
      baseline: [run("old", login)],
      swapped: [run("new", login), run("unrelated", login)]
    })
  ).toThrow()
})

it("says which order each failure was seen in, listing one seen in both once", () => {
  const login = (error?: string) => [{ name: "login", ratio: 1, ...(error === undefined ? {} : { error }) }]
  const written = beforeAfter({
    main: [run("new", login("first only"))],
    baseline: [run("old", login("every time"))],
    swapped: [run("new", login("second only")), run("old", login("every time"))]
  })
  const failures = written.filter((line) => line.startsWith("- "))
  expect(failures).toEqual([
    "- chromium, `old`, login, strider, timed repetitions 1, 2: every time (both orders)",
    "- chromium, `new`, login, strider, timed repetitions 1, 2: first only (baseline first)",
    "- chromium, `new`, login, strider, timed repetitions 1, 2: second only (main first)"
  ])
})

it("refuses a swapped run of a browser that isn't compared", () => {
  const login = [{ name: "login", ratio: 1 }]
  expect(() =>
    beforeAfter({
      main: [run("new", login)],
      baseline: [run("old", login)],
      swapped: [run("new", login, "one", "firefox"), run("old", login, "one", "firefox")]
    })
  ).toThrow("firefox")
})

it("includes a diagnostic failure seen only with main first", () => {
  const old = run("old", [])
  const current = run("new", [])
  const diagnosticFailures = [{ section: "Q82", error: "renderer probe failed" }]
  const written = beforeAfter({
    main: [current],
    baseline: [old],
    swapped: [current, { ...old, metadata: { ...old.metadata, diagnosticFailures } }]
  })
  expect(written.filter((line) => line.includes("renderer probe failed"))).toEqual([
    expect.stringContaining("main first")
  ])
})
