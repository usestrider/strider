import { assert, describe, it } from "@effect/vitest"
import { Browser } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { runInNewContext } from "node:vm"
import * as BidiAdapter from "../src/internal/bidiAdapter.ts"
import * as Contexts from "../src/internal/bidiAdapter/contexts.ts"
import * as Declare from "../src/internal/bidiAdapter/declare.ts"
import type { State } from "../src/internal/bidiAdapter/state.ts"
import * as SystemAccess from "../src/internal/bidiAdapter/systemAccess.ts"

const info = new Browser.Info({ product: "Firefox", version: "158.0", protocol: "bidi", revision: "158.0" })

/** A connection whose chrome context answers the check's script with `answer`. */
const answering = (answer: string) =>
  ({
    send: (command: { readonly method: string }) =>
      Effect.succeed(
        command.method === "browsingContext.getTree"
          ? { contexts: [{ context: "chrome-1", url: "chrome://browser/content/browser.xhtml", children: [] }] }
          : { type: "success", realm: "r", result: { type: "string", value: answer } }
      )
  }) as unknown as State

const rows = (set: Browser.CapabilitySet) =>
  set.entries.filter((entry) => entry.name.startsWith("emulation.javaScript"))

describe("Firefox's privileged channel", () => {
  it.effect("supports turning scripts off when every internal is there", () =>
    Effect.gen(function*() {
      const status = yield* SystemAccess.check(answering(""), "158.0")
      assert.deepStrictEqual(status, { _tag: "Present", chrome: "chrome-1" } as SystemAccess.Status)
      for (const row of rows(BidiAdapter.capabilities(info, "launched", status))) {
        assert.strictEqual(row.status, "supported", row.name)
      }
    }))

  it.effect("names the missing internal and the version when one is gone", () =>
    Effect.gen(function*() {
      const status = yield* SystemAccess.check(answering("BrowsingContext.allowJavascript"), "158.0")
      const found = rows(BidiAdapter.capabilities(info, "launched", status))
      assert.strictEqual(found.length, 2)
      for (const row of found) {
        assert.strictEqual(row.status, "unsupported", row.name)
        assert.include(row.limitations.join(), "BrowsingContext.allowJavascript")
        assert.include(row.limitations.join(), "158.0")
      }
    }))

  it.effect("names the option when the launch didn't name it", () =>
    Effect.sync(() => {
      const disabled = rows(BidiAdapter.capabilities(info, "attached")).find((row) =>
        row.name === "emulation.javaScript.disabled"
      )
      assert.strictEqual(disabled?.status, "unsupported")
      assert.include(disabled?.limitations.join(), "allowSystemAccess")
    }))

  it.effect("removes a context's scripts-off observer before the context itself", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      const context = { id: "c1", bidi: "uc-1", removing: false }
      const state = {
        ids: {},
        contexts: new Map([["c1", context]]),
        contextsByBidi: new Map([["uc-1", context]]),
        navigables: new Map(),
        systemAccess: { _tag: "Present", chrome: "chrome-1" },
        send: (command: { readonly method: string; readonly params: { readonly expression?: string } }) => {
          sent.push(command.params.expression?.includes("removeObserver") ? "observer off" : command.method)
          return Effect.succeed(
            command.method === "script.evaluate"
              ? { type: "success", realm: "r", result: { type: "boolean", value: false } }
              : {}
          )
        },
        root: () => ({ drainObserved: Effect.void }),
        buffer: { run: (facts: () => void) => Effect.sync(facts), emit: () => {} }
      } as unknown as State
      yield* Contexts.removeUserContext(state, "c1" as never)
      assert.deepStrictEqual(sent, ["observer off", "browser.removeUserContext"])
    }))
})

describe("Firefox scripts-off confirmation", () => {
  it.effect("does not accept a privileged script exception as a closed tab", () =>
    Effect.gen(function*() {
      const context = { id: "c1", bidi: "uc-1", removing: false }
      const page = { id: "p1", bidi: "tab-1", context, removed: false }
      Object.assign(page, { page })
      const state = {
        contexts: new Map([["c1", context]]),
        navigables: new Map([["tab-1", page]]),
        navigablesById: new Map([["p1", page]]),
        systemAccess: { _tag: "Present", chrome: "chrome-1" },
        registry: {
          all: () => [],
          overrides: () => new Map([["JavaScriptEnabled", { _tag: "JavaScriptEnabled", enabled: false }]])
        },
        send: () =>
          Effect.succeed({
            type: "exception",
            realm: "r",
            exceptionDetails: {
              text: "BrowsingContext.allowJavascript setter failed",
              lineNumber: 0,
              columnNumber: 0,
              exception: { type: "error" },
              stackTrace: { callFrames: [] }
            }
          })
      } as unknown as State
      const result = yield* Declare.applyKind(state, "JavaScriptEnabled", { _tag: "Page", page: "p1" as never }).pipe(
        Effect.exit
      )
      assert.isTrue(Exit.isFailure(result), "a failed privileged write must fail the emulation")
    }))

  it.effect("reads back the switch when the new-tab observer sets it", () =>
    Effect.gen(function*() {
      let observer: { observe(bc: unknown): void } | undefined
      const state = {
        send: (command: { params: { expression: string } }) =>
          Effect.sync(() => {
            const value = runInNewContext(command.params.expression, {
              window: {},
              ChromeUtils: { importESModule: () => ({ UserContextManager: { getInternalIdById: () => 7 } }) },
              Services: {
                obs: {
                  addObserver: (value: typeof observer) => {
                    observer = value
                  }
                }
              }
            })
            return { type: "success", realm: "r", result: { type: "boolean", value } }
          })
      } as unknown as State
      yield* SystemAccess.observe(state, "chrome-1" as never, "uc-1", true)
      let reads = 0
      let enabled = true
      const tab = {
        isContent: true,
        parent: null,
        originAttributes: { userContextId: 7 },
        get allowJavascript() {
          reads++
          return enabled
        },
        set allowJavascript(value: boolean) {
          enabled = value
        }
      }
      assert.isDefined(observer)
      observer!.observe(tab)
      assert.isFalse(enabled)
      assert.isAbove(reads, 0, "the observer must confirm the switch before the first document")
    }))

  it.effect("fails a new page in a scripts-off context whose switch reads true", () =>
    Effect.gen(function*() {
      const facts: Array<{ readonly _tag: string; readonly description?: string }> = []
      const context = { id: "c1", bidi: "uc-1", removing: false }
      const page = { id: "p1", bidi: "tab-1", context, removed: false }
      const state = {
        systemAccess: { _tag: "Present", chrome: "chrome-1" },
        registry: {
          overrides: () => new Map([["JavaScriptEnabled", { _tag: "JavaScriptEnabled", enabled: false }]])
        },
        send: (command: { params: { expression: string } }) =>
          Effect.sync(() => {
            const tab = { allowJavascript: true }
            const value = runInNewContext(command.params.expression, {
              window: {},
              ChromeUtils: { importESModule: () => ({ NavigableManager: { getBrowsingContextById: () => tab } }) }
            })
            return { type: "success", realm: "r", result: { type: typeof value, value } }
          }),
        buffer: { run: (facts: () => void) => Effect.sync(facts), emit: (fact: never) => void facts.push(fact) }
      } as unknown as State
      assert.isTrue(SystemAccess.scriptsOff(state, page as never))
      yield* SystemAccess.confirmNewPage(state, page as never)
      assert.deepStrictEqual(facts.map((fact) => fact._tag), ["PageInitializationFailed"])
      assert.include(facts[0]!.description, "BrowsingContext.allowJavascript")
      assert.include(facts[0]!.description, "tab-1")
    }))

  it.effect("reports a new page ready when its context turned scripts back on while it was confirmed", () =>
    Effect.gen(function*() {
      const facts: Array<{ readonly _tag: string }> = []
      const context = { id: "c1", bidi: "uc-1", removing: false }
      const page = { id: "p1", bidi: "tab-1", context, removed: false }
      let enabled = false
      const state = {
        systemAccess: { _tag: "Present", chrome: "chrome-1" },
        registry: {
          overrides: () => new Map([["JavaScriptEnabled", { _tag: "JavaScriptEnabled", enabled }]])
        },
        send: (command: { params: { expression: string } }) =>
          Effect.sync(() => {
            // A declaration turning scripts on lands first, and sets the tab's switch to `true`
            enabled = true
            const tab = { allowJavascript: true }
            const value = runInNewContext(command.params.expression, {
              window: {},
              ChromeUtils: { importESModule: () => ({ NavigableManager: { getBrowsingContextById: () => tab } }) }
            })
            return { type: "success", realm: "r", result: { type: typeof value, value } }
          }),
        buffer: { run: (facts: () => void) => Effect.sync(facts), emit: (fact: never) => void facts.push(fact) }
      } as unknown as State
      assert.isTrue(SystemAccess.scriptsOff(state, page as never))
      yield* SystemAccess.confirmNewPage(state, page as never)
      assert.deepStrictEqual(facts.map((fact) => fact._tag), ["PageReady"])
    }))
})
