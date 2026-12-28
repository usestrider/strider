/**
 * Where the `launch` scenario's time goes on Firefox: two Strider checkouts, the head one again with
 * `startupCacheDirectory`, and Playwright, one attempt of each per round in rotated order, timed at each boundary of the
 * program. Every arm runs in the driver's environment, so on the same Firefox (Playwright on its patched one).
 */
import { execFileSync, fork } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { start } from "../site.ts"
import { killWorkers } from "./lifecycle.ts"
import { tCritical } from "./paired.ts"

/** When each boundary passed, in milliseconds from the start of the attempt */
export interface Marks {
  endpoint?: number
  available?: number
  pageOpen?: number
  read?: number
  pageClosed?: number
  browserClosed?: number
}

export interface WireMessage {
  readonly at: number
  readonly direction: "send" | "receive"
  readonly id?: number | undefined
  readonly method?: string | undefined
  readonly type?: string | undefined
}

export const arms = ["base", "head", "cached", "playwright"] as const
export type Arm = typeof arms[number]

export interface Sample {
  readonly arm: Arm
  readonly round: number
  readonly marks: Marks
}

/** A balanced Latin square: over four rounds, each arm follows each other one once */
export const order = (round: number): ReadonlyArray<Arm> => {
  const orders = [[0, 1, 3, 2], [1, 2, 0, 3], [2, 3, 1, 0], [3, 0, 2, 1]]
  return orders[round % orders.length]!.map((i) => arms[i]!)
}

const phases = [
  ["launch to endpoint ready", undefined, "endpoint"],
  ["endpoint ready to browser available", "endpoint", "available"],
  ["browser available", undefined, "available"],
  ["page open", "available", "pageOpen"],
  ["loaded and read", "pageOpen", "read"],
  ["page closed", "read", "pageClosed"],
  ["browser closed", "pageClosed", "browserClosed"],
  ["total", undefined, "browserClosed"]
] as const

const duration = (marks: Marks, from: keyof Marks | undefined, to: keyof Marks) => {
  const end = marks[to]
  const begin = from === undefined ? 0 : marks[from]
  return end === undefined || begin === undefined ? undefined : end - begin
}

const median = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

/** The mean of the paired differences with its two-sided 95% Student t interval */
export const difference = (after: ReadonlyArray<number>, before: ReadonlyArray<number>) => {
  if (after.length < 2 || after.length !== before.length) throw new Error("A difference requires complete pairs")
  const deltas = after.map((value, i) => value - before[i]!)
  const mean = deltas.reduce((a, b) => a + b, 0) / deltas.length
  const se = Math.sqrt(deltas.reduce((a, b) => a + (b - mean) ** 2, 0) / (deltas.length - 1) / deltas.length)
  const half = tCritical(deltas.length - 1) * se
  return { mean, low: mean - half, high: mean + half }
}

export const summarize = (samples: ReadonlyArray<Sample>): string => {
  const signed = (value: number) => `${value >= 0 ? "+" : ""}${value.toFixed(1)}`
  const rows = phases.map(([name, from, to]) => {
    const times = (arm: Arm) =>
      samples.filter((sample) => sample.arm === arm).sort((a, b) => a.round - b.round)
        .map((sample) => duration(sample.marks, from, to))
    const [base, head, cached, playwright] = arms.map(times) as [
      Array<number | undefined>,
      Array<number | undefined>,
      Array<number | undefined>,
      Array<number | undefined>
    ]
    const known = (values: Array<number | undefined>): values is Array<number> =>
      values.length > 0 && values.every((value) => value !== undefined)
    const middle = (values: Array<number | undefined>) => known(values) ? median(values).toFixed(1) : "–"
    const paired = (after: Array<number | undefined>, before: Array<number | undefined>) => {
      if (!known(after) || !known(before)) return "–"
      const { high, low, mean } = difference(after, before)
      return `${signed(mean)} [${signed(low)}, ${signed(high)}]`
    }
    return `| ${name} | ${[base, head, cached, playwright].map(middle).join(" | ")} | ${
      [
        paired(head, base),
        paired(head, playwright),
        paired(cached, base),
        paired(cached, head),
        paired(cached, playwright)
      ].join(" | ")
    } |`
  })
  return [
    "Median milliseconds per phase. Differences are the mean of the paired differences with its 95% interval.",
    "",
    "Cached is head with `startupCacheDirectory`, its directory filled before the timed rounds.",
    "",
    "| Phase | Base | Head | Cached | Playwright | Head − base | Head − Playwright | Cached − base | Cached − head | Cached − Playwright |",
    "|---|---|---|---|---|---|---|---|---|---|",
    ...rows,
    ""
  ].join("\n")
}

/** A head launch without a filled directory to start from, beside a plain one */
export interface Fill {
  readonly round: number
  readonly plain: Marks
  readonly filling: Marks
}

export const fillSummary = (fills: ReadonlyArray<Fill>): string => {
  const rows = phases.flatMap(([name, from, to]) => {
    const plain = fills.map((fill) => duration(fill.plain, from, to))
    const filling = fills.map((fill) => duration(fill.filling, from, to))
    if (plain.includes(undefined) || filling.includes(undefined)) return []
    const { high, low, mean } = difference(filling as Array<number>, plain as Array<number>)
    return [
      `| ${name} | ${median(plain as Array<number>).toFixed(1)} | ${median(filling as Array<number>).toFixed(1)} | ${
        mean.toFixed(1)
      } [${low.toFixed(1)}, ${high.toFixed(1)}] |`
    ]
  })
  return [
    `The launch that fills the directory, beside a plain head launch, in ${fills.length} pairs timed apart from the rounds.`,
    "",
    "| Phase | Plain | Filling | Filling − plain |",
    "|---|---|---|---|",
    ...rows,
    ""
  ].join("\n")
}

/**
 * An estimate of the messages Firefox held back: those received 35 to 50 ms after the one received just before, with
 * nothing sent between. That matches the delayed acknowledgement's wait on a second small write, but it shows a gap
 * and not its cause. Each is counted in the phase it arrived in.
 */
export const stalls = (marks: Marks, messages: ReadonlyArray<WireMessage>) => {
  const boundaries = ["available", "pageOpen", "read", "pageClosed", "browserClosed"] as const
  const found = Object.fromEntries(
    boundaries.map((name) => [name, { received: 0, sent: 0, stalls: 0, stalledMs: 0 }])
  ) as Record<typeof boundaries[number], { received: number; sent: number; stalls: number; stalledMs: number }>
  messages.forEach((message, i) => {
    const phase = found[boundaries.find((name) => message.at <= (marks[name] ?? Infinity)) ?? "browserClosed"]
    if (message.direction === "send") {
      phase.sent++
      return
    }
    phase.received++
    const previous = messages[i - 1]
    const gap = previous?.direction === "receive" ? message.at - previous.at : 0
    if (gap >= 35 && gap <= 50) {
      phase.stalls++
      phase.stalledMs += gap
    }
  })
  return found
}

const stallSummary = (logged: ReadonlyArray<{ arm: Arm; marks: Marks; messages: ReadonlyArray<WireMessage> }>) => {
  const rows = (["base", "head"] as const).flatMap((arm) => {
    const rounds = logged.filter((round) => round.arm === arm).map((round) => stalls(round.marks, round.messages))
    return Object.keys(rounds[0]!).map((key) => {
      const phase = key as keyof ReturnType<typeof stalls>
      const middle = (field: "sent" | "received" | "stalls" | "stalledMs") =>
        median(rounds.map((round) => round[phase][field]))
      return `| ${arm} | ${phase} | ${middle("sent")} | ${middle("received")} | ${middle("stalls")} | ${
        middle("stalledMs").toFixed(1)
      } |`
    })
  })
  return [
    "Messages and 40 ms waits in the untimed, logged rounds, median per round. A phase is named by its end boundary.",
    "Waits are estimates: messages received 35 to 50 ms after the one before with nothing sent between, which shows a gap and not its cause.",
    "",
    "| Arm | Phase | Sent | Received | Waits | Waited ms |",
    "|---|---|---|---|---|---|",
    ...rows,
    ""
  ].join("\n")
}

const hash = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex")

/** Refuses a checkout pinned to another nixpkgs or Firefox than the driver's, which every arm runs on */
const checkPins = (roots: Record<"driver" | "base" | "head", string>) => {
  const pinned = (root: string) => ({
    "flake.lock": hash(path.join(root, "flake.lock")),
    "Firefox version": JSON.parse(
      fs.readFileSync(path.join(root, "packages/browser/test/integration/browsers.json"), "utf8")
    ).firefox.version as string
  })
  const driver = pinned(roots.driver)
  for (const role of ["base", "head"] as const) {
    for (const [name, value] of Object.entries(pinned(roots[role]))) {
      if (value !== driver[name as keyof typeof driver]) {
        throw new Error(`Environment pin mismatch: ${role} ${name} differs from driver`)
      }
    }
  }
}

// The step's environment is the integration shell's alone, which has no `nix` on its `PATH`
const patchedFirefox = (driver: string) => {
  const nix = ["/nix/var/nix/profiles/default/bin/nix", "/run/current-system/sw/bin/nix"]
    .find((file) => fs.existsSync(file)) ?? "nix"
  const built = execFileSync(nix, ["build", `${driver}#scenario-firefox`, "--no-link", "--print-out-paths"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    timeout: 15 * 60_000
  })
  return path.join(built.trim(), "firefox/firefox")
}

const warmups = 3
const logRounds = 5
const fillRounds = 8
const workerFile = "firefox-launch-phases-worker.ts"

export const firefoxLaunchPhases = async (options: {
  readonly roots: Record<"driver" | "base" | "head", string>
  readonly output: string
  readonly runs: number
}) => {
  const { output, roots, runs } = options
  checkPins(roots)
  const stock = process.env["STRIDER_FIREFOX"]
  if (!stock) throw new Error("STRIDER_FIREFOX must name the pinned browser executable")
  const executables = { base: stock, head: stock, cached: stock, playwright: patchedFirefox(roots.driver) }
  fs.writeFileSync(
    path.join(output, "firefox.json"),
    JSON.stringify(
      Object.fromEntries(
        Object.entries(executables).map((
          [arm, file]
        ) => [arm, { file, version: execFileSync(file, ["--version"], { encoding: "utf8" }).trim() }])
      ),
      null,
      2
    )
  )
  for (const file of [workerFile, "firefox-launch-phases.ts"]) {
    fs.copyFileSync(path.join(import.meta.dirname, file), path.join(output, "driver/benchmarks", file))
  }

  const children: Array<ReturnType<typeof fork>> = []
  let caches: string | undefined
  // Runs on exit too: the driver's time limit ends the process without unwinding to the `finally` below
  const cleanUp = () => {
    killWorkers(children)
    if (caches !== undefined) fs.rmSync(caches, { recursive: true, force: true })
  }
  process.on("exit", cleanUp)
  let site: Awaited<ReturnType<typeof start>> | undefined
  try {
    caches = fs.mkdtempSync(path.join(os.tmpdir(), "strider-launch-cache-"))
    // Once per checkout, before any worker starts: two arms share head's, and a rewrite under a starting one empties it
    for (const root of [roots.base, roots.head]) {
      const file = path.join(root, "packages/scenarios/src/benchmarks", workerFile)
      // Read first: a checkout may be the driver itself
      fs.writeFileSync(file, fs.readFileSync(path.join(import.meta.dirname, workerFile)))
    }
    site = await start()
    const { origin } = site
    const worker = (arm: Arm) => {
      const root = arm === "playwright" ? roots.driver : roots[arm === "cached" ? "head" : arm]
      const file = path.join(root, "packages/scenarios/src/benchmarks", workerFile)
      const log = fs.openSync(path.join(output, `${arm}.log`), "w")
      const library = arm === "playwright" ? "playwright" : "strider"
      const child = fork(file, [library, origin, executables[arm]], {
        cwd: root,
        stdio: ["ignore", log, log, "ipc"]
      })
      children.push(child)
      fs.closeSync(log)
      // One request is outstanding at a time, so the next message answers it
      const reply = () =>
        new Promise<any>((resolve, reject) => {
          const settle = (finish: () => void) => {
            clearTimeout(timer)
            child.off("message", received)
            child.off("exit", exited)
            finish()
          }
          const received = (message: any) =>
            settle(() => message.error === undefined ? resolve(message) : reject(new Error(`${arm}: ${message.error}`)))
          const exited = (code: number | null) => settle(() => reject(new Error(`${arm} worker exited with ${code}`)))
          const timer = setTimeout(() => settle(() => reject(new Error(`${arm} worker did not answer`))), 120_000)
          child.on("message", received)
          child.on("exit", exited)
        })
      const ready = reply()
      // A later worker can fail to start before anything awaits this one, which its kill then rejects
      ready.catch(() => {})
      return { child, reply, ready }
    }
    const workers = {
      base: worker("base"),
      head: worker("head"),
      cached: worker("cached"),
      playwright: worker("playwright")
    }
    await Promise.all(Object.values(workers).map((each) => each.ready))
    const attempt = async (arm: Arm, log: boolean, cache = arm === "cached" ? `${caches}/filled` : undefined) => {
      const answer = workers[arm].reply()
      workers[arm].child.send({ log, cache })
      const { marks, messages, value } = await answer
      if (value !== "0") throw new Error(`${arm} read ${JSON.stringify(value)}, expected "0"`)
      return { marks: marks as Marks, messages: messages as Array<WireMessage> }
    }
    // A head that ignores the option would pass its plain launches off as cached ones
    await attempt("cached", false)
    if (!fs.existsSync(`${caches}/filled`) || fs.readdirSync(`${caches}/filled`).length === 0) {
      throw new Error("head saved no startup cache")
    }
    const samples: Array<Sample> = []
    for (let round = -warmups; round < runs; round++) {
      for (const arm of order(round < 0 ? round + 4 : round)) {
        const { marks } = await attempt(arm, false)
        const sample = { arm, round, marks }
        fs.appendFileSync(path.join(output, "samples.ndjson"), `${JSON.stringify(sample)}\n`)
        if (round >= 0) samples.push(sample)
      }
    }
    const fills: Array<Fill> = []
    for (let round = 0; round < fillRounds; round++) {
      const marks: Partial<Record<"plain" | "filling", Marks>> = {}
      for (const kind of round % 2 === 0 ? ["plain", "filling"] as const : ["filling", "plain"] as const) {
        const result = kind === "plain"
          ? await attempt("head", false)
          : await attempt("cached", false, `${caches}/empty-${round}`)
        marks[kind] = result.marks
      }
      const fill = { round, ...marks } as Fill
      fs.appendFileSync(path.join(output, "fills.ndjson"), `${JSON.stringify(fill)}\n`)
      fills.push(fill)
    }
    const logged = []
    for (let round = 0; round < logRounds; round++) {
      for (const arm of ["base", "head"] as const) {
        const result = { arm, round, ...await attempt(arm, true) }
        fs.appendFileSync(path.join(output, "messages.ndjson"), `${JSON.stringify(result)}\n`)
        logged.push(result)
      }
    }
    fs.writeFileSync(
      path.join(output, "phases-summary.md"),
      `${summarize(samples)}\n${fillSummary(fills)}\n${stallSummary(logged)}`
    )
  } finally {
    process.off("exit", cleanUp)
    try {
      cleanUp()
    } finally {
      // An open server would keep the driver running
      await site?.close()
    }
  }
}
