/** Stock WebKit page pairing must confirm window identity even when concurrent pages share `performance.timeOrigin`. */
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Semaphore from "effect/Semaphore"
import * as vm from "node:vm"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Declarations from "../src/internal/declarations.ts"
import * as WebKitAutomationAdapter from "../src/internal/webkitAdapter/automation.ts"
import type * as State from "../src/internal/webkitAdapter/state.ts"
import type * as WebKitAutomation from "../src/internal/webkitAutomation.ts"
import type * as Protocol from "../src/protocol/Protocol.ts"
import type * as Automation from "../src/webkit-automation-protocol/Automation.ts"

const makeWindow = (timeOrigin: number) => {
  const globalObj: Record<string, unknown> = { performance: { timeOrigin } }
  globalObj.window = globalObj
  const context = vm.createContext(globalObj)
  return { context, globalObj }
}

const makeFixture = Effect.fnUntraced(function*(origins: readonly [number, number]) {
  const ids = Kit.makeIds()
  const contextEntry = { id: ids.userContext(), browserContextId: "context-1" } as State.ContextEntry
  const handles = [
    "handle-first" as Automation.BrowsingContextHandle,
    "handle-second" as Automation.BrowsingContextHandle
  ] as const
  const windows = [makeWindow(origins[0]), makeWindow(origins[1])] as const

  const pages = windows.map(({ context }, index) => {
    const session = {
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        Effect.sync(() => {
          const { expression } = command.params as { readonly expression: string }
          const value = vm.runInContext(expression, context)
          return { result: { value } }
        })
    }
    const id = ids.navigable()
    const main = {
      id,
      removed: false,
      document: {
        realms: new Set([{ world: { _tag: "Main" }, ended: false, contextId: index + 1, session }])
      }
    } as unknown as State.FrameEntry
    return {
      id,
      context: contextEntry,
      popup: false,
      ended: false,
      target: { ended: false, session },
      main
    } as unknown as State.PageEntry
  })

  const byHandle = new Map<string, vm.Context>([
    [handles[0], windows[0].context],
    [handles[1], windows[1].context]
  ])

  const process = {
    anchor: "anchor-handle",
    automation: {
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        Effect.sync(() => {
          switch (command.method) {
            case "Automation.getBrowsingContexts":
              return { contexts: handles.map((handle) => ({ handle })) }
            case "Automation.evaluateJavaScriptFunction": {
              const params = command.params as Automation.EvaluateJavaScriptFunctionParams
              const targetContext = byHandle.get(params.browsingContextHandle)!
              const args = (params.arguments ?? []).map((arg) => JSON.parse(arg) as unknown)
              const fn = vm.runInContext(`(${params.function})`, targetContext) as (...args: Array<unknown>) => unknown
              const value = fn(...args)
              return { result: value === undefined ? "" : JSON.stringify(value) }
            }
            default:
              return {}
          }
        })
    }
  } as unknown as WebKitAutomation.Process

  const state = {
    ids,
    registry: Declarations.make(),
    pages: new Map(pages.map((page) => [page.id, page])),
    pageHandles: new Map<State.PageEntry, Automation.BrowsingContextHandle>(),
    pairedHandles: new Set<string>(),
    pairing: yield* Semaphore.make(1),
    focusPermit: yield* Semaphore.make(1),
    automation: { process: () => process },
    buffer: { start: () => {} }
  } as unknown as State.State

  return { state, pages, handles, windows }
})

describe("WebKit page identity", () => {
  it.effect("pairs a page with its own handle when another unpaired page shares its performance.timeOrigin", () =>
    Effect.gen(function*() {
      // Live WebKitGTK 2.54.1 quantizes performance.timeOrigin to 1 ms and routinely assigns the
      // same value to concurrently opened pages in one context. Automation lists handle-first
      // (pages[0]) before handle-second (pages[1]); pairing pages[1] must not claim handle-first.
      const { handles, pages, state, windows } = yield* makeFixture([1797636971596, 1797636971596])
      const paired = yield* WebKitAutomationAdapter.pageHandleOf(state, pages[1]!)
      assert.strictEqual(paired, handles[1])
      assert.strictEqual(state.pageHandles.get(pages[1]!), handles[1])
      for (const { globalObj } of windows) {
        assert.deepStrictEqual(Object.getOwnPropertyNames(globalObj).sort(), ["performance", "window"])
      }
    }))
})
