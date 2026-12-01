import { assert, describe, it } from "@effect/vitest"
import { Browser } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as BidiAdapter from "../src/internal/bidiAdapter.ts"
import * as Contexts from "../src/internal/bidiAdapter/contexts.ts"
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
