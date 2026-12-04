/** When a trace's capture of a document gives up: once a navigation to a new document is under way in its frame. */
import { assert, describe, it } from "@effect/vitest"
import type { PageNavigation, Target, Url, UserContext } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Capture from "../src/internal/capture.ts"
import * as Fold from "../src/internal/fold.ts"

const page = "page" as Target.NavigableId
const frame = "frame" as Target.NavigableId

const setup = Effect.fnUntraced(function*() {
  const fold = yield* Fold.make({ release: () => Effect.void })
  yield* fold.sink({
    _tag: "PageAdded",
    page,
    context: "context" as UserContext.Id,
    kind: "tab",
    origin: { _tag: "Created" },
    url: "about:blank" as Url.Url
  })
  const entry = Option.getOrThrow(fold.page(page))
  const start = (navigation: string, initiatedAs: Adapter.InitiatedAs) =>
    fold.sink({
      _tag: "NavigationStarted",
      navigation: navigation as PageNavigation.Id,
      navigable: page,
      url: "https://example.com/next" as Url.Url,
      initiatedAs
    })
  const end = (navigation: string) =>
    fold.sink({
      _tag: "NavigationEnded",
      navigation: navigation as PageNavigation.Id,
      outcome: { _tag: "Committed", document: `${navigation}.document` as Target.DocumentId, response: Option.none() },
      evidence: "test"
    })
  const navigating = (at: Target.NavigableId) =>
    Effect.map(entry.state.get, (state) => Capture.navigating(state, page, at))
  return { start, end, navigating }
})

describe("a capture's frame being replaced", () => {
  it.effect("holds from a navigation to a new document's start to its end, in the main frame and its frames", () =>
    Effect.gen(function*() {
      const { end, navigating, start } = yield* setup()
      assert.isFalse(yield* navigating(page))
      yield* start("next", "crossDocument")
      assert.isTrue(yield* navigating(page))
      // The main frame's navigation replaces every frame's document
      assert.isTrue(yield* navigating(frame))
      yield* end("next")
      assert.isFalse(yield* navigating(page))
      yield* start("reloaded", "reload")
      assert.isTrue(yield* navigating(page))
      yield* end("reloaded")
      assert.isFalse(yield* navigating(page))
    }))

  it.effect("doesn't hold for a navigation within the document", () =>
    Effect.gen(function*() {
      const { navigating, start } = yield* setup()
      yield* start("fragment", "fragment")
      yield* start("pushed", "historyApi")
      assert.isFalse(yield* navigating(page))
    }))
})
