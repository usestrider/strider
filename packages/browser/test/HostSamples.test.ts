import { spawn, spawnSync } from "node:child_process"
import type * as Fs from "node:fs"
import { fileURLToPath } from "node:url"
import { afterEach, assert, describe, it, vi } from "vitest"
import type { ProcessSample, Sample, Settings } from "./integration/hostSamples.ts"
import { emptyTally, start } from "./integration/hostSamples.ts"

const fault = vi.hoisted(() => ({ files: new Map<string, string>(), slow: new Map<string, number>() }))
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof Fs>()
  return {
    ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      const delay = fault.slow.get(String(args[0]))
      if (delay !== undefined) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
      const code = fault.files.get(String(args[0]))
      if (code !== undefined) throw Object.assign(new Error(`${code}: ${String(args[0])}`), { code })
      return fs.readFileSync(...args)
    }
  }
})

const children: Array<ReturnType<typeof spawn>> = []
afterEach(() => {
  fault.files.clear()
  fault.slow.clear()
  for (const child of children.splice(0)) child.kill("SIGKILL")
})
const child = (command: string, args: ReadonlyArray<string>) => {
  const spawned = spawn(command, args, { stdio: "ignore" })
  children.push(spawned)
  return spawned
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (condition: () => boolean) => {
  while (!condition()) await sleep(20)
}
/** Samples while `during` runs. */
const sampled = async (during: () => Promise<unknown>, settings: Partial<Settings> = {}) => {
  const tally = emptyTally()
  const stop = start(tally, { afterMs: 20, everyMs: 50, ...settings })
  try {
    await during()
  } finally {
    stop()
  }
  return { samples: stop(), tally }
}
const found = (sample: Sample, pid: number) => sample.processes.find((entry) => entry.pid === pid)
const unreadable = /^unreadable: /

describe.runIf(process.platform === "linux")("samples of the machine and the test process's descendants", () => {
  it("tells a spinning child, a sleeping one and a stopped one apart", async () => {
    const spinning = child(process.execPath, ["-e", "for (;;) {}"])
    const asleep = child("sleep", ["60"])
    const stopped = child("sleep", ["60"])
    stopped.kill("SIGSTOP")
    const { samples } = await sampled(() => sleep(1500))
    const first = samples[0]!
    const last = samples.at(-1)!
    const spent = (pid: number) => found(last, pid)!.cpuMs - found(first, pid)!.cpuMs
    assert.isAbove(spent(spinning.pid!), 100)
    assert.isBelow(spent(asleep.pid!), 50)
    assert.strictEqual(spent(stopped.pid!), 0)
    assert.strictEqual(found(last, asleep.pid!)!.state, "S")
    assert.strictEqual(found(last, stopped.pid!)!.state, "T")
    assert.strictEqual(found(last, asleep.pid!)!.ppid, process.pid)
    assert.strictEqual(found(last, asleep.pid!)!.comm, "sleep")
    assert.strictEqual(last.processes[0]!.pid, process.pid)
    assert.match(found(last, spinning.pid!)!.schedstat, /^\d+ \d+ \d+$/)
    assert.match(last.stat, /^cpu +\d+/)
    assert.notMatch(found(last, asleep.pid!)!.wchan, unreadable)
  }, 30_000)

  it("shows a pause as a late sample that used no CPU, and a busy event loop as one that did", async () => {
    const late = (sample: Sample) => sample.ranMs - sample.dueMs
    const blocked = async (block: () => void) => {
      const { samples } = await sampled(async () => {
        await sleep(150)
        block()
        await sleep(150)
      })
      return samples.reduce((worst, sample) => late(sample) > late(worst) ? sample : worst)
    }
    const paused = await blocked(() => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800)
    })
    const busy = await blocked(() => {
      const before = process.cpuUsage()
      while (process.cpuUsage(before).user < 800_000);
    })
    assert.isAbove(late(paused), 600)
    assert.isBelow(paused.cpuMs, 400)
    assert.isAbove(late(busy), 600)
    assert.isAbove(busy.cpuMs, 700)
  }, 30_000)

  it("shows a pause before the first sample", async () => {
    const tally = emptyTally()
    const stop = start(tally, { afterMs: 20, everyMs: 50 })
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500)
    await until(() => tally.samples > 0)
    const first = stop()[0]!
    assert.isAbove(first.ranMs - first.dueMs, 400)
    assert.isBelow(first.cpuMs, 300)
  })

  it("keeps the latest samples and counts the processes it leaves out", async () => {
    child("sleep", ["60"])
    const end = Date.now() + 300
    const { samples, tally } = await sampled(() => until(() => Date.now() > end), {
      everyMs: 10,
      samples: 3,
      processes: 1
    })
    assert.lengthOf(samples, 3)
    assert.isAbove(tally.samples, 3)
    assert.deepStrictEqual(samples[0]!.processes.map((entry) => entry.pid), [process.pid])
    assert.isAbove(samples[0]!.omitted, 0)
    assert.isAtLeast(tally.totalMs, tally.longestMs)
  })

  it("records an unreadable file with its code, and leaves a process that just exited out of the tally", async () => {
    const asleep = child("sleep", ["60"])
    fault.files.set("/proc/pressure/cpu", "EACCES")
    fault.files.set(`/proc/${asleep.pid}/schedstat`, "ESRCH")
    fault.files.set(`/proc/${asleep.pid}/wchan`, "EACCES")
    const { samples, tally } = await sampled(() => sleep(100))
    const sample = samples[0]!
    const entry: ProcessSample = found(sample, asleep.pid!)!
    assert.strictEqual(sample.pressure.cpu, "unreadable: EACCES")
    assert.strictEqual(entry.schedstat, "unreadable: ESRCH")
    assert.strictEqual(entry.wchan, "unreadable: EACCES")
    assert.deepStrictEqual(Object.keys(tally.unreadable).sort(), [
      "/proc/<pid>/wchan: EACCES",
      "/proc/pressure/cpu: EACCES"
    ])
    assert.strictEqual(tally.unreadable["/proc/pressure/cpu: EACCES"], tally.samples)
  })

  it("counts a denied process stat read even when it cannot build the tree", async () => {
    fault.files.set(`/proc/${process.pid}/stat`, "EACCES")
    const { samples, tally } = await sampled(() => sleep(100))
    assert.isAbove(samples.length, 0)
    assert.strictEqual(tally.unreadable["/proc/<pid>/stat: EACCES"], tally.samples)
  })

  it("counts a missing schedstat on the still-running test process", async () => {
    fault.files.set(`/proc/${process.pid}/schedstat`, "ENOENT")
    const { samples, tally } = await sampled(() => sleep(100))
    assert.strictEqual(samples[0]!.processes[0]!.schedstat, "unreadable: ENOENT")
    assert.strictEqual(tally.unreadable["/proc/<pid>/schedstat: ENOENT"], tally.samples)
  })

  it("says how long each sample's reads took, so a stalled one isn't taken for a paused runner", async () => {
    fault.slow.set("/proc/pressure/cpu", 200)
    const { samples, tally } = await sampled(() => sleep(100))
    assert.isAtLeast(samples[0]!.tookMs, 200)
    assert.isAtLeast(tally.longestMs, 200)
  })

  it("doesn't keep the process alive", () => {
    const module = fileURLToPath(new URL("./integration/hostSamples.ts", import.meta.url))
    const run = spawnSync(process.execPath, [
      "--input-type=module",
      "-e",
      `const { emptyTally, start } = await import(${JSON.stringify(module)})
       const tally = emptyTally()
       start(tally, { afterMs: 10, everyMs: 10 })
       await new Promise((resolve) => setTimeout(resolve, 200))
       process.on("exit", () => console.log(tally.samples > 1))`
    ], { encoding: "utf8", timeout: 20_000 })
    assert.strictEqual(run.status, 0, run.stderr)
    assert.strictEqual(run.stdout.trim(), "true")
  }, 30_000)
})
