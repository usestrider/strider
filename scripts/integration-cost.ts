/**
 * What a pull request's new and changed integration cases add to the nightly, measured on the hosted runners and
 * reported on the pull request. Informational: every subcommand exits 0, and the report says what it couldn't measure.
 *
 * - `plan [--base <ref>] [--out <file>]`: the cases the branch adds, changes or removes against the merge base with its
 *   pull request's base (or `--base`), listed per Linux job with `vitest list` at both commits.
 *   Touched calls are checked in files listed at the head and in modules reached through relative static imports,
 *   re-exports and dynamic `import()` calls with string literals.
 * - `measure --plan <file> --job <job> [--runs <n>] [--out <dir>]`: runs one job's new files whole, and its new and
 *   changed cases by exact full name a file at a time, `n` times (a positive integer, defaulting to 5), keeping the
 *   timing reporter's snapshot of each run.
 * - `report --plan <file> [--measurements <dir>] [--runs <n>]`: the medians and ranges, the totals against the
 *   nightly's goals from the last scheduled run, and the removed cases' nightly time; written to the job summary and to
 *   one comment on the pull request, which later runs edit.
 */
import { execFileSync } from "node:child_process"
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { parseAst as ParseAst } from "rolldown/parseAst"
import type { Visitor as AstVisitor } from "rolldown/utils"
import { fetchEvidence, jobs, type Snapshot, summarize } from "./integration-budget.ts"

const require = createRequire(import.meta.url)
let cachedParseAst: typeof ParseAst | undefined
const loadParseAst = (): typeof ParseAst => {
  if (cachedParseAst === undefined) {
    cachedParseAst = (require("rolldown/parseAst") as { parseAst: typeof ParseAst }).parseAst
  }
  return cachedParseAst
}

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
  /**
   * Whether every job was listed at both commits and touched-call analysis of files reachable from the head listings
   * reported no parse failures or missing literal titles. An empty plan with incomplete selection leaves the cost
   * unavailable.
   */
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

const escape = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")

// The placeholders Vitest fills in an `each` or `for` title, each of which may render empty
const placeholder = /%[sdifjoOp#$]|\$[\w.]+/g

/** Literal title text as a pattern source, with `each`'s placeholders, when it fills them, matching anything. */
const titleText = (text: string, interpolated: boolean): string =>
  interpolated
    ? text.split("%%").map((part) => part.split(placeholder).map(escape).join(".*")).join("%")
    : escape(text)

/** A registration's title as a pattern source, when it's a literal: a string, or a template with `.*` for each substitution. */
const titleOf = (node: Node | undefined, interpolated: boolean): string | undefined => {
  if (node?.type === "Literal" && typeof node.value === "string") return titleText(node.value, interpolated)
  if (node?.type === "TemplateLiteral" && node.quasis.every((q) => q.value.cooked != null)) {
    return node.quasis.map((q) => titleText(q.value.cooked!, interpolated)).join(".*")
  }
  return undefined
}

/** A test or suite registration in a file: its lines, character offsets, and title as a pattern source when it's a literal. */
export interface TestCall {
  kind: "test" | "suite"
  start: number
  end: number
  span: [number, number]
  title: string | undefined
  /** The suites the call is registered in, outermost first. */
  suites: Array<TestCall>
}

type Node = ReturnType<typeof ParseAst>["body"][number] | Expression
type Expression = Extract<ReturnType<typeof ParseAst>["body"][number], { type: "ExpressionStatement" }>["expression"]

/**
 * A call's registration, read from its callee: `it`, `test`, `describe`, `suite` or `layer`, with any members and
 * curried calls (`it.effect`, `it.skipIf(…)(…)`, `it.each(…)(…)`, `layer(…)(…)`).
 */
const registration = (call: Expression & { type: "CallExpression" }) => {
  const members: Array<string> = []
  let callee: Expression = call.callee as Expression
  for (;;) {
    if (callee.type === "CallExpression") callee = callee.callee as Expression
    else if (callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier") {
      members.unshift(callee.property.name)
      callee = callee.object as Expression
    } else break
  }
  if (callee.type !== "Identifier" || !["it", "test", "describe", "suite", "layer"].includes(callee.name)) return
  if (members.includes("extend") || members.includes("scoped")) return
  const suite = ["describe", "suite", "layer"].includes(callee.name) ||
    members.some((m) => m === "describe" || m === "layer")
  return { suite, interpolated: members.some((m) => m === "each" || m === "for") }
}

/**
 * The registrations in a source file, found in its syntax tree: each one's lines span its whole curried chain, and its
 * suites are the registrations it's nested in.
 */
export function testCalls(source: string): Array<TestCall> {
  const ast = loadParseAst()(source, { lang: "ts" })
  const starts = [0]
  for (let i = source.indexOf("\n"); i !== -1; i = source.indexOf("\n", i + 1)) starts.push(i + 1)
  const lineAt = (offset: number) => {
    let low = 0
    let high = starts.length - 1
    while (low < high) {
      const middle = (low + high + 1) >> 1
      if (starts[middle]! <= offset) low = middle
      else high = middle - 1
    }
    return low + 1
  }
  const calls: Array<TestCall> = []
  const visit = (node: unknown, suites: Array<TestCall>, curried: boolean): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child, suites, false)
      return
    }
    if (node === null || typeof node !== "object" || typeof (node as { type?: unknown }).type !== "string") return
    const n = node as Expression & { start: number; end: number }
    let inner = suites
    // Only the outermost call of a curried chain registers; its callee's calls are the chain
    if (n.type === "CallExpression" && !curried) {
      const found = registration(n)
      if (found) {
        const call: TestCall = {
          kind: found.suite ? "suite" : "test",
          start: lineAt(n.start),
          end: lineAt(n.end - 1),
          span: [n.start, n.end],
          title: titleOf(n.arguments[0] as Node | undefined, found.interpolated),
          suites
        }
        calls.push(call)
        if (call.kind === "suite") inner = [...suites, call]
      }
    }
    for (const [key, child] of Object.entries(n)) {
      if (key === "callee" && n.type === "CallExpression") visit(child, suites, true)
      else if (
        key === "object" && n.type === "MemberExpression" && curried && !n.computed && n.property.type === "Identifier"
      ) {
        visit(child, suites, true)
      } else visit(child, key === "arguments" ? inner : suites, false)
    }
  }
  visit(ast.body, [], false)
  return calls.sort((a, b) => a.span[0] - b.span[0] || b.span[1] - a.span[1])
}

/** Relative paths from static imports, re-exports and string literals in dynamic imports, resolved against the file. */
export function imports(file: string, source: string): Array<string> {
  if (source === "") return []
  const parseAst = loadParseAst()
  let ast: ReturnType<typeof ParseAst>
  try {
    ast = parseAst(source, { lang: "ts" })
  } catch {
    return []
  }
  const paths: Array<string> = []
  const add = (source: Node | null | undefined) => {
    if (source?.type === "Literal" && typeof source.value === "string" && /^\.{1,2}\//.test(source.value)) {
      paths.push(join(dirname(file), source.value))
    }
  }
  const { Visitor } = require("rolldown/utils") as { Visitor: typeof AstVisitor }
  new Visitor({
    ImportDeclaration: (node) => add(node.source),
    ExportAllDeclaration: (node) => add(node.source),
    ExportNamedDeclaration: (node) => add(node.source),
    ImportExpression: (node) => add(node.source)
  }).visit(ast)
  return paths
}

// Room for the suites of a file that imports the module, which the module can't see
const outside = "^(?:.+ > )?"

/**
 * Which test calls a diff touches in each changed file, as patterns of the cases' full names: the titles of the suites
 * it's registered in within the file, then its own, after any names of suites outside the file. A suite without a literal title (`layer(…)
 * ((it) => …)`, `describe(name, …)`) may add any names, or none. `untitled` are the touched calls whose own title isn't
 * a literal, and `unparsed` the changed files that couldn't be parsed.
 */
export function touchedCalls(
  diff: Map<string, Array<[number, number]>>,
  read: (file: string) => string | undefined
): { titles: Map<string, Array<RegExp>>; untitled: Array<string>; unparsed: Array<string> } {
  const titles = new Map<string, Array<RegExp>>()
  const untitled: Array<string> = []
  const unparsed: Array<string> = []
  for (const [file, ranges] of diff) {
    const source = read(file)
    if (source === undefined || !/\.[cm]?[jt]s$/.test(file)) continue
    loadParseAst()
    let calls: Array<TestCall>
    try {
      calls = testCalls(source)
    } catch {
      unparsed.push(file)
      continue
    }
    const within = (inner: TestCall, outer: TestCall) =>
      outer.span[0] <= inner.span[0] && outer.span[1] >= inner.span[1] &&
      (outer.span[0] < inner.span[0] || outer.span[1] > inner.span[1])
    const touched = calls.filter((call) =>
      call.kind === "test" && ranges.some(([a, b]) => a <= call.end && b >= call.start)
    )
    // A change inside a nested call belongs to the innermost one
    for (const call of touched.filter((call) => !touched.some((other) => within(other, call)))) {
      if (call.title === undefined) {
        untitled.push(`${file}:${call.start}`)
        continue
      }
      const chain = call.suites.map((suite) => suite.title === undefined ? "(?:.+ > )?" : `${suite.title} > `)
      titles.set(file, [...(titles.get(file) ?? []), new RegExp(`${outside}${chain.join("")}${call.title}$`)])
    }
  }
  return { titles, untitled, unparsed }
}

const reachableFiles = (roots: Iterable<string>, importsOf: (file: string) => Array<string>): Set<string> => {
  const seen = new Set(roots)
  for (const file of seen) for (const imported of importsOf(file)) seen.add(imported)
  return seen
}

/**
 * The plan's targets and removed cases: a file the base doesn't list is measured whole, a case it doesn't list is new,
 * and a case whose full name matches a touched test call in its own file, or in any module the file imports, directly
 * or through others, under the file's suites, is changed.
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
      // Only a module the file imports can be registered in suites outside it, so the file's own patterns lose the
      // names they allow before its suites
      patterns.set(
        file,
        Array.from(reachableFiles([file], importsOf)).flatMap((module) =>
          (touched.get(module) ?? []).map((pattern) =>
            module === file && pattern.source.startsWith(outside)
              ? new RegExp(`^${pattern.source.slice(outside.length)}`, pattern.flags)
              : pattern
          )
        )
      )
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

/**
 * The plan's selection from the jobs' listings: its targets and removed cases, the notes on what it couldn't select,
 * and whether touched-call analysis of the head's listed files and their dependencies completed without diagnostics.
 */
export function selection(
  diff: Map<string, Array<[number, number]>>,
  read: (file: string) => string | undefined,
  head: Array<Listed>,
  base: Array<Listed>
): Pick<Plan, "targets" | "removed" | "notes" | "complete"> {
  const dependencies = new Map<string, Array<string>>()
  const importsOf = (file: string) => {
    const cached = dependencies.get(file)
    if (cached !== undefined) return cached
    const imported = imports(file, read(file) ?? "")
    dependencies.set(file, imported)
    return imported
  }
  const reachable = reachableFiles(head.map((c) => c.file), importsOf)
  const reachableDiff = new Map(Array.from(diff).filter(([file]) => reachable.has(file)))
  const { titles, unparsed, untitled } = touchedCalls(reachableDiff, read)
  const notes = [
    ...untitled.map((at) => `A changed case at \`${at}\` has no literal title to select it by.`),
    ...unparsed.map((file) => `\`${file}\` couldn't be parsed, so the cases it changes weren't selected.`)
  ]
  const { removed, targets } = select(head, base, titles, importsOf)
  return { targets, removed, notes, complete: notes.length === 0 }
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

/**
 * One Vitest invocation of a job's measurement: whole files or named cases, the files it ran, and the reporter's
 * snapshot, if it wrote one. Without `files`, the snapshot's files are what it ran.
 */
export interface Run {
  job: Job
  kind: "files" | "cases"
  files?: Array<string>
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
    // Only the invocations that ran the target's file, so a case is never counted as not run by another file's
    const own = runs.filter((r) =>
      r.job === target.job && r.kind === (target.name ? "cases" : "files") &&
      (r.files ?? r.snapshot?.files.map((f) => f.file) ?? []).includes(target.file)
    )
    for (const run of own) {
      if (run.snapshot === undefined) {
        count("not run")
        continue
      }
      const file = run.snapshot.files.find((f) => f.file === target.file)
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

const isValidRuns = (runs: number) => Number.isInteger(runs) && runs >= 1

export function renderReport({ plan, runs, measured, nightly, notes }: ReportInput): string {
  const validRuns = isValidRuns(runs)
  const runClause = validRuns
    ? `${runs} ${runs === 1 ? "run" : "runs"} requested per target`
    : `invalid requested run count \`${runs}\``
  const lines = [
    marker,
    "## Integration cost",
    "",
    `What this change's new and changed integration cases add to the nightly (${runClause} on hosted Linux runners at \`${
      plan.head.slice(0, 12)
    }\`, against \`${
      plan.mergeBase?.slice(0, 12)
    }\`). A new file is timed whole, with its setup; a case by its own duration. Informational; not a gate.`,
    ""
  ]
  const all = [...notes, ...plan.notes]
  if (!validRuns) {
    all.push(`Requested run count (${runs}) is invalid; expected a positive integer.`)
  }
  const label = (target: Target) =>
    target.name === undefined
      ? `\`${short(target.file)}\` (whole file)`
      : `${target.name} (\`${short(target.file)}\`)`
  const recorded = (m: Measured) => Object.values(m.outcomes).reduce((a, b) => a + b, 0)
  if (measured.length > 0) {
    lines.push(
      "| Job | Case or file | | Median s | Range s | Runs | Nightly s |",
      "| --- | --- | --- | ---: | ---: | --- | ---: |"
    )
    for (const m of measured) {
      const r = spread(m.seconds)
      const what = label(m.target)
      const ran = Object.entries(m.outcomes).map(([outcome, n]) => `${n} ${outcome}`).join(", ") || "not run"
      const before = m.target.kind === "changed" ? (m.nightly === undefined ? "unknown" : s(m.nightly)) : ""
      lines.push(
        `| ${m.target.job} | ${what} | ${m.target.kind} | ${r ? s(r.median) : "—"} | ${
          r ? range(r) : "—"
        } | ${ran} | ${before} |`
      )
      const count = recorded(m)
      if (validRuns && count < runs) {
        all.push(
          `${m.target.job}: ${what} recorded ${count} of ${runs} expected ${runs === 1 ? "run" : "runs"}.`
        )
      }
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
  const targetKey = (t: Target) => JSON.stringify([t.job, t.file, t.name ?? null, t.kind])
  const perJob = new Map<Job, { added: Spread; removed: number; partial: boolean; incomplete: boolean }>()
  for (const job of jobs) {
    const planned = plan.targets.filter((t) => t.job === job)
    const mine = measured.filter((m) => m.target.job === job)
    const gone = removed.filter((c) => c.job === job)
    if (planned.length === 0 && mine.length === 0 && gone.length === 0) continue
    const measuredKeys = new Set(mine.map((m) => targetKey(m.target)))
    const missingTarget = planned.some((t) => !measuredKeys.has(targetKey(t)))
    const spreads = mine.map(added)
    perJob.set(job, {
      added: total(spreads.filter((x): x is Spread => x !== undefined)),
      removed: gone.reduce((n, c) => n + (c.seconds ?? 0), 0),
      partial: missingTarget || spreads.some((x) => x === undefined) || gone.some((c) => c.seconds === undefined),
      incomplete: !validRuns || mine.some((m) => recorded(m) < runs || m.seconds.length < runs)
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
    const sum = { added: { min: 0, median: 0, max: 0 }, removed: 0, partial: false, incomplete: false }
    for (const [job, t] of perJob) {
      sum.added = total([sum.added, t.added])
      sum.removed += t.removed
      sum.partial ||= t.partial
      sum.incomplete ||= t.incomplete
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
            t.partial
              ? "partial sum"
              : !validRuns
              ? "invalid run count"
              : t.incomplete
              ? "incomplete measurements"
              : !plan.complete
              ? "selection incomplete"
              : nightly?.issues[job]
              ? "nightly job incomplete"
              : undefined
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
            : !validRuns
            ? "invalid run count"
            : sum.incomplete
            ? "incomplete measurements"
            : !plan.complete
            ? "selection incomplete"
            : Object.keys(nightly?.issues ?? {}).length > 0
            ? "nightly incomplete"
            : undefined
        )
      } |`,
      "",
      "A job's nightly time is its GitHub elapsed time, setup included; the aggregate is file execution summed over the four jobs. A changed case adds its measured time less its nightly time. A sum marked partial leaves out a case that wasn't measured, or whose nightly time is unknown, so it isn't compared with the goal; nor is a total when the requested run count is invalid or fewer than the expected runs passed or were recorded, nor a job whose nightly evidence is incomplete, nor any total when a job couldn't be listed or a changed case couldn't be selected.",
      ""
    )
  }
  if (all.length > 0) lines.push("Not measured or unavailable:", "", ...all.map((note) => `- ${note}`), "")
  return lines.join("\n")
}

/** The one line a pull request's earlier report becomes when it no longer changes any integration case. */
export const noChanges = (head: string) =>
  `${marker}\nIntegration cost: no integration cases added, changed or removed at \`${head.slice(0, 12)}\`.\n`

/** The report when the plan couldn't be made or read, with the reasons. */
export const unavailable = (head: string, notes: Array<string>) =>
  `${marker}\n## Integration cost\n\nUnavailable at \`${
    head.slice(0, 12)
  }\`: nothing was measured, and this is no evidence that the change adds no integration time.\n\n${
    notes.map((note) => `- ${note}`).join("\n")
  }\n`

/**
 * The report of a plan with nothing to measure or remove: "no changes" only when the plan is complete, and otherwise
 * unavailable, with its notes.
 */
export const emptyReport = (plan: Plan): string =>
  plan.complete ? noChanges(plan.head) : unavailable(plan.head, plan.notes)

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

/**
 * Parses `--runs` (or `--runs=<value>`) from CLI arguments, defaulting to 5 only when omitted and returning `NaN` for
 * an explicit missing, empty, or whitespace-only value.
 */
export function parseRuns(args: Array<string>): number {
  let seen = false
  let raw: string | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === "--runs") {
      seen = true
      const next = args[i + 1]
      if (next !== undefined && !next.startsWith("--")) {
        raw = next
        i++
      } else {
        raw = undefined
      }
    } else if (arg.startsWith("--runs=")) {
      seen = true
      raw = arg.slice("--runs=".length)
    }
  }
  if (!seen) return 5
  if (raw === undefined || raw.trim() === "") return Number.NaN
  return Number(raw)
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
      const selected = selection(diff, read, atHead, atBase)
      Object.assign(plan, selected, {
        notes: [...plan.notes, ...selected.notes],
        complete: selected.complete && listed === jobs.length
      })
    } finally {
      git("worktree", "remove", "--force", worktree)
    }
  } catch (error) {
    plan.notes.push(`Planning failed: ${String(error).split("\n")[0]}`)
  }
  return plan
}

export function measureCommand(plan: Plan, job: Job, runs: number, out: string) {
  if (!isValidRuns(runs)) {
    throw new Error(`Invalid run count (${runs}): expected a positive integer.`)
  }
  mkdirSync(join(out, job), { recursive: true })
  const targets = plan.targets.filter((t) => t.job === job)
  const files = Array.from(new Set(targets.filter((t) => t.name === undefined).map((t) => t.file)))
  const cases = targets.filter((t) => t.name !== undefined)
  const timings = join(root, ".data/integration-timings/full", job, "timings.json")
  const base = ["--run", "--config", "vitest.integration.full.config.ts", "--no-file-parallelism"]
  const kinds: Array<["files" | "cases", Array<string>, Array<string>]> = []
  if (files.length > 0) kinds.push(["files", files, [...base, ...files]])
  // A file at a time, so a name selected in one file doesn't also run a same-named case in another
  for (const file of new Set(cases.map((t) => t.file))) {
    const names = cases.filter((t) => t.file === file).map((t) => t.name!)
    kinds.push(["cases", [file], [...base, file, "-t", namePattern(names)]])
  }
  for (let i = 1; i <= runs; i++) {
    for (const [index, [kind, files, args]] of kinds.entries()) {
      rmSync(timings, { force: true })
      try {
        integration(job, args)
      } catch {
        // A failing case is recorded by its outcome in the snapshot, not timed
      }
      // Each invocation is recorded, with the files it ran, even when it left no snapshot
      const snapshot = existsSync(timings) ? JSON.parse(readFileSync(timings, "utf8")) as Snapshot : undefined
      writeFileSync(join(out, job, `${kind}-${index}-${i}.json`), JSON.stringify({ job, kind, files, snapshot }))
    }
  }
  // Temporary: keep the failed repeats' protocol traces
  const failures = join(root, ".data/integration-failures")
  if (existsSync(failures)) cpSync(failures, join(out, job, "integration-failures"), { recursive: true })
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
    const body = emptyReport(plan)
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
      measured.push(JSON.parse(readFileSync(join(dir, name), "utf8")) as Run)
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
  const runs = parseRuns(args)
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
