/** The macOS stall probe's parts that need no macOS: when it pings and captures, what it samples, and shortening. */
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { afterEach, assert, describe, it } from "vitest"
import { pingId, selectProcesses, settings, shorten, watch } from "./integration/stallProbe.ts"
import type { Capture } from "./integration/stallProbe.ts"

const saved = { ...settings }
const directories: Array<string> = []
afterEach(() => {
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

/** A watched pipe whose commands are stubbed: `ps` lists the table above and every other command says it ran. */
const probe = () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "strider-stall-probe-"))
  directories.push(directory)
  const captures: Array<Capture> = []
  const pings: Array<string> = []
  Object.assign(settings, {
    directory,
    thresholdMs: 100,
    pingMs: 100,
    crashDatabase: undefined,
    run: async (command: string, args: ReadonlyArray<string>) => ({
      command: [command, ...args].join(" "),
      ok: true,
      milliseconds: 1,
      output: command === "/bin/ps" ? table : "ran"
    }),
    onCapture: (capture: Capture) => captures.push(capture)
  })
  const watched = watch({ pid: 100, exitCode: null, signalCode: null }, [], () => {}, (message) => {
    pings.push(message)
    return true
  })
  return { watched, captures, pings }
}

describe("stall probe", () => {
  it("samples the live descendants, the GPU process first, and lists the exited apart", () => {
    const selected = selectProcesses(table, 100)
    assert.deepStrictEqual(selected.live, [104, 101, 103, 105])
    assert.deepStrictEqual(selected.exited, [102])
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

  it("captures once a pipe that answered and then doesn't answer the probe either", async () => {
    const { captures, pings, watched } = probe()
    watched.sent()
    watched.received()
    watched.sent()
    await sleep(400)
    watched.sent()
    await sleep(300)
    assert.lengthOf(pings, 1)
    assert.deepStrictEqual(JSON.parse(pings[0]!.slice(0, -1)), { id: pingId, method: "Browser.getVersion" })
    assert.isTrue(pings[0]!.endsWith("\0"))
    assert.lengthOf(captures, 1)
    assert.strictEqual(captures[0]!.reason, "stopped-answering")
    assert.isAtLeast(captures[0]!.silentMs, 200)
    assert.deepStrictEqual(captures[0]!.samples.map((sample) => sample.pid), [100, 104, 101, 103, 105])
  })

  it("only pings a pipe that answers the probe", async () => {
    const { captures, pings, watched } = probe()
    watched.sent()
    watched.received()
    watched.sent()
    await sleep(150)
    assert.lengthOf(pings, 1)
    watched.received()
    await sleep(300)
    assert.lengthOf(pings, 1)
    assert.lengthOf(captures, 0)
  })

  it("lets a blocked process read a waiting reply before it pings", async () => {
    const { captures, pings, watched } = probe()
    const cat = spawn("cat", [], { stdio: ["pipe", "pipe", "inherit"] })
    cat.stdout.on("data", () => watched.received())
    await once(cat, "spawn")
    watched.sent()
    watched.received()
    watched.sent()
    // Blocking in an I/O callback, after which the loop runs due timers before it reads again.
    await new Promise<void>((resolve) =>
      fs.stat(".", () => {
        cat.stdin.write("reply")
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
      watched.sent()
      watched.received()
      watched.sent()
    `
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" })
    assert.strictEqual(run.status, 0, run.stderr)
    assert.isBelow(Number(run.stdout), 2_000)
  })
})
