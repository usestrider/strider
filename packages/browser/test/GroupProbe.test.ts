/**
 * The integration process observer's group probe records what a detached child leaves in its process group, and
 * nothing when the group empties with it.
 */
import { spawn } from "node:child_process"
import { afterEach, assert, describe, it } from "vitest"
import { settings, watch } from "./integration/groupProbe.ts"
import type { Snapshot } from "./integration/groupProbe.ts"

type Kind = "group-left" | "group-empty"

describe.runIf(process.platform === "linux")("group probe", () => {
  const saved = { ...settings }
  const groups: Array<number> = []
  afterEach(() => {
    Object.assign(settings, saved)
    for (const pgid of groups.splice(0)) {
      try {
        process.kill(-pgid, "SIGKILL")
      } catch {
        // Already empty
      }
    }
  })

  /** Spawns `script` as the leader of a group of its own and watches the group once the leader exits. */
  const launch = (script: string) => {
    const records: Array<{ kind: Kind; record: Snapshot }> = []
    const traced: Array<{ kind: string; payload: unknown }> = []
    const waiting: Array<{ kind: Kind; count: number; resolve: () => void }> = []
    Object.assign(settings, {
      enabled: true,
      atMs: [200, 600, 5_000],
      pollMs: 20,
      onRecord: (kind: Kind, record: Snapshot) => {
        records.push({ kind, record })
        for (const wait of waiting) {
          if (records.filter((entry) => entry.kind === wait.kind).length >= wait.count) wait.resolve()
        }
      }
    })
    const child = spawn("/bin/sh", ["-c", script], { detached: true, stdio: "ignore" })
    groups.push(child.pid!)
    const exited = new Promise<void>((resolve) =>
      child.on("exit", () => {
        watch(child.pid, (kind, payload) => traced.push({ kind, payload }))
        resolve()
      })
    )
    const nth = (kind: Kind, count: number) =>
      new Promise<void>((resolve) => {
        waiting.push({ kind, count, resolve })
        if (records.filter((entry) => entry.kind === kind).length >= count) resolve()
      })
    return { pgid: child.pid!, records, traced, exited, nth }
  }

  it("records a member that ignores SIGTERM after the leader exits, and when the group empties", {
    timeout: 10_000
  }, async () => {
    const group = launch("sh -c 'trap \"\" TERM; exec sleep 30' & sleep 0.1; exit 0")
    await group.exited
    await group.nth("group-left", 1)
    process.kill(-group.pgid, "SIGTERM")
    await group.nth("group-left", 2)
    process.kill(-group.pgid, "SIGKILL")
    await group.nth("group-empty", 1)

    const [first, second, empty] = group.records
    assert.strictEqual(first!.kind, "group-left")
    assert.strictEqual(first!.record.pgid, group.pgid)
    assert.isAtLeast(first!.record.afterMs, 200)
    for (const left of [first!, second!]) {
      assert.strictEqual(left.kind, "group-left")
      const sleep = left.record.members.find((entry) => entry.comm === "sleep")
      assert.isDefined(sleep, JSON.stringify(left.record))
      assert.strictEqual(sleep!.state, "S")
      assert.deepStrictEqual(sleep!.cmdline, ["sleep", "30"])
      assert.isString(sleep!.wchan)
      // SIGTERM is signal 15: bit 14 of the ignored mask
      assert.isTrue((BigInt(`0x${sleep!.status!.SigIgn}`) & (1n << 14n)) !== 0n, sleep!.status!.SigIgn)
      assert.containsAllKeys(sleep!.status, ["SigBlk", "SigCgt", "SigPnd", "ShdPnd"])
      assert.strictEqual(sleep!.status!.TracerPid, "0")
      for (const field of ["NSpid", "NStgid"]) {
        assert.include(sleep!.status![field]!.split(" "), String(sleep!.pid), field)
      }
      assert.strictEqual(sleep!.threads!.length, 1)
      const [thread] = sleep!.threads!
      assert.include(thread!, { tid: sleep!.pid, comm: "sleep", state: "S", wchan: sleep!.wchan! })
      // Only root may read a kernel stack
      assert.match(thread!.stack!, /^unreadable: E|^\[</)
      assert.deepStrictEqual(left.record.tracers, [])
    }
    assert.isAtLeast(second!.record.afterMs, 600)
    assert.strictEqual(empty!.kind, "group-empty")
    assert.isAbove(empty!.record.afterMs, second!.record.afterMs)
    assert.deepStrictEqual(group.traced.map((entry) => entry.kind), ["group-left", "group-left", "group-empty"])
  })

  it("records nothing when the group empties with its leader", { timeout: 5_000 }, async () => {
    const group = launch("sleep 0.05 & wait; exit 0")
    await group.exited
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.deepStrictEqual(group.records, [])
    assert.deepStrictEqual(group.traced, [])
  })
})
