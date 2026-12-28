/**
 * Temporary diagnostic, removed before delivery: the recorded TinyMCE scenario on Firefox, with Strider at `base`, Strider at
 * `head` and Playwright taking turns in every round.
 */
import { execFileSync, spawn } from "node:child_process"
import * as fs from "node:fs"
import * as path from "node:path"
import * as Recordings from "../recordings.ts"
import { pairedInterval } from "./paired.ts"

interface Reply {
  readonly ms: number
  readonly error: string | null
  readonly commands?: number
  readonly gapCount?: number
  readonly gapMs?: number
  readonly gaps?: ReadonlyArray<{ readonly ms: number; readonly between: string }>
  readonly frames: ReadonlyArray<unknown> | null
}

const median = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}
const percentile90 = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((a, b) => a - b)
  const at = (sorted.length - 1) * 0.9
  const low = Math.floor(at)
  return sorted[low]! + (sorted[Math.ceil(at)]! - sorted[low]!) * (at - low)
}
const mean = (values: ReadonlyArray<number>) => values.reduce((a, b) => a + b, 0) / values.length

export const iframeDiagnostic = async (options: {
  readonly roots: { readonly driver: string; readonly base: string; readonly head: string }
  readonly output: string
  readonly runs: number
}) => {
  const { output, roots, runs } = options
  const recordings = path.join(roots.driver, ".data/scenarios")
  fs.mkdirSync(recordings, { recursive: true })
  const ensured = await Recordings.ensure(["the-internet-workflows"], {
    manifest: Recordings.readManifest(),
    file: (name) => path.join(recordings, `${name}.har`),
    store: Recordings.storeFromEnvironment()
  })
  if (ensured.unavailable.size > 0) throw new Error([...ensured.unavailable.values()].join("; "))
  const nix = ["/nix/var/nix/profiles/default/bin/nix", "/run/current-system/sw/bin/nix"]
    .find((file) => fs.existsSync(file))!
  const patched = path.join(
    execFileSync(nix, ["build", `${roots.driver}#scenario-firefox`, "--no-link", "--print-out-paths"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      timeout: 15 * 60_000
    }).trim(),
    "firefox/firefox"
  )
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("STRIDER_RECORDINGS_"))
  )
  const open = async (name: "base" | "head" | "playwright") => {
    const root = name === "playwright" ? roots.driver : roots[name]
    const source = path.join(import.meta.dirname, "../iframe-worker.ts")
    const entry = path.join(root, "packages/scenarios/src/iframe-worker.ts")
    if (name !== "playwright") fs.copyFileSync(source, entry)
    const log = fs.openSync(path.join(output, `worker-${name}.log`), "w")
    const args = name === "playwright"
      ? ["playwright", patched]
      : ["strider", process.env["STRIDER_FIREFOX"]!]
    const child = spawn(process.execPath, [entry, ...args, path.join(recordings, "the-internet-workflows.har")], {
      cwd: root,
      env,
      stdio: ["ignore", log, log, "ipc"]
    })
    fs.closeSync(log)
    const next = <A>() =>
      new Promise<A>((resolve, reject) => {
        const exit = (code: number | null) => reject(new Error(`${name} worker exited ${code}`))
        const timer = setTimeout(() => reject(new Error(`${name} worker timed out`)), 120_000)
        child.once("exit", exit)
        child.once("message", (message) => {
          clearTimeout(timer)
          child.off("exit", exit)
          resolve(message as A)
        })
      })
    const { resolved } = await next<{ resolved: string }>()
    console.log(`${name}: @usestrider/browser is ${resolved}`)
    const own = `${fs.realpathSync(root)}/packages/browser/`
    if (!resolved.startsWith(own)) throw new Error(`${name} resolved ${resolved}, outside ${own}`)
    return {
      name,
      resolved,
      run: (trace: boolean) => {
        const reply = next<Reply>()
        child.send({ trace })
        return reply
      },
      close: () => child.disconnect()
    }
  }
  const workers = [await open("base"), await open("head"), await open("playwright")]
  const rounds: Array<Array<Reply>> = []
  const failures: Array<string> = []
  for (let round = -2; round < runs; round++) {
    const replies: Array<Reply> = []
    const order = workers.map((_, i) => (i + round + workers.length) % workers.length)
    for (const index of round % 2 === 0 ? order : order.reverse()) {
      const worker = workers[index]!
      const reply = await worker.run(false)
      replies[index] = reply
      fs.appendFileSync(
        path.join(output, "samples.ndjson"),
        `${JSON.stringify({ arm: worker.name, round, ...reply })}\n`
      )
      if (round >= 0 && reply.error !== null) failures.push(`round ${round}, ${worker.name}: ${reply.error}`)
    }
    if (round >= 0) rounds.push(replies)
  }
  for (const worker of workers.slice(0, 2)) {
    for (let i = 0; i < 3; i++) {
      fs.writeFileSync(path.join(output, `trace-${worker.name}-${i}.json`), JSON.stringify(await worker.run(true)))
    }
  }
  for (const worker of workers) worker.close()
  const good = rounds.filter((r) => r.every((reply) => reply.error === null))
  const times = (i: number) => good.map((r) => r[i]!.ms)
  const ratio = (a: number, b: number) => {
    const c = pairedInterval(times(a), times(b))
    return `${c.ratio.toFixed(3)} [${c.low.toFixed(3)}, ${c.high.toFixed(3)}]`
  }
  const count = (i: number, key: "commands" | "gapCount" | "gapMs") => {
    const values = good.map((r) => r[i]![key]!)
    return `${median(values).toFixed(1)} / ${mean(values).toFixed(2)} / ${Math.min(...values).toFixed(0)}-${
      Math.max(...values).toFixed(0)
    }`
  }
  const summary = [
    `## The recorded TinyMCE scenario on Firefox, ${good.length} of ${rounds.length} rounds`,
    "",
    ...workers.map((w) => `- ${w.name}: ${w.resolved}`),
    "",
    "| Arm | median ms | p90 ms | mean ms |",
    "| --- | --- | --- | --- |",
    ...workers.map((w, i) =>
      `| ${w.name} | ${median(times(i)).toFixed(1)} | ${percentile90(times(i)).toFixed(1)} | ${
        mean(times(i)).toFixed(1)
      } |`
    ),
    "",
    "| Paired ratio | ratio (95% CI) |",
    "| --- | --- |",
    `| head/base | ${ratio(1, 0)} |`,
    `| base/Playwright | ${ratio(0, 2)} |`,
    `| head/Playwright | ${ratio(1, 2)} |`,
    "",
    "Per run, median / mean / range:",
    "",
    "| | base | head |",
    "| --- | --- | --- |",
    ...(["commands", "gapCount", "gapMs"] as const).map((key) => `| ${key} | ${count(0, key)} | ${count(1, key)} |`),
    "",
    "",
    "Gaps of 30 ms or more over the good rounds, by the messages they fall between:",
    "",
    "| Arm | gaps | total ms | between |",
    "| --- | --- | --- | --- |",
    ...[0, 1].flatMap((i) => {
      const all = good.flatMap((r) => r[i]!.gaps!)
      const byPair = new Map<string, Array<(typeof all)[number]>>()
      for (const gap of all) byPair.set(gap.between, [...byPair.get(gap.between) ?? [], gap])
      return [
        `| ${workers[i]!.name} | ${all.length} | ${all.reduce((a, g) => a + g.ms, 0).toFixed(0)} | all |`,
        ...[...byPair].sort((a, b) => b[1].length - a[1].length).map(([between, gaps]) =>
          `| ${workers[i]!.name} | ${gaps.length} | ${gaps.reduce((a, g) => a + g.ms, 0).toFixed(0)} | ${between} |`
        )
      ]
    }),
    "",
    `Failed rounds: ${rounds.length - good.length}`,
    ...failures.map((failure) => `- ${failure}`),
    ""
  ].join("\n")
  fs.writeFileSync(path.join(output, "iframe-summary.md"), summary)
  console.log(summary)
}
