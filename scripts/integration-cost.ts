/**
 * What a pull request's new and changed integration cases add to the nightly, measured on the hosted runners and
 * reported on the pull request. Informational: every subcommand exits 0, and the report says what it couldn't measure.
 *
 * - `plan [--base <ref>] [--out <file>]`: the cases the branch adds, changes or removes against the merge base with its
 *   pull request's base (or `--base`), listed per Linux job with `vitest list` at both commits.
 * - `measure --plan <file> --job <job> [--runs <n>] [--out <dir>]`: runs one job's new files whole, and its new and
 *   changed cases by exact full name a file at a time, `n` times, keeping the timing reporter's snapshot of each run.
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
  statSync,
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
  /** Whether every job was listed at both commits: an empty plan that isn't complete is no evidence of no changes. */
  complete: boolean
}

// ---------------------------------------------------------------------------------------------------------------
// Selecting cases

/**
 * The lines each file's hunks touch on the new side of a `git diff -U0`; a deletion touches the line before it. A
 * deleted file is kept with no lines, so its removal still gets the cases listed.
 */
export function changedLines(diff: string): Map<string, Array<[number, number]>> {
  const result = new Map<string, Array<[number, number]>>()
  let old: string | undefined
  let file: string | undefined
  for (const line of diff.split("\n")) {
    if (line.startsWith("--- ")) old = line === "--- /dev/null" ? undefined : line.slice(6)
    if (line.startsWith("+++ ")) {
      file = line === "+++ /dev/null" ? undefined : line.slice(6)
      const name = file ?? old
      if (name !== undefined && !result.has(name)) result.set(name, [])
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

// After these, a `/` starts a regular expression rather than dividing
const beforeRegex =
  /(?:^|[(,=:[!&|?{};+\-*%<>~^]|\b(?:return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await))\s*$/

/** The source with strings, templates, regular expressions and comments blanked, newlines kept, for matching brackets. */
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
    } else if (c === "/" && beforeRegex.test(out.slice(Math.max(0, i - 40), i).join(""))) {
      const start = i++
      let inClass = false
      while (i < source.length && source[i] !== "\n" && (inClass || source[i] !== "/")) {
        if (source[i] === "\\") i++
        else if (source[i] === "[") inClass = true
        else if (source[i] === "]") inClass = false
        i++
      }
      i++
      while (/\w/.test(source[i] ?? "")) i++
      clear(start, i)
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

/**
 * A registration's title as a pattern source: its literal text, with `.+` for template substitutions and the
 * placeholders `each` fills (`%s`, `$name`).
 */
const title = (source: string, at: number): string | undefined => {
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
    } else if (/^(?:%[sdifjoOp#]|\$\w+)/.test(source.slice(i))) {
      const placeholder = /^(?:%[sdifjoOp#]|\$\w+)/.exec(source.slice(i))![0]
      text += ".+"
      i += placeholder.length
    } else text += escape(source[i++]!)
  }
  return i < source.length ? text : undefined
}

/** A test or suite registration in a file: its lines, and its title as a pattern source when it's a literal. */
export interface TestCall {
  kind: "test" | "suite"
  start: number
  end: number
  title: string | undefined
}

/**
 * The registrations in a source file (`it`, `test`, `it.effect`, `describe`, `it.layer(…)`, and curried ones such as
 * `it.skipIf(…)(…)` or `it.each(…)(…)`), found by their callee and matched to their last closing parenthesis.
 */
export function testCalls(source: string): Array<TestCall> {
  const code = blank(source)
  const lineAt = (offset: number) => source.slice(0, offset).split("\n").length
  const close = (open: number) => {
    let depth = 0
    for (let k = open; k < code.length; k++) {
      if (code[k] === "(") depth++
      else if (code[k] === ")" && --depth === 0) return k
    }
    return code.length
  }
  const calls: Array<TestCall> = []
  for (const match of code.matchAll(/(?<![\w.$])(it|test|describe|suite|layer)((?:\.\w+)*)\s*\(/g)) {
    // The arguments are the last call's of a curried chain: `it.skipIf(c)("title", …)`
    let open = match.index + match[0].length - 1
    let end = close(open)
    for (let next = /^\s*\(/.exec(code.slice(end + 1)); next; next = /^\s*\(/.exec(code.slice(end + 1))) {
      open = end + next[0].length
      end = close(open)
    }
    const first = /^\s*/.exec(source.slice(open + 1))![0].length + open + 1
    const suite = ["describe", "suite", "layer"].includes(match[1]!) || /\.(?:describe|layer)\b/.test(match[2]!)
    calls.push({
      kind: suite ? "suite" : "test",
      start: lineAt(match.index),
      end: lineAt(end),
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

/**
 * Which test calls a diff touches in each changed file, as patterns of the cases' full names: the call's title after
 * the titles of the suites around it in the file, with room for suites outside it or without a literal title.
 * `untitled` are the touched calls whose own title isn't a literal.
 */
export function touchedCalls(
  diff: Map<string, Array<[number, number]>>,
  read: (file: string) => string | undefined
): { titles: Map<string, Array<RegExp>>; untitled: Array<string> } {
  const titles = new Map<string, Array<RegExp>>()
  const untitled: Array<string> = []
  for (const [file, ranges] of diff) {
    const source = read(file)
    if (source === undefined || !/\.[cm]?[jt]s$/.test(file)) continue
    const calls = testCalls(source)
    const within = (inner: TestCall, outer: TestCall) =>
      outer !== inner && outer.start <= inner.start && outer.end >= inner.end
    const touched = calls.filter((call) =>
      call.kind === "test" && ranges.some(([a, b]) => a <= call.end && b >= call.start)
    )
    // A change inside a nested call belongs to the innermost one
    for (const call of touched.filter((call) => !touched.some((other) => within(other, call)))) {
      if (call.title === undefined) {
        untitled.push(`${file}:${call.start}`)
        continue
      }
      // A suite without a literal title (`layer(…)((it) => …)`, `describe(name, …)`) is left to the gap the pattern
      // allows between the titles it knows
      const chain = [...calls.filter((outer) => within(call, outer) && outer.title !== undefined), call]
      const pattern = new RegExp(`(?:^| > )${chain.map((c) => c.title).join(" > (?:.+ > )?")}$`)
      titles.set(file, [...(titles.get(file) ?? []), pattern])
    }
  }
  return { titles, untitled }
}

/**
 * The plan's targets and removed cases: a file the base doesn't list is measured whole, a case it doesn't list is new,
 * and a case whose full name matches a touched test call in its own file, or in any module the file imports, directly
 * or through others, is changed.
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
      const seen = new Set([file])
      for (const module of seen) for (const next of importsOf(module)) seen.add(next)
      patterns.set(file, Array.from(seen).flatMap((module) => touched.get(module) ?? []))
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

/** The `-t` pattern for cases: their full names exactly, as Vitest joins them (`suite > case`). */
export const namePattern = (names: Array<string>): string => `^(?:${Array.from(new Set(names.map(escape))).join("|")})$`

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
// A goal is compared only with complete evidence: a partial sum, or a nightly job that failed, gives no conclusion
const verdict = (low: number | undefined, high: number, goal: string, limit: number, withheld: string | undefined) =>
  low === undefined
    ? "—"
    : withheld !== undefined
    ? `no conclusion (${withheld})`
    : `${high <= limit ? "under goal" : low > limit ? "over goal" : "straddles goal"} (${goal})`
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
        } | ${
          verdict(
            low,
            high!,
            `${goals.job} s elapsed`,
            goals.job,
            t.partial ? "partial sum" : nightly?.issues[job] ? "nightly job incomplete" : undefined
          )
        } |`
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
      } | ${
        verdict(
          low,
          high!,
          `${goals.aggregate} s`,
          goals.aggregate,
          sum.partial
            ? "partial sum"
            : Object.keys(nightly?.issues ?? {}).length > 0
            ? "nightly incomplete"
            : undefined
        )
      } |`,
      "",
      "A job's nightly time is its GitHub elapsed time, setup included; the aggregate is file execution summed over the four jobs. A changed case adds its measured time less its nightly time. A sum marked partial leaves out a case that wasn't measured, or whose nightly time is unknown, so it isn't compared with the goal; nor is a job whose nightly evidence is incomplete.",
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
/** The report when the plan couldn't be made or read, with the reasons. */
export const unavailable = (head: string, notes: Array<string>) =>
  `${marker}\n## Integration cost\n\nUnavailable at \`${
    head.slice(0, 12)
  }\`: nothing was measured, and this is no evidence that the change adds no integration time.\n\n${
    notes.map((note) => `- ${note}`).join("\n")
  }\n`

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
  const plan: Plan = {
    head,
    base: null,
    mergeBase: null,
    pr: null,
    targets: [],
    removed: [],
    notes: [],
    complete: false
  }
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
    if (diff.size === 0) {
      plan.complete = true
      return plan
    }
    const worktree = mkdtempSync(join(tmpdir(), "integration-cost-base-"))
    git("worktree", "add", "--detach", worktree, plan.mergeBase)
    try {
      run("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], { cwd: worktree })
      const atHead: Array<Listed> = []
      const atBase: Array<Listed> = []
      let listed = 0
      for (const job of jobs) {
        try {
          // Kept only when both listings succeed, so a failed base listing can't make the job's cases all look new
          const both = [list(job, root), list(job, worktree)] as const
          atHead.push(...both[0])
          atBase.push(...both[1])
          listed++
        } catch (error) {
          plan.notes.push(
            `Listing the ${job} job's cases failed, so it isn't measured: ${String(error).split("\n")[0]}`
          )
        }
      }
      const read = (file: string) =>
        existsSync(join(root, file)) && statSync(join(root, file)).isFile()
          ? readFileSync(join(root, file), "utf8")
          : undefined
      const { titles, untitled } = touchedCalls(diff, read)
      for (const at of untitled) plan.notes.push(`A changed case at \`${at}\` has no literal title to select it by.`)
      Object.assign(plan, select(atHead, atBase, titles, (file) => imports(file, read(file) ?? "")))
      plan.complete = listed === jobs.length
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
  // A file at a time, so a name selected in one file doesn't also run a same-named case in another
  for (const file of new Set(cases.map((t) => t.file))) {
    const names = cases.filter((t) => t.file === file).map((t) => t.name!)
    kinds.push(["cases", [...base, file, "-t", namePattern(names)]])
  }
  for (let i = 1; i <= runs; i++) {
    for (const [index, [kind, args]] of kinds.entries()) {
      rmSync(timings, { force: true })
      try {
        integration(job, args)
      } catch {
        // A failing case is recorded by its outcome in the snapshot, not timed
      }
      if (existsSync(timings)) copyFileSync(timings, join(out, job, `${kind}-${index}-${i}.json`))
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

const repository = () =>
  process.env.GITHUB_REPOSITORY ?? git("remote", "get-url", "origin").replace(/^.*github\.com[:/]|\.git$/g, "")

/** Without a plan, the pull request's earlier report is replaced by one that says why there's none. */
export function reportUnavailable(reason: string) {
  const head = git("rev-parse", "HEAD")
  const body = unavailable(head, [reason])
  summary(body)
  const open = JSON.parse(gh(["pr", "list", "--head", branch(), "--state", "open", "--json", "number"])) as Array<
    { number: number }
  >
  if (open[0]) upsertComment(gh, repository(), open[0].number, body, head)
}

export function reportCommand(plan: Plan, measurements: string, runs: number) {
  const repo = repository()
  const changes = plan.targets.length > 0 || plan.removed.length > 0
  if (!changes) {
    // An incomplete plan found nothing because it couldn't look, which isn't "no changes"
    const body = plan.complete ? noChanges(plan.head) : unavailable(plan.head, plan.notes)
    summary(body + (plan.complete ? plan.notes.map((note) => `\n- ${note}`).join("") : ""))
    if (plan.pr !== null) upsertComment(gh, repo, plan.pr, plan.complete ? undefined : body, plan.head)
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
    let plan: Plan
    try {
      plan = readPlan()
    } catch (error) {
      reportUnavailable(`The plan couldn't be read: ${String(error).split("\n")[0]}`)
      return
    }
    reportCommand(plan, flag(args, "measurements") ?? ".data/integration-cost", runs)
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
