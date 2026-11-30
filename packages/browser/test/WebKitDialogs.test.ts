/** A refused Automation answer must not become the reported outcome of an outside dialog close. */
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Semaphore from "effect/Semaphore"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Obligations from "../src/internal/webkitAdapter/obligations.ts"
import type * as State from "../src/internal/webkitAdapter/state.ts"
import * as Protocol from "../src/protocol/Protocol.ts"

describe("WebKit dialog outcomes", () => {
  it.effect("reports Unknown when an outside close overtakes an answer that Automation rejects", () =>
    Effect.gen(function*() {
      const facts: Array<Adapter.Fact> = []
      const ids = Kit.makeIds()
      const buffer = yield* Kit.makeFactBuffer((fact) => Effect.sync(() => void facts.push(fact)))
      const page = {
        id: ids.navigable(),
        context: { id: ids.userContext(), browserContextId: "context" },
        ended: false,
        dialog: undefined
      } as unknown as State.PageEntry
      const state = {
        ids,
        buffer,
        obligations: new Map(),
        pairing: Semaphore.makeUnsafe(1),
        pageHandles: new Map([[page, "handle"]]),
        automation: {
          process: () => ({
            automation: {
              send: (command: Protocol.Command<string, unknown, unknown>) =>
                Effect.fail(
                  new Protocol.ProtocolError({
                    // The real Automation error for answering an absent dialog, checked by WebKitAutomation.test.ts.
                    reason: new Protocol.Rejected({
                      method: command.method,
                      reason: "Unrecognized",
                      code: -32000,
                      description: "NoJavaScriptDialog"
                    })
                  })
                )
            }
          })
        }
      } as unknown as State.State
      Obligations.promptOpened(state, page, "unknown", "Sure?", "")
      yield* buffer.flush
      const error = yield* Obligations.resolve(state, page.dialog!, {
        _tag: "Accept",
        promptText: Option.none()
      }).pipe(Effect.flip)
      assert.strictEqual(error.reason._tag, "Protocol")
      // A handler's failure falls back to the policy, but the saved answer makes that attempt report Gone.
      const fallback = yield* Obligations.resolve(state, page.dialog!, { _tag: "Dismiss" }).pipe(Effect.flip)
      assert.strictEqual(fallback.reason._tag, "Gone")
      // The next dialog poll sees the outside close; Automation never applied our answer.
      Obligations.promptClosed(state, page, "webkit:Automation.isShowingJavaScriptDialog")
      yield* buffer.flush
      const closed = facts.find((fact) => fact._tag === "PromptClosed")
      assert(closed?._tag === "PromptClosed")
      assert.deepStrictEqual(closed.outcome, { _tag: "Unknown" })
    }).pipe(Effect.scoped))
})
