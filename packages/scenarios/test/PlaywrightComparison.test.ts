import { execFileSync, spawn } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  checkPins,
  comparisonBrowser,
  halvesProblem,
  runHalves,
  summarize
} from "../src/benchmarks/playwright-comparison.ts"

const temporary: Array<string> = []
afterEach(() => {
  for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})
const directory = () => {
  const made = fs.mkdtempSync(path.join(os.tmpdir(), "comparison-"))
  temporary.push(made)
  return made
}
const write = (root: string, file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
  fs.writeFileSync(path.join(root, file), text)
}

describe("modes", () => {
  it("names the browser of the two comparison modes and no other", () => {
    expect(comparisonBrowser("playwright-comparison-chromium")).toBe("chromium")
    expect(comparisonBrowser("playwright-comparison-firefox")).toBe("firefox")
    expect(comparisonBrowser("login")).toBeUndefined()
    expect(comparisonBrowser(undefined)).toBeUndefined()
  })
})

describe("pins", () => {
  const pins = {
    "flake.lock": "{}",
    "flake.nix": "driver",
    "pnpm-lock.yaml": "lock",
    "packages/browser/test/integration/browsers.json": JSON.stringify({
      chromium: { version: "1.0" },
      firefox: { version: "2.0" }
    }),
    "packages/scenarios/node_modules/playwright-core/package.json": JSON.stringify({ version: "1.64.1" })
  }
  const checkout = (changes: Partial<Record<keyof typeof pins, string>> = {}) => {
    const root = directory()
    for (const [file, text] of Object.entries({ ...pins, ...changes })) write(root, file, text!)
    return root
  }

  it("records a differing flake.nix and lockfile instead of refusing them", () => {
    const differing = checkPins({
      driver: checkout(),
      base: checkout({ "flake.nix": "base", "pnpm-lock.yaml": "other" }),
      head: checkout()
    })
    expect(Object.keys(differing).sort()).toEqual(["flake.nix", "pnpm-lock.yaml"])
    expect(differing["flake.nix"]!.base).not.toBe(differing["flake.nix"]!.driver)
    expect(differing["flake.nix"]!.head).toBe(differing["flake.nix"]!.driver)
  })

  it.each([
    ["flake.lock", "flake.lock", "[]"],
    [
      "Chromium version",
      "packages/browser/test/integration/browsers.json",
      JSON.stringify({ chromium: { version: "1.1" }, firefox: { version: "2.0" } })
    ],
    [
      "Firefox version",
      "packages/browser/test/integration/browsers.json",
      JSON.stringify({ chromium: { version: "1.0" }, firefox: { version: "2.1" } })
    ],
    [
      "playwright-core version",
      "packages/scenarios/node_modules/playwright-core/package.json",
      JSON.stringify({ version: "1.65.0" })
    ]
  ])("refuses a differing %s", (name, file, text) => {
    for (const role of ["base", "head"] as const) {
      const roots = { driver: checkout(), base: checkout(), head: checkout() }
      roots[role] = checkout({ [file]: text })
      expect(() => checkPins(roots)).toThrow(`Environment pin mismatch: ${role} ${name} differs from driver`)
    }
  })
})

// A checkout whose harness is `body`, run with the output directory in `out`
const harness = (body: string) => {
  const root = directory()
  write(
    root,
    "packages/scenarios/src/bin.ts",
    `import * as fs from "node:fs"
import * as path from "node:path"
import { spawn } from "node:child_process"
const out = process.argv[process.argv.indexOf("--output") + 1]
fs.mkdirSync(out)
fs.appendFileSync(path.join(out, "../../order.txt"), path.basename(path.dirname(out)) + " start\\n")
fs.writeFileSync(path.join(out, "seen.json"), JSON.stringify({
  argv: process.argv.slice(2), cwd: process.cwd(), env: Object.keys(process.env)
}))
${body}
fs.appendFileSync(path.join(out, "../../order.txt"), path.basename(path.dirname(out)) + " end\\n")
`
  )
  return root
}
const measured = `fs.writeFileSync(path.join(out, "measurements.json"), JSON.stringify({ scenarios: [] }))`

const run = async (base: string, head: string, deadlineMs = 30_000) => {
  const output = directory()
  const halves = await runHalves({
    roots: { base, head },
    output,
    runs: 4,
    browser: "firefox",
    playwrightFirefox: "/patched/firefox",
    deadlineMs,
    env: { ...process.env, STRIDER_PAIRED: "1", STRIDER_RECORDINGS_SECRET_ACCESS_KEY: "secret" }
  })
  return { output, halves }
}

const state = (pid: number) => {
  try {
    return fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]![0]
  } catch {
    return "gone"
  }
}

describe("halves", () => {
  it("runs each checkout's own harness in turn, whole, without the bucket's credentials", async () => {
    const base = harness(measured)
    const { halves, output } = await run(base, harness(measured))
    expect(fs.readFileSync(path.join(output, "order.txt"), "utf8")).toBe("base start\nbase end\nhead start\nhead end\n")
    const seen = JSON.parse(fs.readFileSync(path.join(output, "base/run/seen.json"), "utf8"))
    expect(seen.argv).toEqual([
      "--runs",
      "4",
      "--browser",
      "firefox",
      "--playwright-firefox",
      "/patched/firefox",
      "--output",
      path.join(output, "base/run")
    ])
    expect(seen.cwd).toBe(fs.realpathSync(base))
    expect(seen.env.filter((name: string) => name.startsWith("STRIDER_RECORDINGS_") || name === "STRIDER_PAIRED"))
      .toEqual([])
    expect(halvesProblem(halves)).toBeUndefined()
  })

  it("keeps a failing harness's measurements, goes on to head, and reports the failure", async () => {
    const { halves } = await run(harness(`${measured}\nprocess.exit(1)`), harness(measured))
    expect(halves.map((half) => [half.role, half.code, half.measurements !== undefined])).toEqual([
      ["base", 1, true],
      ["head", 0, true]
    ])
    expect(halvesProblem(halves)).toBe("base harness exited with 1")
  })

  it("kills a hung harness and what it started, keeping what it wrote", async () => {
    const hung = harness(
      `const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" })
fs.writeFileSync(path.join(out, "attempts.jsonl"), String(child.pid))
await new Promise((resolve) => setTimeout(resolve, 600_000))`
    )
    const { halves, output } = await run(hung, harness(measured), 3_000)
    expect(halves[0]).toMatchObject({ role: "base", timedOut: true, measurements: undefined })
    expect(halves[1]).toMatchObject({ role: "head", timedOut: false, code: 0 })
    expect(halvesProblem(halves)).toBe("base harness exceeded its deadline and was killed, without measurements")
    const pid = Number(fs.readFileSync(path.join(output, "base/run/attempts.jsonl"), "utf8"))
    // Killed, though perhaps not yet reaped by the process that inherited it
    await expect.poll(() => state(pid)).toMatch(/^(gone|Z)$/)
  }, 20_000)
})

describe("summary", () => {
  const stats = (median: number, p90: number) => ({ runs: 4, median, p90, min: median })
  const result = (name: string, strider: number, playwright: number, error?: string) => ({
    scenario: { name, title: name },
    outcome: { strider: { _tag: "Read", text: "" }, playwright: { _tag: "Read", text: "" } },
    failures: error === undefined ? [] : [{ library: "strider", repetition: 2, error }],
    times: { strider: stats(strider, strider * 2), playwright: stats(playwright, playwright * 2) }
  })
  const half = (role: "base" | "head", scenarios: Array<ReturnType<typeof result>>) => ({
    role,
    code: 0,
    signal: null,
    timedOut: false,
    ms: 61_000,
    measurements: { scenarios, metadata: { diagnosticFailures: [] } } as never
  })

  it("sets each commit's gaps to Playwright side by side, with the change and Playwright's drift", () => {
    const written = summarize([
      half("base", [result("login", 150, 100), result("gone", 10, 10)]),
      half("head", [result("login", 132, 110), result("new", 10, 10)])
    ])
    expect(written).toContain("| login | +50.0% | +20.0% | -30.0 | +50.0% | +20.0% | -30.0 | +10.0% / +10.0% |")
    expect(written).toContain("| gone (base only) |")
    expect(written).toContain("| new (head only) |")
  })

  it("withholds a failed scenario's gaps and lists why", () => {
    const written = summarize([
      half("base", [result("login", 150, 100, "it broke")]),
      half("head", [result("login", 120, 100)])
    ])
    expect(written).toContain("| login | incomplete | +20.0% | – | incomplete | +20.0% | – |")
    expect(written).toContain("- login, base, strider, repetition 2: it broke")
  })

  it("says when a commit left no measurements", () => {
    const written = summarize([
      { role: "base", code: null, signal: "SIGKILL", timedOut: true, ms: 1, measurements: undefined },
      half("head", [result("login", 120, 100)])
    ])
    expect(written).toContain("base harness exceeded its deadline and was killed, without measurements")
    expect(written).toContain("| login (head only) |")
  })
})

it("still runs head when base exits partway through writing measurements", async () => {
  const base = harness(`fs.writeFileSync(path.join(out, "measurements.json"), "{")
process.exit(1)`)
  const { halves } = await run(base, harness(measured))
  expect(halves[0]).toMatchObject({ code: 1, measurements: undefined })
  expect(halves[1]).toMatchObject({ code: 0, measurements: { scenarios: [] } })
})

it.runIf(process.platform === "linux")(
  "ends a detached browser after an early harness exit before starting head",
  async () => {
    const base = harness(`const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
  detached: true, stdio: "ignore"
})
fs.writeFileSync(path.join(out, "../../pid"), String(child.pid))
process.exit(1)`)
    const head = harness(`const pid = Number(fs.readFileSync(path.join(out, "../../pid"), "utf8"))
try {
  if (fs.readFileSync("/proc/" + pid + "/stat", "utf8").split(") ")[1][0] !== "Z") {
    process.kill(pid, "SIGKILL")
    process.exit(2)
  }
} catch (error) {
  if (error.code !== "ENOENT") throw error
}
${measured}`)
    const { halves } = await run(base, head)
    expect(halves[1]?.code).toBe(0)
  }
)

it("says why a half's measurements don't parse", async () => {
  const cut = harness(`fs.writeFileSync(path.join(out, "measurements.json"), "{")`)
  const { halves, output } = await run(cut, harness(measured))
  expect(halvesProblem(halves)).toMatch(/^base harness wrote an unreadable measurements\.json: SyntaxError/)
  expect(fs.readFileSync(path.join(output, "base/run/measurements.json"), "utf8")).toBe("{")
})

it.runIf(process.platform === "linux")(
  "ends what a half left behind, whatever became of its parent or environment, and nothing else",
  async () => {
    const sleep = `["-e", "setInterval(() => {}, 1000)"]`
    // A browser in a session of its own whose helper has no environment to read, both orphaned by a clean exit
    const browser = `const { spawn } = require("node:child_process")
const helper = spawn(process.execPath, ${sleep}, { stdio: "ignore", env: {} })
require("node:fs").writeFileSync(process.argv[1], process.pid + " " + helper.pid)
setInterval(() => {}, 1000)`
    const base = harness(`const pids = path.join(out, "pids")
spawn(process.execPath, ["-e", ${JSON.stringify(browser)}, pids], { detached: true, stdio: "ignore" }).unref()
while (!fs.existsSync(pids) || fs.readFileSync(pids, "utf8") === "") {
  await new Promise((resolve) => setTimeout(resolve, 10))
}
${measured}`)
    const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
    try {
      const { halves, output } = await run(base, harness(measured))
      expect(halvesProblem(halves)).toBeUndefined()
      const pids = fs.readFileSync(path.join(output, "base/run/pids"), "utf8").split(" ").map(Number)
      expect(pids).toHaveLength(2)
      for (const pid of pids) await expect.poll(() => state(pid)).toMatch(/^(gone|Z)$/)
      expect(state(bystander.pid!)).toMatch(/^[RSD]$/)
    } finally {
      bystander.kill("SIGKILL")
    }
  },
  20_000
)

it.runIf(process.platform === "linux")(
  "ends a helper whose detached browser exited before the harness",
  async () => {
    const browser = `const helper = require("node:child_process").spawn(
  process.execPath, ["-e", "setTimeout(() => {}, 15000)"], { stdio: "ignore", env: {} }
)
require("node:fs").writeFileSync(process.argv[1], String(helper.pid))
helper.unref()`
    const base = harness(
      `const browser = spawn(process.execPath, ["-e", ${JSON.stringify(browser)}, path.join(out, "helper")], {
  detached: true, stdio: "ignore"
})
await new Promise((resolve) => browser.once("exit", resolve))
${measured}`
    )
    const head = harness(`const pid = Number(fs.readFileSync(path.join(out, "../../base/run/helper"), "utf8"))
try {
  if (fs.readFileSync("/proc/" + pid + "/stat", "utf8").split(") ")[1][0] !== "Z") {
    process.kill(pid, "SIGKILL")
    process.exit(2)
  }
} catch (error) {
  if (error.code !== "ENOENT") throw error
}
${measured}`)
    const { halves } = await run(base, head)
    expect(halves[0]?.code).toBe(0)
    expect(halves[1]?.code).toBe(0)
  }
)

it.runIf(process.platform === "linux")("counts what each half left running", async () => {
  const leaves = harness(`spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  detached: true, stdio: "ignore"
}).unref()
${measured}`)
  const { halves } = await run(leaves, harness(measured))
  expect(halves.map((half) => half.leftover)).toEqual([1, 0])
})

it.runIf(process.platform === "linux")("fails a half it can't mark, without running it", () => {
  const output = directory()
  const module = new URL("../src/benchmarks/playwright-comparison.ts", import.meta.url).href
  const driver = `const { halvesProblem, runHalves } = await import(${JSON.stringify(module)})
const halves = await runHalves({
  roots: { base: ${JSON.stringify(harness(measured))}, head: ${JSON.stringify(harness(measured))} },
  output: ${JSON.stringify(output)}, runs: 4, browser: "chromium", deadlineMs: 30_000, env: process.env
})
console.log(halvesProblem(halves))`
  // With a limit of nothing, there is none below it to mark a half with
  const printed = execFileSync(
    "bash",
    ["-c", `ulimit -q 0 && exec "$@"`, "bash", process.execPath, "--input-type=module", "-e", driver],
    { encoding: "utf8" }
  )
  expect(printed).toContain("base harness didn't run: the driver found no free message queue limit")
  expect(printed).toContain("head harness didn't run")
  expect(fs.existsSync(path.join(output, "order.txt"))).toBe(false)
})
