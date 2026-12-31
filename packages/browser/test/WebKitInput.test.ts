/** Stock WebKit's input where Automation's answer says the page, the connection, or the model is gone. */
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Semaphore from "effect/Semaphore"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Input from "../src/internal/input.ts"
import { dispatchInputLaunched } from "../src/internal/webkitAdapter/input.ts"
import type * as State from "../src/internal/webkitAdapter/state.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import * as Target from "../src/Target.ts"

describe("WebKit input that loses its page or its connection", () => {
  /** Clicks a page where Automation answers the click's sequence with `reason`, the page closing for `closing`. */
  const click = Effect.fnUntraced(function*(
    reason: Protocol.ProtocolError["reason"],
    closing?: Target.CloseReason | undefined
  ) {
    const ids = Kit.makeIds()
    const page = {
      id: ids.navigable(),
      context: { id: ids.userContext(), browserContextId: "context" },
      ended: false,
      closing
    } as unknown as State.PageEntry
    const state = {
      ids,
      pages: new Map([[page.id, page]]),
      endedPages: new Map(),
      pageHandles: new Map([[page, "handle"]]),
      wheelStates: new Map(),
      pairing: Semaphore.makeUnsafe(1),
      automation: {
        process: () => ({
          automation: { send: () => Effect.fail(new Protocol.ProtocolError({ reason })) }
        })
      }
    } as unknown as State.State
    const events: ReadonlyArray<Adapter.InputEvent> = Input.click(Input.make(), { x: 10, y: 10 }, "left", 1)
    const error = yield* Effect.flip(dispatchInputLaunched(state, page.id, events))
    assert.strictEqual(error.reason._tag, "Gone", error.message)
    return error.reason._tag === "Gone" ? error.reason.reason : undefined
  })

  for (
    const [title, why, expected] of [
      ["the connection drops", "connectionLost", "ConnectionLost"],
      ["the model is lost", "modelUnavailable", "ModelUnavailable"]
    ] as const
  ) {
    it.effect(`fails a click as the page gone where ${title} before its answer`, () =>
      Effect.gen(function*() {
        const reason = yield* click(new Protocol.SessionEnded({ why }))
        assert.strictEqual(reason?._tag, expected)
      }))
  }

  it.effect("fails a click refused with NoSuchTarget for the page's own close reason", () =>
    Effect.gen(function*() {
      const closing = new Target.PageClosed({ by: "userContextRemoved" })
      const reason = yield* click(
        new Protocol.Rejected({
          method: "Automation.performInteractionSequence",
          reason: "NoSuchTarget",
          code: -32000,
          description: "WindowNotFound"
        }),
        closing
      )
      assert.deepStrictEqual(reason, closing)
    }))
})
