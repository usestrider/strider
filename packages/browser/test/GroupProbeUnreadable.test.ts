import { readFileSync } from "node:fs"
import type * as Fs from "node:fs"
import { assert, it, vi } from "vitest"
import { members } from "./integration/groupProbe.ts"

const fault = vi.hoisted(() => ({ files: new Set<string>() }))
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof Fs>()
  const guard = (file: unknown) => {
    if (fault.files.has(String(file))) {
      throw Object.assign(new Error(`process vanished before ${file}`), { code: "ENOENT" })
    }
  }
  return {
    ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      guard(args[0])
      return fs.readFileSync(...args)
    },
    readdirSync: (...args: Parameters<typeof fs.readdirSync>) => {
      guard(args[0])
      return fs.readdirSync(...args)
    }
  }
})

const self = `/proc/${process.pid}`
/** This process's record, read while `files` can't be. */
const without = (...files: ReadonlyArray<string>) => {
  const stat = readFileSync(`${self}/stat`, "utf8")
  const pgid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2])
  fault.files = new Set(files.map((file) => `${self}/${file}`))
  try {
    const found = members(pgid).find((entry) => entry.pid === process.pid)
    assert.isDefined(found, "the process must remain in the record")
    return found!
  } finally {
    fault.files.clear()
  }
}

it.runIf(process.platform === "linux")(
  "keeps a process's command line and threads when its status is unreadable",
  () => {
    const before = without()
    assert.isUndefined(before.error)
    const after = without("status")
    assert.isUndefined(after.status)
    assert.deepStrictEqual(after.cmdline, before.cmdline)
    assert.include(after.threads!.map((thread) => thread.tid), process.pid)
    assert.include(after.error, `status: Error: process vanished before ${self}/status`)
  }
)

it.runIf(process.platform === "linux")("names every read that failed and keeps the rest", () => {
  const after = without("status", "task")
  assert.isUndefined(after.status)
  assert.isUndefined(after.threads)
  assert.isNotEmpty(after.cmdline)
  assert.match(after.error!, /^status: .*; task: /)
})
