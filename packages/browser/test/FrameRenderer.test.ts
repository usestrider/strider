import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { sharesMainRenderer } from "../src/internal/cdpAdapter/declare.ts"
import type { TargetEntry } from "../src/internal/cdpAdapter/state.ts"
import * as ProtocolClient from "../src/internal/protocolClient.ts"

/** A frame another frame attached, whose renderer and page's main-frame renderer answer with these isolate ids. */
const nestedFrame = (frame: string, main: string | undefined) => {
  const session = {
    start: Effect.fnUntraced(function*() {
      if (main !== undefined) (yield* ProtocolClient.ReplyReceived)?.(1)
      return main === undefined ? Effect.never : Effect.succeed({ result: { id: main }, received: 1 })
    }),
    sendSequenced: () => Effect.succeed({ result: { id: frame }, received: 2 })
  }
  return {
    kind: "iframe",
    attachedBy: { kind: "iframe" },
    page: { target: { session } },
    session
  } as unknown as TargetEntry
}

describe("a nested frame's renderer", () => {
  it.effect("is the main frame's where both answer with one isolate", () =>
    Effect.gen(function*() {
      assert.isTrue(yield* sharesMainRenderer(nestedFrame("a", "a")))
      assert.isFalse(yield* sharesMainRenderer(nestedFrame("b", "a")))
    }))

  it.effect("is another where the main frame's doesn't answer, which nothing waits for", () =>
    Effect.gen(function*() {
      assert.isFalse(yield* sharesMainRenderer(nestedFrame("a", undefined)))
    }))
})
