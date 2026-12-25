/**
 * Where the `launch` scenario's time goes on Firefox: two Strider checkouts and Playwright, one attempt of each per
 * round in rotated order, timed at each boundary of the program. Every arm runs in the driver's environment, so on the
 * same Firefox (Playwright on its patched one).
 */
import { execFileSync, fork } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { start } from "../site.ts"
import { tCritical } from "./paired.ts"

/** When each boundary passed, in milliseconds from the start of the attempt */
export interface Marks {
  endpoint?: number
  available?: number
  pageOpen?: number
  read?: number
  pageClosed?: number
  browserClosed?: number
  /** Temporary: how long copying the prepared profile took, a duration and not a boundary */
  copy?: number
}

export interface WireMessage {
  readonly at: number
  readonly direction: "send" | "receive"
  readonly id?: number | undefined
  readonly method?: string | undefined
  readonly type?: string | undefined
}

/** Temporary: the head checkout with its new profile filled from a part of a prepared one */
const copyArms = ["whole", "cache-state", "no-storage", "no-session", "no-places"] as const
export const arms = ["base", "head", "playwright", ...copyArms] as const
export type Arm = typeof arms[number]

const cacheEntries = ["startupCache", "compatibility.ini"]
const stateEntries = [
  "prefs.js",
  "extensions.json",
  "addonStartup.json.lz4",
  "extension-preferences.json",
  "extension-store"
]
const without = (...names: ReadonlyArray<string>) => (all: ReadonlyArray<string>) =>
  all.filter((entry) => !names.some((name) => entry.startsWith(name)))
// The whole profile less one group at a time, to find which one the slower first page comes from
const parts: Record<typeof copyArms[number], (all: ReadonlyArray<string>) => ReadonlyArray<string>> = {
  whole: (all) => all,
  "cache-state": () => [...cacheEntries, ...stateEntries],
  "no-storage": without("storage"),
  "no-session": without("session"),
  "no-places": without("places.sqlite", "favicons.sqlite")
}

const listing = (directory: string): Array<{ file: string; bytes: number }> =>
  fs.readdirSync(directory, { recursive: true, encoding: "utf8" }).sort().flatMap((file) => {
    const stat = fs.lstatSync(path.join(directory, file))
    return stat.isDirectory() ? [] : [{ file, bytes: stat.size }]
  })

export interface Sample {
  readonly arm: Arm
  readonly round: number
  readonly marks: Marks
}

/**
 * A Williams design: over every block of as many rounds as there are arms, an even number, each arm follows each
 * other one once and holds each position once
 */
export const order = (round: number): ReadonlyArray<Arm> => {
  const n = arms.length
  const first = Array.from({ length: n }, (_, i) => i % 2 === 1 ? (i + 1) / 2 : (n - i / 2) % n)
  const row = first.map((i) => (i + round) % n)
  return (round % (2 * n) < n ? row : row.reverse()).map((i) => arms[i]!)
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
  const times = (arm: Arm, from: keyof Marks | undefined, to: keyof Marks) =>
    samples.filter((sample) => sample.arm === arm).sort((a, b) => a.round - b.round)
      .map((sample) => duration(sample.marks, from, to)!)
  const paired = (after: Array<number>, before: Array<number>) => {
    if ([...after, ...before].some((value) => value === undefined)) return "–"
    const { high, low, mean } = difference(after, before)
    return `${signed(mean)} [${signed(low)}, ${signed(high)}]`
  }
  const rows = phases.flatMap(([name, from, to]) =>
    arms.map((arm) => {
      const own = times(arm, from, to)
      const middle = own.some((value) => value === undefined) ? "–" : median(own).toFixed(1)
      return `| ${name} | ${arm} | ${middle} | ${paired(own, times("base", from, to))} | ${
        paired(own, times("playwright", from, to))
      } |`
    })
  )
  const copies = copyArms.map((arm) => {
    const values = times(arm, undefined, "copy")
    const { high, low, mean } = difference(values, values.map(() => 0))
    return `| ${arm} | ${median(values).toFixed(1)} | ${mean.toFixed(1)} [${low.toFixed(1)}, ${high.toFixed(1)}] |`
  })
  return [
    "Median milliseconds per phase. Differences are the mean of the paired differences with its 95% interval.",
    "",
    "| Phase | Arm | Median | Arm − base | Arm − Playwright |",
    "|---|---|---|---|---|",
    ...rows,
    "",
    "| Arm | Copy, median ms | Copy, mean ms |",
    "|---|---|---|",
    ...copies,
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
const workerFile = "firefox-launch-phases-worker.ts"
const traceFile = "firefox-launch-trace.ts"
const traced: ReadonlyArray<Arm> = []

export const firefoxLaunchPhases = async (options: {
  readonly roots: Record<"driver" | "base" | "head", string>
  readonly output: string
  readonly runs: number
}) => {
  const { output, roots, runs } = options
  checkPins(roots)
  const stock = process.env["STRIDER_FIREFOX"]
  if (!stock) throw new Error("STRIDER_FIREFOX must name the pinned browser executable")
  const executables = { base: stock, head: stock, playwright: patchedFirefox(roots.driver) }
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
  for (const file of [workerFile, "firefox-launch-phases.ts", traceFile]) {
    fs.copyFileSync(path.join(import.meta.dirname, file), path.join(output, "driver/benchmarks", file))
  }

  const site = await start()
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "prepared-"))
  const profiles = path.join(scratch, "all")
  const part = (arm: typeof copyArms[number]) => path.join(scratch, arm)
  const worker = (arm: Arm) => {
    const root = arm === "playwright" ? roots.driver : arm === "base" ? roots.base : roots.head
    const prepared = copyArms.find((each) => each === arm)
    const file = path.join(root, "packages/scenarios/src/benchmarks", workerFile)
    // Read first: a checkout may be the driver itself
    if (arm !== "playwright") fs.writeFileSync(file, fs.readFileSync(path.join(import.meta.dirname, workerFile)))
    const log = fs.openSync(path.join(output, `${arm}.log`), "w")
    const library = arm === "playwright" ? "playwright" : "strider"
    const executable = arm === "playwright" ? executables.playwright : stock
    const child = fork(file, [library, site.origin, executable], {
      env: { ...process.env, ...(prepared && { STRIDER_FIREFOX_PREPARED: part(prepared) }) },
      cwd: root,
      stdio: ["ignore", log, log, "ipc"]
    })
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
    return { child, reply, ready: reply() }
  }
  const workers = Object.fromEntries(arms.map((arm) => [arm, worker(arm)])) as Record<Arm, ReturnType<typeof worker>>
  try {
    await Promise.all(Object.values(workers).map((each) => each.ready))
    const answer = workers.head.reply()
    workers.head.child.send({ prepare: profiles })
    const { prepared: preparedMs } = await answer
    const entries = fs.readdirSync(profiles).filter((entry) => entry !== "lock")
    const sizes = copyArms.map((arm) => {
      fs.mkdirSync(part(arm))
      for (const entry of parts[arm](entries)) {
        fs.mkdirSync(path.dirname(path.join(part(arm), entry)), { recursive: true })
        fs.cpSync(path.join(profiles, entry), path.join(part(arm), entry), {
          recursive: true,
          preserveTimestamps: true
        })
      }
      const files = listing(part(arm))
      return { arm, files: files.length, bytes: files.reduce((sum, file) => sum + file.bytes, 0) }
    })
    fs.writeFileSync(
      path.join(output, "prepared.json"),
      JSON.stringify({ preparedMs, sizes, files: listing(profiles) }, null, 2)
    )
    const attempt = async (arm: Arm, log: boolean) => {
      const answer = workers[arm].reply()
      workers[arm].child.send({ log })
      const { marks, messages, value } = await answer
      if (value !== "0") throw new Error(`${arm} read ${JSON.stringify(value)}, expected "0"`)
      return { marks: marks as Marks, messages: messages as Array<WireMessage> }
    }
    const samples: Array<Sample> = []
    for (let round = -warmups; round < runs; round++) {
      for (const arm of order(round < 0 ? round + 2 * arms.length : round)) {
        const { marks } = await attempt(arm, false)
        const sample = { arm, round, marks }
        fs.appendFileSync(path.join(output, "samples.ndjson"), `${JSON.stringify(sample)}\n`)
        if (round >= 0) samples.push(sample)
      }
    }
    const logged = []
    for (let round = 0; round < logRounds; round++) {
      for (const arm of ["base", "head"] as const) {
        const result = { arm, round, ...await attempt(arm, true) }
        fs.appendFileSync(path.join(output, "messages.ndjson"), `${JSON.stringify(result)}\n`)
        logged.push(result)
      }
    }
    const prepareSummary = [
      `Preparing the profile (one launch, one page, quit) took ${preparedMs.toFixed(0)} ms.`,
      "",
      "| Arm | Files copied | Bytes copied |",
      "|---|---|---|",
      ...sizes.map((size) => `| ${size.arm} | ${size.files} | ${size.bytes} |`),
      ""
    ].join("\n")
    fs.writeFileSync(
      path.join(output, "phases-summary.md"),
      `${summarize(samples)}\n${prepareSummary}\n${stallSummary(logged)}`
    )
    // Temporary: Gecko profiles, after everything timed
    fs.mkdirSync(path.join(output, "gecko"))
    for (const round of [1, 2]) {
      for (const arm of traced) {
        const directory = path.join(scratch, `trace-${arm}-${round}`)
        if (arm === "base") fs.mkdirSync(directory)
        else fs.cpSync(part(arm as typeof copyArms[number]), directory, { recursive: true, preserveTimestamps: true })
        const file = path.join(output, "gecko", `${arm}-${round}.json`)
        const marks = execFileSync(process.execPath, [
          path.join(import.meta.dirname, traceFile),
          stock,
          directory,
          file
        ], {
          cwd: roots.head,
          encoding: "utf8",
          timeout: 120_000
        })
        fs.appendFileSync(path.join(output, "gecko", "marks.ndjson"), `${JSON.stringify({ arm, round })} ${marks}`)
      }
    }
  } finally {
    for (const { child } of Object.values(workers)) child.kill()
    await site.close()
  }
}
