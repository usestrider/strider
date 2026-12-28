import { execFileSync, fork } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { parseArgs } from "node:util"
import { comparisonDeadline, type Message, workerMessages } from "./lifecycle.ts"
import { instrument, instrumentRunner } from "./many-pages-phases.ts"
import { pairedInterval, rotation } from "./paired.ts"
import { comparisonBrowser, playwrightComparison } from "./playwright-comparison.ts"

const { values } = parseArgs({
  options: {
    base: { type: "string" },
    head: { type: "string" },
    output: { type: "string" },
    workload: { type: "string", default: "bench" },
    only: { type: "string" },
    browser: { type: "string", default: "chromium" },
    runs: { type: "string", default: "20" }
  }
})
const runs = Number(values.runs)
if (!Number.isSafeInteger(runs) || runs < 4 || runs > 1000 || runs % 4 !== 0) {
  throw new Error("--runs must be a multiple of 4 between 4 and 1000")
}
if (values.browser !== "chromium") throw new Error("Paired comparisons currently support only pinned stock Chromium")
if (!["bench", "scenarios"].includes(values.workload)) {
  throw new Error("--workload must be bench or scenarios")
}
if (!values.base || !values.head || !values.output) {
  throw new Error("--base, --head and --output are required directories")
}
const manyPagesMode = values.workload === "scenarios" && values.only === "many-pages-diagnostic"
const traceMode = values.workload === "scenarios" && values.only === "many-pages-trace"
if (manyPagesMode || traceMode) values.only = "many-pages"
const firefoxPhaseMode = values.workload === "bench" && values.only === "firefox-launch-phases"
const comparisonEngine = values.workload === "scenarios" ? comparisonBrowser(values.only) : undefined
const iframeMode = values.workload === "bench" && values.only === "iframe-diagnostic"
const launchMode = values.workload === "bench" && values.only === "launch-diagnostic"
const phaseMode = values.workload === "bench" && values.only === "phase-diagnostic"
const roleMode = values.workload === "bench" && values.only === "role-engine-diagnostic"
const transferResetMode = values.workload === "bench" && values.only === "transfer-reset-diagnostic"
if (transferResetMode && runs > 40) throw new Error("The transfer reset diagnostic permits at most 40 repetitions")
const output = path.resolve(values.output)
fs.mkdirSync(output, { recursive: true })
const samples: Array<Message & { role: string; sequence: number }> = []
const comparisons: Array<
  { name: string; headBase: ReturnType<typeof pairedInterval>; headPlaywright: ReturnType<typeof pairedInterval> }
> = []
const report = {
  status: "running",
  error: null as string | null,
  config: values,
  diagnostic: manyPagesMode
    ? {
      kind: "many-pages-phases",
      base: "uninstrumented",
      head: "instrumented",
      phaseOrder: "initial Strider, initial Playwright, then head samples in scheduler order"
    }
    : transferResetMode
    ? { kind: "transfer-reset", base: "instrumented", head: "instrumented" }
    : null,
  provenance: {} as Record<string, unknown>,
  environment: {
    node: process.version,
    cpus: os.cpus(),
    memory: os.totalmem(),
    kernel: os.release(),
    browser: process.env["STRIDER_CHROMIUM"] ?? null,
    browserHash: null as string | null,
    browserRealPath: null as string | null,
    browserVersion: null as string | null,
    integrationEnvironment: process.env["STRIDER_ENVIRONMENT"] ?? null
  },
  comparisons
}
const save = () => fs.writeFileSync(path.join(output, "comparison.json"), JSON.stringify(report, null, 2))
const children: Array<ReturnType<typeof fork>> = []
const inboxes: Array<ReturnType<typeof workerMessages>> = []
const deadline = comparisonDeadline((error) => {
  report.status = "failed"
  report.error ??= String(error)
  save()
  for (const inbox of inboxes) inbox.fail(error)
  for (const child of children) child.kill("SIGKILL")
})
save()
try {
  fs.mkdirSync(path.join(output, "driver/benchmarks"), { recursive: true })
  for (
    const file of [
      "compare-bin.ts",
      "paired.ts",
      "lifecycle.ts",
      "many-pages-phases.ts",
      "playwright-comparison.ts",
      "iframe-diagnostic.ts",
      "../iframe-worker.ts"
    ]
  ) {
    fs.copyFileSync(path.join(import.meta.dirname, file), path.join(output, "driver/benchmarks", file))
  }
  const roots = {
    driver: path.resolve(import.meta.dirname, "../../../.."),
    base: path.resolve(values.base),
    head: path.resolve(values.head)
  }
  const hash = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex")
  const provenance = Object.fromEntries(
    Object.entries(roots).map(([role, root]) => {
      const files = ["pnpm-lock.yaml", "flake.lock", "flake.nix", "packages/browser/test/integration/browsers.json"]
      fs.mkdirSync(path.join(output, role), { recursive: true })
      for (const file of files) fs.copyFileSync(path.join(root, file), path.join(output, role, path.basename(file)))
      const source = createHash("sha256")
      for (const directory of ["packages/browser/src", "packages/scenarios/src"]) {
        const absolute = path.join(root, directory)
        for (const file of fs.readdirSync(absolute, { recursive: true, encoding: "utf8" }).sort()) {
          if (file.endsWith(".ts")) {
            source.update(`${directory}/${file}\0`).update(fs.readFileSync(path.join(absolute, file)))
          }
        }
      }
      return [role, {
        root,
        originalSourceHash: source.digest("hex"),
        files: Object.fromEntries(files.map((file) => [file, hash(path.join(root, file))]))
      }]
    })
  )
  report.provenance = provenance
  // The comparison with Playwright runs each ref's own harness, and the Firefox launch phases run every arm in the
  // driver's environment: each has its own rule for what may differ
  for (const role of comparisonEngine === undefined && !firefoxPhaseMode ? ["base", "head"] as const : []) {
    for (const file of ["flake.lock", "flake.nix", "packages/browser/test/integration/browsers.json"]) {
      if (hash(path.join(roots[role], file)) !== hash(path.join(roots.driver, file))) {
        throw new Error(`Environment pin mismatch: ${role} ${file} differs from driver`)
      }
    }
  }
  const executable = process.env["STRIDER_CHROMIUM"]
  if (!executable) throw new Error("STRIDER_CHROMIUM must name the pinned browser executable")
  report.environment.browserRealPath = fs.realpathSync(executable)
  report.environment.browserHash = hash(report.environment.browserRealPath)
  if (process.env["STRIDER_ENVIRONMENT"] !== "nix-integration") {
    throw new Error("Paired comparisons require the driver Nix integration environment")
  }
  const version = execFileSync(executable, ["--version"], { encoding: "utf8", timeout: 30_000 }).trim()
  report.environment.browserVersion = version
  const pins = JSON.parse(
    fs.readFileSync(path.join(roots.driver, "packages/browser/test/integration/browsers.json"), "utf8")
  )
  if (!version.split(/\s+/).includes(pins.chromium.version)) {
    throw new Error(`Browser version mismatch: expected Chromium ${pins.chromium.version}, got ${version}`)
  }
  save()
  if (values.workload === "bench" && values.only === "navigation-diagnostic") {
    const { navigationDiagnostic } = await import("./navigation-diagnostic.ts")
    navigationDiagnostic({ roots, output, runs })
  } else if (iframeMode) {
    const { iframeDiagnostic } = await import("./iframe-diagnostic.ts")
    await iframeDiagnostic({ roots, output, runs })
  } else if (firefoxPhaseMode) {
    const { firefoxLaunchPhases } = await import("./firefox-launch-phases.ts")
    await firefoxLaunchPhases({ roots, output, runs })
  } else if (comparisonEngine !== undefined) {
    // Each harness has a deadline of its own, which keeps what it measured
    deadline.close()
    await playwrightComparison({ roots, output, runs, browser: comparisonEngine })
  } else if (launchMode) {
    const { launchDiagnostic } = await import("./launch-diagnostic.ts")
    launchDiagnostic({ roots, output, runs })
  } else if (phaseMode) {
    const { phaseDiagnostic } = await import("./phase-diagnostic.ts")
    phaseDiagnostic({ roots, output, runs })
  } else if (roleMode) {
    const { roleDiagnostic } = await import("./role-engine.ts")
    await roleDiagnostic({ roots, output, runs })
  } else {
    const workers = Object.fromEntries(
      Object.entries({ base: roots.base, head: roots.head }).map(([role, root]) => {
        // Overlay only the measurement driver. Imports resolve to this ref's own source and dependencies.
        const source = path.resolve(import.meta.dirname, "..")
        const target = path.join(root, "packages/scenarios/src")
        const files = values.workload === "bench"
          ? [
            "benchmarks/bin.ts",
            "benchmarks/lifecycle.ts",
            "benchmarks/measure.ts",
            "benchmarks/remote.ts",
            "benchmarks/cases.ts",
            "site.ts"
          ]
          : [
            "bin.ts",
            "options.ts",
            "metadata.ts",
            "runner.ts",
            "failures.ts",
            "benchmarks/remote.ts",
            "measure.ts",
            "report.ts",
            "scenarios.ts",
            "site.ts",
            "recordings.ts",
            "selection.ts"
          ]
        for (const file of files) {
          let bytes = fs.readFileSync(path.join(source, file))
          if (manyPagesMode && role === "head") {
            if (file === "scenarios.ts") {
              bytes = Buffer.from(
                "import { phaseStart, phaseEnd } from \"./benchmarks/many-pages-phases.ts\"\n" +
                  instrument(instrument(bytes.toString(), "strider"), "playwright")
              )
            }
            if (file === "runner.ts") bytes = Buffer.from(instrumentRunner(bytes.toString()))
          }
          fs.mkdirSync(path.dirname(path.join(target, file)), { recursive: true })
          fs.writeFileSync(path.join(target, file), bytes)
          fs.mkdirSync(path.dirname(path.join(output, "driver", manyPagesMode ? role : "", file)), { recursive: true })
          fs.writeFileSync(path.join(output, "driver", manyPagesMode ? role : "", file), bytes)
        }
        if (values.workload === "scenarios") {
          const manifest = path.resolve(source, "../recordings.json")
          fs.copyFileSync(manifest, path.join(root, "packages/scenarios/recordings.json"))
          fs.mkdirSync(path.join(output, "driver"), { recursive: true })
          fs.copyFileSync(manifest, path.join(output, "driver/recordings.json"))
        }
        if (manyPagesMode && role === "head") {
          const file = "benchmarks/many-pages-phases.ts"
          fs.copyFileSync(path.join(source, file), path.join(target, file))
          fs.copyFileSync(path.join(source, file), path.join(output, "driver/benchmarks/many-pages-phases.ts"))
        }
        const entry = values.workload === "bench" ? "benchmarks/bin.ts" : "bin.ts"
        const args = [
          "--runs",
          String(runs),
          "--output",
          path.join(output, role, values.workload === "bench" ? "report.json" : "run")
        ]
        if (values.only) args.push("--only", transferResetMode ? "transfer-direct" : values.only)
        const log = fs.openSync(path.join(output, role, "worker.log"), "w")
        // Trace mode loads the existing session-profile loader, which records every protocol message with a host
        // timestamp for each attempt. Trace output is written outside the timed region, so only these diagnostic
        // repetitions carry its overhead.
        const execArgv = [...process.execArgv]
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          STRIDER_PAIRED: "1",
          STRIDER_PHASE_OUTPUT: path.join(output, role, "phases.ndjson")
        }
        if (traceMode) {
          for (const file of ["session-profile-loader.mjs", "session-profile-config.ts", "session-profile-hooks.ts"]) {
            const from = path.join(source, "../benchmark", file)
            const to = path.join(root, "packages/scenarios/benchmark", file)
            fs.mkdirSync(path.dirname(to), { recursive: true })
            fs.copyFileSync(from, to)
          }
          execArgv.push("--import", path.join(root, "packages/scenarios/benchmark/session-profile-loader.mjs"))
          env["STRIDER_SESSION_PROFILE"] = path.join(output, role, "protocol-trace.jsonl")
        }
        if (transferResetMode) {
          const file = "benchmarks/transfer-reset-hooks.mjs"
          fs.copyFileSync(path.join(source, file), path.join(target, file))
          fs.copyFileSync(path.join(source, file), path.join(output, "driver", file))
          execArgv.push("--import", path.join(target, file))
        }
        const child = fork(path.join(target, entry), args, {
          cwd: root,
          execArgv,
          env,
          stdio: ["ignore", log, log, "ipc"]
        })
        fs.closeSync(log)
        children.push(child)
        const inbox = workerMessages(child, role)
        inboxes.push(inbox)
        return [role, { child, ...inbox }]
      })
    ) as Record<
      "base" | "head",
      { child: ReturnType<typeof fork>; next: () => Promise<Message>; fail: (error: Error) => void }
    >
    while (true) {
      const [base, head] = await Promise.all([workers.base.next(), workers.head.next()])
      if (base.type === "exit" && head.type === "exit") break
      if (base.type !== "ready" || head.type !== "ready" || base.name !== head.name) {
        throw new Error("Workers selected different cases or exited early")
      }
      const start = samples.length
      const warmups = values.workload === "bench" ? 3 : 0
      for (let i = -warmups; i < runs; i++) {
        for (const role of rotation(i < 0 ? i + warmups : i)) {
          const [ref, library] = role.split(":") as ["base" | "head", "strider" | "playwright"]
          workers[ref].child.send({ library, repetition: i + 1, warmup: i < 0 }, (error) => {
            if (error) workers[ref].fail(error)
          })
          const sample = await workers[ref].next()
          if (
            sample.type !== "sample" || sample.name !== base.name || sample.library !== library ||
            !Number.isFinite(sample.ms) || sample.ms! <= 0
          ) throw new Error("Invalid sample response")
          if (transferResetMode && library === "strider") {
            const timing = sample.transferTiming
            if (
              timing === undefined || !Number.isFinite(timing.releaseMs) || timing.releaseMs <= 0 ||
              timing.releaseMs >= sample.ms! || (timing.reset === null) !== (ref === "base")
            ) throw new Error(`Invalid transfer release timing for ${role}: ${JSON.stringify(sample)}`)
          }
          const raw = { ...sample, role, sequence: samples.length }
          samples.push(raw)
          fs.appendFileSync(path.join(output, "samples.ndjson"), `${JSON.stringify(raw)}\n`)
        }
      }
      const timings = (role: string) =>
        samples.slice(start).filter((s) => s.role === role && !s.warmup).map((s) => s.ms!)
      comparisons.push({
        name: base.name,
        headBase: pairedInterval(timings("head:strider"), timings("base:strider")),
        headPlaywright: pairedInterval(timings("head:strider"), timings("head:playwright"))
      })
      save()
      workers.base.child.send({ done: true }, (error) => {
        if (error) workers.base.fail(error)
      })
      workers.head.child.send({ done: true }, (error) => {
        if (error) workers.head.fail(error)
      })
    }
    if (comparisons.length === 0) throw new Error("No comparisons completed")
  }
  report.status = "complete"
} catch (error) {
  report.status = "failed"
  report.error ??= String(deadline.failure(error))
  process.exitCode = 1
} finally {
  deadline.close()
  for (const child of children) child.kill()
  save()
  const format = (c: ReturnType<typeof pairedInterval>) =>
    `${c.ratio.toFixed(3)} [${c.low.toFixed(3)}, ${c.high.toFixed(3)}]`
  fs.writeFileSync(
    path.join(output, "summary.md"),
    values.only === "navigation-diagnostic" && fs.existsSync(path.join(output, "navigation-summary.md"))
      ? fs.readFileSync(path.join(output, "navigation-summary.md"), "utf8")
      : iframeMode && fs.existsSync(path.join(output, "iframe-summary.md"))
      ? fs.readFileSync(path.join(output, "iframe-summary.md"), "utf8")
      : firefoxPhaseMode && report.status === "complete"
      ? fs.readFileSync(path.join(output, "phases-summary.md"), "utf8")
      : comparisonEngine !== undefined && fs.existsSync(path.join(output, "comparison-summary.md"))
      ? [
        `Comparison status: **${report.status}**`,
        "",
        fs.readFileSync(path.join(output, "comparison-summary.md"), "utf8")
      ]
        .join("\n")
      : launchMode && fs.existsSync(path.join(output, "launch-summary.md"))
      ? fs.readFileSync(path.join(output, "launch-summary.md"), "utf8")
      : phaseMode && fs.existsSync(path.join(output, "phase-summary.md"))
      ? fs.readFileSync(path.join(output, "phase-summary.md"), "utf8")
      : roleMode && fs.existsSync(path.join(output, "role-summary.md"))
      ? fs.readFileSync(path.join(output, "role-summary.md"), "utf8")
      : [
        `Comparison status: **${report.status}**`,
        ...(manyPagesMode
          ? [
            "Diagnostic only: head is instrumented; base is the unchanged control. Both refs must be pinned identically. Ratios are instrumentation controls, not speedups."
          ]
          : transferResetMode
          ? [
            "Both Strider refs carry identical timing hooks for the direct 4 KiB and 4 MiB cases. The per-sample scope release and reset timings are in samples.ndjson. Reset time runs from pipe enqueue to decoded reply dispatch."
          ]
          : []),
        "",
        ...(report.status === "complete" ?
          [
            "| Case | Head/base (95% CI) | Head/Playwright (95% CI) |",
            "| --- | --- | --- |",
            ...comparisons.map((c) => `| ${c.name} | ${format(c.headBase)} | ${format(c.headPlaywright)} |`)
          ] :
          [`No valid comparison. ${report.error}. Raw partial evidence is retained.`]),
        ""
      ].join("\n")
  )
}
