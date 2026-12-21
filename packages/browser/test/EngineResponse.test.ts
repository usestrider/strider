/**
 * The engine's answers are decoded, not cast: where the engine shares the page's world (stock WebKit), a page's
 * script can answer in its place, and what isn't an answer the engine gives fails rather than reaching L1.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Engine from "../src/internal/engine.ts"

describe("Engine.decodeResponse", () => {
  it.effect("decodes an answer the engine gives", () =>
    Effect.gen(function*() {
      const response = yield* Engine.decodeResponse(
        JSON.stringify({
          _tag: "NotReady",
          reason: { _tag: "Covered", by: "div.toast" },
          history: [],
          scrolled: false,
          checked: true
        })
      )
      assert.deepStrictEqual(response, {
        _tag: "NotReady",
        reason: { _tag: "Covered", by: "div.toast" },
        history: [],
        scrolled: false,
        checked: true
      })
    }))

  it.effect("decodes every normalized query kind and preserves exact role names", () =>
    Effect.gen(function*() {
      const matcher = { _tag: "String", value: "Save", exact: true } as const
      const candidates: Array<Extract<Engine.Response, { _tag: "Normalized" }>["steps"]> = [
        [{ _tag: "TestId", matcher, attribute: "data-testid" }],
        [{ _tag: "Role", role: "button", name: matcher, description: null, includeHidden: false }],
        [{ _tag: "Role", role: "button", name: null, description: null, includeHidden: false }],
        ...(["Label", "Placeholder", "AltText", "Title", "Text"] as const).map((_tag) => [{ _tag, matcher }]),
        [{ _tag: "Css", selector: "#save" }],
        [{ _tag: "Css", selector: "b" }, { _tag: "Nth", index: 1 }]
      ]
      for (const steps of candidates) {
        const answer = { _tag: "Normalized", steps } as const
        assert.deepStrictEqual(yield* Engine.decodeResponse(JSON.stringify(answer)), answer)
      }
      const inexact = yield* Effect.exit(Engine.decodeResponse(JSON.stringify({
        _tag: "Normalized",
        steps: [{
          _tag: "Role",
          role: "button",
          name: { ...matcher, exact: false },
          includeHidden: false
        }]
      })))
      assert.isTrue(Exit.isFailure(inexact))
    }))

  it.effect("rejects malformed steps in a normalized locator", () =>
    Effect.gen(function*() {
      const valid = yield* Engine.decodeResponse(JSON.stringify({
        _tag: "Normalized",
        steps: [{ _tag: "Css", selector: "button" }, { _tag: "Nth", index: 0 }]
      }))
      assert.strictEqual(valid._tag, "Normalized")
      for (const steps of [[null], [{ _tag: "Css", selector: 42 }], [{ _tag: "UnknownStep" }]]) {
        const forged = yield* Effect.exit(Engine.decodeResponse(JSON.stringify({ _tag: "Normalized", steps })))
        assert.isTrue(Exit.isFailure(forged))
      }
    }))

  it.effect("fails on one it doesn't, and on text that isn't JSON", () =>
    Effect.gen(function*() {
      // A forged `Ready` without the action point's fields
      const forged = yield* Effect.exit(Engine.decodeResponse(JSON.stringify({ _tag: "Ready", element: "button" })))
      assert.isTrue(Exit.isFailure(forged))
      const unknown = yield* Effect.exit(Engine.decodeResponse(JSON.stringify({ _tag: "Clicked" })))
      assert.isTrue(Exit.isFailure(unknown))
      const text = yield* Effect.exit(Engine.decodeResponse("not json"))
      assert.isTrue(Exit.isFailure(text))
    }))
})
