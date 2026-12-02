/** Folder-watch bookkeeping, independent of which events Chromium emits for a selection. */
import { assert, it } from "@effect/vitest"
import { runInNewContext } from "node:vm"
import { MessageChannel } from "node:worker_threads"
import { folderWatchScript } from "../src/internal/cdpAdapter/input.ts"

it("keeps a shadow root's cancel listener until all folder waits in it settle", async () => {
  type Event = { isTrusted: boolean; composedPath: () => Array<unknown> }
  type Listener = (event: Event) => void
  const listeners = new Set<Listener>()
  const document = {}
  const host = { getRootNode: () => document }
  const root = {
    host,
    addEventListener: (type: string, listener: Listener) => {
      assert.strictEqual(type, "cancel")
      listeners.add(listener)
    },
    removeEventListener: (type: string, listener: Listener) => {
      assert.strictEqual(type, "cancel")
      listeners.delete(listener)
    }
  }
  const input = () => ({ hasAttribute: () => true, getRootNode: () => root })
  const a = input()
  const b = input()
  const context = { document, MessageChannel, addEventListener: () => {} }
  runInNewContext(folderWatchScript, context)
  const watch = Reflect.get(context, "__striderFolderWatch") as (node: ReturnType<typeof input>) => Promise<void>
  let firstDone = 0
  let secondDone = false
  const first = Promise.all([
    watch(a).then(() => firstDone++),
    watch(a).then(() => firstDone++)
  ])
  const second = watch(b).then(() => {
    secondDone = true
  })
  assert.strictEqual(listeners.size, 1)
  const cancel = (target: ReturnType<typeof input>) => {
    for (const listener of listeners) listener({ isTrusted: true, composedPath: () => [target, root] })
  }
  cancel(a)
  await first
  assert.strictEqual(firstDone, 2)
  assert.isFalse(secondDone)
  assert.strictEqual(listeners.size, 1)
  cancel(b)
  await second
  assert.isTrue(secondDone)
  assert.strictEqual(listeners.size, 0)
})
