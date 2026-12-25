/**
 * Temporary diagnostic, removed before delivery: the Firefox scenarios with loopback delayed acknowledgments on and
 * off. Each setting has a private user and network namespace of its own, holding one worker with both browsers.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Browser, Expect, Route } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Socket from "effect/socket/Socket"
import { execFileSync, spawn } from "node:child_process"
import * as fs from "node:fs"
import * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { firefox } from "playwright-core"
import * as Recordings from "../recordings.ts"
import { type Files, scenarios, type StriderNeeds } from "../scenarios.ts"
import { start } from "../site.ts"
import { pairedInterval } from "./paired.ts"

const names = [
  "the-internet",
  "block",
  "har",
  "login",
  "popup",
  "the-internet-scroll",
  "response",
  "saucedemo"
]
const root = path.resolve(import.meta.dirname, "../../../..")
const recordingsDirectory = path.join(root, ".data/scenarios")

type Library = "strider" | "playwright"
interface Frame {
  readonly dir: "send" | "recv"
  readonly t: number
  readonly data: string
}
interface Request {
  readonly scenario: string
  readonly library: Library
  readonly trace: boolean
}
interface Reply {
  readonly ms: number
  readonly error: string | null
  readonly gaps: Array<number>
  readonly steps: Record<string, number> | null
  readonly frames: Array<Frame> | null
  readonly requests: Array<string> | null
}

// ── Worker ───────────────────────────────────────────────────────────────────

/** Two small writes in a row on a warmed connection: how many of the second ones arrive 30 ms or more late */
const probe = async () => {
  const server = net.createServer((socket) => {
    socket.on("data", () => {
      socket.write("a")
      setImmediate(() => socket.write("b"))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const client = net.connect((server.address() as net.AddressInfo).port, "127.0.0.1")
  const gaps: Array<number> = []
  for (let i = 0; i < 40; i++) {
    let first: number | undefined
    let seen = ""
    await new Promise<void>((resolve) => {
      const onData = (data: Buffer) => {
        first ??= performance.now()
        seen += data.toString()
        if (seen.length >= 2) {
          client.off("data", onData)
          gaps.push(performance.now() - first)
          resolve()
        }
      }
      client.on("data", onData)
      client.write("go")
    })
  }
  client.destroy()
  server.close()
  return gaps
}

const worker = async (patched: string) => {
  const executablePath = process.env["STRIDER_FIREFOX"]!
  let frames: Array<Frame> = []
  const push = (dir: Frame["dir"], data: unknown) =>
    frames.push({ dir, t: performance.timeOrigin + performance.now(), data: String(data) })
  const sockets = Layer.succeed(Socket.WebSocketConstructor)((url, options) => {
    const init = options === undefined || typeof options === "string" || Array.isArray(options)
      ? options
      : {
        ...(options.protocols === undefined ? {} : { protocols: options.protocols }),
        ...(options.headers === undefined ? {} : { headers: options.headers })
      }
    const socket = new globalThis.WebSocket(url, init as never)
    const send = socket.send.bind(socket)
    socket.send = (data) => {
      push("send", data)
      send(data)
    }
    socket.addEventListener("message", (event) => push("recv", event.data))
    return socket
  })
  const runtime = ManagedRuntime.make(
    Firefox.layer({ executablePath }).pipe(Layer.provide(sockets), Layer.provideMerge(NodeServices.layer))
  )
  const run = <A>(effect: Effect.Effect<A, unknown, StriderNeeds>) => runtime.runPromise(Effect.scoped(effect))
  await runtime.runPromise(Browser.Browser)
  const browser = await firefox.launch({ executablePath: patched, headless: true })
  const site = await start()
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "strider-quickack-"))
  const files: Files = {
    temporary: (name) => path.join(temporary, name),
    recording: (name) => path.join(recordingsDirectory, `${name}.har`)
  }
  process.chdir(recordingsDirectory)

  // The Internet's login, the harness's two programs with a mark after each step
  const host = "https://the-internet.herokuapp.com"
  let marks: Array<[string, number]> = []
  const mark = (name: string) => marks.push([name, performance.now()])
  const tick = (name: string) => Effect.sync(() => mark(name))
  let requests: Array<string> = []
  const loginStrider = Effect.gen(function*() {
    const context = yield* Browser.newContext()
    yield* context.route("**/*", yield* Route.fromHar(files.recording("the-internet")))
    const page = yield* context.newPage
    yield* tick("setup")
    yield* page.goto(`${host}/login`)
    yield* tick("goto")
    yield* page.getByLabel("Username").fill("tomsmith")
    yield* tick("fill username")
    yield* page.getByLabel("Password").fill("SuperSecretPassword!")
    yield* tick("fill password")
    yield* page.getByRole("button", { name: "Login" }).click()
    yield* page.getByText("You logged into a secure area!").pipe(Expect.toBeVisible)
    yield* tick("click to text")
    const text = yield* page.getByRole("heading", { level: 2 }).readText
    yield* tick("read")
    return text
  })
  const loginPlaywright = async (trace: boolean) => {
    const context = await browser.newContext()
    try {
      if (trace) context.on("request", (request) => requests.push(request.url()))
      await context.routeFromHAR(files.recording("the-internet"), { notFound: "abort" })
      const page = await context.newPage()
      mark("setup")
      await page.goto(`${host}/login`)
      mark("goto")
      await page.getByLabel("Username").fill("tomsmith")
      mark("fill username")
      await page.getByLabel("Password").fill("SuperSecretPassword!")
      mark("fill password")
      await page.getByRole("button", { name: "Login" }).click()
      await page.getByText("You logged into a secure area!").waitFor()
      mark("click to text")
      const text = (await page.getByRole("heading", { level: 2 }).textContent()) ?? ""
      mark("read")
      return text
    } finally {
      await context.close()
    }
  }

  process.on("message", async (request: Request) => {
    const scenario = scenarios.find((s) => s.name === request.scenario)!
    const login = scenario.name === "the-internet"
    frames = []
    marks = []
    requests = []
    let error: string | null = null
    const started = performance.now()
    try {
      const text = request.library === "strider"
        ? await run(login ? loginStrider : scenario.strider(site.origin, files))
        : login
        ? await loginPlaywright(request.trace)
        : await scenario.playwright(browser, site.origin, files)
      if (text.replace(/\s+/g, " ").trim() !== scenario.expected) error = `Read ${JSON.stringify(text)}`
    } catch (cause) {
      error = String(cause)
    }
    const ended = performance.now()
    const received = frames.filter((f) => f.dir === "recv")
    const gaps = received.slice(1).map((f, i) => f.t - received[i]!.t).filter((gap) => gap >= 30)
    let steps: Record<string, number> | null = null
    if (login) {
      let last = started
      steps = {}
      for (const [name, at] of marks) {
        steps[name] = at - last
        last = at
      }
      steps["teardown"] = ended - last
    }
    process.send!(
      {
        ms: ended - started,
        error,
        gaps,
        steps,
        frames: request.trace ? frames.map((f) => ({ ...f, data: f.data.slice(0, 3000) })) : null,
        requests: request.trace ? requests : null
      } satisfies Reply
    )
  })
  process.on("disconnect", async () => {
    await browser.close()
    await runtime.dispose()
    await site.close()
    process.exit(0)
  })
  process.send!({ ready: true, probe: await probe() })
}

// ── Driver ───────────────────────────────────────────────────────────────────

const host = (files: ReadonlyArray<string>) => files.find((file) => fs.existsSync(file))!

/** `null` runs the worker on the runner's own network, as the hosted comparisons do */
const open = async (quickack: 0 | 1 | null, patched: string, output: string) => {
  const ip = host(["/usr/sbin/ip", "/usr/bin/ip", "/run/current-system/sw/bin/ip"])
  const unshare = host(["/usr/bin/unshare", "/run/current-system/sw/bin/unshare"])
  const script = [
    `"${ip}" link set lo up`,
    `"${ip}" route replace local 127.0.0.0/8 dev lo table local quickack ${quickack}`,
    `"${ip}" route replace local 127.0.0.1 dev lo table local quickack ${quickack}`,
    `"${ip}" route show table local >&2`,
    `exec "$@"`
  ].join(" && ")
  const log = fs.openSync(path.join(output, `worker-quickack${quickack}.log`), "w")
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("STRIDER_RECORDINGS_"))
  )
  const args = [import.meta.filename, "--worker", patched]
  const child = quickack === null
    ? spawn(process.execPath, args, { env, stdio: ["ignore", log, log, "ipc"] })
    : spawn(unshare, ["-rn", "/bin/sh", "-c", script, "sh", process.execPath, ...args], {
      env,
      stdio: ["ignore", log, log, "ipc"]
    })
  fs.closeSync(log)
  const next = <A>() =>
    new Promise<A>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`quickack ${quickack} worker timed out`)), 120_000)
      const exit = (code: number | null) => reject(new Error(`quickack ${quickack} worker exited ${code}`))
      child.once("exit", exit)
      child.once("message", (message) => {
        clearTimeout(timer)
        child.off("exit", exit)
        resolve(message as A)
      })
    })
  const ready = await next<{ probe: Array<number> }>()
  return {
    probe: ready.probe,
    run: (request: Request) => {
      const reply = next<Reply>()
      child.send(request)
      return reply
    },
    close: () => child.disconnect()
  }
}

const median = (values: ReadonlyArray<number>) => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}
const mean = (values: ReadonlyArray<number>) => values.reduce((a, b) => a + b, 0) / values.length

/** The Internet's login alone, adding the runner's own network, where the unrecorded site icon is fetched live */
const live = async (patched: string, output: string, runs: number) => {
  const settings = ["host", "quickack0", "quickack1"] as const
  const workers = [
    await open(null, patched, output),
    await open(0, patched, output),
    await open(1, patched, output)
  ] as const
  const arms = settings.flatMap((_, setting) =>
    (["strider", "playwright"] as const).map((library) => ({ library, setting }))
  )
  const rounds: Array<Array<Reply>> = []
  for (let round = -2; round < runs; round++) {
    const replies: Array<Reply> = []
    const order = arms.map((_, i) => (i + round + arms.length) % arms.length)
    for (const index of round % 2 === 0 ? order : order.reverse()) {
      const { library, setting } = arms[index]!
      const reply = await workers[setting].run({ scenario: "the-internet", library, trace: false })
      replies[index] = reply
      fs.appendFileSync(
        path.join(output, "samples.ndjson"),
        `${JSON.stringify({ scenario: "the-internet", library, setting: settings[setting], round, ...reply })}\n`
      )
    }
    if (round >= 0) rounds.push(replies)
  }
  const good = rounds.filter((r) => r.every((reply) => reply.error === null))
  const summary = [
    "## The Internet's login, with the runner's network",
    "",
    "| Setting | Strider | Playwright | ratio (95% CI) | Strider gaps >=30ms: n / ms |",
    "| --- | --- | --- | --- | --- |"
  ]
  settings.forEach((setting, i) => {
    const strider = good.map((r) => r[2 * i]!.ms)
    const playwright = good.map((r) => r[2 * i + 1]!.ms)
    const c = pairedInterval(strider, playwright)
    const gaps = good.map((r) => r[2 * i]!.gaps)
    summary.push(
      `| ${setting} | ${median(strider).toFixed(0)} | ${median(playwright).toFixed(0)} | ${c.ratio.toFixed(3)} [${
        c.low.toFixed(3)
      }, ${c.high.toFixed(3)}] | ${mean(gaps.map((g) => g.length)).toFixed(2)} / ${
        mean(gaps.map((g) => g.reduce((a, b) => a + b, 0))).toFixed(0)
      } |`
    )
  })
  summary.push("", `Failed rounds: ${rounds.length - good.length}`, "", "Login steps, median ms:", "")
  const stepNames = Object.keys(good[0]![0]!.steps!)
  summary.push(`| Arm | ${stepNames.join(" | ")} |`, `| --- |${stepNames.map(() => " --- |").join("")}`)
  arms.forEach(({ library, setting }, index) => {
    summary.push(
      `| ${library} ${settings[setting]} | ${
        stepNames.map((step) => median(good.map((r) => r[index]!.steps![step]!)).toFixed(1)).join(" | ")
      } |`
    )
  })
  for (const [setting, name] of settings.entries()) {
    for (const library of ["strider", "playwright"] as const) {
      for (let i = 0; i < 5; i++) {
        const reply = await workers[setting]!.run({ scenario: "the-internet", library, trace: true })
        fs.writeFileSync(path.join(output, `trace-${library}-${name}-${i}.json`), JSON.stringify(reply))
      }
    }
  }
  for (const w of workers) w.close()
  fs.writeFileSync(path.join(output, "quickack.md"), summary.join("\n") + "\n")
}

/** The harness itself, unmodified, on the runner's network and under each setting */
const harness = async (patched: string, output: string, runs: number) => {
  const ip = host(["/usr/sbin/ip", "/usr/bin/ip", "/run/current-system/sw/bin/ip"])
  const unshare = host(["/usr/bin/unshare", "/run/current-system/sw/bin/unshare"])
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("STRIDER_RECORDINGS_") && name !== "STRIDER_PAIRED")
  )
  const summary = [
    "## The unmodified harness",
    "",
    "| Setting | Scenario | Strider | Playwright | ratio (95% CI) |",
    "| --- | --- | --- | --- | --- |"
  ]
  for (const setting of ["quickack0", "quickack1", "host"] as const) {
    const run = fs.mkdtempSync(path.join(os.tmpdir(), "strider-harness-"))
    const results = path.join(run, "run")
    const args = [
      path.join(root, "packages/scenarios/src/bin.ts"),
      "--browser",
      "firefox",
      "--playwright-firefox",
      patched,
      "--only",
      names.join(","),
      "--runs",
      String(runs),
      "--output",
      results
    ]
    const quickack = setting === "quickack1" ? 1 : 0
    const script = [
      `"${ip}" link set lo up`,
      `"${ip}" route replace local 127.0.0.0/8 dev lo table local quickack ${quickack}`,
      `"${ip}" route replace local 127.0.0.1 dev lo table local quickack ${quickack}`,
      `exec "$@"`
    ].join(" && ")
    const log = fs.openSync(path.join(output, `harness-${setting}.log`), "w")
    const child = setting === "host"
      ? spawn(process.execPath, args, { cwd: root, env, stdio: ["ignore", log, log] })
      : spawn(unshare, ["-rn", "/bin/sh", "-c", script, "sh", process.execPath, ...args], {
        cwd: root,
        env,
        stdio: ["ignore", log, log]
      })
    fs.closeSync(log)
    const code = await new Promise((resolve) => child.once("exit", resolve))
    const attempts = fs.readFileSync(path.join(results, "attempts.jsonl"), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as { scenario: string; library: Library; repetition: number; ms: number })
    fs.writeFileSync(path.join(output, `harness-${setting}.jsonl`), attempts.map((a) => JSON.stringify(a)).join("\n"))
    for (const name of names) {
      const times = (library: Library) =>
        attempts.filter((a) => a.scenario === name && a.library === library)
          .sort((a, b) => a.repetition - b.repetition).map((a) => a.ms)
      const strider = times("strider")
      const playwright = times("playwright")
      const c = pairedInterval(strider, playwright)
      summary.push(
        `| ${setting} | ${name} | ${median(strider).toFixed(0)} | ${median(playwright).toFixed(0)} | ${
          c.ratio.toFixed(3)
        } [${c.low.toFixed(3)}, ${c.high.toFixed(3)}] |`
      )
    }
    summary.push(`| ${setting} | exit code | ${code} | | |`)
    fs.writeFileSync(path.join(output, "quickack.md"), summary.join("\n") + "\n")
  }
}

export const quickackDiagnostic = async (options: {
  readonly harness?: boolean | undefined
  readonly live?: boolean | undefined
  readonly output: string
  readonly runs: number
  readonly only?: ReadonlyArray<string> | undefined
}) => {
  const { output, runs } = options
  fs.mkdirSync(recordingsDirectory, { recursive: true })
  const selected = options.only ?? names
  const chosen = selected.map((name) => scenarios.find((s) => s.name === name)!)
  const ensured = await Recordings.ensure(
    [...new Set(chosen.flatMap((s) => s.recording === undefined ? [] : [s.recording]))],
    {
      manifest: Recordings.readManifest(),
      file: (name) => path.join(recordingsDirectory, `${name}.har`),
      store: Recordings.storeFromEnvironment()
    }
  )
  if (ensured.unavailable.size > 0) throw new Error([...ensured.unavailable.values()].join("; "))
  const nix = host(["/nix/var/nix/profiles/default/bin/nix", "/run/current-system/sw/bin/nix"])
  const patched = path.join(
    execFileSync(nix, ["build", `${root}#scenario-firefox`, "--no-link", "--print-out-paths"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      timeout: 15 * 60_000
    }).trim(),
    "firefox/firefox"
  )
  if (options.harness === true) return harness(patched, output, runs)
  if (options.live === true) return live(patched, output, runs)
  const workers = [await open(0, patched, output), await open(1, patched, output)] as const
  const arms = [
    { library: "strider", quickack: 0 },
    { library: "playwright", quickack: 0 },
    { library: "strider", quickack: 1 },
    { library: "playwright", quickack: 1 }
  ] as const
  const orders = [[0, 1, 3, 2], [1, 2, 0, 3], [2, 3, 1, 0], [3, 0, 2, 1]]
  const summary: Array<string> = [
    "## Loopback quickack diagnostic (Firefox)",
    "",
    ...workers.map((w, q) =>
      `Two-write probe, quickack ${q}: ${
        w.probe.filter((gap) => gap >= 30).length
      } of ${w.probe.length} late by 30 ms or more (median ${median(w.probe).toFixed(2)} ms)`
    ),
    "",
    "Medians in ms; ratio is Strider/Playwright over pairs of the same round (95% CI). Stalls are Strider's receive-to-receive gaps per run.",
    "",
    "| Scenario | S q0 | P q0 | ratio q0 | S q1 | P q1 | ratio q1 | gaps >=30ms q0: n / ms | q1: n / ms | 35-50ms q0: n / ms | q1: n / ms | failures |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"
  ]
  fs.writeFileSync(path.join(output, "probe.json"), JSON.stringify(workers.map((w) => w.probe)))
  let failed = 0
  const stepRows: Array<{ arm: string; steps: Record<string, number> }> = []
  for (const name of selected) {
    const rounds: Array<Array<Reply>> = []
    for (let round = -2; round < runs; round++) {
      const replies: Array<Reply> = []
      for (const index of orders[(round + 4) % 4]!) {
        const arm = arms[index]!
        const reply = await workers[arm.quickack].run({ scenario: name, library: arm.library, trace: false })
        replies[index] = reply
        fs.appendFileSync(
          path.join(output, "samples.ndjson"),
          `${JSON.stringify({ scenario: name, ...arm, round, ...reply })}\n`
        )
      }
      if (round >= 0) rounds.push(replies)
    }
    const good = rounds.filter((r) => r.every((reply) => reply.error === null))
    failed += rounds.length - good.length
    const times = (index: number) => good.map((r) => r[index]!.ms)
    const ratio = (s: number, p: number) => {
      const c = pairedInterval(times(s), times(p))
      return `${c.ratio.toFixed(3)} [${c.low.toFixed(3)}, ${c.high.toFixed(3)}]`
    }
    const stalls = (index: number, low: number, high: number) => {
      const each = good.map((r) => r[index]!.gaps.filter((gap) => gap >= low && gap < high))
      return `${mean(each.map((g) => g.length)).toFixed(2)} / ${
        mean(each.map((g) => g.reduce((a, b) => a + b, 0))).toFixed(0)
      }`
    }
    if (name === "the-internet") {
      for (const [index, arm] of arms.entries()) {
        for (const r of good) stepRows.push({ arm: `${arm.library} q${arm.quickack}`, steps: r[index]!.steps! })
      }
    }
    summary.push(
      `| ${name} | ${median(times(0)).toFixed(0)} | ${median(times(1)).toFixed(0)} | ${ratio(0, 1)} | ${
        median(times(2)).toFixed(0)
      } | ${median(times(3)).toFixed(0)} | ${ratio(2, 3)} | ${stalls(0, 30, Infinity)} | ${stalls(2, 30, Infinity)} | ${
        stalls(0, 35, 50)
      } | ${stalls(2, 35, 50)} | ${rounds.length - good.length} |`
    )
    fs.writeFileSync(path.join(output, "quickack.md"), summary.join("\n") + "\n")
    console.log(summary.at(-1))
  }
  const stepNames = Object.keys(stepRows[0]!.steps)
  summary.push("", "Login steps, median ms (mean ms):", "", `| Arm | ${stepNames.join(" | ")} |`)
  summary.push(`| --- |${stepNames.map(() => " --- |").join("")}`)
  for (const arm of new Set(stepRows.map((r) => r.arm))) {
    const rows = stepRows.filter((r) => r.arm === arm)
    summary.push(
      `| ${arm} | ${
        stepNames.map((step) => {
          const values = rows.map((r) => r.steps[step]!)
          return `${median(values).toFixed(1)} (${mean(values).toFixed(1)})`
        }).join(" | ")
      } |`
    )
  }
  for (const quickack of [0, 1] as const) {
    for (const library of ["strider", "playwright"] as const) {
      for (let i = 0; i < 5; i++) {
        const reply = await workers[quickack].run({ scenario: "the-internet", library, trace: true })
        fs.writeFileSync(path.join(output, `trace-${library}-quickack${quickack}-${i}.json`), JSON.stringify(reply))
      }
    }
  }
  for (const w of workers) w.close()
  fs.writeFileSync(path.join(output, "quickack.md"), summary.join("\n") + "\n")
  if (failed > 0) throw new Error(`${failed} rounds had a failed attempt`)
}

if (process.argv[2] === "--worker") await worker(process.argv[3]!)
