/**
 * The macOS stall probe captures a pipe child that never answers, with whoever holds the crash database's settings lock,
 * one that answers and then stops, a real Chromium stopped that way among them, and nothing for one that keeps answering
 * the probe.
 */
import type { ChildProcess } from "node:child_process"
import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import type { Writable } from "node:stream"
import { afterEach, assert, describe, it } from "vitest"
import { chromium } from "../browsers.ts"
import type { Capture } from "../stallProbe.ts"
import { limits, settings } from "../stallProbe.ts"

const thresholdMs = 500

describe.runIf(process.platform === "darwin")("stall probe", () => {
  const saved = { ...settings }
  const children: Array<ChildProcess> = []
  const profiles: Array<string> = []
  // The shell children's artifacts, removed so they don't use up the run's few before a browser stops.
  const artifacts: Array<string> = []
  afterEach(() => {
    Object.assign(settings, {
      enabled: saved.enabled,
      thresholdMs: saved.thresholdMs,
      pingMs: saved.pingMs,
      crashDatabase: saved.crashDatabase,
      onCapture: saved.onCapture
    })
    for (const child of children.splice(0)) child.kill("SIGKILL")
    for (const profile of profiles.splice(0)) rmSync(profile, { recursive: true, force: true, maxRetries: 5 })
    for (const artifact of artifacts.splice(0)) rmSync(path.join(settings.directory, artifact), { force: true })
  })

  // Replies to the command `launch` writes.
  const answerFirst = `printf '{"id":1}\\000' >&4`

  // `; :` keeps the shell from exec'ing its last command, so the child has a descendant to find.
  const launch = (script: string) => {
    const profile = mkdtempSync(path.join(tmpdir(), "strider-stall-probe-"))
    profiles.push(profile)
    writeFileSync(path.join(profile, "Local State"), "{}")
    const child = spawn("/bin/sh", ["-c", script, "sh", "--remote-debugging-pipe", `--user-data-dir=${profile}`], {
      stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"]
    })
    children.push(child)
    child.stdio[4]!.on("data", () => {})
    ;(child.stdio[3] as Writable).write("{\"id\":1,\"method\":\"Browser.getVersion\"}\0")
    return child
  }

  const observe = (wait: number, crashDatabase?: string, keep = false) => {
    const captures: Array<Capture> = []
    let resolve: (capture: Capture) => void = () => {}
    const first = new Promise<Capture | undefined>((done) => {
      resolve = done
      setTimeout(() => done(undefined), wait)
    })
    Object.assign(settings, {
      enabled: true,
      thresholdMs,
      pingMs: thresholdMs,
      crashDatabase,
      onCapture: (capture: Capture) => {
        if (!keep && capture.artifact !== undefined) artifacts.push(capture.artifact)
        captures.push(capture)
        resolve(capture)
      }
    })
    return { first, captures }
  }

  it("records the tree, samples, fds and profile of a child that never answers", { timeout: 30_000 }, async () => {
    const { first } = observe(25_000)
    const child = launch("sleep 60; :")
    const capture = await first
    assert.isDefined(capture)
    assert.strictEqual(capture.browserPid, child.pid)
    assert.strictEqual(capture.reason, "no-first-reply")
    assert.isAtLeast(capture.silentMs, thresholdMs)
    assert.include(capture.tree.output, "--remote-debugging-pipe")
    assert.isAtLeast(capture.descendants.length, 1)
    assert.include(capture.tree.output, "sleep 60")
    const browserSample = capture.samples.find((sample) => sample.pid === child.pid)
    assert.isTrue(browserSample?.ok, browserSample?.error)
    assert.include(browserSample!.output, "Call graph")
    assert.isTrue(capture.fds.ok, capture.fds.error)
    for (const fd of ["2", "3", "4"]) assert.match(capture.fds.output, new RegExp(`\\s${fd}[a-z]?\\s`))
    assert.isTrue(capture.profile.entries.some((entry) => entry.endsWith(" Local State")))
    assert.isTrue(capture.uptime.ok)
    assert.isTrue(capture.vmStat.ok)
  })

  it("names the process holding the crash database's settings lock", { timeout: 40_000 }, async () => {
    const database = mkdtempSync(path.join(tmpdir(), "strider-stall-probe-crashpad-"))
    profiles.push(database)
    const settingsFile = path.join(database, "settings.dat")
    // Holds an exclusive flock on settings.dat, as a Crashpad client does while it writes the file.
    const holder = spawn("python3", [
      "-c",
      "import fcntl, sys, time\nf = open(sys.argv[1], 'a+')\nfcntl.flock(f, fcntl.LOCK_EX)\nprint('locked', flush=True)\ntime.sleep(60)",
      settingsFile
    ], { stdio: ["ignore", "pipe", "inherit"] })
    children.push(holder)
    await new Promise<void>((resolve, reject) => {
      holder.stdout!.on("data", (data: Buffer) => data.toString().includes("locked") && resolve())
      holder.once("exit", (code) => reject(new Error(`Lock holder exited with ${code}`)))
    })
    const { first } = observe(30_000, database)
    const child = launch("sleep 60; :")
    const capture = await first
    assert.isDefined(capture)
    assert.strictEqual(capture.browserPid, child.pid)
    const lock = capture.crashSettings
    assert.isDefined(lock)
    assert.strictEqual(lock.file, settingsFile)
    assert.isTrue(lock.lsof.ok, lock.lsof.error)
    assert.include(lock.lsof.output, settingsFile)
    assert.include(lock.openers, holder.pid)
    const record = lock.holders.find((entry) => entry.pid === holder.pid)
    assert.isDefined(record)
    assert.isTrue(record.ps.ok, record.ps.error)
    // python3 may run as a framework binary named Python; its script names it.
    assert.match(record.ps.output, new RegExp(`^\\s*${holder.pid}\\s.*fcntl\\.flock`, "m"))
    assert.isTrue(record.sample.ok, record.sample.error)
    assert.include(record.sample.output, "Call graph")
    assert.isTrue(capture.chromeProcesses.ok, capture.chromeProcesses.error)
  })

  it("records nothing for a child that answers", { timeout: 10_000 }, async () => {
    const { first, captures } = observe(4 * thresholdMs)
    launch(`${answerFirst}; sleep 60; :`)
    assert.isUndefined(await first)
    assert.lengthOf(captures, 0)
  })

  const replyTo = (child: ChildProcess) => new Promise<void>((resolve) => child.stdio[4]!.once("data", () => resolve()))
  const command = (child: ChildProcess, id: number, method: string, params?: unknown) =>
    (child.stdio[3] as Writable).write(`${JSON.stringify({ id, method, params })}\0`)

  it("captures once a child that answers its first command and then nothing", { timeout: 30_000 }, async () => {
    const { captures, first } = observe(20_000)
    const child = launch(`${answerFirst}; sleep 60; :`)
    await replyTo(child)
    command(child, 2, "Target.createTarget")
    const capture = await first
    assert.isDefined(capture)
    assert.strictEqual(capture.reason, "stopped-answering")
    assert.isAtLeast(capture.silentMs, 2 * thresholdMs)
    command(child, 3, "Browser.getVersion")
    await new Promise((done) => setTimeout(done, 4 * thresholdMs))
    assert.lengthOf(captures, 1)
  })

  it("records nothing for a child that answers the probe but not another command", { timeout: 10_000 }, async () => {
    const { captures, first } = observe(5 * thresholdMs)
    // Answers each `Browser.getVersion` and nothing else.
    const child = launch(
      `perl -e '$/ = "\\0"; open(I, "<&=3"); open(O, ">&=4"); select O; $| = 1; while (<I>) { print "{\\"id\\":$1}\\0" if /"id":(\\d+),"method":"Browser.getVersion"/ }'; :`
    )
    await replyTo(child)
    const pinged = replyTo(child)
    command(child, 2, "Runtime.evaluate")
    await pinged
    assert.isUndefined(await first)
    assert.lengthOf(captures, 0)
  })

  it("captures a real Chromium that stops after it has answered", { timeout: 150_000 }, async () => {
    const { first } = observe(120_000, settings.crashDatabase, true)
    settings.thresholdMs = saved.thresholdMs
    const profile = mkdtempSync(path.join(tmpdir(), "strider-stall-probe-"))
    profiles.push(profile)
    const child = spawn(chromium.executable, [
      "--headless",
      "--remote-debugging-pipe",
      "--no-first-run",
      "--no-default-browser-check",
      "--use-mock-keychain",
      `--user-data-dir=${profile}`
    ], { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] })
    children.push(child)
    child.stderr!.on("data", () => {})
    let received = ""
    const replies = new Set<number>()
    child.stdio[4]!.on("data", (data: Buffer) => {
      const messages = (received + data.toString()).split("\0")
      received = messages.pop()!
      for (const message of messages) replies.add(JSON.parse(message).id)
    })
    const call = async (id: number, method: string, params?: unknown) => {
      command(child, id, method, params)
      while (!replies.has(id)) await new Promise((done) => setTimeout(done, 20))
    }
    await call(1, "Browser.getVersion")
    await call(2, "Target.createTarget", { url: "data:text/html,stall" })
    // Lets the renderer and GPU processes start.
    await new Promise((done) => setTimeout(done, 3_000))
    settings.thresholdMs = 1_000
    settings.pingMs = 1_000
    child.kill("SIGSTOP")
    command(child, 3, "Browser.getVersion")
    const capture = await first
    assert.isDefined(capture)
    assert.strictEqual(capture.reason, "stopped-answering")
    assert.strictEqual(capture.browserPid, child.pid)
    assert.isDefined(capture.artifact, capture.artifactError)
    const file = path.join(settings.directory, capture.artifact!)
    assert.isAtMost(statSync(file).size, limits.artifactBytes)
    const written: Capture = JSON.parse(readFileSync(file, "utf8"))
    const gpu = written.tree.output.split("\n").find((line) => line.includes("--type=gpu-process"))
    assert.isDefined(gpu)
    for (const pid of [child.pid!, Number(gpu.trim().split(/\s+/)[0])]) {
      const report = written.samples.find((sample) => sample.pid === pid)
      assert.isDefined(report)
      assert.isTrue(report.ok, report.error)
      assert.include(report.output, "Call graph")
      assert.include(report.output, "com.apple.main-thread")
      assert.match(report.output, /^\s*0x[0-9a-f]+ .*Google Chrome for Testing Framework/m)
    }
  })
})
