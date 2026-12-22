/**
 * `Popup.opener`: the page that opened a popup, `None` for a page no page opened or once its opener closed, and the
 * opener still after it crashed. First on `Browser.layerTest`, then on the fold driven with facts directly, for the
 * orders the fake can't play: a popup added after its opener crashed still gives it, and a popup's model entry,
 * live or ended, keeps no reference to its opener once the opener closed or its context ended.
 */
import { assert, describe, it } from "@effect/vitest"
import { Browser, type Page, Popup, Target, type Url, type UserContext } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { TestClock } from "effect/testing"
import * as Fold from "../src/internal/fold.ts"
import * as Handles from "../src/internal/handles.ts"
import type * as Model from "../src/internal/model.ts"
import type * as Runtime from "../src/internal/runtime.ts"

const openPopup = Effect.fnUntraced(function*() {
  const page = yield* Browser.newPage()
  const popups = yield* Popup.next(page)
  yield* TestClock.adjust("10 millis")
  return { page, popup: yield* popups }
})

describe("Popup.opener", () => {
  it.effect("gives None after a crashed opener's context is removed", () =>
    Effect.scoped(Effect.gen(function*() {
      const scope = yield* Scope.make()
      const { page, popup } = yield* openPopup().pipe(Scope.provide(scope))
      yield* TestClock.adjust("10 millis")
      assert.strictEqual((yield* page.closed)._tag, "PageCrashed")
      assert(Option.isSome(yield* Popup.opener(popup)))
      yield* Scope.close(scope, Exit.void)
      assert.strictEqual((yield* page.context.closed)._tag, "UserContextRemoved")
      assert(Option.isNone(yield* Popup.opener(popup)))
    })).pipe(Effect.provide(Browser.layerTest("-popup-crash"))))

  it.effect("gives the page that opened a popup", () =>
    Effect.scoped(Effect.gen(function*() {
      const { page, popup } = yield* openPopup()
      const opener = yield* Popup.opener(popup)
      assert(Option.isSome(opener))
      assert.strictEqual(opener.value.id, page.id)
    })).pipe(Effect.provide(Browser.layerTest("-popup"))))

  it.effect("gives None for a page no page opened", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      assert(Option.isNone(yield* Popup.opener(page)))
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("gives None once the opener closed", () =>
    Effect.scoped(Effect.gen(function*() {
      const { page, popup } = yield* openPopup()
      yield* page.close()
      assert(Option.isNone(yield* Popup.opener(popup)))
    })).pipe(Effect.provide(Browser.layerTest("-popup"))))

  it.effect("still gives the opener after it crashed", () =>
    Effect.scoped(Effect.gen(function*() {
      const { page, popup } = yield* openPopup()
      yield* TestClock.adjust("10 millis")
      assert.strictEqual((yield* page.closed)._tag, "PageCrashed")
      const opener = yield* Popup.opener(popup)
      assert(Option.isSome(opener))
      assert.strictEqual(opener.value.id, page.id)
      assert.strictEqual((yield* opener.value.closed)._tag, "PageCrashed")
    })).pipe(Effect.provide(Browser.layerTest("-popup-crash"))))
})

// The fold driven with facts directly, for orders the fake's script can't play
const folded = Effect.fnUntraced(function*() {
  // The pages a closed owner released, in order
  const released: Array<Target.NavigableId> = []
  const fold = yield* Fold.make({ release: (page) => Effect.sync(() => released.push(page.id)) })
  const capabilities = yield* SubscriptionRef.make({ entries: [] })
  const runtime = {
    model: { ...fold, adapter: { capabilities } },
    observed: (entry: Model.PageEntry) => {
      const page = {} as Page.Page
      Handles.registerPage(page, { runtime, entry, grant: Option.none() })
      return page
    }
  } as unknown as Runtime.Runtime
  const contextId = "context" as UserContext.Id
  const openerId = "opener" as Target.NavigableId
  const popupId = "popup" as Target.NavigableId
  const addOpener = fold.sink({
    _tag: "PageAdded",
    page: openerId,
    context: contextId,
    kind: "tab",
    origin: { _tag: "Created" },
    url: "about:blank" as Url.Url
  })
  const addPopupFrom = (id: Target.NavigableId, page = popupId, held = false) =>
    fold.sink({
      _tag: "PageAdded",
      page,
      held,
      context: contextId,
      kind: "popup",
      origin: { _tag: "Opened", opener: Option.some(id) },
      url: "about:blank" as Url.Url
    })
  const end = (id: Target.NavigableId, reason: Target.CloseReason) =>
    fold.sink({ _tag: "NavigableRemoved", navigable: id, reason, evidence: "test" })
  const removeContext = fold.sink({ _tag: "UserContextRemoved", context: contextId })
  const entry = (id: Target.NavigableId) => Option.getOrThrow(fold.page(id))
  const frameId = "opener-frame" as Target.NavigableId
  const addFrame = fold.sink({ _tag: "FrameAdded", frame: frameId, parent: openerId, page: openerId })
  return {
    fold,
    runtime,
    openerId,
    popupId,
    frameId,
    addFrame,
    addOpener,
    addPopup: addPopupFrom(openerId),
    addPopupFrom,
    end,
    removeContext,
    entry,
    released
  }
})

// Whether the popup's entry still reaches the opener's: through `opener` itself, or one object it holds
const references = (popup: Model.PageEntry, opener: Model.PageEntry): boolean => {
  const held: unknown = popup.opener
  if (held === opener) return true
  return typeof held === "object" && held !== null && Object.values(held).some((value) => value === opener)
}

describe("Popup.opener, folded from facts", () => {
  it.effect("gives an opener that crashed before the popup was added", () =>
    Effect.gen(function*() {
      const { addOpener, addPopup, end, entry, openerId, popupId, runtime } = yield* folded()
      yield* addOpener
      yield* end(openerId, new Target.PageCrashed({}))
      yield* addPopup
      const opener = yield* Popup.opener(runtime.observed(entry(popupId)))
      assert(Option.isSome(opener), "a crashed opener is still given while its context lives")
      // The handles `folded` makes carry only their model entry
      const given = Handles.page(opener.value).entry
      assert.strictEqual(given.id, openerId)
      assert.strictEqual((yield* Deferred.await(given.closed))._tag, "PageCrashed")
    }))

  it.effect("names the frame's page after its crash removed its frames deepest first", () =>
    Effect.gen(function*() {
      const { addFrame, addOpener, addPopupFrom, end, entry, frameId, openerId, popupId, runtime } = yield* folded()
      yield* addOpener
      yield* addFrame
      const crashed = new Target.PageCrashed({})
      yield* end(frameId, crashed)
      yield* end(openerId, crashed)
      yield* addPopupFrom(frameId)
      const opener = yield* Popup.opener(runtime.observed(entry(popupId)))
      assert(Option.isSome(opener), "the popup lost the page of its crashed opener frame")
      assert.strictEqual(Handles.page(opener.value).entry.id, openerId)
    }))

  it.effect("owns an already linked popup when newPage records its opener's scope", () =>
    Effect.gen(function*() {
      const { addOpener, addPopup, entry, fold, openerId, popupId } = yield* folded()
      const scope = yield* Effect.scope
      yield* addPopup
      yield* addOpener
      const opener = entry(openerId)
      const popup = entry(popupId)
      assert.strictEqual(popup.opener?.page, opener)
      // newPage receives the created page's id before it can record its acquiring scope.
      yield* fold.own(opener, scope)
      assert.strictEqual(Option.getOrUndefined(popup.state.getUnsafe().owner), scope)
    }))

  it.effect("owns a popup opened before newPage records its opener's scope, and releases it once", () =>
    Effect.gen(function*() {
      const { addOpener, addPopup, entry, fold, openerId, popupId, released } = yield* folded()
      const scope = yield* Scope.make()
      yield* addOpener
      yield* addPopup
      const popup = entry(popupId)
      assert.strictEqual(popup.opener?.page, entry(openerId))
      assert(Option.isNone(popup.state.getUnsafe().owner))
      yield* fold.own(entry(openerId), scope)
      assert.strictEqual(Option.getOrUndefined(popup.state.getUnsafe().owner), scope)
      // The release is added to the scope by a fiber the fold forks
      yield* Effect.yieldNow
      yield* Scope.close(scope, Exit.void)
      assert.deepStrictEqual(released, [popupId])
    }))

  it.effect("inherits its opener's owner when the opening frame is reported after the popup", () =>
    Effect.gen(function*() {
      const { addFrame, addOpener, addPopupFrom, entry, fold, frameId, openerId, popupId } = yield* folded()
      yield* addOpener
      const owner = yield* Effect.scope
      yield* fold.own(entry(openerId), owner)
      yield* addPopupFrom(frameId)
      yield* addFrame
      const popup = entry(popupId)
      assert.strictEqual(popup.opener?.page, entry(openerId))
      assert.strictEqual(Option.getOrUndefined(popup.state.getUnsafe().owner), owner)
    }))

  it.effect("publishes a held popup on the live opener resolved before PageReady", () =>
    Effect.gen(function*() {
      const { addFrame, addOpener, addPopupFrom, entry, fold, frameId, openerId, popupId } = yield* folded()
      yield* addOpener
      yield* addPopupFrom(frameId, popupId, true)
      yield* addFrame
      const opener = entry(openerId)
      assert.strictEqual(entry(popupId).opener?.page, opener)
      assert.isEmpty(opener.events.popup.entries)
      yield* fold.sink({ _tag: "PageReady", page: popupId })
      assert.deepStrictEqual(opener.events.popup.entries.map((event) => event.value.page.id), [popupId])
    }))

  it.effect("owns a popup opened by a popup while the first popup's opener was unresolved", () =>
    Effect.gen(function*() {
      const { addFrame, addOpener, addPopupFrom, entry, fold, frameId, openerId, popupId } = yield* folded()
      const child = "child-popup" as Target.NavigableId
      const scope = yield* Effect.scope
      yield* addOpener
      yield* fold.own(entry(openerId), scope)
      yield* addPopupFrom(frameId)
      yield* addPopupFrom(popupId, child)
      yield* addFrame
      assert.strictEqual(Option.getOrUndefined(entry(popupId).state.getUnsafe().owner), scope)
      assert.strictEqual(Option.getOrUndefined(entry(child).state.getUnsafe().owner), scope)
    }))

  it.effect("keeps no reference to an opener that closed normally", () =>
    Effect.gen(function*() {
      const { addOpener, addPopup, end, entry, openerId, popupId, runtime } = yield* folded()
      yield* addOpener
      yield* addPopup
      const opener = entry(openerId)
      const popup = Handles.page(runtime.observed(entry(popupId))).entry
      assert(references(popup, opener))
      yield* end(openerId, new Target.PageClosed({ by: "command" }))
      assert.isFalse(references(popup, opener), "the popup still holds its closed opener's entry")
    }))

  it.effect("keeps no reference in an ended popup to an opener that closed normally after it", () =>
    Effect.gen(function*() {
      const { addOpener, addPopup, end, entry, openerId, popupId, runtime } = yield* folded()
      yield* addOpener
      yield* addPopup
      const opener = entry(openerId)
      const popup = Handles.page(runtime.observed(entry(popupId))).entry
      yield* end(popupId, new Target.PageClosed({ by: "command" }))
      yield* end(openerId, new Target.PageClosed({ by: "command" }))
      assert.isFalse(references(popup, opener), "the ended popup still holds its closed opener's entry")
    }))

  it.effect("keeps no reference to a crashed opener once its context is removed", () =>
    Effect.gen(function*() {
      const { addOpener, addPopup, end, entry, openerId, popupId, removeContext, runtime } = yield* folded()
      yield* addOpener
      yield* addPopup
      const opener = entry(openerId)
      const popup = Handles.page(runtime.observed(entry(popupId))).entry
      yield* end(openerId, new Target.PageCrashed({}))
      assert(references(popup, opener), "a crashed opener stays readable while its context lives")
      yield* removeContext
      assert.isFalse(references(popup, opener), "the popup still holds its crashed opener's entry")
    }))
})
