/** Stock WebKit page pairing must confirm window identity even when concurrent pages share `performance.timeOrigin`. */
import { assert, describe, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Semaphore from "effect/Semaphore"
import * as vm from "node:vm"
import * as Kit from "../src/internal/adapterKit.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Declarations from "../src/internal/declarations.ts"
import * as ProtocolClient from "../src/internal/protocolClient.ts"
import * as WebKitAutomationAdapter from "../src/internal/webkitAdapter/automation.ts"
import type * as State from "../src/internal/webkitAdapter/state.ts"
import type * as WebKitAutomation from "../src/internal/webkitAutomation.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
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

  const evaluated: Array<string> = []
  const closed: Array<string> = []
  const candidates: Array<string> = [...handles]
  const hooks = {
    list: () => {},
    probe: (_handle: Automation.BrowsingContextHandle): Effect.Effect<void, Protocol.ProtocolError> => Effect.void,
    cleanup: (_remaining: number) => {}
  }

  const pages = windows.map(({ context }, index) => {
    const session = {
      send: Effect.fnUntraced(function*(command: Protocol.Command<string, unknown, unknown>) {
        const { expression } = command.params as { readonly expression: string }
        evaluated.push(expression)
        if (expression.startsWith("delete ")) {
          const deadline = yield* ProtocolClient.CommandDeadline
          hooks.cleanup(Option.isSome(deadline) ? yield* BrowserClock.left(deadline.value) : 0)
        }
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
      send: Effect.fnUntraced(function*(command: Protocol.Command<string, unknown, unknown>) {
        switch (command.method) {
          case "Automation.getBrowsingContexts":
            hooks.list()
            return { contexts: candidates.map((handle) => ({ handle })) }
          case "Automation.closeBrowsingContext": {
            const { handle } = command.params as Automation.CloseBrowsingContextParams
            closed.push(handle)
            pages[handles.indexOf(handle)]!.ended = true
            return {}
          }
          case "Automation.evaluateJavaScriptFunction": {
            const params = command.params as Automation.EvaluateJavaScriptFunctionParams
            yield* hooks.probe(params.browsingContextHandle)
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

  return { state, pages, handles, windows, evaluated, closed, candidates, hooks }
})

const probeFailure = new Protocol.ProtocolError({
  reason: new Protocol.Rejected({
    method: "Automation.evaluateJavaScriptFunction",
    reason: "Unrecognized",
    code: -32000,
    description: "Evaluation failed"
  })
})

const marksOf = (window: Record<string, unknown>) =>
  Object.getOwnPropertyNames(window).filter((key) => key.startsWith("__strider_page_"))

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

  it.effect("cleans up when the sole unpaired candidate belongs to another window", () =>
    Effect.gen(function*() {
      const { state, pages, handles, windows, candidates, hooks } = yield* makeFixture([1, 1])
      const page = pages[1]!
      candidates.splice(1)
      hooks.probe = (handle) =>
        Effect.sync(() => {
          assert.strictEqual(handle, handles[0])
          const window = windows[1].globalObj
          const marks = marksOf(window)
          assert.lengthOf(marks, 1)
          assert.deepStrictEqual(Object.getOwnPropertyDescriptor(window, marks[0]!), {
            value: true,
            configurable: true,
            enumerable: false,
            writable: false
          })
        })
      let listings = 0
      hooks.list = () => {
        if (++listings === 2) {
          assert.isEmpty(marksOf(windows[1].globalObj))
          page.ended = true
        }
      }
      const exit = yield* Effect.exit(WebKitAutomationAdapter.knownPageHandleOf(state, page))
      assert.isTrue(Exit.isFailure(exit))
      assert.isEmpty(state.pageHandles)
      assert.isEmpty(state.pairedHandles)
      assert.isEmpty(marksOf(windows[1].globalObj))
    }))

  it.effect("continues past a rejected candidate evaluation", () =>
    Effect.gen(function*() {
      const { state, pages, handles, windows, hooks } = yield* makeFixture([1, 1])
      hooks.probe = (handle) => handle === handles[0] ? Effect.fail(probeFailure) : Effect.void
      assert.strictEqual(yield* WebKitAutomationAdapter.knownPageHandleOf(state, pages[1]!), handles[1])
      assert.isEmpty(marksOf(windows[1].globalObj))
    }))

  for (const change of ["page ends", "target ends", "target swaps"] as const) {
    for (const phase of ["confirmation", "cleanup"] as const) {
      it.effect(`rejects the pairing when the ${change} during ${phase}`, () =>
        Effect.gen(function*() {
          const { state, pages, handles, windows, candidates, evaluated, hooks } = yield* makeFixture([1, 1])
          const page = pages[1]!
          const target = page.target!
          const changed = yield* Deferred.make<void>()
          const invalidate = () => {
            switch (change) {
              case "page ends":
                page.ended = true
                break
              case "target ends":
                target.ended = true
                break
              case "target swaps":
                page.target = pages[0]!.target
                break
            }
            // Only the invalidated attempt has candidates to confirm.
            candidates.length = 0
            Deferred.doneUnsafe(changed, Effect.void)
          }
          if (phase === "confirmation") {
            hooks.probe = (handle) =>
              Effect.sync(() => {
                if (handle === handles[1]) invalidate()
              })
          } else {
            hooks.cleanup = invalidate
          }
          const pairing = yield* Effect.forkChild(WebKitAutomationAdapter.knownPageHandleOf(state, page))
          yield* Deferred.await(changed)
          // Wait for the invalidated attempt and its cleanup to release the permit.
          yield* state.pairing.withPermits(1)(Effect.sync(() => {
            assert.isEmpty(state.pageHandles)
            assert.isEmpty(state.pairedHandles)
            if (change === "target ends" && phase === "confirmation") {
              assert.lengthOf(evaluated, 1, "an ended target cannot be evaluated for cleanup")
            } else {
              assert.isEmpty(marksOf(windows[1].globalObj))
            }
            assert.isEmpty(marksOf(windows[0].globalObj))
          }))
          yield* Fiber.interrupt(pairing)
        }))
    }
  }

  it.effect("cleans up when confirmation is interrupted", () =>
    Effect.gen(function*() {
      const { state, pages, windows, hooks } = yield* makeFixture([1, 1])
      const probing = yield* Deferred.make<void>()
      hooks.probe = () => Deferred.succeed(probing, undefined).pipe(Effect.andThen(Effect.never))
      const pairing = yield* Effect.forkChild(WebKitAutomationAdapter.knownPageHandleOf(state, pages[1]!))
      yield* Deferred.await(probing)
      assert.lengthOf(marksOf(windows[1].globalObj), 1)
      yield* Fiber.interrupt(pairing)
      assert.isEmpty(marksOf(windows[1].globalObj))
      assert.isEmpty(state.pageHandles)
    }))

  it.effect("cleans up under a fresh command deadline when confirmation expires", () =>
    Effect.gen(function*() {
      const { state, pages, windows, hooks } = yield* makeFixture([1, 1])
      const page = pages[1]!
      const deadline = yield* BrowserClock.after(1_000)
      let now = BrowserClock.now()
      hooks.probe = Effect.fnUntraced(function*() {
        now = deadline
        const active = yield* ProtocolClient.CommandDeadline
        assert.deepStrictEqual(active, Option.some(deadline))
        assert.strictEqual(yield* BrowserClock.left(deadline), 0)
        return yield* new Protocol.ProtocolError({
          reason: new Protocol.NoReply({ method: "Automation.evaluateJavaScriptFunction", timeout: Duration.zero })
        })
      })
      hooks.cleanup = (remaining) => {
        assert.isAbove(remaining, 0)
        page.ended = true
      }
      const exit = yield* WebKitAutomationAdapter.knownPageHandleOf(state, page).pipe(
        Effect.provideService(BrowserClock.CurrentClock, { ...BrowserClock.live, now: () => now }),
        Effect.provideService(ProtocolClient.CommandDeadline, Option.some(deadline)),
        Effect.exit
      )
      assert.isTrue(Exit.isFailure(exit))
      assert.isEmpty(marksOf(windows[1].globalObj))
      assert.isEmpty(state.pageHandles)
    }))

  it.effect("skips inspector evaluation when the listed handles are paired or are the anchor", () =>
    Effect.gen(function*() {
      const { state, pages, handles, candidates, evaluated, hooks } = yield* makeFixture([1, 1])
      state.pairedHandles.add(handles[0])
      candidates.splice(1, 1, "anchor-handle")
      hooks.list = () => {
        pages[1]!.ended = true
      }
      const exit = yield* Effect.exit(WebKitAutomationAdapter.knownPageHandleOf(state, pages[1]!))
      assert.isTrue(Exit.isFailure(exit))
      assert.isEmpty(evaluated)
      assert.isEmpty(state.pageHandles)
    }))

  it.effect("closes only the requested page when another page shares its performance.timeOrigin", () =>
    Effect.gen(function*() {
      const { state, pages, handles, closed } = yield* makeFixture([1, 1])
      yield* WebKitAutomationAdapter.closePageLaunched(state, pages[1]!.id, { runBeforeUnload: false })
      assert.deepStrictEqual(closed, [handles[1]])
      assert.isTrue(pages[1]!.ended)
      assert.isFalse(pages[0]!.ended)
    }))
})
