/**
 * Strider against Playwright on a hosted runner, at two commits: each checkout runs its own harness, unmodified and
 * whole, one after the other on the same machine. Playwright is the same in both, so how far its times move between
 * the two is how far the runner moved.
 */
import { execFileSync, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"
import * as Recordings from "../recordings.ts"
import { gap, type Measurements } from "../report.ts"

type Role = "base" | "head"
type Engine = "chromium" | "firefox"

export const comparisonBrowser = (only: string | undefined): Engine | undefined =>
  only === "playwright-comparison-chromium"
    ? "chromium"
    : only === "playwright-comparison-firefox"
    ? "firefox"
    : undefined

const browsersFile = "packages/browser/test/integration/browsers.json"
const hash = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex")
const json = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"))

/**
 * Refuses checkouts that would measure with another environment, browser or Playwright than the driver provides.
 * Returns the hashes of the pinned files that differ otherwise, by file and role.
 */
export const checkPins = (roots: Record<"driver" | Role, string>) => {
  const pinned = (root: string) => {
    const browsers = json(path.join(root, browsersFile))
    return {
      "flake.lock": hash(path.join(root, "flake.lock")),
      "Chromium version": browsers.chromium.version as string,
      "Firefox version": browsers.firefox.version as string,
      "playwright-core version": json(path.join(root, "packages/scenarios/node_modules/playwright-core/package.json"))
        .version as string
    }
  }
  const driver = pinned(roots.driver)
  for (const role of ["base", "head"] as const) {
    for (const [name, value] of Object.entries(pinned(roots[role]))) {
      if (value !== driver[name as keyof typeof driver]) {
        throw new Error(`Environment pin mismatch: ${role} ${name} differs from driver`)
      }
    }
  }
  const differing: Record<string, Record<"driver" | Role, string>> = {}
  for (const file of ["flake.nix", "pnpm-lock.yaml", browsersFile]) {
    const hashes = {
      driver: hash(path.join(roots.driver, file)),
      base: hash(path.join(roots.base, file)),
      head: hash(path.join(roots.head, file))
    }
    if (new Set(Object.values(hashes)).size > 1) differing[file] = hashes
  }
  return differing
}

export interface Half {
  readonly role: Role
  readonly code: number | null
  readonly signal: string | null
  readonly timedOut: boolean
  readonly ms: number
  /** Absent when the harness never wrote them, or what it wrote doesn't parse */
  readonly measurements: Measurements | undefined
  /** Why the `measurements.json` the harness left doesn't parse */
  readonly unreadable?: string | undefined
}

interface Options {
  readonly roots: Record<Role, string>
  readonly output: string
  readonly runs: number
  readonly browser: Engine
  readonly playwrightFirefox?: string | undefined
  readonly deadlineMs: number
  readonly env: NodeJS.ProcessEnv
}

const kill = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL")
  } catch (error) {
    // What it may not signal stays among the half's processes, which `end` gives up on
    if (!["ESRCH", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
  }
}

/** The variable a half's processes inherit, which still finds them once their parents have exited */
const mark = "STRIDER_COMPARISON_HALF"

const read = (file: string) => {
  try {
    return fs.readFileSync(file, "utf8")
  } catch {
    // Exited since it was listed, or not ours to read
    return ""
  }
}

/** Every process still running, where there is a `/proc` to list them */
const running = () =>
  (fs.existsSync("/proc/self/stat") ? fs.readdirSync("/proc") : []).filter((name) => /^\d+$/.test(name)).flatMap(
    (name) => {
      const stat = read(`/proc/${name}/stat`)
      // The fields after the command, which may itself hold spaces and parentheses
      const [state, parent, , session] = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
      return stat === "" || state === "Z"
        ? []
        : [{ pid: Number(name), parent: Number(parent), session: Number(session) }]
    }
  )

/**
 * The half's processes: those carrying its mark, what they started, and whatever shares a session with any of them.
 * The harness leads a session of its own, so every such session was started by the half. A browser's helpers can
 * overwrite or hide their environment, which the last two cover. `sessions` collects across calls, so a process stays
 * found after the one that led to it has gone.
 */
const halfProcesses = (value: string, sessions: Set<number>): Array<number> => {
  const all = running()
  const found = new Set(
    all.filter(({ pid }) => read(`/proc/${pid}/environ`).split("\0").includes(`${mark}=${value}`)).map(({ pid }) => pid)
  )
  for (let size = -1; size !== found.size;) {
    size = found.size
    for (const { parent, pid, session } of all) {
      if (found.has(pid)) sessions.add(session)
      else if (found.has(parent) || sessions.has(session)) found.add(pid)
    }
  }
  return [...found]
}

/** Kills the half's processes until none are left running */
const end = async (value: string, sessions: Set<number>) => {
  const giveUp = performance.now() + 10_000
  for (let left = halfProcesses(value, sessions); left.length > 0; left = halfProcesses(value, sessions)) {
    if (performance.now() > giveUp) throw new Error(`Could not end the harness's processes: ${left.join(", ")}`)
    for (const pid of left) kill(pid)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const runHalf = async (role: Role, options: Options): Promise<Half> => {
  const directory = path.join(options.output, role)
  fs.mkdirSync(directory, { recursive: true })
  const run = path.join(directory, "run")
  // The harness keeps its environment among its artifacts, and older ones keep the bucket's keys with it
  const value = randomUUID()
  const env = {
    ...Object.fromEntries(
      Object.entries(options.env).filter(([name]) =>
        !name.startsWith("STRIDER_RECORDINGS_") && name !== "STRIDER_PAIRED"
      )
    ),
    [mark]: value
  }
  const args = [
    path.join(options.roots[role], "packages/scenarios/src/bin.ts"),
    "--runs",
    String(options.runs),
    "--browser",
    options.browser,
    ...(options.playwrightFirefox === undefined ? [] : ["--playwright-firefox", options.playwrightFirefox]),
    "--output",
    run
  ]
  const log = fs.openSync(path.join(directory, "worker.log"), "w")
  const started = performance.now()
  // A session of its own, which tells what it starts apart from everything else
  const child = spawn(process.execPath, args, {
    cwd: options.roots[role],
    env,
    detached: true,
    stdio: ["ignore", log, log]
  })
  fs.closeSync(log)
  const sessions = new Set<number>()
  let timedOut = false
  const deadline = setTimeout(() => {
    timedOut = true
    // Playwright starts its browser in a group of its own: find everything while the harness still leads to it
    const started = halfProcesses(value, sessions)
    kill(-child.pid!)
    for (const pid of started) kill(pid)
  }, options.deadlineMs)
  let code: number | null
  let signal: string | null
  try {
    ;[code, signal] = await new Promise<[number | null, string | null]>((resolve, reject) => {
      child.on("error", reject)
      child.on("exit", (code, signal) => resolve([code, signal]))
    })
  } finally {
    clearTimeout(deadline)
    // Whatever the harness left running would run under the next one's timings
    if (child.pid !== undefined) {
      kill(-child.pid)
      await end(value, sessions)
    }
  }
  const measurements = path.join(run, "measurements.json")
  const ms = performance.now() - started
  const half = { role, code, signal, timedOut, ms }
  if (!fs.existsSync(measurements)) return { ...half, measurements: undefined }
  try {
    return { ...half, measurements: json(measurements) }
  } catch (error) {
    // Cut short as the harness died: the file stays among the artifacts, and the next half still runs
    return { ...half, measurements: undefined, unreadable: String(error) }
  }
}

/** Base's harness, then head's; a failure in the first doesn't stop the second */
export const runHalves = async (options: Options): Promise<Array<Half>> => [
  await runHalf("base", options),
  await runHalf("head", options)
]

const problem = ({ code, measurements, role, signal, timedOut, unreadable }: Half) => {
  const without = unreadable !== undefined
    ? `, with an unreadable measurements.json: ${unreadable}`
    : measurements === undefined
    ? ", without measurements"
    : ""
  if (timedOut) return `${role} harness exceeded its deadline and was killed${without}`
  if (code !== 0) return `${role} harness exited with ${code ?? signal}${without}`
  if (unreadable !== undefined) return `${role} harness wrote an unreadable measurements.json: ${unreadable}`
  return measurements === undefined ? `${role} harness wrote no measurements` : undefined
}

/** Why the job fails, or `undefined` when both harnesses passed */
export const halvesProblem = (halves: ReadonlyArray<Half>): string | undefined =>
  halves.map(problem).filter((found) => found !== undefined).join("; ") || undefined

type Result = Measurements["scenarios"][number]

const failed = (result: Result) =>
  result.failures.length > 0 || result.outcome.strider._tag === "Failed" ||
  result.outcome.playwright?._tag === "Failed"

const failureLines = (role: Role, result: Result) => [
  ...(["strider", "playwright"] as const).flatMap((library) => {
    const outcome = result.outcome[library]
    return outcome?._tag === "Failed"
      ? [`- ${result.scenario.name}, ${role}, ${library}, initial outcome: ${outcome.error}`]
      : []
  }),
  ...result.failures.map(({ error, library, repetition }) =>
    `- ${result.scenario.name}, ${role}, ${library}, repetition ${repetition}: ${error}`
  )
]

// The base gap, head gap and the change between them in percentage points, of one statistic
const gaps = (base: Result | undefined, head: Result | undefined, statistic: "median" | "p90") => {
  const ratio = (result: Result | undefined) =>
    result === undefined || failed(result) || result.outcome.playwright === undefined
      ? undefined
      : result.times.strider[statistic] / result.times.playwright[statistic] - 1
  const text = (result: Result | undefined) =>
    result === undefined
      ? "–"
      : failed(result)
      ? "incomplete"
      : gap(result.times.strider[statistic], result.times.playwright[statistic])
  const [before, after] = [ratio(base), ratio(head)]
  const change = before === undefined || after === undefined
    ? "–"
    : `${after >= before ? "+" : ""}${((after - before) * 100).toFixed(1)}`
  return `${text(base)} | ${text(head)} | ${change}`
}

export const summarize = (halves: ReadonlyArray<Half>): string => {
  const results = (role: Role) =>
    new Map(
      halves.find((half) => half.role === role)?.measurements?.scenarios.map((
        result
      ) => [result.scenario.name, result])
    )
  const base = results("base")
  const head = results("head")
  const names = [...new Set([...base.keys(), ...head.keys()])]
  const drift = (name: string) => {
    const before = base.get(name)
    const after = head.get(name)
    if (before === undefined || after === undefined) return "–"
    return (["median", "p90"] as const)
      .map((statistic) => gap(after.times.playwright[statistic], before.times.playwright[statistic]))
      .join(" / ")
  }
  const failures = halves.flatMap((half) => {
    const diagnostics = half.measurements?.metadata?.["diagnosticFailures"] as
      | ReadonlyArray<{ section: string; error: string }>
      | undefined
    return [
      ...(problem(half) === undefined ? [] : [`- ${problem(half)}`]),
      ...(half.measurements?.scenarios.flatMap((result) => failureLines(half.role, result)) ?? []),
      ...(diagnostics ?? []).map(({ error, section }) => `- diagnostic ${section}, ${half.role}: ${error}`)
    ]
  })
  return [
    "Gaps are Strider's time over Playwright's, minus one, at each commit; positive means Strider is slower. Change is head's gap minus base's, in percentage points. Drift is Playwright's own head time over its base time, p50 / p90.",
    "",
    ...halves.map((half) => `- ${half.role}: ${(half.ms / 1000).toFixed(0)} s`),
    "",
    "| Scenario | Base p50 gap | Head p50 gap | Change | Base p90 gap | Head p90 gap | Change | Playwright drift |",
    "|---|---|---|---|---|---|---|---|",
    ...names.map((name) => {
      const only = !base.has(name) ? " (head only)" : !head.has(name) ? " (base only)" : ""
      return `| ${name}${only} | ${gaps(base.get(name), head.get(name), "median")} | ${
        gaps(base.get(name), head.get(name), "p90")
      } | ${drift(name)} |`
    }),
    "",
    "## Failures",
    "",
    ...(failures.length === 0 ? ["None."] : failures.map((line) => line.replace(/\n/g, " "))),
    ""
  ].join("\n")
}

/** Puts every pinned recording in both checkouts, since a harness may have no way to fetch one */
const placeRecordings = async (roots: Record<Role, string>) => {
  const manifest = Recordings.readManifest()
  const names = manifest.recordings.map(({ name }) => name)
  const file = (role: Role) => (name: string) => path.join(roots[role], ".data/scenarios", `${name}.har`)
  const store = Recordings.storeFromEnvironment()
  for (const role of ["base", "head"] as const) {
    const { unavailable } = await Recordings.ensure(names, { manifest, file: file(role), store })
    if (unavailable.size > 0) throw new Error([...unavailable.values()].join("; "))
  }
}

// The step's environment is the integration shell's alone, which has no `nix` on its `PATH`
const nix = () =>
  ["/nix/var/nix/profiles/default/bin/nix", "/run/current-system/sw/bin/nix"].find((file) => fs.existsSync(file)) ??
    "nix"

const playwrightFirefox = (driver: string) => {
  const built = execFileSync(
    nix(),
    ["build", `${driver}#scenario-firefox`, "--no-link", "--print-out-paths"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: 15 * 60_000 }
  )
  return path.join(built.trim(), "firefox/firefox")
}

export const playwrightComparison = async (options: {
  readonly roots: Record<"driver" | Role, string>
  readonly output: string
  readonly runs: number
  readonly browser: Engine
}) => {
  const { browser, output, roots, runs } = options
  const save = (name: string, value: unknown) =>
    fs.writeFileSync(path.join(output, name), JSON.stringify(value, null, 2))
  save("comparison-pins.json", { differing: checkPins(roots) })
  await placeRecordings(roots)
  const halves = await runHalves({
    roots,
    output,
    runs,
    browser,
    playwrightFirefox: browser === "firefox" ? playwrightFirefox(roots.driver) : undefined,
    // Two of these, with the builds before them, fit the job's 120 minutes
    deadlineMs: 45 * 60_000,
    env: process.env
  })
  save("comparison-halves.json", halves.map(({ measurements: _, ...half }) => half))
  fs.writeFileSync(path.join(output, "comparison-summary.md"), summarize(halves))
  const failure = halvesProblem(halves)
  if (failure !== undefined) throw new Error(failure)
}
