/** When a trace's capture of a document gives up: once a navigation to a new document is under way in its frame. */
import { assert, describe, it } from "@effect/vitest"
import { type PageNavigation, Target, type Url, type UserContext } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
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
  const start = (navigation: string, initiatedAs: Adapter.InitiatedAs, navigable = page, sameDocument = false) =>
    fold.sink({
      _tag: "NavigationStarted",
      navigation: navigation as PageNavigation.Id,
      navigable,
      url: "https://example.com/next" as Url.Url,
      initiatedAs,
      sameDocument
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
  return { start, end, navigating, fold, entry }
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
      yield* start("back", "traversal")
      assert.isTrue(yield* navigating(page))
      yield* end("back")
      assert.isFalse(yield* navigating(page))
    }))

  it.effect("doesn't hold for a navigation within the document", () =>
    Effect.gen(function*() {
      const { navigating, start } = yield* setup()
      yield* start("fragment", "fragment", page, true)
      yield* start("pushed", "historyApi", page, true)
      yield* start("back", "traversal", page, true)
      assert.isFalse(yield* navigating(page))
    }))

  it.effect("emits the current pending navigation to a new state subscriber", () =>
    Effect.gen(function*() {
      const { entry, start } = yield* setup()
      yield* start("pending", "crossDocument")
      const state = Option.getOrThrow(yield* Stream.runHead(entry.state.changes))
      assert.isTrue(Capture.navigating(state, page, page))
    }))

  it.effect("forgets pending navigations when a frame is detached", () =>
    Effect.gen(function*() {
      const { entry, fold, start } = yield* setup()
      yield* fold.sink({ _tag: "FrameAdded", frame, parent: page, page })
      yield* start("pending", "crossDocument", frame)
      yield* fold.sink({
        _tag: "NavigableRemoved",
        navigable: frame,
        reason: new Target.FrameDetached({}),
        evidence: "test"
      })
      assert.deepStrictEqual((yield* entry.state.get).navigating, [])
    }))

  it.effect("publishes a pending navigation's end as it forgets it when its frame is detached", () =>
    Effect.gen(function*() {
      const { entry, fold, start } = yield* setup()
      yield* fold.sink({ _tag: "FrameAdded", frame, parent: page, page })
      yield* start("pending", "crossDocument", frame)
      assert.deepStrictEqual((yield* entry.state.get).navigating.map((each) => each.navigation), ["pending"])
      yield* fold.sink({
        _tag: "NavigableRemoved",
        navigable: frame,
        reason: new Target.FrameDetached({}),
        evidence: "test"
      })
      assert.deepStrictEqual(
        entry.events.navigation.entries.map(({ value }) => [value.navigation, value.frame, value.outcome]),
        [["pending" as PageNavigation.Id, frame, { _tag: "FrameRemoved" }]]
      )
      assert.deepStrictEqual((yield* entry.state.get).navigating, [])
    }))

  it.effect("forgets pending navigations when the page closes", () =>
    Effect.gen(function*() {
      const { entry, fold, start } = yield* setup()
      yield* start("pending", "crossDocument")
      yield* fold.sink({
        _tag: "NavigableRemoved",
        navigable: page,
        reason: new Target.PageClosed({ by: "command" }),
        evidence: "test"
      })
      assert.deepStrictEqual((yield* entry.state.get).navigating, [])
    }))

  it.effect("clears a completed navigation after other pages exceed the navigation history limit", () =>
    Effect.gen(function*() {
      const { end, fold, navigating, start } = yield* setup()
      yield* start("oldest", "crossDocument")
      // Pending navigations on separate pages can outnumber the fold's retained navigation records.
      for (let index = 0; index < 256; index++) {
        const other = `other-${index}` as Target.NavigableId
        yield* fold.sink({
          _tag: "PageAdded",
          page: other,
          context: "context" as UserContext.Id,
          kind: "tab",
          origin: { _tag: "Created" },
          url: "about:blank" as Url.Url
        })
        yield* start(`pending-${index}`, "crossDocument", other)
      }
      yield* end("oldest")
      assert.isFalse(yield* navigating(page))
    }))
})
