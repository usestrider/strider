// Check a completed integration run dispatched with retain_diagnostics=true:
// node scripts/test/macos-diagnostics-jobs.mjs <run-id>
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"

const runId = process.argv[2]
assert.match(runId ?? "", /^\d+$/, "Pass the ID of a completed diagnostics run")
const { event, jobs, status } = JSON.parse(
  execFileSync("gh", ["run", "view", runId, "--json", "event,jobs,status"], { encoding: "utf8" })
)
assert.equal(event, "workflow_dispatch")
assert.equal(status, "completed")
assert.ok(
  jobs.some((job) =>
    job.steps.some((step) => step.name === "Record investigation metadata" && step.conclusion === "success")
  ),
  "Expected the macOS diagnostics metadata step to have run"
)
assert.deepEqual(
  jobs.filter((job) => !job.name.startsWith("integration-macos") && job.conclusion !== "skipped").map((job) =>
    job.name
  ),
  [],
  "Only macOS jobs should run when retaining diagnostics"
)
