import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, expect, it } from "vitest"

const driver = path.resolve(import.meta.dirname, "../src/benchmarks/compare-bin.ts")
const repository = path.resolve(import.meta.dirname, "../../..")
const pins = ["pnpm-lock.yaml", "flake.lock", "flake.nix", "packages/browser/test/integration/browsers.json"]
const temporary: Array<string> = []
const workers: Array<number> = []

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

afterEach(() => {
  for (const pid of workers.splice(0)) if (alive(pid)) process.kill(pid, "SIGKILL")
  for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

const directory = (prefix: string) => {
  const created = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  temporary.push(created)
  return created
}

const checkout = () => {
  const root = directory("paired-ref-")
  for (const file of pins) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.copyFileSync(path.join(repository, file), path.join(root, file))
  }
  for (const source of ["packages/browser/src", "packages/scenarios/src"]) {
    fs.mkdirSync(path.join(root, source), { recursive: true })
    fs.writeFileSync(path.join(root, source, "index.ts"), "export {}\n")
  }
  return root
}

// Preloaded into the driver and, through its `execArgv`, into the workers, where it stands in for the benchmark. The
// base worker exits on its first command. The head worker answers, and like one with a Playwright browser open,
// outlives SIGTERM.
const standIn = (pids: string) => `
import * as fs from "node:fs"
import * as path from "node:path"
if (process.env.STRIDER_PAIRED === "1") {
  const role = path.basename(path.dirname(process.argv[process.argv.indexOf("--output") + 1]))
  fs.appendFileSync(${JSON.stringify(pids)}, process.pid + "\\n")
  if (role === "head") {
    process.on("SIGTERM", () => {})
    setInterval(() => {}, 1000)
  }
  process.on("message", (command) => {
    if (role === "base") process.exit(1)
    if (command.library) process.send({ type: "sample", name: "case", library: command.library, ms: 1 })
  })
  process.send({ type: "ready", name: "case" })
  await new Promise(() => {})
}
`

it("ends with a failed worker's error, leaving no worker behind, when the other outlives SIGTERM", () => {
  const stubs = directory("paired-stubs-")
  const output = directory("paired-out-")
  const pids = path.join(stubs, "pids")
  const preload = path.join(stubs, "stand-in.mjs")
  fs.writeFileSync(preload, standIn(pids))
  const version = JSON.parse(
    fs.readFileSync(path.join(repository, "packages/browser/test/integration/browsers.json"), "utf8")
  ).chromium.version
  const browser = path.join(stubs, "chromium")
  fs.writeFileSync(browser, `#!/bin/sh\necho Chromium ${version}\n`, { mode: 0o755 })

  const result = spawnSync(
    process.execPath,
    [
      // The base stand-in ends by `process.exit()`, which can deadlock Node (see `spawnBin.ts`). Workers inherit this.
      "--single-threaded",
      "--import",
      pathToFileURL(preload).href,
      driver,
      "--base",
      checkout(),
      "--head",
      checkout(),
      "--output",
      output,
      "--runs",
      "4"
    ],
    {
      encoding: "utf8",
      env: { ...process.env, STRIDER_CHROMIUM: browser, STRIDER_ENVIRONMENT: "nix-integration" },
      killSignal: "SIGKILL",
      timeout: 30_000
    }
  )
  // Only positive integers: signaling PID 0, which an empty line parses as, reaches this whole process group
  const started = fs.existsSync(pids) ? fs.readFileSync(pids, "utf8").split("\n").map(Number) : []
  workers.push(...started.filter((pid) => Number.isSafeInteger(pid) && pid > 0))

  expect(workers, result.stderr).toHaveLength(2)
  expect(result.error, "the driver ended by itself").toBeUndefined()
  expect(result.status).toBe(1)
  expect(workers.filter(alive)).toEqual([])
  expect(result.stderr).toContain("base worker failed (1); see worker.log")
  const report = JSON.parse(fs.readFileSync(path.join(output, "comparison.json"), "utf8"))
  expect(report.status).toBe("failed")
  expect(report.error).toContain("base worker failed (1)")
  const summary = fs.readFileSync(path.join(output, "summary.md"), "utf8")
  expect(summary).toContain("Comparison status: **failed**")
  expect(summary).toContain("base worker failed (1)")
}, 60_000)

it("ends the Firefox phases run if a later worker's log cannot be opened", () => {
  const stubs = directory("phases-stubs-")
  const output = directory("phases-out-")
  // Opening the second log fails after the base worker and the local site have started.
  fs.mkdirSync(path.join(output, "head.log"))
  const preload = path.join(stubs, "phases.mjs")
  const version = JSON.parse(
    fs.readFileSync(path.join(repository, "packages/browser/test/integration/browsers.json"), "utf8")
  ).chromium.version
  // Stand in for the Nix build and executable version probes. The first worker waits for commands over IPC.
  fs.writeFileSync(
    preload,
    `
import childProcess from "node:child_process"
import { syncBuiltinESMExports } from "node:module"
if (process.send) {
  process.on("message", () => {})
  process.send({ ready: true })
  await new Promise(() => {})
}
childProcess.execFileSync = (_, args) => args[0] === "build" ? "/unused" : "Chromium ${version}"
syncBuiltinESMExports()
`
  )
  const ref = checkout()
  fs.mkdirSync(path.join(ref, "packages/scenarios/src/benchmarks"))
  const result = spawnSync(
    process.execPath,
    [
      "--single-threaded",
      "--import",
      pathToFileURL(preload).href,
      driver,
      "--base",
      ref,
      "--head",
      ref,
      "--output",
      output,
      "--only",
      "firefox-launch-phases",
      "--runs",
      "4"
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        STRIDER_CHROMIUM: process.execPath,
        STRIDER_FIREFOX: process.execPath,
        STRIDER_ENVIRONMENT: "nix-integration",
        TMPDIR: stubs
      },
      killSignal: "SIGKILL",
      timeout: 15_000
    }
  )
  expect(fs.existsSync(path.join(output, "base.log"))).toBe(true)
  expect(result.stderr).toContain("head.log")
  expect(result.error, "the driver ended by itself").toBeUndefined()
  expect(result.status).toBe(1)
}, 30_000)
