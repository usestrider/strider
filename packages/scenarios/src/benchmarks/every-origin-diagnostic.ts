/**
 * What a permission granted for every origin costs a page's load on Firefox, Strider only: head is measured, base
 * kept for provenance. Each variant's samples are paired with the no-grant variant's of the same round.
 */
import * as assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"
import { pairedInterval } from "./paired.ts"

export const everyOriginDiagnostic = (options: {
  roots: { base: string; head: string; driver: string }
  output: string
  runs: number
}) => {
  const { roots, output, runs } = options
  const directory = path.join(output, "every-origin-diagnostic")
  fs.mkdirSync(directory, { recursive: true })
  const relative = "packages/scenarios/benchmark/every-origin-profile.ts"
  const bytes = fs.readFileSync(path.join(roots.driver, relative))
  fs.writeFileSync(path.join(roots.head, relative), bytes)
  fs.writeFileSync(path.join(directory, "every-origin-profile.ts"), bytes)
  fs.copyFileSync(import.meta.filename, path.join(directory, "every-origin-diagnostic.ts"))
  const manifest = {
    status: "running",
    runs,
    hash: createHash("sha256").update(bytes).digest("hex"),
    measuredRole: "head",
    base: "provenance only",
    comparisons: {} as Record<string, ReturnType<typeof pairedInterval>>,
    medians: {} as Record<string, number>
  }
  const save = () => fs.writeFileSync(path.join(directory, "manifest.json"), JSON.stringify(manifest, null, 2))
  save()
  const log = fs.openSync(path.join(directory, "profile.log"), "w")
  try {
    const result = spawnSync(process.execPath, [relative, path.join(directory, "report.json"), String(runs)], {
      cwd: roots.head,
      env: process.env,
      stdio: ["ignore", log, log],
      timeout: 30 * 60_000
    })
    assert.ifError(result.error)
    assert.equal(result.status, 0, "Every-origin diagnostic failed; see profile.log")
    const report = JSON.parse(fs.readFileSync(path.join(directory, "report.json"), "utf8")) as {
      status: string
      samples: Array<{ variant: string; round: number; warmup: boolean; ms: number }>
    }
    assert.equal(report.status, "completed")
    const measured = report.samples.filter((sample) => !sample.warmup)
    assert.equal(measured.length, 3 * runs)
    const of = (variant: string) =>
      measured.filter((sample) => sample.variant === variant).sort((a, b) => a.round - b.round).map((s) => s.ms)
    for (const variant of ["none", "own", "other"]) {
      const sorted = [...of(variant)].sort((a, b) => a - b)
      manifest.medians[variant] = sorted[Math.floor(sorted.length / 2)]!
    }
    manifest.comparisons["own/none"] = pairedInterval(of("own"), of("none"))
    manifest.comparisons["other/none"] = pairedInterval(of("other"), of("none"))
    manifest.status = "complete"
  } finally {
    fs.closeSync(log)
    if (manifest.status !== "complete") manifest.status = "failed"
    save()
    const format = (c: ReturnType<typeof pairedInterval>) =>
      `${c.ratio.toFixed(3)} [${c.low.toFixed(3)}, ${c.high.toFixed(3)}]`
    fs.writeFileSync(
      path.join(output, "every-origin-summary.md"),
      manifest.status === "complete"
        ? [
          `Every-origin diagnostic: **complete**. Firefox, Strider only, head measured; ${runs} rounds of three variants, three warmup rounds.`,
          "",
          "| Variant | Median ms | Ratio to none (95% CI) |",
          "| --- | --- | --- |",
          `| none | ${manifest.medians["none"]!.toFixed(1)} | |`,
          `| own | ${manifest.medians["own"]!.toFixed(1)} | ${format(manifest.comparisons["own/none"]!)} |`,
          `| other | ${manifest.medians["other"]!.toFixed(1)} | ${format(manifest.comparisons["other/none"]!)} |`,
          ""
        ].join("\n")
        : "Every-origin diagnostic: **failed**. See every-origin-diagnostic/profile.log.\n"
    )
  }
}
