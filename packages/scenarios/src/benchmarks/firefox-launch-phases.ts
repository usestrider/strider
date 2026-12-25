/**
 * Where the `launch` scenario's time goes on Firefox: two Strider checkouts and Playwright, one attempt of each per
 * round in rotated order, timed at each boundary of the program. Every arm runs in the driver's environment, so on the
 * same Firefox (Playwright on its patched one).
 */
import { execFileSync, fork } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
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
}

export interface WireMessage {
  readonly at: number
  readonly direction: "send" | "receive"
  readonly id?: number | undefined
  readonly method?: string | undefined
  readonly type?: string | undefined
}

export const arms = ["base", "head", "playwright"] as const
export type Arm = typeof arms[number] | keyof typeof extraArms

interface ExtraArm {
  readonly prefs?: Readonly<Record<string, string | boolean>>
  readonly env?: Readonly<Record<string, string>>
}

/** Temporary: the head checkout launched with more preferences or environment, one arm per group of work */
const provider = (id: string) => JSON.stringify({ id, enabled: false })
const issue = { "browser.newtabpage.enabled": false, "app.normandy.enabled": false }
const nimbus = {
  "nimbus.telemetry.targetingContextEnabled": false,
  "nimbus.validation.enabled": false,
  "nimbus.rollouts.enabled": false,
  "app.shield.optoutstudies.enabled": false,
  "nimbus.profilesdatastoreservice.enabled": false,
  "nimbus.profilesdatastoreservice.read.enabled": false,
  "nimbus.profilesdatastoreservice.sync.enabled": false
}
const messaging = Object.fromEntries(
  ["message-groups", "onboarding", "cfr", "messaging-experiments"].map((
    id
  ) => [`browser.newtabpage.activity-stream.asrouter.providers.${id}`, provider(id)])
)
const ai = {
  "browser.ml.chat.enabled": false,
  "browser.ml.linkPreview.enabled": false,
  "browser.tabs.groups.smart.enabled": false
}
const serp = { "browser.search.serpEventTelemetryCategorization.enabled": false }
const extraArms = {
  issue: { prefs: issue },
  nimbus: { prefs: nimbus },
  messaging: { prefs: messaging },
  ai: { prefs: ai },
  serp: { prefs: serp },
  all: { prefs: { ...issue, ...nimbus, ...messaging, ...ai, ...serp } },
  "remote-devtools": { env: { MOZ_REMOTE_SETTINGS_DEVTOOLS: "1" } }
} satisfies Record<string, ExtraArm>

export interface Sample {
  readonly arm: Arm
  readonly round: number
  readonly marks: Marks
}

const measured: ReadonlyArray<Arm> = [...arms, ...Object.keys(extraArms) as Array<keyof typeof extraArms>]

/**
 * A Williams square of the arms, with its mirror for an odd number of them, so each follows each other one equally
 * often
 */
export const order = <A extends string = typeof arms[number]>(
  round: number,
  names: ReadonlyArray<A> = arms as ReadonlyArray<string> as ReadonlyArray<A>
): ReadonlyArray<A> => {
  const n = names.length
  const first = Array.from({ length: n }, (_, i) => i % 2 === 1 ? (i + 1) / 2 : (n - i / 2) % n)
  const square = Array.from({ length: n }, (_, shift) => first.map((i) => (i + shift) % n))
  const orders = n % 2 === 0 ? square : [...square, ...square.map((row) => [...row].reverse())]
  return orders[round % orders.length]!.map((i) => names[i]!)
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
    const [base, head, playwright] = arms.map(times) as [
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
    return `| ${name} | ${middle(base)} | ${middle(head)} | ${middle(playwright)} | ${paired(head, base)} | ${
      paired(head, playwright)
    } |`
  })
  return [
    "Median milliseconds per phase. Differences are the mean of the paired differences with its 95% interval.",
    "",
    "| Phase | Base | Head | Playwright | Head − base | Head − Playwright |",
    "|---|---|---|---|---|---|",
    ...rows,
    ""
  ].join("\n")
}

/** Temporary: every arm but the base and Playwright against the base, paired by round */
const summarizeArms = (samples: ReadonlyArray<Sample>): string => {
  const signed = (value: number) => `${value >= 0 ? "+" : ""}${value.toFixed(1)}`
  const shown = phases.filter(([name]) => name === "browser available" || name === "page open" || name === "total")
  const times = (arm: Arm, from: keyof Marks | undefined, to: keyof Marks) =>
    samples.filter((sample) => sample.arm === arm).sort((a, b) => a.round - b.round)
      .map((sample) => duration(sample.marks, from, to)!)
  const rows = measured.filter((arm) => arm !== "base").map((arm) =>
    `| ${arm} | ${
      shown.map(([, from, to]) => {
        const { high, low, mean } = difference(times(arm, from, to), times("base", from, to))
        return `${median(times(arm, from, to)).toFixed(1)} | ${signed(mean)} [${signed(low)}, ${signed(high)}]`
      }).join(" | ")
    } |`
  )
  return [
    `Each arm against base (base medians: ${
      shown.map(([name, from, to]) => `${name} ${median(times("base", from, to)).toFixed(1)}`).join(", ")
    }).`,
    "",
    `| Arm | ${shown.map(([name]) => `${name} | ${name} − base`).join(" | ")} |`,
    "|---|---|---|---|---|---|---|",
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
  const executables: Record<string, string> = {
    ...Object.fromEntries(measured.map((arm) => [arm, stock])),
    playwright: patchedFirefox(roots.driver)
  }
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

  const site = await start()
  const worker = (arm: Arm) => {
    const extra: ExtraArm | undefined = arm in extraArms ? extraArms[arm as keyof typeof extraArms] : undefined
    const root = arm === "playwright" ? roots.driver : arm === "base" ? roots.base : roots.head
    const file = path.join(root, "packages/scenarios/src/benchmarks", workerFile)
    // Read first: a checkout may be the driver itself
    if (arm !== "playwright") fs.writeFileSync(file, fs.readFileSync(path.join(import.meta.dirname, workerFile)))
    const log = fs.openSync(path.join(output, `${arm}.log`), "w")
    const library = arm === "playwright" ? "playwright" : "strider"
    const child = fork(file, [library, site.origin, executables[arm]!, JSON.stringify(extra?.prefs ?? {})], {
      env: { ...process.env, ...extra?.env },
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
  const workers = Object.fromEntries(measured.map((arm) => [arm, worker(arm)])) as Record<
    Arm,
    ReturnType<typeof worker>
  >
  fs.writeFileSync(path.join(output, "extra-arms.json"), JSON.stringify(extraArms, null, 2))
  try {
    await Promise.all(Object.values(workers).map((each) => each.ready))
    const attempt = async (arm: Arm, log: boolean) => {
      const answer = workers[arm].reply()
      workers[arm].child.send({ log })
      const { marks, messages, value } = await answer
      if (value !== "0") throw new Error(`${arm} read ${JSON.stringify(value)}, expected "0"`)
      return { marks: marks as Marks, messages: messages as Array<WireMessage> }
    }
    const samples: Array<Sample> = []
    for (let round = -warmups; round < runs; round++) {
      for (const arm of order(round < 0 ? round + measured.length : round, measured)) {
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
    fs.writeFileSync(
      path.join(output, "phases-summary.md"),
      `${summarize(samples)}\n${summarizeArms(samples)}\n${stallSummary(logged)}`
    )
  } finally {
    for (const { child } of Object.values(workers)) child.kill()
    await site.close()
  }
}
