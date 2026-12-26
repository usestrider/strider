import * as fs from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import * as os from "node:os"
import * as path from "node:path"
import * as vm from "node:vm"
import { expect, it } from "vitest"
import { writeStart } from "../src/metadata.ts"
import { parseOptions } from "../src/options.ts"
import * as Recordings from "../src/recordings.ts"
import { recordings, scenarios } from "../src/scenarios.ts"
import { selectRecordings, selectScenarios, supportedOn } from "../src/selection.ts"
import { spawnBin, spawnTimeout } from "./spawnBin.ts"

const bin = path.resolve(import.meta.dirname, "../src/bin.ts")
// Room for the process to be killed at its own limit, and for the assertions after it
const spawnTestTimeout = spawnTimeout + 5_000

/**
 * Parses `args` and runs the CLI's own `--upload` and `--record` branches, with no bucket credentials and nothing
 * that would launch a browser. Gives what was printed and the status the process would end with: the first one passed
 * to `process.exit`, 1 for an uncaught error, whose message is added to standard error, or 0.
 */
const runRecordingModes = async (args: ReadonlyArray<string>) => {
  const source = fs.readFileSync(bin, "utf8")
  const start = source.indexOf("if (argv.includes(\"--upload\"))")
  const end = source.indexOf("const unsupported", start)
  expect(start).toBeGreaterThanOrEqual(0)
  expect(end).toBeGreaterThan(start)
  let stdout = ""
  let stderr = ""
  let status: number | undefined
  try {
    await vm.runInNewContext(`(async () => {${stripTypeScriptTypes(source.slice(start, end))}})()`, {
      ...parseOptions(args),
      argv: args,
      scenarios,
      recordings,
      selectRecordings,
      Recordings: { ...Recordings, storeFromEnvironment: () => undefined },
      files: { recording: (name: string) => `${name}.har` },
      log: (line: string) => stdout += `${line}\n`,
      ManagedRuntime: { make: () => ({ runPromise: async () => {}, dispose: async () => {} }) },
      Effect: { scoped: () => undefined },
      process: {
        stderr: { write: (text: string) => stderr += text },
        exit: (code: number) => {
          status ??= code
          // Stops the lines there, as the process would
          throw new Error("process.exit")
        }
      }
    })
  } catch (error) {
    if (status === undefined) {
      status = 1
      stderr += (error as Error).message
    }
  }
  return { status: status ?? 0, stdout, stderr }
}

/** Runs the scenario runner's own selection lines, before any recording is fetched or browser started. */
const runSelection = (only: string | undefined, engine: "chromium" | "firefox") => {
  const source = fs.readFileSync(bin, "utf8")
  const start = source.indexOf("const selected =")
  const end = source.indexOf("if (selected.length === 0)", start)
  expect(start).toBeGreaterThanOrEqual(0)
  expect(end).toBeGreaterThan(start)
  return vm.runInNewContext(`${stripTypeScriptTypes(source.slice(start, end))}\nselected`, {
    scenarios,
    selectScenarios,
    supportedOn,
    only,
    paired: false,
    engine
  }) as ReadonlyArray<{ readonly name: string }>
}

it("prepares a fresh scenario working directory before constructing browser layers", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-setup-"))
  try {
    // Execute the CLI's filesystem setup only, stopping before browser layers are constructed.
    // A fresh checkout has no ignored .data directory. No browser code runs in this regression.
    const source = fs.readFileSync(bin, "utf8")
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
      parseOptions,
      writeStart,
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
    expect(Recordings.recordingProblems(scenarios.filter((scenario) => scenario.name === "login"), recording)).toEqual(
      []
    )
    expect(Recordings.recordingProblems(scenarios.filter((scenario) => scenario.name === "controls"), recording))
      .toEqual([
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

it("rejects an unknown scenario name in an ordinary run", () => {
  const { only } = parseOptions(["--only", "no-such-scenario"])
  expect(() => runSelection(only, "chromium")).toThrow("Unknown scenarios: no-such-scenario")
})

it("applies the Firefox exclusion in the scenario runner", () => {
  // Calling the helper directly would miss a runner that accidentally stopped using it
  const chosen = runSelection(undefined, "firefox")
  expect(chosen.map((scenario) => scenario.name)).toContain("many-pages")
  expect(chosen.map((scenario) => scenario.name)).not.toContain("many-pages-emulated")
  expect(chosen.map((scenario) => scenario.name)).not.toContain("the-internet-drag")
})

// Imports the driver leaves to the checkout it compares
const checkoutsOwn = [
  // The checkout's own Chromium launch arguments, which are part of what a benchmark measures
  "../../browser/src/internal/profiles.ts",
  // `--q82` alone, which no comparison passes
  "../benchmark/observation-profile.ts"
]

it.each(["scenarios", "bench"])("copies the %s comparison driver into a benchmark checkout", (workload) => {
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
      values: { workload },
      manyPagesMode: false
    })
    const target = path.join(root, "packages/scenarios/src")
    const entry = workload === "bench" ? "benchmarks/bin.ts" : "bin.ts"
    expect(fs.readFileSync(path.join(target, entry), "utf8"))
      .toBe(fs.readFileSync(path.resolve(directory, "..", entry), "utf8"))
    // Every file a copied one imports by a relative path was copied too, or the checkout runs its own, or lacks it
    const copied = fs.readdirSync(target, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts"))
    const missing = copied.flatMap((file) =>
      [...fs.readFileSync(path.join(target, file), "utf8").matchAll(/(?:\bfrom |\bimport\(|^import )"(\.[^"]+)"/gm)]
        .map((match) => path.relative(target, path.resolve(target, path.dirname(file), match[1]!)))
        .filter((imported) => !fs.existsSync(path.join(target, imported)) && !checkoutsOwn.includes(imported))
        .map((imported) => `${file} imports ${imported}`)
    )
    expect(missing).toEqual([])
    if (workload === "bench") return
    const expectedManifest = fs.readFileSync(path.resolve(directory, "../../recordings.json"), "utf8")
    expect(fs.readFileSync(path.join(root, "packages/scenarios/recordings.json"), "utf8")).toBe(expectedManifest)
    expect(fs.readFileSync(path.join(root, "evidence/driver/recordings.json"), "utf8")).toBe(expectedManifest)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

it("rejects --upload and --record when --only selects scenarios with no recording", async () => {
  for (const flag of ["--upload", "--record"]) {
    const { status, stderr } = await runRecordingModes([flag, "--only", "login"])
    expect(status).toBe(1)
    expect(stderr).toContain("None of the selected scenarios use a recording: login")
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
  async ({ args }) => {
    const { status, stderr } = await runRecordingModes(["--upload", ...args])
    expect(status).toBe(1)
    expect(stderr).toMatch(/--only|scenario names/i)
    expect(stderr).not.toContain("--upload needs")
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
  async ({ args, message }) => {
    const { status, stderr, stdout } = await runRecordingModes(args)
    expect(status).toBe(1)
    expect(stderr).toMatch(message ?? /--only|scenario names/i)
    expect(stderr).not.toContain("--upload needs")
    expect(stdout).not.toContain("recording ")
  }
)

it("honors attached --only=saucedemo for --upload without falling back to all recordings", async () => {
  const { status, stderr, stdout } = await runRecordingModes(["--upload", "--only=saucedemo"])
  expect(status).toBe(1)
  expect(stderr).toContain("--upload needs")
  expect(stderr).not.toContain("the-internet")
  expect(stdout).not.toContain("the-internet")
})

it("selects only the attached --only=saucedemo recording in --record", () => {
  const child = spawnBin(["--record", "--only=saucedemo"], {
    STRIDER_ENVIRONMENT: "nix-integration",
    STRIDER_CHROMIUM: "/nonexistent/strider-chromium",
    STRIDER_FFMPEG: process.execPath
  })
  expect(child).toMatchObject({
    status: 1,
    signal: null,
    stderr: expect.stringContaining("No browser executable found at /nonexistent/strider-chromium")
  })
  expect(child.stdout).toContain("recording saucedemo, live")
  expect(child.stdout).not.toContain("recording the-internet, live")
}, spawnTestTimeout)

it("rejects a local-only --record before recording, keeping bucket keys out of every file it writes", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-output-"))
  try {
    const output = path.join(directory, "output")
    const child = spawnBin(["--record", "--only=login", "--output", output], {
      // The process's own temporary files land here too
      TMPDIR: directory,
      STRIDER_ENVIRONMENT: "nix-integration",
      STRIDER_CHROMIUM: process.execPath,
      STRIDER_FFMPEG: process.execPath,
      STRIDER_RECORDINGS_ACCOUNT_ID: "test-account",
      STRIDER_RECORDINGS_BUCKET: "test-bucket",
      STRIDER_RECORDINGS_ACCESS_KEY_ID: "test-access-key",
      STRIDER_RECORDINGS_SECRET_ACCESS_KEY: "test-secret-key"
    })
    expect(child.status).toBe(1)
    expect(child.stderr).toContain("None of the selected scenarios use a recording: login")
    expect(child.stdout).not.toContain("recording ")
    const written = fs.readdirSync(directory, { recursive: true, encoding: "utf8" })
      .map((file) => path.join(directory, file))
      .filter((file) => fs.statSync(file).isFile())
    expect(written).toContain(path.join(output, "start.json"))
    const holdingKeys = written.filter((file) => /test-(access|secret)-key/.test(fs.readFileSync(file, "utf8")))
    expect(holdingKeys).toEqual([])
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}, spawnTestTimeout)
