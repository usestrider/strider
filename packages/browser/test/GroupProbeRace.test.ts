import { readFileSync } from "node:fs"
import type * as Fs from "node:fs"
import { assert, it, vi } from "vitest"
import { members } from "./integration/groupProbe.ts"

const fault = vi.hoisted(() => ({ directory: "" }))
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof Fs>()
  return {
    ...fs,
    readdirSync: (...args: Parameters<typeof fs.readdirSync>) => {
      if (args[0] === fault.directory) {
        throw Object.assign(new Error("process vanished before task listing"), { code: "ENOENT" })
      }
      return fs.readdirSync(...args)
    }
  }
})

it.runIf(process.platform === "linux")("keeps already-read process evidence when its task directory disappears", () => {
  const stat = readFileSync(`/proc/${process.pid}/stat`, "utf8")
  const pgid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2])
  const before = members(pgid).find((entry) => entry.pid === process.pid)!
  assert.isDefined(before.status)
  fault.directory = `/proc/${process.pid}/task`
  try {
    const after = members(pgid).find((entry) => entry.pid === process.pid)!
    assert.isDefined(after, "the process must remain in the record")
    assert.include(after.status, {
      TracerPid: before.status!.TracerPid,
      NSpid: before.status!.NSpid
    })
    assert.deepStrictEqual(after.cmdline, before.cmdline)
    assert.include(after.error, "process vanished")
  } finally {
    fault.directory = ""
  }
})
