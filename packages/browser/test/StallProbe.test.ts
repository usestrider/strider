/** The macOS stall probe's parts that need no macOS: when it pings and captures, what it samples, and shortening. */
import type * as ChildProcess from "node:child_process"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { afterEach, assert, describe, it, vi } from "vitest"
import type { Capture } from "./integration/stallProbe.ts"
import { pingId, selectProcesses, settings, shorten, watch } from "./integration/stallProbe.ts"

// Exercise the command output limits before the probe picks the processes to sample.
const host = vi.hoisted(() => ({ ps: "", hung: false }))
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof ChildProcess>(),
  execFile: (
    file: string,
    _args: ReadonlyArray<string>,
    _options: unknown,
    done: (error: Error | null, stdout: string, stderr: string) => void
  ) => {
    if (host.hung && file === "/usr/bin/sudo") return { unref() {} }
    const error = file === "/usr/bin/sudo" ? new Error("sudo: a password is required") : null
    queueMicrotask(() => done(error, file === "/bin/ps" ? host.ps : "", ""))
    return {}
  }
}))

const saved = { ...settings }
const directories: Array<string> = []
afterEach(() => {
  host.hung = false
  vi.useRealTimers()
  Object.assign(settings, { ...saved, run: saved.run, onCapture: saved.onCapture })
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

const table = [
  "  PID  PPID  PGID STAT ELAPSED TIME RSS WCHAN COMMAND",
  "  100     1   100 S    00:20 0:01 1 - Google Chrome for Testing --remote-debugging-pipe",
  "  101   100   100 S    00:20 0:00 1 - Helper --type=utility",
  "  102   100   100 Z    00:20 0:00 0 - <defunct>",
  "  103   100   100 S    00:19 0:00 1 - Helper (Renderer) --type=renderer",
  "  104   100   100 S    00:19 0:00 1 - Helper (GPU) --type=gpu-process",
  "  105   103   100 S    00:19 0:00 1 - grandchild",
  "  200     1   200 S    00:19 0:00 1 - unrelated"
].join("\n")

const command = (id: number, method: string) => `${JSON.stringify({ id, method })}\0`
const reply = (id: number) => `${JSON.stringify({ id, result: {} })}\0`
const event = `${JSON.stringify({ method: "Page.lifecycleEvent", params: {} })}\0`

/** A watched pipe whose commands are stubbed: `ps` lists the table above and every other command says it ran. */
const probe = (thresholdMs = 10_000, pingMs = 5_000, written?: (failed: (error: Error) => void) => void) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "strider-stall-probe-"))
  directories.push(directory)
  const captures: Array<Capture> = []
  const pings: Array<string> = []
  const traced: Array<readonly [string, unknown]> = []
  Object.assign(settings, {
    directory,
    thresholdMs,
    pingMs,
    crashDatabase: undefined,
    run: async (command: string, args: ReadonlyArray<string>) => ({
      command: [command, ...args].join(" "),
      ok: true,
      milliseconds: 1,
      output: command === "/bin/ps" ? table : "ran"
    }),
    onCapture: (capture: Capture) => captures.push(capture)
  })
  const watched = watch(
    { pid: 100, exitCode: null, signalCode: null },
    [],
    (kind, payload) => traced.push([kind, payload]),
    (message, failed) => {
      pings.push(message)
      written?.(failed)
      return true
    }
  )
  return { watched, captures, pings, traced }
}

/** The probe on fake timers, with its default thresholds. */
const fake = () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setImmediate", "performance"] })
  return probe()
}
const pass = (milliseconds: number) => vi.advanceTimersByTimeAsync(milliseconds)

describe("stall probe", () => {
  it("samples the live descendants, the GPU process first, and lists the exited apart", () => {
    const selected = selectProcesses(table, 100)
    assert.deepStrictEqual(selected.live, [104, 101, 103, 105])
    assert.deepStrictEqual(selected.exited, [102])
  })

  it("finds the GPU after a long list of unrelated processes even when sudo is refused", async () => {
    const { captures, watched } = fake()
    settings.run = undefined
    const [header, ...rows] = table.split("\n")
    const unrelated = Array.from(
      { length: 600 },
      (_, i) => `${1000 + i} 1 1 S 00:20 0:00 1 - helper --argument=${"x".repeat(200)}`
    )
    host.ps = [header, ...unrelated, ...rows].join("\n")
    watched.sent(command(1, "Browser.getVersion"))
    await pass(10_100)
    const capture = captures[0]!
    assert.isFalse(capture.spindump.ok)
    assert.isDefined(capture.artifact, capture.artifactError)
    assert.deepStrictEqual(capture.samples.map(({ pid }) => pid), [100, 104, 101, 103, 105])
  })

  it("delivers the shell child’s capture within its observation window when spindump hangs", async () => {
    const { captures, watched } = fake()
    settings.run = undefined
    settings.thresholdMs = 500
    settings.pingMs = 500
    host.hung = true
    host.ps = table
    watched.sent(command(1, "Browser.getVersion"))
    watched.received(reply(1))
    watched.sent(command(2, "Target.createTarget"))
    await pass(20_000)
    // adapter/StallProbe.test.ts observes this child for 20 s, including both 500 ms thresholds.
    const atCutoff = captures.length
    await pass(3_100)
    assert.lengthOf(captures, 1)
    assert.isFalse(captures[0]!.spindump.ok)
    assert.strictEqual(atCutoff, 1)
  })

  it("keeps the main thread's stack and the framework's image line of a long report", () => {
    const framework =
      "  0x1 - 0x2 +Google Chrome for Testing Framework (1) <ABC> /a/Google Chrome for Testing Framework"
    const report = [
      "Call graph:",
      "    1 Thread_1 DispatchQueue_1: com.apple.main-thread",
      ...Array.from({ length: 1000 }, (_, index) => `    + ${index} frame`),
      "Binary Images:",
      ...Array.from({ length: 100 }, (_, index) => `  0x${index} libsystem_${index}.dylib`),
      framework
    ].join("\n")
    const short = shorten(report, 1000)
    assert.isAtMost(Buffer.byteLength(short), 1000)
    assert.include(short, "com.apple.main-thread")
    assert.include(short, framework)
    assert.notInclude(short, "libsystem_")
    assert.strictEqual(shorten("short", 1000), "short")
  })

  it("pings for commands left waiting by a silent pipe, with no further send, and captures once", async () => {
    const { captures, pings, traced, watched } = fake()
    watched.sent(command(1, "Browser.getVersion"))
    watched.received(reply(1))
    watched.sent(command(2, "Target.createTarget"))
    watched.sent(command(3, "Page.enable") + command(4, "Runtime.enable"))
    await pass(1_000)
    watched.received(reply(2))
    await pass(9_900)
    assert.lengthOf(pings, 0)
    await pass(200)
    assert.lengthOf(pings, 1)
    assert.deepStrictEqual(JSON.parse(pings[0]!.slice(0, -1)), { id: pingId, method: "Browser.getVersion" })
    assert.isTrue(pings[0]!.endsWith("\0"))
    const ping = traced.find(([kind]) => kind === "stall-probe-ping")?.[1] as {
      waiting: Array<{ id: number; method: string }>
    }
    assert.deepStrictEqual(ping.waiting.map(({ id, method }) => [id, method]), [
      [3, "Page.enable"],
      [4, "Runtime.enable"]
    ])
    await pass(60_000)
    watched.sent(command(5, "Browser.getVersion"))
    await pass(60_000)
    assert.lengthOf(pings, 1)
    assert.lengthOf(captures, 1)
    assert.strictEqual(captures[0]!.reason, "stopped-answering")
    assert.isAtLeast(captures[0]!.silentMs, 15_000)
    assert.deepStrictEqual(captures[0]!.samples.map((sample) => sample.pid), [100, 104, 101, 103, 105])
  })

  it("counts from the command when the pipe was already silent", async () => {
    const { pings, watched } = fake()
    watched.sent(command(1, "Browser.getVersion"))
    watched.received(reply(1))
    await pass(60_000)
    watched.sent(command(2, "Target.createTarget"))
    await pass(9_900)
    assert.lengthOf(pings, 0)
    await pass(200)
    assert.lengthOf(pings, 1)
  })

  it("costs a call that never returns one ping, on a page that keeps sending events", async () => {
    const { captures, pings, watched } = fake()
    watched.sent(command(1, "Browser.getVersion"))
    watched.received(reply(1))
    watched.sent(command(2, "Runtime.evaluate"))
    await pass(10_100)
    assert.lengthOf(pings, 1)
    watched.received(reply(pingId))
    for (let second = 0; second < 60; second += 1) {
      await pass(second < 30 ? 1_000 : 30_000)
      watched.received(event)
    }
    await pass(60_000)
    assert.lengthOf(pings, 1)
    assert.lengthOf(captures, 0)
  })

  it("doesn't capture a pipe that sends an event while the ping waits", async () => {
    const { captures, pings, watched } = fake()
    watched.sent(command(1, "Browser.getVersion"))
    watched.received(reply(1))
    watched.sent(command(2, "Runtime.evaluate"))
    await pass(10_100)
    watched.received(event)
    await pass(5_000)
    assert.lengthOf(pings, 1)
    assert.lengthOf(captures, 0)
  })

  it("records a ping the pipe refuses, and captures nothing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setImmediate", "performance"] })
    const { captures, traced, watched } = probe(10_000, 5_000, (failed) => failed(new Error("write EPIPE")))
    watched.sent(command(1, "Browser.getVersion"))
    watched.received(reply(1))
    watched.sent(command(2, "Runtime.evaluate"))
    await pass(60_000)
    assert.include(String(traced.find(([kind]) => kind === "stall-probe-ping-error")?.[1]), "EPIPE")
    assert.lengthOf(captures, 0)
  })

  it("delivers a capture to the callback set when it started", async () => {
    const { captures, watched } = fake()
    watched.sent(command(1, "Browser.getVersion"))
    vi.advanceTimersByTime(10_000)
    vi.advanceTimersToNextTimer()
    const later: Array<Capture> = []
    settings.onCapture = (capture) => later.push(capture)
    await pass(100)
    assert.lengthOf(captures, 1)
    assert.lengthOf(later, 0)
  })

  it("captures a pipe that never replies without pinging it", async () => {
    const { captures, pings, watched } = fake()
    watched.sent(command(1, "Browser.getVersion"))
    await pass(10_100)
    assert.lengthOf(pings, 0)
    assert.strictEqual(captures[0]?.reason, "no-first-reply")
  })

  it("lets a blocked process read a waiting reply before it pings", async () => {
    const { captures, pings, watched } = probe(100, 100)
    const cat = spawn("cat", [], { stdio: ["pipe", "pipe", "inherit"] })
    cat.stdout.on("data", (data: Buffer) => watched.received(data))
    await once(cat, "spawn")
    watched.sent(command(1, "Browser.getVersion"))
    watched.received(reply(1))
    watched.sent(command(2, "Runtime.evaluate"))
    // Blocking in an I/O callback, after which the loop runs due timers before it reads again.
    await new Promise<void>((resolve) =>
      fs.stat(".", () => {
        cat.stdin.write(reply(2))
        // `cat` answers while the loop is blocked.
        const until = performance.now() + 400
        while (performance.now() < until) { /* block */ }
        resolve()
      })
    )
    await sleep(300)
    assert.lengthOf(pings, 0)
    assert.lengthOf(captures, 0)
    cat.kill("SIGKILL")
  })

  it("doesn't crash the test process when the child closes its command pipe before the ping", () => {
    // Run the real spawn observer in isolation so an unhandled stream error fails only this case.
    const probe = new URL("./integration/stallProbe.ts", import.meta.url).href
    const processes = new URL("./integration/traceProcesses.ts", import.meta.url).href
    const script = `
      import { spawn } from "node:child_process"
      const { settings } = await import(${JSON.stringify(probe)})
      settings.enabled = true
      settings.thresholdMs = 50
      await import(${JSON.stringify(processes)})
      const child = spawn("/bin/sh", [
        "-c", "head -c 18 <&3 >/dev/null; exec 3<&-; printf '%s\\\\000' '{\\"id\\":1}' >&4; sleep 1",
        "sh", "--remote-debugging-pipe"
      ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] })
      // Keep the local writer open to reproduce the window before Node notices the peer has closed.
      child.stdio[3].allowHalfOpen = true
      child.stdio[4].resume()
      child.stdio[3].write('{"id":1}\\0{"id":2}\\0')
      child.once("exit", code => {
        child.stdio[3].destroy()
        process.exitCode = code ?? 1
      })
    `
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" })
    assert.strictEqual(run.status, 0, run.stderr)
  })

  it("pings on time in a process with nothing else to wake it", async () => {
    const module = new URL("./integration/stallProbe.ts", import.meta.url).href
    // The only other timer is far off, as in a test waiting on a stopped browser.
    const script = `
      const { settings, watch } = await import(${JSON.stringify(module)})
      settings.thresholdMs = 100
      const start = performance.now()
      const idle = setTimeout(() => process.exit(1), 5000)
      const watched = watch({ pid: 1, exitCode: null, signalCode: null }, [], () => {}, () => {
        process.stdout.write(String(Math.round(performance.now() - start)))
        clearTimeout(idle)
        return false
      })
      watched.sent('{"id":1}\\0')
      watched.received('{"id":1}\\0')
      watched.sent('{"id":2}\\0')
    `
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" })
    assert.strictEqual(run.status, 0, run.stderr)
    assert.isBelow(Number(run.stdout), 2_000)
  })
})

describe("failureTraceRunner passing retention for the stall probe", () => {
  it("keeps the ping of a passing case, with the command that was waiting", { timeout: 30_000 }, () => {
    const failures = fs.mkdtempSync(path.join(os.tmpdir(), "strider-stall-probe-"))
    directories.push(failures)
    const run = spawnSync("pnpm", [
      "exec",
      "vitest",
      "--run",
      "--config",
      "packages/browser/test/fixtures/failureTrace/vitest.config.ts",
      "stallProbe.fixture"
    ], {
      cwd: new URL("../../../", import.meta.url),
      encoding: "utf8",
      env: { ...process.env, STRIDER_INTEGRATION_FAILURES: failures, STRIDER_TRACE_RETAIN_PASSES: "1" }
    })
    assert.strictEqual(run.status, 0, run.stdout + run.stderr)
    const text = fs.readdirSync(failures)
      .map((name) => fs.readFileSync(path.join(failures, name), "utf8"))
      .join("")
    assert.notInclude(text, "RAW_TRAFFIC_DROPPED")
    const ping = text.trimEnd().split("\n").map((line) => JSON.parse(line)).find((entry) =>
      entry.kind === "stall-probe-ping"
    )
    assert.isDefined(ping)
    assert.include(ping.payload, "Runtime.evaluate")
  })
})
