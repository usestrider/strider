import { assert, describe, it } from "@effect/vitest"
import { Browser } from "@usestrider/browser"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import { runInNewContext } from "node:vm"
import * as BidiAdapter from "../src/internal/bidiAdapter.ts"
import * as Contexts from "../src/internal/bidiAdapter/contexts.ts"
import * as Declare from "../src/internal/bidiAdapter/declare.ts"
import type { State } from "../src/internal/bidiAdapter/state.ts"
import * as SystemAccess from "../src/internal/bidiAdapter/systemAccess.ts"
import * as Declarations from "../src/internal/declarations.ts"

import { makeBrowser } from "./utils/FakeBrowser.ts"
import { withProtocolScheduler } from "./utils/ProtocolScheduler.ts"

const info = new Browser.Info({ product: "Firefox", version: "158.0", protocol: "bidi", revision: "158.0" })

/** A connection whose chrome context answers the check's script with what is missing for scripts and downloads. */
const answering = (scripts: string, downloads = "") =>
  ({
    send: (command: { readonly method: string }) =>
      Effect.succeed(
        command.method === "browsingContext.getTree"
          ? { contexts: [{ context: "chrome-1", url: "chrome://browser/content/browser.xhtml", children: [] }] }
          : { type: "success", realm: "r", result: { type: "string", value: JSON.stringify([scripts, downloads]) } }
      )
  }) as unknown as State

const rows = (set: Browser.CapabilitySet) =>
  set.entries.filter((entry) => entry.name.startsWith("emulation.javaScript"))

const cancelRow = (set: Browser.CapabilitySet) => set.entries.find((entry) => entry.name === "downloads.cancel")

describe("Firefox's privileged channel", () => {
  it.effect("supports turning scripts off and canceling downloads when every internal is there", () =>
    Effect.gen(function*() {
      const access = yield* SystemAccess.check(answering(""), "158.0")
      const present = { _tag: "Present", chrome: "chrome-1" } as SystemAccess.Status
      assert.deepStrictEqual(access, { scripts: present, downloads: present })
      const set = BidiAdapter.capabilities(info, "launched", access)
      for (const row of rows(set)) assert.strictEqual(row.status, "supported", row.name)
      assert.strictEqual(cancelRow(set)?.status, "supported")
    }))

  it.effect("names the missing internal and the version when one is gone, refusing only what needs it", () =>
    Effect.gen(function*() {
      const access = yield* SystemAccess.check(answering("BrowsingContext.allowJavascript"), "158.0")
      const set = BidiAdapter.capabilities(info, "launched", access)
      const found = rows(set)
      assert.strictEqual(found.length, 2)
      for (const row of found) {
        assert.strictEqual(row.status, "unsupported", row.name)
        assert.include(row.limitations.join(), "BrowsingContext.allowJavascript")
        assert.include(row.limitations.join(), "158.0")
      }
      assert.strictEqual(cancelRow(set)?.status, "supported")
      const downloads = BidiAdapter.capabilities(
        info,
        "launched",
        yield* SystemAccess.check(answering("", "Download.prototype.finalize"), "158.0")
      )
      for (const row of rows(downloads)) assert.strictEqual(row.status, "supported", row.name)
      assert.strictEqual(cancelRow(downloads)?.status, "unsupported")
      assert.include(cancelRow(downloads)?.limitations.join(), "Download.prototype.finalize")
      assert.include(cancelRow(downloads)?.limitations.join(), "158.0")
    }))

  it.effect("names the option when the launch didn't name it", () =>
    Effect.sync(() => {
      const set = BidiAdapter.capabilities(info, "attached")
      const disabled = rows(set).find((row) => row.name === "emulation.javaScript.disabled")
      assert.strictEqual(disabled?.status, "unsupported")
      assert.include(disabled?.limitations.join(), "allowSystemAccess")
      assert.strictEqual(cancelRow(set)?.status, "unsupported")
      assert.include(cancelRow(set)?.limitations.join(), "allowSystemAccess")
    }))

  it.effect("refuses only download cancellation when BrowsingContext.get is missing", () =>
    Effect.gen(function*() {
      // Execute the actual connect probe: cancellation calls this static method, while scripts-off does not.
      const state = {
        send: (command: { method: string; params: { expression: string } }) =>
          Effect.sync(() => {
            if (command.method === "browsingContext.getTree") {
              return { contexts: [{ context: "chrome-1", url: "chrome://browser/content/browser.xhtml" }] }
            }
            const value = runInNewContext(command.params.expression, {
              BrowsingContext: { prototype: { allowJavascript: true } },
              ChromeUtils: {
                importESModule: () => ({
                  NavigableManager: { getBrowsingContextById: () => ({}), getIdForBrowsingContext: () => "tab-1" },
                  UserContextManager: { getInternalIdById: () => 1 },
                  Downloads: { ALL: 2, getList: async () => ({ getAll: async () => [] }) },
                  Download: { prototype: { finalize: async () => {} } }
                })
              },
              Services: { obs: { addObserver: () => {}, removeObserver: () => {} } },
              PathUtils: { parent: () => "/downloads" }
            })
            return { type: "success", realm: "r", result: { type: "string", value } }
          })
      } as unknown as State
      const access = yield* SystemAccess.check(state, "158.0")
      assert.strictEqual(access.scripts._tag, "Present")
      assert.deepStrictEqual(access.downloads, {
        _tag: "Missing",
        internal: "BrowsingContext.get",
        version: "158.0",
        needs: "canceling a download"
      })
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

/**
 * A scripts-off context with a new page whose switch reads `true`: the confirmation's answer waits on `gate`, and
 * `sent` lists the confirmation and each write of the switch in the order the browser got them.
 */
const confirming = () => {
  const facts: Array<{ readonly _tag: string }> = []
  const sent: Array<string> = []
  const gate = Deferred.makeUnsafe<void>()
  const started = Deferred.makeUnsafe<void>()
  const context = { id: "c1", bidi: "uc-1", removing: false }
  const page = { id: "p1", bidi: "tab-1", context, removed: false, closing: undefined, parent: undefined }
  Object.assign(page, { page })
  const registry = Declarations.make()
  registry.add(
    { _tag: "UserContext", context: context.id as never },
    { _tag: "Override", override: { _tag: "JavaScriptEnabled", enabled: false } },
    "context-off" as never
  )
  const answer = (result: unknown) => ({ type: "success", realm: "r", result })
  const state = {
    registry,
    contexts: new Map([["c1", context]]),
    navigables: new Map([["tab-1", page]]),
    navigablesById: new Map([["p1", page]]),
    systemAccess: { _tag: "Present", chrome: "chrome-1" },
    send: (command: { readonly method: string; readonly params: { readonly expression: string } }) => {
      // A tab whose confirmation fails is closed, which this connection answers without logging
      if (command.method === "browsingContext.close") return Effect.succeed({})
      const expression = command.params.expression
      if (expression.includes("const observers")) {
        return Effect.succeed(answer({ type: "boolean", value: expression.includes("if (true)") }))
      }
      if (expression.includes("bc.allowJavascript = true")) {
        sent.push("write on")
        return Effect.succeed(answer({ type: "boolean", value: true }))
      }
      sent.push("confirm")
      return Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(gate)),
        Effect.as(answer({ type: "string", value: "it read back true" }))
      )
    },
    buffer: { run: (facts: () => void) => Effect.sync(facts), emit: (fact: never) => void facts.push(fact) }
  } as unknown as State
  return { state, facts, page, sent, gate, started }
}

/** Declares scripts on for the context, as `declare` does before it applies the declaration. */
const turnOn = (state: State) =>
  state.registry.add(
    { _tag: "UserContext", context: "c1" as never },
    { _tag: "Override", override: { _tag: "JavaScriptEnabled", enabled: true } },
    "context-on" as never
  )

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

  it.effect("closes a new tab whose scripts-off confirmation fails, keeping the failure", () =>
    Effect.gen(function*() {
      const facts: Array<{ readonly _tag: string }> = []
      const closed: Array<unknown> = []
      const context = { id: "c1", bidi: "uc-1", removing: false }
      const page = { id: "p1", bidi: "tab-1", context, removed: false, confirmation: Deferred.makeUnsafe<void>() }
      const state = {
        systemAccess: { _tag: "Present", chrome: "chrome-1" },
        registry: {
          overrides: () => new Map([["JavaScriptEnabled", { _tag: "JavaScriptEnabled", enabled: false }]])
        },
        send: (command: { readonly method: string; params: { expression: string } }) =>
          Effect.sync(() => {
            if (command.method === "browsingContext.close") {
              closed.push(command.params)
              return {}
            }
            const tab = { allowJavascript: true }
            const value = runInNewContext(command.params.expression, {
              window: {},
              ChromeUtils: { importESModule: () => ({ NavigableManager: { getBrowsingContextById: () => tab } }) }
            })
            return { type: "success", realm: "r", result: { type: typeof value, value } }
          }),
        buffer: { run: (facts: () => void) => Effect.sync(facts), emit: (fact: never) => void facts.push(fact) }
      } as unknown as State
      yield* SystemAccess.confirmNewPage(state, page as never)
      assert.deepStrictEqual(facts.map((fact) => fact._tag), ["PageInitializationFailed"])
      assert.deepStrictEqual(closed, [{ context: "tab-1" }])
      const result = yield* Deferred.await(page.confirmation).pipe(Effect.exit)
      assert.isTrue(Exit.isFailure(result) && Cause.hasDies(result.cause))
      assert.include(
        String(Exit.isFailure(result) ? Cause.squash(result.cause) : ""),
        "BrowsingContext.allowJavascript"
      )
    }))

  it.effect("reports a new page ready when a declaration set its switch on before its confirmation", () =>
    Effect.gen(function*() {
      const { state, facts, page, sent, gate } = confirming()
      yield* Deferred.succeed(gate, undefined)
      turnOn(state)
      yield* Declare.applyKind(state, "JavaScriptEnabled", { _tag: "UserContext", context: "c1" as never })
      yield* SystemAccess.confirmNewPage(state, page as never)
      assert.deepStrictEqual(sent, ["write on", "confirm"])
      assert.deepStrictEqual(facts.map((fact) => fact._tag), ["PageReady"])
    }))

  it.effect("applies a declaration made while a confirmation is pending after it, so the failure stands", () =>
    Effect.gen(function*() {
      const { state, facts, page, sent, gate, started } = confirming()
      const confirmation = yield* SystemAccess.confirmNewPage(state, page as never).pipe(Effect.forkChild)
      yield* Deferred.await(started)
      // The registry holds the declaration before its write, which must wait for the confirmation
      turnOn(state)
      const applied = yield* Declare.applyKind(state, "JavaScriptEnabled", {
        _tag: "UserContext",
        context: "c1" as never
      }).pipe(Effect.forkChild)
      for (let i = 0; i < 10; i++) yield* Effect.yieldNow
      assert.deepStrictEqual(sent, ["confirm"])
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(confirmation)
      yield* Fiber.join(applied)
      assert.deepStrictEqual(sent, ["confirm", "write on"])
      assert.deepStrictEqual(facts.map((fact) => fact._tag), ["PageInitializationFailed"])
    }))
})

it.effect("page creation dies when its scripts-off confirmation fails", () =>
  withProtocolScheduler(() =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const failed = yield* Deferred.make<string>()
      yield* Effect.gen(function*() {
        while (true) {
          const command = yield* browser.next
          let result: unknown = {}
          switch (command.method) {
            case "session.new":
              result = {
                sessionId: "session",
                capabilities: {
                  acceptInsecureCerts: false,
                  browserName: "firefox",
                  browserVersion: "158.0",
                  platformName: "linux",
                  setWindowRect: false,
                  userAgent: "Firefox/158.0"
                }
              }
              break
            case "session.subscribe":
              result = { subscription: "subscription" }
              break
            case "browsingContext.getTree":
              result = {
                contexts: command.params?.["moz:scope"] === "chrome"
                  ? [{
                    context: "chrome-1",
                    url: "chrome://browser/content/browser.xhtml",
                    children: [],
                    parent: null,
                    userContext: "default",
                    originalOpener: null,
                    clientWindow: "window-1"
                  }]
                  : []
              }
              break
            case "script.evaluate": {
              const expression = String(command.params?.expression)
              result = {
                type: "success",
                realm: "chrome-realm",
                result: expression.includes("const missing") ?
                  { type: "string", value: JSON.stringify(["", ""]) }
                  : expression.includes("const observers") ?
                  { type: "boolean", value: expression.includes("if (true)") }
                  : expression.includes("bc.allowJavascript = true") ?
                  { type: "boolean", value: true }
                  : { type: "string", value: "it read back true" }
              }
              break
            }
            case "browsingContext.create":
              yield* browser.receive({
                type: "event",
                method: "browsingContext.contextCreated",
                params: {
                  context: "tab-1",
                  url: "about:blank",
                  userContext: "default",
                  parent: null,
                  originalOpener: null,
                  children: [],
                  clientWindow: "window-1"
                }
              })
              result = { context: "tab-1" }
              break
          }
          yield* browser.receive({ type: "success", id: command.id, result })
        }
      }).pipe(Effect.forkScoped)
      const adapter = yield* BidiAdapter.connect(browser.transport, {
        ownership: "launched",
        allowSystemAccess: true,
        sink: (fact) =>
          fact._tag === "PageInitializationFailed"
            ? Deferred.succeed(failed, fact.description).pipe(Effect.asVoid)
            : Effect.void
      })
      yield* adapter.declare(
        { _tag: "UserContext", context: adapter.defaultContext },
        { _tag: "Override", override: { _tag: "JavaScriptEnabled", enabled: false } }
      )
      const created = yield* adapter.createPage(adapter.defaultContext).pipe(Effect.exit)
      const description = yield* Deferred.await(failed)
      assert.include(description, "BrowsingContext.allowJavascript")
      assert.isTrue(Exit.isFailure(created), "a failed confirmation must not return a usable page")
      if (Exit.isFailure(created)) {
        assert.isTrue(Cause.hasDies(created.cause))
        assert.include(String(Cause.squash(created.cause)), "BrowsingContext.allowJavascript")
      }
    })
  ))

it.effect("does not discard a failed confirmation while a page override still requires scripts off", () =>
  Effect.gen(function*() {
    const facts: Array<{ readonly _tag: string }> = []
    const context = { id: "c1", bidi: "uc-1", removing: false }
    const page = { id: "p1", bidi: "tab-1", context, removed: false }
    const registry = Declarations.make()
    registry.add(
      { _tag: "UserContext", context: context.id as never },
      { _tag: "Override", override: { _tag: "JavaScriptEnabled", enabled: false } },
      "context-off" as never
    )
    registry.add(
      { _tag: "Page", page: page.id as never },
      { _tag: "Override", override: { _tag: "JavaScriptEnabled", enabled: false } },
      "page-off" as never
    )
    const state = {
      registry,
      systemAccess: { _tag: "Present", chrome: "chrome-1" },
      send: () =>
        Effect.sync(() => {
          registry.add(
            { _tag: "UserContext", context: context.id as never },
            { _tag: "Override", override: { _tag: "JavaScriptEnabled", enabled: true } },
            "context-on" as never
          )
          // The page override still requires scripts off even though its context now allows them.
          return { type: "success", realm: "r", result: { type: "string", value: "it read back true" } }
        }),
      buffer: { run: (facts: () => void) => Effect.sync(facts), emit: (fact: never) => void facts.push(fact) }
    } as unknown as State
    assert.isTrue(SystemAccess.scriptsOff(state, page as never))
    yield* SystemAccess.confirmNewPage(state, page as never)
    assert.deepStrictEqual(facts.map((fact) => fact._tag), ["PageInitializationFailed"])
  }))
