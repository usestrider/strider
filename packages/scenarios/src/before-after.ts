/**
 * The combined report's before and after: each scenario's gap to Playwright at a baseline commit and now, with the
 * 95% interval of the paired Strider / Playwright ratio. Kept apart from `report.ts`, which the harness loads.
 */
import { pairedInterval, tCritical } from "./benchmarks/paired.ts"
import { gap, type Measurements } from "./report.ts"

type Result = Measurements["scenarios"][number]

/** The ratio above which a scenario is behind Playwright */
const behind = 1.1

const commit = (m: Measurements) => String(m.metadata?.["sourceCommit"] ?? m.striderCommit)
const engine = (m: Measurements) => String(m.metadata?.["engine"] ?? m.browser)
const short = (m: Measurements) => commit(m).slice(0, 8)

const failed = (result: Result) =>
  result.failures.length > 0 || result.outcome.strider._tag === "Failed" ||
  result.outcome.playwright?._tag === "Failed"

/** Absent when there is no Playwright twin, or either library failed an attempt */
const interval = (result: Result | undefined) => {
  if (result === undefined || result.outcome.playwright === undefined || failed(result)) return undefined
  const times = (library: "strider" | "playwright") =>
    result.samples.filter((sample) => sample.library === library)
      .toSorted((a, b) => a.repetition - b.repetition)
      .map((sample) => sample.ms)
  const [strider, playwright] = [times("strider"), times("playwright")]
  const found = pairedInterval(strider, playwright)
  const variance = strider.reduce((sum, ms, i) => sum + Math.log(ms / playwright[i]! / found.ratio) ** 2, 0) /
    (found.pairs - 1)
  return { ...found, variance }
}
type Interval = ReturnType<typeof interval>

const percent = (ratio: number) => gap(ratio, 1)
const bounds = (found: { ratio: number; low: number; high: number }) =>
  `${percent(found.ratio)} [${percent(found.low)}, ${percent(found.high)}]`
const text = (result: Result | undefined, found: Interval) =>
  found === undefined ? result !== undefined && failed(result) ? "incomplete" : "–" : bounds(found)

/** Main's gap ratio over the baseline's, with Welch's 95% interval on the logs of each commit's paired ratios */
const change = (now: Interval, before: Interval) => {
  if (now === undefined || before === undefined) return undefined
  const difference = Math.log(now.ratio) - Math.log(before.ratio)
  const [a, b] = [now.variance, before.variance]
  const se = Math.sqrt(a / now.pairs + b / before.pairs)
  // Welch–Satterthwaite; without any variance there is no interval to widen
  const df = se === 0
    ? 1
    : se ** 4 / ((a / now.pairs) ** 2 / (now.pairs - 1) + (b / before.pairs) ** 2 / (before.pairs - 1))
  const margin = tCritical(df) * se
  return { ratio: Math.exp(difference), low: Math.exp(difference - margin), high: Math.exp(difference + margin) }
}

const grew = (now: Interval, before: Interval) => (change(now, before)?.low ?? 0) > 1

const failureLines = (m: Measurements) => {
  const diagnostics = m.metadata?.["diagnosticFailures"] as
    | ReadonlyArray<{ section: string; error: string }>
    | undefined
  const scenarios = m.scenarios.flatMap((result) =>
    (["strider", "playwright"] as const).flatMap((library) => {
      const prefix = `- ${engine(m)}, \`${short(m)}\`, ${result.scenario.title}, ${library}`
      const outcome = result.outcome[library]
      const errors = new Map<string, Array<number>>()
      for (const failure of result.failures) {
        if (failure.library !== library) continue
        errors.set(failure.error, [...(errors.get(failure.error) ?? []), failure.repetition])
      }
      return [
        ...(outcome?._tag === "Failed" ? [`${prefix}, initial check: ${outcome.error}`] : []),
        ...[...errors].map(([error, repetitions]) => `${prefix}, timed repetitions ${repetitions.join(", ")}: ${error}`)
      ]
    })
  )
  return [
    ...scenarios,
    ...(diagnostics ?? []).map(({ error, section }) =>
      `- ${engine(m)}, \`${short(m)}\`, diagnostic ${section}: ${error}`
    )
  ].map((line) => line.replace(/\n/g, " "))
}

/** One commit's failures in either order, each saying which it was seen in; a line seen in both is listed once */
const failures = (first: Measurements, again: ReadonlyArray<Measurements>) => {
  if (again.length === 0) return failureLines(first)
  const seen = new Map<string, Set<string>>()
  for (const [order, runs] of [["baseline first", [first]], ["main first", again]] as const) {
    for (const line of runs.flatMap(failureLines)) seen.set(line, (seen.get(line) ?? new Set()).add(order))
  }
  return [...seen].map(([line, orders]) => `${line} (${orders.size > 1 ? "both orders" : [...orders][0]})`)
}

const program = (m: Measurements, name: string) =>
  ["strider", "playwright"].map((library) =>
    m.source.split(`// #region ${name}/${library}\n`)[1]?.split("// #endregion")[0]?.trimEnd()
  ).join("\0")

export const beforeAfter = (runs: {
  readonly main: ReadonlyArray<Measurements>
  readonly baseline: ReadonlyArray<Measurements>
  /** Runs of the same two commits in the opposite order */
  readonly swapped?: ReadonlyArray<Measurements> | undefined
}): Array<string> => {
  const rows: Array<string> = []
  const listed: Array<string> = []
  const unmatched = runs.swapped?.find((of) => !runs.main.some((m) => engine(m) === engine(of)))
  if (unmatched !== undefined) throw new Error(`A swapped run for ${engine(unmatched)}, which isn't compared`)
  for (const main of runs.main) {
    const baseline = runs.baseline.find((m) => engine(m) === engine(main))
    if (baseline === undefined) throw new Error(`No baseline run for ${engine(main)}`)
    const byName = (m: Measurements | undefined) => new Map(m?.scenarios.map((r) => [r.scenario.name, r]))
    const opposite = runs.swapped?.filter((m) => engine(m) === engine(main)) ?? []
    const compared = [commit(baseline), commit(main)].toSorted()
    if (opposite.length > 0 && opposite.map(commit).toSorted().join() !== compared.join()) {
      throw new Error(
        `The swapped runs for ${engine(main)} must be one at each of ${compared.join(" and ")}, not at ${
          opposite.map(commit).join(" and ")
        }`
      )
    }
    const again = (of: Measurements) => opposite.find((m) => commit(m) === commit(of))
    const [swappedMain, swappedBaseline] = [again(main), again(baseline)]
    const [now, then, nowAgain, thenAgain] = [main, baseline, swappedMain, swappedBaseline].map(byName)
    for (const name of new Set([...then!.keys(), ...now!.keys()])) {
      const [after, before] = [now!.get(name), then!.get(name)]
      const [a, b] = [interval(after), interval(before)]
      const statuses: Array<string> = []
      if (before === undefined) statuses.push("main only")
      if (after === undefined) statuses.push("baseline only")
      if (a !== undefined && a.ratio > behind) statuses.push(a.low > behind ? "behind" : "inconclusive")
      const moved = change(a, b)
      if (swappedMain === undefined || swappedBaseline === undefined) {
        if (grew(a, b)) statuses.push("higher, not run swapped")
      } else {
        const orders = [grew(a, b), grew(interval(nowAgain!.get(name)), interval(thenAgain!.get(name)))]
        if (orders.every(Boolean)) statuses.push("regressed")
        else if (orders.some(Boolean)) statuses.push("higher in one order only")
      }
      const drift = before === undefined || after === undefined || before.outcome.playwright === undefined
        ? "–"
        : `${gap(after.times.playwright.median, before.times.playwright.median)} / ${
          gap(after.times.playwright.p90, before.times.playwright.p90)
        }`
      const changed = before !== undefined && after !== undefined && program(main, name) !== program(baseline, name)
      rows.push(
        `| ${engine(main)} | ${(after ?? before)!.scenario.title}${changed ? " †" : ""} | ${text(before, b)} | ${
          text(after, a)
        } | ${moved === undefined ? "–" : bounds(moved)} | ${drift} | ${statuses.join("; ") || "–"} |`
      )
    }
    for (const side of [baseline, main]) {
      listed.push(...failures(side, opposite.filter((m) => commit(m) === commit(side))))
    }
  }
  const commits = (of: ReadonlyArray<Measurements>) => [...new Set(of.map((m) => `\`${short(m)}\``))].join(", ")
  return [
    "## Before and after",
    "",
    `Baseline ${commits(runs.baseline)} against main ${
      commits(runs.main)
    }, each running its own harness. For each browser both ran on one hosted runner, the baseline first. A gap is the geometric mean of the paired Strider / Playwright ratios, minus one, with its two-sided 95% Student t interval. Change is main's Strider / Playwright ratio over the baseline's, minus one, with Welch's 95% interval on the logs of the paired ratios. Drift is Playwright's own time on main over its time at the baseline, p50 / p90.`,
    "",
    `**behind**: the interval on main lies wholly above +10%. **inconclusive**: only its middle does, so it isn't a pass. **regressed**: the change's interval lies wholly above zero, also with the two commits run in the opposite order; **higher in one order only** and **higher, not run swapped** mark a rise that is not confirmed as a regression.`,
    "",
    ...(runs.swapped === undefined || runs.swapped.length === 0 ? [] : [
      `Run a second time in the opposite order: ${[...new Set(runs.swapped.map(engine))].join(", ")}.`,
      ""
    ]),
    "† The scenario's program differs between the two commits, so its change includes the program's.",
    "",
    "| Browser | Scenario | Baseline gap | Main gap | Change | Playwright drift | Status |",
    "|---|---|---:|---:|---:|---:|---|",
    ...rows,
    "",
    "### Failures at either commit",
    "",
    ...(listed.length === 0 ? ["None."] : listed),
    ""
  ]
}
