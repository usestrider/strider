/** A page awaiting its scripts-off confirmation must not escape through another event channel. */
import { assert, it } from "@effect/vitest"
import { Download, type Page, Popup, type Target, type Url, type UserContext } from "@usestrider/browser"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as DownloadImpl from "../src/internal/download.ts"
import * as Fold from "../src/internal/fold.ts"
import * as Handles from "../src/internal/handles.ts"
import type * as Model from "../src/internal/model.ts"
import type * as Runtime from "../src/internal/runtime.ts"

const setup = Effect.fnUntraced(function*() {
  const fold = yield* Fold.make({ release: () => Effect.void })
  const capabilities = yield* SubscriptionRef.make({ entries: [] })
  const runtime = {
    model: { ...fold, adapter: { capabilities } },
    observed: (entry: Model.PageEntry) => {
      const page = {} as Page.Page
      Handles.registerPage(page, { runtime, entry, grant: Option.none() })
      return page
    },
    download: (entry: Model.DownloadEntry) => DownloadImpl.make(runtime, entry)
  } as unknown as Runtime.Runtime
  const contextId = "context" as UserContext.Id
  const openerId = "opener" as Target.NavigableId
  const popupId = "popup" as Target.NavigableId
  yield* fold.sink({
    _tag: "PageAdded",
    page: openerId,
    context: contextId,
    kind: "tab",
    origin: { _tag: "Created" },
    url: "about:blank" as Url.Url
  })
  const opener = runtime.observed(Option.getOrThrow(fold.page(openerId)))
  const contextEntry = yield* fold.context(contextId, false)
  const context = {} as UserContext.UserContext
  Handles.registerContext(context, { runtime, entry: contextEntry, grant: Option.none() })
  const add = fold.sink({
    _tag: "PageAdded",
    page: popupId,
    context: contextId,
    kind: "popup",
    origin: { _tag: "Opened", opener: Option.some(openerId) },
    url: "https://example.test/download" as Url.Url,
    held: true
  })
  return { fold, opener, context, contextEntry, popupId, add }
})

it.effect("holds a new page's download events until its scripts-off confirmation", () =>
  Effect.gen(function*() {
    const { fold, context, contextEntry, popupId, add } = yield* setup()
    yield* add
    assert.isFalse(contextEntry.state.getUnsafe().pages.some((page) => page.id === popupId))
    yield* fold.sink({
      _tag: "DownloadStarted",
      download: "download" as Download.Id,
      page: popupId,
      url: "https://example.test/download" as Url.Url,
      suggestedFilename: "download.txt"
    })
    const history = yield* Download.history(context)
    const leaked = history.entries.map((download) => Handles.page(download.page).entry.id)
    assert.deepStrictEqual(leaked, [], "Download.page must not expose the unconfirmed page")
  }))

it.effect("fails a popup wait with the switch defect when its held page fails confirmation", () =>
  Effect.gen(function*() {
    const { fold, opener, popupId, add } = yield* setup()
    const popup = yield* Popup.next(opener)
    const waiting = yield* popup.pipe(Effect.forkChild)
    yield* add
    yield* fold.sink({
      _tag: "PageInitializationFailed",
      page: popupId,
      description: "BrowsingContext.allowJavascript on popup read back true"
    })
    for (let i = 0; i < 10; i++) yield* Effect.yieldNow
    const result = waiting.pollUnsafe()
    assert.isDefined(result, "the failed confirmation must settle the popup wait")
    if (result !== undefined) {
      assert.isTrue(Exit.isFailure(result))
      if (Exit.isFailure(result)) {
        assert.isTrue(Cause.hasDies(result.cause))
        assert.include(String(Cause.squash(result.cause)), "BrowsingContext.allowJavascript")
      }
    }
  }))
