/** The event-driven viewport wait, its narrow timeout recovery, and cleanup on every exit. */
import { assert, describe, it } from "@effect/vitest"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Logger from "effect/Logger"
import * as Option from "effect/Option"
import * as vm from "node:vm"
import * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Declarations from "../src/internal/declarations.ts"
import * as ProtocolClient from "../src/internal/protocolClient.ts"
import * as WebKitAutomation from "../src/internal/webkitAdapter/automation.ts"
import type * as State from "../src/internal/webkitAdapter/state.ts"
import * as Viewport from "../src/internal/webkitAdapter/viewport.ts"
import type * as WebKitProcess from "../src/internal/webkitAutomation.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import * as Target from "../src/Target.ts"
import type * as Automation from "../src/webkit-automation-protocol/Automation.ts"

const handle = "page" as Automation.BrowsingContextHandle
const requested = { width: 640, height: 480 }
const timeout = new Protocol.ProtocolError({
  reason: new Protocol.Rejected({
    method: "Automation.evaluateJavaScriptFunction",
    reason: "Unrecognized",
    code: -32000,
    description: "JavaScriptTimeout"
  })
})

const navigating = new Protocol.ProtocolError({
  reason: new Protocol.Rejected({
    method: "Automation.evaluateJavaScriptFunction",
    reason: "Unrecognized",
    code: -32000,
    description: "FrameNotFound"
  })
})

const popupViewport = (
  windowSize:
    | { readonly width: number; readonly height: number }
    | (() => { readonly width: number; readonly height: number }),
  evaluate: (params: Automation.EvaluateJavaScriptFunctionParams) => Effect.Effect<unknown, Protocol.ProtocolError>
) => {
  const ids = Kit.makeIds()
  const context = { id: ids.userContext(), browserContextId: "context" } as State.ContextEntry
  const page = { id: ids.navigable(), popup: true, context } as State.PageEntry
  const override = { _tag: "Viewport", ...requested, mobile: false, deviceScaleFactor: 1 } as const
  const registry = Declarations.make()
  registry.add({ _tag: "UserContext", context: context.id }, { _tag: "Override", override }, ids.registration())
  const steps: Array<string> = []
  const frames: Array<unknown> = []
  const process = {
    key: "context",
    automation: {
      send: (command: Protocol.Command<string, unknown, unknown>) =>
        Effect.suspend(() => {
          steps.push(command.method)
          switch (command.method) {
            case "Automation.getBrowsingContext":
              return Effect.succeed({
                context: { windowSize: typeof windowSize === "function" ? windowSize() : windowSize }
              })
            case "Automation.evaluateJavaScriptFunction":
              return evaluate(command.params as Automation.EvaluateJavaScriptFunctionParams)
            case "Automation.setWindowFrameOfBrowsingContext":
              frames.push(command.params)
              return Effect.void
            default:
              return Effect.die(new Error(`Unexpected command: ${command.method}`))
          }
        })
    }
  } as unknown as WebKitProcess.Process
  const state = {
    registry,
    automation: { process: () => process },
    pageHandles: new Map([[page, handle]]),
    chrome: new Map([[process.key, { width: 20, height: 80 }]]),
    naturalWindows: new Map(),
    naturalViewports: new Map(),
    buffer: { start: () => steps.push("watchDialogs") }
  } as unknown as State.State
  return { state, page, process, override, frames, steps }
}

const processFor = (
  send: (
    params: Automation.EvaluateJavaScriptFunctionParams
  ) => Effect.Effect<{ readonly result: string }, Protocol.ProtocolError>
) => ({
  automation: {
    send: (command: Protocol.Command<string, unknown, unknown>) =>
      send(command.params as Automation.EvaluateJavaScriptFunctionParams)
  } as Protocol.ProtocolSession
})

const measure = (size = requested) => Effect.succeed({ result: JSON.stringify(size) })

describe("WebKit popup viewport setup", () => {
  it.effect("resizes a navigating popup using cached window chrome", () =>
    Effect.gen(function*() {
      const windowSize = { width: 1024, height: 768 }
      const { frames, override, page, process, state } = popupViewport(windowSize, () => Effect.fail(navigating))
      yield* WebKitAutomation.resizeWindow(state, page, override)
      assert.deepStrictEqual(state.chrome.get(process.key), { width: 20, height: 80 })
      assert.isFalse(state.naturalViewports.has(page))
      assert.deepStrictEqual(state.naturalWindows.get(page), windowSize)
      assert.deepStrictEqual(frames, [{ handle, size: { width: 660, height: 560 } }])
    }))

  for (const change of [false, true]) {
    it.effect(
      change
        ? "restores an initially unrealized popup after its viewport is changed and removed"
        : "gives a popup paired before its window is realized its own window back when its viewport is removed",
      () =>
        Effect.gen(function*() {
          const natural = { width: 1024, height: 768 }
          let reads = 0
          const { frames, override, page, state, steps } = popupViewport(
            () => reads++ === 0 ? { width: 0, height: 0 } : natural,
            () => Effect.succeed({ result: "[1004,688]" })
          )
          yield* WebKitAutomation.resizeWindow(state, page, override)
          if (change) yield* WebKitAutomation.resizeWindow(state, page, { ...override, width: 800, height: 600 })
          yield* WebKitAutomation.resizeWindow(state, page, undefined)
          assert.strictEqual(reads, 2)
          assert.deepStrictEqual(steps.slice(0, 3), [
            "Automation.getBrowsingContext",
            "Automation.getBrowsingContext",
            "Automation.evaluateJavaScriptFunction"
          ])
          const first = { handle, size: { width: 660, height: 560 } }
          const restored = { handle, size: natural }
          assert.deepStrictEqual(
            frames,
            change ? [first, { handle, size: { width: 820, height: 680 } }, restored] : [
              first,
              restored
            ]
          )
        })
    )
  }

  it.effect("stops viewport setup if a popup closes while its window is unrealized", () =>
    Effect.gen(function*() {
      let reads = 0
      const { frames, page, process, state, steps } = popupViewport(
        () => {
          if (++reads === 2) page.ended = true
          return { width: 0, height: 0 }
        },
        () => Effect.die(new Error("The closed popup's viewport should not be read"))
      )
      yield* WebKitAutomation.afterPairing(state, page, handle, process)
      assert.deepStrictEqual(steps, ["watchDialogs", "Automation.getBrowsingContext", "Automation.getBrowsingContext"])
      assert.isEmpty(frames)
      assert.isFalse(state.naturalWindows.has(page))
    }))

  for (const outcome of ["navigation", "mismatch"] as const) {
    it.effect(
      outcome === "navigation"
        ? "retries popup viewport confirmation once on navigation"
        : "warns and continues when popup viewport confirmation finds a mismatch",
      () =>
        Effect.gen(function*() {
          let attempts = 0
          const warnings: Array<unknown> = []
          const { page, process, state, steps } = popupViewport({ width: 1024, height: 768 }, (params) => {
            if (params.expectsImplicitCallbackArgument) {
              attempts++
              if (outcome === "mismatch") return Effect.fail(timeout)
              return attempts === 1 ? Effect.fail(navigating) : Effect.succeed({ result: "\"matched\"" })
            }
            if (params.function.includes("[innerWidth")) return Effect.succeed({ result: "[1004,688]" })
            return measure({ width: 1004, height: 688 })
          })
          yield* WebKitAutomation.afterPairing(state, page, handle, process).pipe(
            Effect.provide(Logger.layer([Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn") warnings.push((message as ReadonlyArray<unknown>)[0])
            })]))
          )
          assert.strictEqual(steps[0], "watchDialogs")
          assert.strictEqual(attempts, outcome === "navigation" ? 2 : 1)
          assert.deepStrictEqual(
            warnings,
            outcome === "navigation"
              ? []
              : ["A stock WebKit popup's declared viewport could not be confirmed"]
          )
          assert.isUndefined(page.viewportFailure)
        })
    )
  }
})

describe("WebKit viewport confirmation", () => {
  for (const [name, final] of [["late match", requested], ["mismatch", { width: 1280, height: 762 }]] as const) {
    it.effect(`takes exactly one final measurement on callback timeout (${name})`, () =>
      Effect.gen(function*() {
        let reads = 0
        let disposed = 0
        const process = processFor((params) => {
          if (params.expectsImplicitCallbackArgument) {
            assert.strictEqual(params.callbackTimeout, 5000)
            return Effect.fail(timeout)
          }
          if (params.arguments.length > 0) {
            disposed++
            return measure()
          }
          reads++
          return measure(final)
        })
        const result = yield* Viewport.confirm(process, handle, requested).pipe(Effect.exit)
        assert.strictEqual(reads, 1)
        assert.strictEqual(disposed, 1)
        if (name === "late match") assert.strictEqual(result._tag, "Success")
        else {
          assert.strictEqual(result._tag, "Failure")
          if (result._tag === "Failure") {
            const error = Option.getOrThrow(Exit.findErrorOption(result))
            assert.deepStrictEqual(error.reason, {
              _tag: "ViewportMismatch",
              requested,
              actual: final,
              hint: "The requested CSS size was not observed within the 5 second confirmation limit"
            })
          }
        }
      }))
  }

  it.effect("preserves navigation and protocol failures without taking a final measurement", () =>
    Effect.gen(function*() {
      for (const description of ["FrameNotFound", "JavaScriptError; document was destroyed"]) {
        const failure = new Protocol.ProtocolError({
          reason: new Protocol.Rejected({
            method: "Automation.evaluateJavaScriptFunction",
            reason: "NoSuchFrame",
            code: -32000,
            description
          })
        })
        const process = processFor((params) => {
          if (params.expectsImplicitCallbackArgument) return Effect.fail(failure)
          assert.isAbove(params.arguments.length, 0, "only callback disposal follows a non-timeout failure")
          return measure()
        })
        const error = yield* Viewport.confirm(process, handle, requested).pipe(Effect.flip)
        assert.strictEqual(error.reason._tag, "Protocol")
        if (error.reason._tag === "Protocol") assert.strictEqual(error.reason.error, failure)
      }
    }))

  it.effect("caps the browser timeout at the operation deadline and preserves deadline failure", () =>
    Effect.gen(function*() {
      const at = yield* BrowserClock.after(1000)
      const process = processFor((params) => {
        if (params.expectsImplicitCallbackArgument) {
          assert.isAtMost(params.callbackTimeout!, 1000)
          assert.isAbove(params.callbackTimeout!, 0)
          return Effect.fail(timeout)
        }
        assert.isAbove(params.arguments.length, 0)
        return measure()
      })
      const error = yield* Viewport.confirm(process, handle, requested).pipe(
        Effect.provideService(ProtocolClient.CommandDeadline, Option.some(at)),
        Effect.flip
      )
      assert.strictEqual(error.reason._tag, "Protocol")
      if (error.reason._tag === "Protocol") assert.strictEqual(error.reason.error.reason._tag, "NoReply")
    }))

  it.effect("disposes the browser callback when interrupted", () =>
    Effect.gen(function*() {
      const started = yield* Deferred.make<void>()
      let disposed = 0
      const process = processFor((params) =>
        params.expectsImplicitCallbackArgument
          ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.sync(() => {
            disposed++
            return { result: "null" }
          })
      )
      const fiber = yield* Viewport.confirm(process, handle, requested).pipe(Effect.forkChild)
      yield* Deferred.await(started)
      yield* Fiber.interrupt(fiber)
      assert.strictEqual(disposed, 1)
    }))

  it.effect("keeps a page's disappearance a typed failure when its callback can't be disposed", () =>
    Effect.gen(function*() {
      const gone = new Protocol.ProtocolError({
        reason: new Protocol.Rejected({
          method: "Automation.evaluateJavaScriptFunction",
          reason: "Unrecognized",
          code: -32000,
          description: "WindowNotFound"
        })
      })
      const result = yield* Viewport.confirm(processFor(() => Effect.fail(gone)), handle, requested).pipe(Effect.exit)
      assert.isTrue(Exit.isFailure(result))
      if (Exit.isFailure(result)) assert.isFalse(Cause.hasDies(result.cause), Cause.pretty(result.cause))
    }))

  it.effect("keeps a confirmed size when the page goes before its callback is disposed", () =>
    Effect.gen(function*() {
      const process = processFor((params) =>
        params.expectsImplicitCallbackArgument
          ? Effect.succeed({ result: "\"matched\"" })
          : Effect.fail(
            new Protocol.ProtocolError({
              reason: new Protocol.Rejected({
                method: "Automation.evaluateJavaScriptFunction",
                reason: "Unrecognized",
                code: -32000,
                description: "WindowNotFound"
              })
            })
          )
      )
      const result = yield* Viewport.confirm(process, handle, requested).pipe(Effect.exit)
      assert.strictEqual(result._tag, "Success")
    }))

  it.effect("takes the final measurement when a restoration's confirmation times out", () =>
    Effect.gen(function*() {
      let reads = 0
      const process = processFor((params) => {
        if (params.expectsImplicitCallbackArgument) return Effect.fail(timeout)
        if (params.arguments.length > 0) return measure()
        reads++
        return measure()
      })
      const result = yield* Viewport.cleanup(Viewport.confirm(process, handle, requested)).pipe(Effect.exit)
      assert.strictEqual(reads, 1)
      assert.strictEqual(result._tag, "Success")
    }))

  it("does not mistake pairing exhaustion or a different protocol rejection for confirmed removal", () => {
    const unpaired = new Adapter.AdapterError({
      reason: {
        _tag: "Gone",
        target: { _tag: "Browser" },
        reason: new Target.Vanished({})
      }
    })
    assert.isFalse(Viewport.isGone(unpaired))
    const other = new Protocol.ProtocolError({
      reason: new Protocol.Rejected({
        method: "Automation.evaluateJavaScriptFunction",
        reason: "NoSuchFrame",
        code: -32000,
        description: "FrameNotFound"
      })
    })
    assert.isFalse(Viewport.isGone(other))
  })

  it.effect("preserves confirmation success when non-gone disposal fails", () =>
    Effect.gen(function*() {
      const failure = new Protocol.ProtocolError({
        reason: new Protocol.Rejected({
          method: "Automation.evaluateJavaScriptFunction",
          reason: "Unrecognized",
          code: -32000,
          description: "InternalError"
        })
      })
      const process = processFor((params) =>
        params.expectsImplicitCallbackArgument
          ? Effect.succeed({ result: "\"matched\"" }) :
          Effect.fail(failure)
      )
      const result = yield* Viewport.confirm(process, handle, requested).pipe(Effect.exit)
      assert.strictEqual(result._tag, "Success")
      assert.isFalse(Viewport.isGone(failure))
    }))

  it.effect("reserves final-measurement time and never extends nested cleanup deadlines", () =>
    Effect.gen(function*() {
      yield* Viewport.cleanup(Effect.gen(function*() {
        const outer = yield* ProtocolClient.CommandDeadline
        const inner = yield* Viewport.cleanup(ProtocolClient.CommandDeadline)
        assert.deepStrictEqual(inner, outer)
        const process = processFor((params) => {
          if (params.expectsImplicitCallbackArgument) {
            assert.isAtMost(params.callbackTimeout!, 4000)
            assert.isAbove(params.callbackTimeout!, 0)
            return Effect.fail(timeout)
          }
          return measure()
        })
        yield* Viewport.confirm(process, handle, requested)
      }))
    }))

  it.effect("waits for an unpaired failed creation to leave the inspector model", () =>
    Effect.gen(function*() {
      const entered = yield* Deferred.make<void>()
      const removed = yield* Deferred.make<void>()
      const context = { browserContextId: "context" } as State.ContextEntry
      const page = { id: "unpaired", context, ended: false } as State.PageEntry
      const pages = new Map([[page.id, page]])
      const state = {
        pages,
        pageHandles: new Map(),
        creating: new Map(),
        root: () => ({ drainObserved: Effect.void }),
        buffer: {
          waitFor: Effect.fnUntraced(function*(check: () => unknown) {
            assert.isUndefined(check(), "an unpaired page is still listed")
            yield* Deferred.succeed(entered, undefined)
            yield* Deferred.await(removed)
            assert.strictEqual(check(), true)
          })
        }
      } as unknown as Parameters<typeof WebKitAutomation.closeFailedPage>[0]
      const fiber = yield* WebKitAutomation.closeFailedPage(
        state,
        context,
        processFor(() => measure()),
        handle,
        new Set()
      ).pipe(Effect.forkChild)
      yield* Deferred.await(entered)
      assert.isUndefined(fiber.pollUnsafe())
      pages.delete(page.id)
      yield* Deferred.succeed(removed, undefined)
      yield* Fiber.join(fiber)
    }))

  it.effect("doesn't wait for a popup another page opened while a failed creation closes", () =>
    Effect.gen(function*() {
      const context = { browserContextId: "context" } as State.ContextEntry
      // A popup without window overrides can stay unpaired for as long as it lives
      const popup = { id: "popup", context, ended: false, popup: true } as State.PageEntry
      let answer: unknown
      const state = {
        pages: new Map([[popup.id, popup]]),
        pageHandles: new Map(),
        creating: new Map(),
        root: () => ({ drainObserved: Effect.void }),
        buffer: {
          waitFor: (check: () => unknown) =>
            Effect.sync(() => {
              answer = check()
            })
        }
      } as unknown as Parameters<typeof WebKitAutomation.closeFailedPage>[0]
      yield* WebKitAutomation.closeFailedPage(state, context, processFor(() => measure()), handle, new Set())
      assert.strictEqual(answer, true)
    }))

  for (const popupFirst of [false, true]) {
    it.effect(`tracks the failed handle when the popup arrives ${popupFirst ? "before" : "after"} its announcement`, () =>
      Effect.gen(function*() {
        const entered = yield* Deferred.make<void>()
        const removed = yield* Deferred.make<void>()
        const context = { browserContextId: "context" } as State.ContextEntry
        // targets.ts consumes one pending creation at the first announcement, irrespective of actual origin.
        let pending = 1
        const announce = (id: string) => {
          const popup = pending === 0
          if (pending > 0) pending--
          return { id, context, popup, ended: false } as State.PageEntry
        }
        const ordered = popupFirst
          ? [announce("unrelated"), announce("failed")]
          : [announce("failed"), announce("unrelated")]
        const failed = ordered.find((page) => page.id === "failed")!
        const unrelated = ordered.find((page) => page.id === "unrelated")!
        const pages = new Map(ordered.map((page) => [page.id, page]))
        const state = {
          pages,
          pageHandles: new Map([[failed, handle]]),
          creating: new Map([["context", pending + 1]]),
          root: () => ({ drainObserved: Effect.void }),
          buffer: {
            waitFor: Effect.fnUntraced(function*(check: () => unknown) {
              assert.isUndefined(check(), "the actual failed page must still be awaited, even with popup: true")
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(removed)
              assert.strictEqual(check(), true, "an unrelated unpaired page must not block a known handle")
            })
          }
        } as unknown as Parameters<typeof WebKitAutomation.closeFailedPage>[0]
        const fiber = yield* WebKitAutomation.closeFailedPage(
          state,
          context,
          processFor(() => measure()),
          handle,
          new Set()
        ).pipe(Effect.forkChild)
        yield* Deferred.await(entered)
        assert.isUndefined(fiber.pollUnsafe())
        pages.delete(failed.id)
        yield* Deferred.succeed(removed, undefined)
        assert.isTrue(yield* Fiber.join(fiber))
        assert.isTrue(pages.has(unrelated.id))
      }))
  }

  it.effect("does not confirm an unpaired actual page hidden by swapped popup labels", () =>
    Effect.gen(function*() {
      const context = { browserContextId: "context" } as State.ContextEntry
      // The unrelated popup consumed the pending creation; the actual page was announced second.
      const unrelated = { id: "unrelated", context, popup: false, ended: false } as State.PageEntry
      const actual = { id: "actual", context, popup: true, ended: false } as State.PageEntry
      const pages = new Map([[unrelated.id, unrelated], [actual.id, actual]])
      const state = {
        pages,
        pageHandles: new Map(),
        creating: new Map([["context", 0]]),
        root: () => ({ drainObserved: Effect.void }),
        buffer: {
          waitFor: Effect.fnUntraced(function*(check: () => unknown) {
            assert.isUndefined(check())
            // Even if the unrelated first arrival disappears, the actual failed page is still listed.
            pages.delete(unrelated.id)
            assert.strictEqual(check(), true, "there is no identified non-popup left to wait for")
            yield* Effect.void
          })
        }
      } as unknown as Parameters<typeof WebKitAutomation.closeFailedPage>[0]
      const confirmed = yield* WebKitAutomation.closeFailedPage(
        state,
        context,
        processFor(() => measure()),
        handle,
        new Set()
      )
      assert.isFalse(confirmed, "the creating operation must report identity ambiguity")
      assert.isTrue(pages.has(actual.id))
    }))

  it.effect("does not add a defect when failed creation cleanup finds a vanished window", () =>
    Effect.gen(function*() {
      const gone = new Protocol.ProtocolError({
        reason: new Protocol.Rejected({
          method: "Automation.closeBrowsingContext",
          reason: "NoSuchTarget",
          code: -32000,
          description: "WindowNotFound"
        })
      })
      const state = { pageHandles: new Map() } as unknown as Parameters<
        typeof WebKitAutomation.closeFailedPage
      >[0]
      yield* WebKitAutomation.closeFailedPage(
        state,
        {} as State.ContextEntry,
        processFor(() => Effect.fail(gone)),
        handle,
        new Set()
      )
    }))

  it("cleans listeners on an unchanged size, resize, navigation, timeout and cancellation", () => {
    for (const mode of ["unchanged", "resize", "navigation", "timeout", "cancel"]) {
      const events = new Map<string, () => void>()
      let timer: (() => void) | undefined
      const replies: Array<string> = []
      const context = vm.createContext({
        innerWidth: mode === "unchanged" ? 640 : 1,
        innerHeight: 480,
        addEventListener: (name: string, fn: () => void) => events.set(name, fn),
        removeEventListener: (name: string) => events.delete(name),
        setTimeout: (fn: () => void) => {
          timer = fn
          return 1
        },
        clearTimeout: () => {
          timer = undefined
        },
        callback: (reply: string) => replies.push(reply)
      })
      vm.runInContext(`(${Viewport.watch.toString()})(640, 480, "pending", 5000, callback)`, context)
      if (mode === "resize") {
        context.innerWidth = 640
        events.get("resize")!()
      } else if (mode === "navigation") events.get("pagehide")!()
      else if (mode === "timeout") timer!()
      else if (mode === "cancel") vm.runInContext("globalThis.pending()", context)
      assert.strictEqual(events.size, 0, mode)
      assert.isUndefined(timer, mode)
      assert.isUndefined(context.pending, mode)
      assert.deepStrictEqual(
        replies,
        mode === "timeout" ?
          [] :
          [mode === "navigation" ? "navigated" : mode === "cancel" ? "cancelled" : "matched"]
      )
    }
  })
})
