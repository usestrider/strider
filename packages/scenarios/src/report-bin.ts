/** Browser-free report generation from preserved measurements. */
import * as fs from "node:fs"
import { beforeAfter } from "./before-after.ts"
import { combine, type Measurements, type ReportContext } from "./report.ts"

const argv = process.argv.slice(2)
const files: Array<string> = []
const baseline: Array<string> = []
const swapped: Array<string> = []
let output: string | undefined
let context: ReportContext | undefined
for (let i = 0; i < argv.length; i++) {
  const argument = argv[i]!
  if (["--output", "--context", "--baseline", "--swapped"].includes(argument)) {
    const value = argv[++i]
    if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${argument}`)
    if (argument === "--output") output = value
    else if (argument === "--baseline") baseline.push(value)
    else if (argument === "--swapped") swapped.push(value)
    else context = JSON.parse(fs.readFileSync(value, "utf8")) as ReportContext
  } else if (argument.startsWith("--")) throw new Error(`Unknown option: ${argument}`)
  else files.push(argument)
}
if (output === undefined || files.length < 2) {
  throw new Error(
    "Usage: pnpm scenarios:report --output RESULTS.md [--context observations.json] [--baseline measurements.json]... [--swapped measurements.json]... chromium/measurements.json firefox/measurements.json"
  )
}
if (swapped.length > 0 && baseline.length === 0) throw new Error("--swapped requires --baseline")
const read = (file: string) => JSON.parse(fs.readFileSync(file, "utf8")) as Measurements
const measurements = files.map(read)
const comparison = baseline.length === 0
  ? []
  : beforeAfter({ main: measurements, baseline: baseline.map(read), swapped: swapped.map(read) })
const written = combine(measurements, context, comparison)
fs.writeFileSync(output, written)
process.stdout.write(`Wrote combined report to ${output}\n`)
