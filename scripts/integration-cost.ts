/**
 * What a pull request's new and changed integration cases add to the nightly, measured on the hosted runners and
 * reported on the pull request. Informational: every subcommand exits 0, and the report says what it couldn't measure.
 *
 * - `plan [--base <ref>] [--out <file>]`: the cases the branch adds, changes or removes against the merge base with its
 *   pull request's base (or `--base`), listed per Linux job with `vitest list` at both commits.
 * - `measure --plan <file> --job <job> [--runs <n>] [--out <dir>]`: runs one job's new files whole, and its new and
 *   changed cases by name, `n` times, keeping the timing reporter's snapshot of each run.
 * - `report --plan <file> [--measurements <dir>]`: the medians and ranges, the totals against the nightly's goals from
 *   the last scheduled run, and the removed cases' nightly time; written to the job summary and to one comment on the
 *   pull request, which later runs edit.
 */
import { execFileSync } from "node:child_process"
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { fetchEvidence, jobs, type Snapshot, summarize } from "./integration-budget.ts"

export type Job = typeof jobs[number]
export const marker = "<!-- integration-cost -->"
export const goals = { job: 1200, aggregate: 3300 }

/** A case `vitest list` names, with its file relative to the repository. */
export interface Listed {
  job: Job
  file: string
  name: string
}
/** What to measure: a case by name, or a new file whole (no `name`). */
export interface Target {
  job: Job
  file: string
  name?: string
  kind: "new" | "changed"
}
export interface Plan {
  head: string
  base: string | null
  mergeBase: string | null
  pr: number | null
  targets: Array<Target>
  removed: Array<Listed>
  notes: Array<string>
}

// ---------------------------------------------------------------------------------------------------------------
// Selecting cases

/** The lines each file's hunks touch on the new side of a `git diff -U0`; a deletion touches the line before it. */
export function changedLines(diff: string): Map<string, Array<[number, number]>> {
  const result = new Map<string, Array<[number, number]>>()
  let file: string | undefined
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      file = line === "+++ /dev/null" ? undefined : line.slice(6)
      if (file !== undefined) result.set(file, [])
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (hunk && file !== undefined) {
      const start = Number(hunk[1])
      const count = hunk[2] === undefined ? 1 : Number(hunk[2])
      result.get(file)!.push(count === 0 ? [start, start] : [start, start + count - 1])
    }
  }
  return result
}

/** The source with strings, templates and comments blanked, newlines kept, so brackets can be matched in it. */
const blank = (source: string): string => {
  const out = source.split("")
  const braces: Array<number> = [] // brace depth at each open template substitution
  let depth = 0
  let i = 0
  const clear = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " "
  }
  const template = () => {
    const start = i++
    while (i < source.length) {
      if (source[i] === "\\") i += 2
      else if (source[i] === "`") {
        i++
        clear(start, i)
        return
      } else if (source[i] === "$" && source[i + 1] === "{") {
        clear(start, i + 2)
        braces.push(depth++)
        i += 2
        return
      } else i++
    }
    clear(start, i)
  }
  while (i < source.length) {
    const c = source[i]!
    if (c === "/" && source[i + 1] === "/") {
      const end = source.indexOf("\n", i)
      clear(i, end === -1 ? source.length : end)
      i = end === -1 ? source.length : end
    } else if (c === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2)
      clear(i, end === -1 ? source.length : end + 2)
      i = end === -1 ? source.length : end + 2
    } else if (c === "\"" || c === "'") {
      const start = i++
      while (i < source.length && source[i] !== c && source[i] !== "\n") i += source[i] === "\\" ? 2 : 1
      clear(start, ++i)
    } else if (c === "`") template()
    else if (c === "{") {
      depth++
      i++
    } else if (c === "}") {
      depth--
      if (braces.length > 0 && braces.at(-1) === depth) {
        braces.pop()
        out[i] = " "
        template() // the rest of the template literal, from this brace
      } else i++
    } else i++
  }
  return out.join("")
}

const escape = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** A test call's title as a pattern of the case's full name: its literal text, with `.+` for substitutions. */
const title = (source: string, at: number): RegExp | undefined => {
  const quote = source[at]
  let i = at + 1
  let text = ""
  while (i < source.length && source[i] !== quote) {
    if (source[i] === "\\") {
      text += escape(source[i + 1] ?? "")
      i += 2
    } else if (quote === "`" && source[i] === "$" && source[i + 1] === "{") {
      let depth = 0
      for (i += 2; i < source.length && !(source[i] === "}" && depth === 0); i++) {
        if (source[i] === "{") depth++
        if (source[i] === "}") depth--
      }
      text += ".+"
      i++
    } else text += escape(source[i++]!)
  }
  return i < source.length ? new RegExp(`(?:^| > )${text}$`) : undefined
}

/** A test call (`it`, `test`, `it.effect`, …) in a file: its lines, and its title when it's a literal. */
export interface TestCall {
  start: number
  end: number
  title: RegExp | undefined
}

/** The test calls in a source file, found by their callee and matched to their closing parenthesis. */
export function testCalls(source: string): Array<TestCall> {
  const code = blank(source)
  const lineAt = (offset: number) => source.slice(0, offset).split("\n").length
  const calls: Array<TestCall> = []
  for (const match of code.matchAll(/(?<![\w.$])(?:it|test)(?:\.\w+)*\s*\(/g)) {
    const open = match.index + match[0].length - 1
    let depth = 0
    let close = open
    for (; close < code.length; close++) {
      if (code[close] === "(") depth++
      else if (code[close] === ")" && --depth === 0) break
    }
    const first = /^\s*/.exec(source.slice(open + 1))![0].length + open + 1
    calls.push({
      start: lineAt(match.index),
      end: lineAt(close),
      title: "\"'`".includes(source[first] ?? "") ? title(source, first) : undefined
    })
  }
  return calls
}

/** The relative imports of a module, resolved against its file. */
export function imports(file: string, source: string): Array<string> {
  const code = source.replaceAll(/\/\*[\s\S]*?\*\//g, "")
  return Array.from(
    code.matchAll(/(?:^|\n)\s*(?:import|export)\b[^"'`;]*?(?:from\s*)?["'](\.{1,2}\/[^"']+)["']/g),
    (m) => join(dirname(file), m[1]!)
  )
}

/** Which test calls a diff touches in each changed file; `untitled` are the touched calls without a literal title. */
export function touchedCalls(
  diff: Map<string, Array<[number, number]>>,
  read: (file: string) => string | undefined
): { titles: Map<string, Array<RegExp>>; untitled: Array<string> } {
  const titles = new Map<string, Array<RegExp>>()
  const untitled: Array<string> = []
  for (const [file, ranges] of diff) {
    const source = read(file)
    if (source === undefined || !/\.[cm]?[jt]s$/.test(file)) continue
    const touched = testCalls(source).filter((call) => ranges.some(([a, b]) => a <= call.end && b >= call.start))
    // A change inside a nested call belongs to the innermost one: a describe's case, not the whole describe
    const innermost = touched.filter((call) =>
      !touched.some((other) => other !== call && other.start >= call.start && other.end <= call.end)
    )
    for (const call of innermost) {
      if (call.title === undefined) untitled.push(`${file}:${call.start}`)
      else titles.set(file, [...(titles.get(file) ?? []), call.title])
    }
  }
  return { titles, untitled }
}

/**
 * The plan's targets and removed cases: a file the base doesn't list is measured whole, a case it doesn't list is new,
 * and a case whose title matches a touched test call in its own file, or in a module its file imports, is changed.
 */
export function select(
  head: Array<Listed>,
  base: Array<Listed>,
  touched: Map<string, Array<RegExp>>,
  importsOf: (file: string) => Array<string>
): { targets: Array<Target>; removed: Array<Listed> } {
  const key = (c: Listed) => JSON.stringify([c.job, c.file, c.name])
  const baseCases = new Set(base.map(key))
  const baseFiles = new Set(base.map((c) => `${c.job}\0${c.file}`))
  const headCases = new Set(head.map(key))
  const targets: Array<Target> = []
  const wholeFiles = new Set<string>()
  const patterns = new Map<string, Array<RegExp>>()
  const patternsOf = (file: string) => {
    if (!patterns.has(file)) {
      patterns.set(file, [file, ...importsOf(file)].flatMap((module) => touched.get(module) ?? []))
    }
    return patterns.get(file)!
  }
  for (const c of head) {
    if (!baseFiles.has(`${c.job}\0${c.file}`)) {
      if (!wholeFiles.has(`${c.job}\0${c.file}`)) targets.push({ job: c.job, file: c.file, kind: "new" })
      wholeFiles.add(`${c.job}\0${c.file}`)
    } else if (!baseCases.has(key(c))) targets.push({ ...c, kind: "new" })
    else if (patternsOf(c.file).some((pattern) => pattern.test(c.name))) targets.push({ ...c, kind: "changed" })
  }
  return { targets, removed: base.filter((c) => !headCases.has(key(c))) }
}

/** The `-t` pattern for cases: each one's own title, escaped, so it matches however Vitest joins the names. */
export const namePattern = (names: Array<string>): string =>
  Array.from(new Set(names.map((name) => escape(name.split(" > ").at(-1)!)))).join("|")

// ---------------------------------------------------------------------------------------------------------------
// Statistics and the report

export interface Spread {
  min: number
  median: number
  max: number
}
export const spread = (values: Array<number>): Spread | undefined => {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
  return { min: sorted[0]!, median, max: sorted.at(-1)! }
}

/** One measured run of a job: whole files or named cases, and the reporter's snapshot, if it wrote one. */
export interface Run {
  job: Job
  kind: "files" | "cases"
  snapshot: Snapshot | undefined
}
/** A target's measured seconds over the runs that passed it, and how the others ended. */
export interface Measured {
  target: Target
  seconds: Array<number>
  outcomes: Record<string, number>
  nightly: number | undefined
}

const nightlyCase = (snapshot: Snapshot | undefined, file: string, name: string) => {
  const test = snapshot?.files.find((f) => f.file === file)?.tests?.find((t) => t.name === name)
  return test?.outcome === "passed" && test.durationMs !== null ? test.durationMs / 1000 : undefined
}

/** Each target's times from the runs' snapshots: a whole file's execution, or a case's own duration. */
export function measure(plan: Plan, runs: Array<Run>, nightly: Partial<Record<Job, Snapshot>>): Array<Measured> {
  return plan.targets.map((target) => {
    const seconds: Array<number> = []
    const outcomes: Record<string, number> = {}
    const count = (outcome: string) => outcomes[outcome] = (outcomes[outcome] ?? 0) + 1
    for (const run of runs.filter((r) => r.job === target.job && r.kind === (target.name ? "cases" : "files"))) {
      const file = run.snapshot?.files.find((f) => f.file === target.file)
      if (target.name === undefined) {
        if (file?.outcome === "passed" && file.executionMs !== null) {
          seconds.push(file.executionMs / 1000)
          count("passed")
        } else count(file?.outcome ?? "not run")
      } else {
        const test = file?.tests?.find((t) => t.name === target.name)
        if (test?.outcome === "passed" && test.durationMs !== null) {
          seconds.push(test.durationMs / 1000)
          count("passed")
        } else count(test?.outcome ?? "not run")
      }
    }
    const before = target.kind === "changed" ? nightlyCase(nightly[target.job], target.file, target.name!) : undefined
    return { target, seconds, outcomes, nightly: before }
  })
}

/** The last scheduled nightly's totals, as the budget summary reads them. */
export interface Nightly {
  run: number
  url: string
  elapsed: Partial<Record<Job, number>>
  aggregate: number | null
  snapshots: Partial<Record<Job, Snapshot>>
  issues: Partial<Record<Job, string>>
}

const s = (n: number) => n.toFixed(2)
const range = (r: Spread) => r.min === r.max ? s(r.min) : `${s(r.min)}–${s(r.max)}`
const verdict = (low: number, high: number, goal: number) =>
  high <= goal ? "under goal" : low > goal ? "over goal" : "straddles goal"
const short = (file: string) => file.replace(/^packages\/browser\/test\//, "")

/** The added time a target stands for: its measured time, less a changed case's time in the nightly. */
const added = (m: Measured): Spread | undefined => {
  const r = spread(m.seconds)
  if (!r) return undefined
  const before = m.target.kind === "changed" ? m.nightly : 0
  if (before === undefined) return undefined
  return { min: r.min - before, median: r.median - before, max: r.max - before }
}

export interface ReportInput {
  plan: Plan
  runs: number
  measured: Array<Measured>
  nightly: Nightly | undefined
  notes: Array<string>
}

export function renderReport({ plan, runs, measured, nightly, notes }: ReportInput): string {
  const lines = [
    marker,
    "## Integration cost",
    "",
    `What this change's new and changed integration cases add to the nightly, measured ${runs} ${
      runs === 1 ? "time" : "times"
    } each on hosted Linux runners at \`${plan.head.slice(0, 12)}\`, against \`${
      plan.mergeBase?.slice(0, 12)
    }\`. A new file is timed whole, with its setup; a case by its own duration. Informational; not a gate.`,
    ""
  ]
  const all = [...notes, ...plan.notes]
  if (measured.length > 0) {
    lines.push(
      "| Job | Case or file | | Median s | Range s | Runs | Nightly s |",
      "| --- | --- | --- | ---: | ---: | --- | ---: |"
    )
    for (const m of measured) {
      const r = spread(m.seconds)
      const what = m.target.name === undefined
        ? `\`${short(m.target.file)}\` (whole file)`
        : `${m.target.name} (\`${short(m.target.file)}\`)`
      const ran = Object.entries(m.outcomes).map(([outcome, n]) => `${n} ${outcome}`).join(", ") || "not run"
      const before = m.target.kind === "changed" ? (m.nightly === undefined ? "unknown" : s(m.nightly)) : ""
      lines.push(
        `| ${m.target.job} | ${what} | ${m.target.kind} | ${r ? s(r.median) : "—"} | ${
          r ? range(r) : "—"
        } | ${ran} | ${before} |`
      )
    }
    lines.push("")
  }
  const removed = plan.removed.map((c) => ({
    ...c,
    seconds: nightlyCase(nightly?.snapshots[c.job], c.file, c.name)
  }))
  if (removed.length > 0) {
    lines.push("Removed cases, with their time in the last scheduled nightly:", "")
    for (const c of removed) {
      lines.push(
        `- ${c.job}: ${c.name} (\`${short(c.file)}\`): ${c.seconds === undefined ? "unknown" : `${s(c.seconds)} s`}`
      )
    }
    lines.push("")
  }

  // The totals: added time per job as a range, less what the removed cases took in the nightly
  const total = (list: Array<Spread>): Spread =>
    list.reduce((a, b) => ({ min: a.min + b.min, median: a.median + b.median, max: a.max + b.max }), {
      min: 0,
      median: 0,
      max: 0
    })
  const perJob = new Map<Job, { added: Spread; removed: number; partial: boolean }>()
  for (const job of jobs) {
    const mine = measured.filter((m) => m.target.job === job)
    const gone = removed.filter((c) => c.job === job)
    if (mine.length === 0 && gone.length === 0) continue
    const spreads = mine.map(added)
    perJob.set(job, {
      added: total(spreads.filter((x): x is Spread => x !== undefined)),
      removed: gone.reduce((n, c) => n + (c.seconds ?? 0), 0),
      partial: spreads.some((x) => x === undefined) || gone.some((c) => c.seconds === undefined)
    })
  }
  if (perJob.size > 0) {
    for (const [job, issues] of Object.entries(nightly?.issues ?? {})) {
      all.push(`The last scheduled nightly's ${job} job: ${issues}.`)
    }
    if (nightly === undefined) {
      all.push("The last scheduled nightly's totals were unavailable, so there's no comparison with the goals.")
    }
    lines.push(
      `| Linux job | Added s (min / median / max) | Removed s | ${
        nightly ? `[Nightly](${nightly.url}) s` : "Nightly s"
      } | With this change s | Goal |`,
      "| --- | ---: | ---: | ---: | ---: | --- |"
    )
    const sum = { added: { min: 0, median: 0, max: 0 }, removed: 0, partial: false }
    for (const [job, t] of perJob) {
      sum.added = total([sum.added, t.added])
      sum.removed += t.removed
      sum.partial ||= t.partial
      const before = nightly?.elapsed[job]
      const low = before === undefined ? undefined : before + t.added.min - t.removed
      const high = before === undefined ? undefined : before + t.added.max - t.removed
      lines.push(
        `| ${job}${t.partial ? " (partial)" : ""} | ${s(t.added.min)} / ${s(t.added.median)} / ${s(t.added.max)} | ${
          s(t.removed)
        } | ${before === undefined ? "unavailable" : s(before)} | ${
          low === undefined ? "—" : range({ min: low, median: low, max: high! })
        } | ${low === undefined ? "—" : `${verdict(low, high!, goals.job)} (${goals.job} s elapsed)`} |`
      )
    }
    const before = nightly?.aggregate ?? undefined
    const low = before === undefined ? undefined : before + sum.added.min - sum.removed
    const high = before === undefined ? undefined : before + sum.added.max - sum.removed
    lines.push(
      `| **Aggregate file execution**${sum.partial ? " (partial)" : ""} | ${s(sum.added.min)} / ${
        s(sum.added.median)
      } / ${s(sum.added.max)} | ${s(sum.removed)} | ${before === undefined ? "unavailable" : s(before)} | ${
        low === undefined ? "—" : range({ min: low, median: low, max: high! })
      } | ${low === undefined ? "—" : `${verdict(low, high!, goals.aggregate)} (${goals.aggregate} s)`} |`,
      "",
      "A job's nightly time is its GitHub elapsed time, setup included; the aggregate is file execution summed over the four jobs. A changed case adds its measured time less its nightly time. A job marked partial has a case that wasn't measured, or whose nightly time is unknown, left out of its sum.",
      ""
    )
  }
  if (all.length > 0) lines.push("Not measured or unavailable:", "", ...all.map((note) => `- ${note}`), "")
  return lines.join("\n")
}

/** The one line a pull request's earlier report becomes when it no longer changes any integration case. */
export const noChanges = (head: string) =>
  `${marker}\nIntegration cost: no integration cases added, changed or removed at \`${head.slice(0, 12)}\`.\n`

/** Creates the marked comment, or edits it; with `body` undefined, only edits an existing one to the one line. */
export function upsertComment(
  gh: (args: Array<string>) => string,
  repo: string,
  pr: number,
  body: string | undefined,
  head: string
): "created" | "updated" | "none" {
  const comments =
    (JSON.parse(gh(["api", `repos/${repo}/issues/${pr}/comments?per_page=100`, "--paginate", "--slurp"])) as Array<
      Array<{ id: number; body: string }>
    >).flat()
  const existing = comments.find((comment) => comment.body.startsWith(marker))
  if (existing) {
    gh([
      "api",
      "--method",
      "PATCH",
      `repos/${repo}/issues/comments/${existing.id}`,
      "-f",
      `body=${body ?? noChanges(head)}`
    ])
    return "updated"
  }
  if (body === undefined) return "none"
  gh(["api", "--method", "POST", `repos/${repo}/issues/${pr}/comments`, "-f", `body=${body}`])
  return "created"
}

// ---------------------------------------------------------------------------------------------------------------
// The subcommands

const root = resolve(import.meta.dirname, "..")
const run = (command: string, args: Array<string>, options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) =>
  execFileSync(command, args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...options })
const git = (...args: Array<string>) => run("git", args).trim()
const gh = (args: Array<string>) => run("gh", args)
// The integration environment, as `pnpm test:integration:full` enters it, without pnpm re-quoting the arguments
const integration = (job: Job, args: Array<string>, cwd = root) =>
  execFileSync("nix", [
    "develop",
    ".#integration",
    "--ignore-environment",
    "--keep",
    "TERM",
    "--keep",
    "STRIDER_INTEGRATION_JOB",
    "--command",
    "pnpm",
    "exec",
    "vitest",
    ...args
  ], {
    cwd,
    env: { ...process.env, STRIDER_INTEGRATION_JOB: job },
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "inherit", "inherit"]
  })

const flag = (args: Array<string>, name: string) => {
  const at = args.indexOf(`--${name}`)
  return at === -1 ? undefined : args[at + 1] || undefined
}
const output = (name: string, value: string) => {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`)
}
const summary = (text: string) => {
  console.log(text)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`)
}

/** The cases `vitest list` collects for a job at a checkout, with paths relative to it. */
const list = (job: Job, cwd: string): Array<Listed> => {
  const file = join(mkdtempSync(join(tmpdir(), "integration-cost-")), "list.json")
  integration(
    job,
    ["list", "--config", "vitest.integration.full.config.ts", "--staticParse=false", `--json=${file}`],
    cwd
  )
  const listed = JSON.parse(readFileSync(file, "utf8")) as Array<{ name: string; file: string }>
  rmSync(dirname(file), { recursive: true, force: true })
  return listed.map((c) => ({ job, file: relative(cwd, c.file), name: c.name }))
}

const branch = () => process.env.GITHUB_HEAD_REF || process.env.GITHUB_REF_NAME || git("branch", "--show-current")

export function planCommand(args: Array<string>): Plan {
  const head = git("rev-parse", "HEAD")
  const plan: Plan = { head, base: null, mergeBase: null, pr: null, targets: [], removed: [], notes: [] }
  try {
    const open = JSON.parse(
      gh(["pr", "list", "--head", branch(), "--state", "open", "--json", "number,baseRefName"])
    ) as Array<
      { number: number; baseRefName: string }
    >
    if (open[0]) plan.pr = open[0].number
    let base = flag(args, "base")
    if (base === undefined && open[0]) {
      git("fetch", "--no-tags", "origin", open[0].baseRefName)
      base = "FETCH_HEAD"
    }
    if (base === undefined) {
      plan.notes.push("No open pull request for this branch and no base given, so nothing to compare.")
      return plan
    }
    plan.base = git("rev-parse", base)
    plan.mergeBase = git("merge-base", plan.base, head)
    const diff = changedLines(git("diff", "-U0", "--no-renames", plan.mergeBase, head, "--", "packages/browser/test"))
    if (diff.size === 0) return plan
    const worktree = mkdtempSync(join(tmpdir(), "integration-cost-base-"))
    git("worktree", "add", "--detach", worktree, plan.mergeBase)
    try {
      run("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], { cwd: worktree })
      const atHead: Array<Listed> = []
      const atBase: Array<Listed> = []
      for (const job of jobs) {
        try {
          atHead.push(...list(job, root))
          atBase.push(...list(job, worktree))
        } catch (error) {
          plan.notes.push(
            `Listing the ${job} job's cases failed, so it isn't measured: ${String(error).split("\n")[0]}`
          )
        }
      }
      const read = (file: string) => existsSync(join(root, file)) ? readFileSync(join(root, file), "utf8") : undefined
      const { titles, untitled } = touchedCalls(diff, read)
      for (const at of untitled) plan.notes.push(`A changed case at \`${at}\` has no literal title to select it by.`)
      Object.assign(plan, select(atHead, atBase, titles, (file) => imports(file, read(file) ?? "")))
    } finally {
      git("worktree", "remove", "--force", worktree)
    }
  } catch (error) {
    plan.notes.push(`Planning failed: ${String(error).split("\n")[0]}`)
  }
  return plan
}

export function measureCommand(plan: Plan, job: Job, runs: number, out: string) {
  mkdirSync(join(out, job), { recursive: true })
  const targets = plan.targets.filter((t) => t.job === job)
  const files = Array.from(new Set(targets.filter((t) => t.name === undefined).map((t) => t.file)))
  const cases = targets.filter((t) => t.name !== undefined)
  const timings = join(root, ".data/integration-timings/full", job, "timings.json")
  const base = ["--run", "--config", "vitest.integration.full.config.ts", "--no-file-parallelism"]
  const kinds: Array<["files" | "cases", Array<string>]> = []
  if (files.length > 0) kinds.push(["files", [...base, ...files]])
  if (cases.length > 0) {
    const caseFiles = Array.from(new Set(cases.map((t) => t.file)))
    kinds.push(["cases", [...base, ...caseFiles, "-t", namePattern(cases.map((t) => t.name!))]])
  }
  for (let i = 1; i <= runs; i++) {
    for (const [kind, args] of kinds) {
      rmSync(timings, { force: true })
      try {
        integration(job, args)
      } catch {
        // A failing case is recorded by its outcome in the snapshot, not timed
      }
      if (existsSync(timings)) copyFileSync(timings, join(out, job, `${kind}-${i}.json`))
    }
  }
}

const lastNightly = (repo: string): Nightly | undefined => {
  const runs = JSON.parse(
    gh(["api", `repos/${repo}/actions/workflows/integration.yml/runs?event=schedule&status=completed&per_page=1`])
  ) as { workflow_runs: Array<{ id: number; run_attempt: number }> }
  const last = runs.workflow_runs[0]
  if (!last) return undefined
  const { rows, aggregate } = summarize(fetchEvidence(repo, last.id, last.run_attempt))
  const nightly: Nightly = {
    run: last.id,
    url: `https://github.com/${repo}/actions/runs/${last.id}`,
    elapsed: {},
    aggregate,
    snapshots: {},
    issues: {}
  }
  for (const row of rows) {
    if (row.elapsed !== null) nightly.elapsed[row.name] = row.elapsed
    if (row.snapshot) nightly.snapshots[row.name] = row.snapshot
    if (row.issues.length > 0) nightly.issues[row.name] = row.issues.join("; ")
  }
  return nightly
}

export function reportCommand(plan: Plan, measurements: string, runs: number) {
  const repo = process.env.GITHUB_REPOSITORY ??
    git("remote", "get-url", "origin").replace(/^.*github\.com[:/]|\.git$/g, "")
  const changes = plan.targets.length > 0 || plan.removed.length > 0
  if (!changes) {
    summary(noChanges(plan.head) + plan.notes.map((note) => `\n- ${note}`).join(""))
    if (plan.pr !== null) upsertComment(gh, repo, plan.pr, undefined, plan.head)
    return
  }
  const notes: Array<string> = []
  const measured: Array<Run> = []
  for (const job of jobs) {
    const dir = join(measurements, job)
    if (!existsSync(dir)) {
      if (plan.targets.some((t) => t.job === job)) notes.push(`No measurements came back from the ${job} job.`)
      continue
    }
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
      measured.push({
        job,
        kind: name.startsWith("files") ? "files" : "cases",
        snapshot: JSON.parse(readFileSync(join(dir, name), "utf8"))
      })
    }
  }
  let nightly: Nightly | undefined
  try {
    nightly = lastNightly(repo)
  } catch (error) {
    notes.push(`The last scheduled nightly couldn't be read: ${String(error).split("\n")[0]}`)
  }
  const body = renderReport({ plan, runs, measured: measure(plan, measured, nightly?.snapshots ?? {}), nightly, notes })
  summary(body)
  if (plan.pr !== null) upsertComment(gh, repo, plan.pr, body, plan.head)
}

export function main(argv: Array<string>) {
  const [command, ...args] = argv
  const readPlan = () => JSON.parse(readFileSync(flag(args, "plan") ?? "integration-cost-plan.json", "utf8")) as Plan
  const runs = Number(flag(args, "runs") ?? 5)
  if (command === "plan") {
    const plan = planCommand(args)
    writeFileSync(flag(args, "out") ?? "integration-cost-plan.json", `${JSON.stringify(plan, null, 2)}\n`)
    output("jobs", JSON.stringify(jobs.filter((job) => plan.targets.some((t) => t.job === job))))
    console.log(
      `${plan.targets.length} to measure, ${plan.removed.length} removed${plan.notes.map((n) => `\n${n}`).join("")}`
    )
  } else if (command === "measure") {
    measureCommand(readPlan(), flag(args, "job") as Job, runs, flag(args, "out") ?? ".data/integration-cost")
  } else if (command === "report") {
    reportCommand(readPlan(), flag(args, "measurements") ?? ".data/integration-cost", runs)
  } else throw new Error(`Unknown command ${command}: use plan, measure or report`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    summary(`## Integration cost\n\nUnavailable: ${String(error).split("\n")[0]}\n`)
    output("jobs", "[]")
  }
}
