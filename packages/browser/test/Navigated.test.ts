import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Model from "../src/internal/model.ts"
import * as Navigated from "../src/internal/navigated.ts"
import type * as PageNavigation from "../src/PageNavigation.ts"
import type * as Target from "../src/Target.ts"

describe("whether a frame left during a navigation that got nowhere", () => {
  const frame = "frame" as Target.NavigableId

  // The round trip waits for the frame's parent, which a busy one delays
  const asked = Effect.fnUntraced(function*(outcome: Model.NavigationOutcome) {
    let settled = 0
    const model = {
      adapter: { settled: () => Effect.sync(() => void settled++) }
    } as unknown as Model.Model
    const page = {
      id: "page" as Target.NavigableId,
      state: { get: Effect.succeed({ frames: [{ id: frame }] }) }
    } as unknown as Model.PageEntry
    const left = yield* Navigated.left(model, page, frame, outcome)
    return { left, settled }
  })

  const unrelated: ReadonlyArray<Model.NavigationOutcome> = [
    { _tag: "NoContent", status: 204, response: Option.none() },
    { _tag: "Download", download: Option.none() },
    { _tag: "NoOp", reason: "javascriptNonString" }
  ]
  for (const outcome of unrelated) {
    it.effect(`asks the browser nothing after ${outcome._tag}, which a removal can't cause`, () =>
      Effect.gen(function*() {
        assert.deepStrictEqual(yield* asked(outcome), { left: false, settled: 0 })
      }))
  }

  const possible: ReadonlyArray<Model.NavigationOutcome> = [
    { _tag: "Failed", error: "canceled", errorDocument: Option.none() },
    { _tag: "Superseded", by: "next" as PageNavigation.Id },
    { _tag: "Canceled", reason: "unloading" }
  ]
  for (const outcome of possible) {
    it.effect(`brings in what the browser sent after ${outcome._tag}`, () =>
      Effect.gen(function*() {
        assert.deepStrictEqual(yield* asked(outcome), { left: false, settled: 1 })
      }))
  }
})
