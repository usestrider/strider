import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import * as os from "node:os"
import * as path from "node:path"
import * as vm from "node:vm"
import { expect, it } from "vitest"
import { recordingProblems } from "../src/recordings.ts"
import { scenarios } from "../src/scenarios.ts"
import { selectScenarios, supportedOn } from "../src/selection.ts"

it("prepares a fresh scenario working directory before constructing browser layers", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-setup-"))
  try {
    // Execute the CLI's filesystem setup only, stopping before browser layers are constructed.
    // A fresh checkout has no ignored .data directory. No browser code runs in this regression.
    const source = fs.readFileSync(path.resolve(import.meta.dirname, "../src/bin.ts"), "utf8")
      .split("const selectedLayer =")[0]!
      .replace(/^import .*$/gm, "")
      .replaceAll("import.meta.dirname", JSON.stringify(path.join(root, "packages/scenarios/src")))
    const code = stripTypeScriptTypes(`${source}\nprocess.chdir(recordingsDirectory)`)
    const directory = path.join(root, ".data/scenarios")
    await vm.runInNewContext(`(async () => {${code}})()`, {
      fs,
      os: { ...os, tmpdir: () => root },
      path,
      chromium: {},
      process: {
        argv: ["node", "bin.ts", "--only", "login"],
        env: {
          STRIDER_ENVIRONMENT: "nix-integration",
          STRIDER_CHROMIUM: process.execPath,
          STRIDER_FFMPEG: process.execPath
        },
        chdir: (destination: string) => {
          expect(fs.statSync(destination).isDirectory()).toBe(true)
        }
      }
    })
    const recording = (name: string) => path.join(directory, `${name}.har`)
    expect(recordingProblems(scenarios.filter((scenario) => scenario.name === "login"), recording)).toEqual([])
    expect(recordingProblems(scenarios.filter((scenario) => scenario.name === "controls"), recording)).toEqual([
      `No recording at ${
        recording("the-internet")
      }; required page URLs: https://the-internet.herokuapp.com/dynamic_controls`
    ])
    expect(fs.readdirSync(directory)).toEqual([])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

it("excludes the Chromium-only scenarios from a Firefox run", () => {
  // The runner's own selection, without launching either browser.
  const chosen = supportedOn(selectScenarios(scenarios, undefined, false), "firefox")
  const names = chosen.map((scenario) => scenario.name)
  expect(names).toContain("many-pages")
  expect(names).not.toContain("many-pages-emulated")
  expect(names).not.toContain("the-internet-drag")
  for (
    const expected of [
      "saucedemo",
      "books-toscrape",
      "todomvc",
      "the-internet-iframe",
      "the-internet-scroll",
      "the-internet-tables"
    ]
  ) {
    expect(names).toContain(expected)
  }
  expect(supportedOn(selectScenarios(scenarios, "the-internet-drag", false), "firefox")).toEqual([])
})

it("applies the Firefox exclusion in the scenario runner", () => {
  // Execute the runner's selection before recording fetch or browser startup. Calling the helper directly would
  // miss a runner that accidentally stopped using it.
  const source = fs.readFileSync(path.resolve(import.meta.dirname, "../src/bin.ts"), "utf8")
  const start = source.indexOf("const selected =")
  const end = source.indexOf("if (selected.length === 0)", start)
  expect(start).toBeGreaterThanOrEqual(0)
  expect(end).toBeGreaterThan(start)
  const chosen = vm.runInNewContext(`${stripTypeScriptTypes(source.slice(start, end))}\nselected`, {
    scenarios,
    selectScenarios,
    supportedOn,
    only: undefined,
    paired: false,
    engine: "firefox"
  }) as ReadonlyArray<{ readonly name: string }>
  expect(chosen.map((scenario) => scenario.name)).toContain("many-pages")
  expect(chosen.map((scenario) => scenario.name)).not.toContain("many-pages-emulated")
  expect(chosen.map((scenario) => scenario.name)).not.toContain("the-internet-drag")
})

it("copies the scenario comparison driver into a benchmark checkout", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-overlay-"))
  try {
    // Run the real overlay before it launches workers: no browser or benchmark timing is needed.
    const directory = path.resolve(import.meta.dirname, "../src/benchmarks")
    const source = fs.readFileSync(path.join(directory, "compare-bin.ts"), "utf8")
    const start = source.indexOf("const source = path.resolve(import.meta.dirname")
    const end = source.indexOf("const entry =", start)
    expect(start).toBeGreaterThanOrEqual(0)
    expect(end).toBeGreaterThan(start)
    const code = source.slice(start, end).replaceAll("import.meta.dirname", JSON.stringify(directory))
    vm.runInNewContext(stripTypeScriptTypes(code), {
      fs,
      path,
      root,
      output: path.join(root, "evidence"),
      role: "base",
      values: { workload: "scenarios" },
      manyPagesMode: false
    })
    expect(fs.readFileSync(path.join(root, "packages/scenarios/src/bin.ts"), "utf8"))
      .toBe(fs.readFileSync(path.resolve(directory, "../bin.ts"), "utf8"))
    const expectedManifest = fs.readFileSync(path.resolve(directory, "../../recordings.json"), "utf8")
    expect(fs.readFileSync(path.join(root, "packages/scenarios/recordings.json"), "utf8")).toBe(expectedManifest)
    expect(fs.readFileSync(path.join(root, "evidence/driver/recordings.json"), "utf8")).toBe(expectedManifest)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

it("rejects --upload and --record when --only selects scenarios with no recording", () => {
  for (const flag of ["--upload", "--record"]) {
    const child = spawnSync(process.execPath, [
      path.resolve(import.meta.dirname, "../src/bin.ts"),
      flag,
      "--only",
      "login"
    ], {
      env: {
        STRIDER_ENVIRONMENT: "nix-integration",
        STRIDER_CHROMIUM: process.execPath,
        STRIDER_FFMPEG: process.execPath
      },
      encoding: "utf8",
      timeout: 15_000
    })
    expect(child.status).not.toBe(0)
    expect(child.stderr).toContain("None of the selected scenarios use a recording: login")
  }
})

it("keeps helpers used by both libraries out of their reported implementation lines", () => {
  const source = fs.readFileSync(path.resolve(import.meta.dirname, "../src/scenarios.ts"), "utf8")
  const misattributed: Array<string> = []
  for (const { name } of scenarios.filter((scenario) => scenario.recording && scenario.recording !== "the-internet")) {
    const region = (library: string) => source.split(`// #region ${name}/${library}\n`)[1]!.split("// #endregion")[0]!
    for (const [library, twin] of [["strider", "playwright"], ["playwright", "strider"]] as const) {
      for (const match of region(library).matchAll(/^const (\w+) =/gm)) {
        if (new RegExp(`\\b${match[1]}\\b`).test(region(twin))) {
          misattributed.push(`${name}/${library}: ${match[1]}`)
        }
      }
    }
  }
  expect(misattributed).toEqual([])
})

it.each([{ example: "missing", args: ["--only"] }, { example: "empty", args: ["--only", ""] }])(
  "rejects an upload with a $example --only value",
  ({ args }) => {
    const child = spawnSync(
      process.execPath,
      [path.resolve(import.meta.dirname, "../src/bin.ts"), "--upload", ...args],
      {
        env: {
          STRIDER_ENVIRONMENT: "nix-integration",
          STRIDER_CHROMIUM: process.execPath,
          STRIDER_FFMPEG: process.execPath
        },
        encoding: "utf8",
        timeout: 15_000
      }
    )
    expect(child.status).toBe(1)
    expect(child.stderr).toMatch(/--only|scenario names/i)
    expect(child.stderr).not.toContain("--upload needs")
  }
)

it.each([
  { mode: "--record", example: "missing", args: ["--record", "--only"] },
  { mode: "--record", example: "empty", args: ["--record", "--only", ""] },
  { mode: "--record", example: "blank", args: ["--record", "--only", "  "] },
  { mode: "--record", example: "comma-only", args: ["--record", "--only", ", ,"] },
  { mode: "--record", example: "flag-like", args: ["--only", "--record"] },
  {
    mode: "--record",
    example: "attached local-only name",
    args: ["--record", "--only=login"],
    message: /none of the selected scenarios use a recording: login/i
  },
  { mode: "--record", example: "attached empty value", args: ["--record", "--only="] },
  { mode: "--record", example: "attached blank/comma-only value", args: ["--record", "--only= , "] },
  { mode: "--record", example: "attached flag-like value", args: ["--record", "--only=--record"] },
  { mode: "--record", example: "duplicate", args: ["--record", "--only=saucedemo", "--only=login"] },
  { mode: "--upload", example: "flag-like", args: ["--only", "--upload"] },
  // Accepting the attached value would select a local-only scenario. Rejecting that spelling is also safe.
  {
    mode: "--upload",
    example: "attached local-only name",
    args: ["--upload", "--only=login"],
    message: /--only|none of the selected scenarios use a recording/i
  },
  {
    mode: "--upload",
    example: "attached unknown name",
    args: ["--upload", "--only=missing"],
    message: /Unknown scenarios: missing/
  },
  { mode: "--upload", example: "attached empty value", args: ["--upload", "--only="] },
  { mode: "--upload", example: "attached blank/comma-only value", args: ["--upload", "--only= , "] },
  { mode: "--upload", example: "attached flag-like value", args: ["--upload", "--only=--upload"] },
  { mode: "--upload", example: "duplicate", args: ["--upload", "--only", "saucedemo", "--only=todomvc"] },
  { mode: "run", example: "missing", args: ["--only"] },
  { mode: "run", example: "empty", args: ["--only", ""] },
  { mode: "run", example: "attached empty value", args: ["--only="] },
  { mode: "run", example: "flag-like", args: ["--only", "--runs", "1"] }
])(
  "rejects $mode with $example --only input before running",
  ({ args, message }) => {
    const child = spawnSync(
      process.execPath,
      [path.resolve(import.meta.dirname, "../src/bin.ts"), ...args],
      {
        env: {
          STRIDER_ENVIRONMENT: "nix-integration",
          STRIDER_CHROMIUM: process.execPath,
          STRIDER_FFMPEG: process.execPath
        },
        encoding: "utf8",
        timeout: 15_000
      }
    )
    expect(child.status).toBe(1)
    expect(child.stderr).toMatch(message ?? /--only|scenario names/i)
    expect(child.stderr).not.toContain("--upload needs")
    expect(child.stdout).not.toContain("recording ")
  }
)

it("honors attached --only=saucedemo for --upload without falling back to all recordings", () => {
  const child = spawnSync(
    process.execPath,
    [path.resolve(import.meta.dirname, "../src/bin.ts"), "--upload", "--only=saucedemo"],
    {
      env: {
        STRIDER_ENVIRONMENT: "nix-integration",
        STRIDER_CHROMIUM: process.execPath,
        STRIDER_FFMPEG: process.execPath
      },
      encoding: "utf8",
      timeout: 15_000
    }
  )
  expect(child.status).toBe(1)
  expect(child.stderr).toContain("--upload needs")
  expect(child.stderr).not.toContain("the-internet")
  expect(child.stdout).not.toContain("the-internet")
})

it("selects only the attached --only=saucedemo recording in --record", () => {
  const child = spawnSync(
    process.execPath,
    [path.resolve(import.meta.dirname, "../src/bin.ts"), "--record", "--only=saucedemo"],
    {
      env: {
        STRIDER_ENVIRONMENT: "nix-integration",
        STRIDER_CHROMIUM: "/nonexistent/strider-chromium",
        STRIDER_FFMPEG: process.execPath
      },
      encoding: "utf8",
      timeout: 15_000
    }
  )
  expect(child.status).not.toBe(0)
  expect(child.stdout).toContain("recording saucedemo, live")
  expect(child.stdout).not.toContain("recording the-internet, live")
})
