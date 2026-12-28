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

// Lets one of the driver's time limits pass as soon as a stand-in has written to `record`, so a slow start can't race
// it. In the driver alone: its paired workers have `STRIDER_PAIRED` set. `clearTimeout` clears the interval too.
const expireOnceRecorded = (limit: number, record: string) => `
import { existsSync, statSync } from "node:fs"
if (process.env.STRIDER_PAIRED !== "1") {
  const original = globalThis.setTimeout
  globalThis.setTimeout = (run, ms, ...args) => {
    if (ms !== ${limit}) return original(run, ms, ...args)
    const record = ${JSON.stringify(record)}
    const poll = setInterval(() => {
      if (!existsSync(record) || statSync(record).size === 0) return
      clearInterval(poll)
      run(...args)
    }, 20)
    return poll
  }
}
`

const chromiumVersion = () =>
  JSON.parse(fs.readFileSync(path.join(repository, "packages/browser/test/integration/browsers.json"), "utf8"))
    .chromium.version

const runDriver = (preload: string, browser: string, output: string, ...args: Array<string>) =>
  spawnSync(
    process.execPath,
    [
      // A process ending by `process.exit()` can deadlock Node (see `spawnBin.ts`). Workers inherit this.
      "--single-threaded",
      "--import",
      pathToFileURL(preload).href,
      driver,
      "--output",
      output,
      "--runs",
      "4",
      ...args
    ],
    {
      encoding: "utf8",
      env: { ...process.env, STRIDER_CHROMIUM: browser, STRIDER_ENVIRONMENT: "nix-integration" },
      killSignal: "SIGKILL",
      timeout: 30_000
    }
  )

const started = (pids: string) => {
  // Only positive integers: signaling PID 0, which an empty line parses as, reaches this whole process group
  const found = fs.existsSync(pids) ? fs.readFileSync(pids, "utf8").split("\n").map(Number) : []
  const valid = found.filter((pid) => Number.isSafeInteger(pid) && pid > 0)
  workers.push(...valid)
  return valid
}

const expectFailedRun = (output: string, error: string) => {
  const report = JSON.parse(fs.readFileSync(path.join(output, "comparison.json"), "utf8"))
  expect(report.status).toBe("failed")
  expect(report.error).toContain(error)
  const summary = fs.readFileSync(path.join(output, "summary.md"), "utf8")
  expect(summary).toContain("Comparison status: **failed**")
  expect(summary).toContain(error)
}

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
// base worker exits on its first command, or answers where the head worker is to say nothing. The head worker, like one
// with a Playwright browser open, outlives SIGTERM.
const standIn = (pids: string, head: "answers" | "is silent", ignored: string) => `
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
    if (role === "base" && ${head === "answers"}) process.exit(1)
    if (role === "head" && ${head === "is silent"}) {
      fs.appendFileSync(${JSON.stringify(ignored)}, JSON.stringify(command))
      return
    }
    if (command.library) process.send({ type: "sample", name: "case", library: command.library, ms: 1 })
  })
  process.send({ type: "ready", name: "case" })
  await new Promise(() => {})
}
`

const fakeChromium = (stubs: string, launch = "exit 1") => {
  const browser = path.join(stubs, "chromium")
  fs.writeFileSync(browser, `#!/bin/sh\n[ "$1" = --version ] && exec echo Chromium ${chromiumVersion()}\n${launch}\n`, {
    mode: 0o755
  })
  return browser
}

it.each([
  {
    name: "a failed worker's error, leaving no worker behind, when the other outlives SIGTERM",
    head: "answers" as const,
    error: "base worker failed (1); see worker.log"
  },
  {
    name: "an error naming the wait when a worker never answers, leaving no worker behind",
    head: "is silent" as const,
    error: "head worker gave no answer in 5 minutes to the sample of case (strider, warmup repetition -2)"
  }
])("ends with $name", ({ error, head }) => {
  const stubs = directory("paired-stubs-")
  const output = directory("paired-out-")
  const pids = path.join(stubs, "pids")
  const preload = path.join(stubs, "stand-in.mjs")
  const ignored = path.join(stubs, "ignored")
  fs.writeFileSync(preload, expireOnceRecorded(5 * 60_000, ignored) + standIn(pids, head, ignored))

  const result = runDriver(preload, fakeChromium(stubs), output, "--base", checkout(), "--head", checkout())
  const pidsStarted = started(pids)

  expect(pidsStarted, result.stderr).toHaveLength(2)
  expect(result.error, "the driver ended by itself").toBeUndefined()
  expect(result.status).toBe(1)
  expect(pidsStarted.filter(alive)).toEqual([])
  expect(result.stderr).toContain(error)
  expectFailedRun(output, error)
}, 60_000)

it("ends at its own time limit, with its browser, when the browser runs inside the driver", async () => {
  const stubs = directory("paired-stubs-")
  const output = directory("paired-out-")
  const pids = path.join(stubs, "pids")
  const preload = path.join(stubs, "limit.mjs")
  fs.writeFileSync(preload, expireOnceRecorded(90 * 60_000, pids))
  // A browser that launches and then never says anything
  const browser = fakeChromium(stubs, `echo $$ >> ${pids}\nexec sleep 100`)
  const ref = checkout()
  // What the role diagnostic reads of each ref's engine: the text between these markers, which it replaces
  fs.mkdirSync(path.join(ref, "packages/browser/src/internal"))
  fs.writeFileSync(
    path.join(ref, "packages/browser/src/internal/engine.ts"),
    `export const engine = \`\\nconst focusable = 0\n// ARIA 1.2 global\nconst presentationConflict = 0\n// Only required structural children\`\n`
  )

  const result = runDriver(
    preload,
    browser,
    output,
    "--base",
    ref,
    "--head",
    ref,
    "--only",
    "role-engine-diagnostic"
  )
  const browsers = started(pids)

  expect(browsers, result.stderr).toHaveLength(1)
  expect(result.error, "the driver ended by itself").toBeUndefined()
  expect(result.status).toBe(1)
  // The driver kills it and exits at once, so it can still be waiting to be reaped
  await expect.poll(() => browsers.filter(alive)).toEqual([])
  expectFailedRun(output, "Comparison exceeded 90 minutes")
}, 60_000)

const runFirefoxPhases = (failure: "log" | "deadline" | "cleanup") => {
  const stubs = directory("phases-stubs-")
  const output = directory("phases-out-")
  // Opening the second log fails after the base worker and the local site have started.
  if (failure !== "deadline") fs.mkdirSync(path.join(output, "head.log"))
  const pids = path.join(stubs, "pids")
  const preload = path.join(stubs, "phases.mjs")
  const version = JSON.parse(
    fs.readFileSync(path.join(repository, "packages/browser/test/integration/browsers.json"), "utf8")
  ).chromium.version
  // Stand in for the Nix build and executable version probes. The first worker waits for commands over IPC.
  fs.writeFileSync(
    preload,
    // Let the comparison expire only once a worker has taken a request
    (failure === "deadline" ? expireOnceRecorded(90 * 60_000, pids) : "") + `
import childProcess from "node:child_process"
import * as fs from "node:fs"
import nodeFs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
if (process.send) {
  process.on("message", () => {
    // A pending browser operation keeps the worker alive even after IPC disconnects.
    setInterval(() => {}, 1000)
    fs.appendFileSync(${JSON.stringify(pids)}, String(process.pid))
  })
  process.send({ ready: true })
  await new Promise(() => {})
}
childProcess.execFileSync = (_, args) => args[0] === "build" ? "/unused" : "Chromium ${version}"
if (${failure === "cleanup"}) {
  // As removing a directory does when something still writes into it
  const remove = nodeFs.rmSync
  nodeFs.rmSync = (target, options) => {
    if (String(target).includes("strider-launch-cache-")) throw new Error("ENOTEMPTY: the cache is still being written")
    return remove(target, options)
  }
}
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
  return { result, output, stubs, active: started(pids) }
}

it("ends the Firefox phases run if a later worker's log cannot be opened", () => {
  const { output, result } = runFirefoxPhases("log")
  expect(fs.existsSync(path.join(output, "base.log"))).toBe(true)
  expect(result.stderr).toContain("head.log")
  expect(result.error, "the driver ended by itself").toBeUndefined()
  expect(result.status).toBe(1)
}, 30_000)

it("ends the active Firefox phases worker and removes its cache at the comparison deadline", async () => {
  const { active, output, result, stubs } = runFirefoxPhases("deadline")
  expect(active, result.stderr).toHaveLength(1)
  expect(result.error).toBeUndefined()
  expect(result.status).toBe(1)
  expectFailedRun(output, "Comparison exceeded 90 minutes")
  await expect.poll(() => ({
    workers: active.filter(alive),
    caches: fs.readdirSync(stubs).filter((name) => name.startsWith("strider-launch-cache-"))
  })).toEqual({ workers: [], caches: [] })
}, 30_000)

it("ends the Firefox phases run with the cleanup's error if a cache cannot be removed", () => {
  const { output, result } = runFirefoxPhases("cleanup")
  expect(result.error, "the driver ended by itself").toBeUndefined()
  expect(result.status).toBe(1)
  expectFailedRun(output, "ENOTEMPTY: the cache is still being written")
}, 30_000)
