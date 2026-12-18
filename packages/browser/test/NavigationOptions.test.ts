/** Navigation options validate `waitUntil`, `referrerPolicy`, and `accept` before contacting the browser. */
import { assert, describe, it } from "@effect/vitest"
import {
  Browser,
  Deadline,
  Expect,
  Frame,
  Page,
  PageNavigation,
  Subscription,
  Target,
  type Url
} from "@usestrider/browser"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as Fake from "../src/internal/fake.ts"

const invalidWaitUntil = "networkidle2" as unknown as PageNavigation.LoadState
const invalidReferrerPolicy = "never" as unknown as Page.ReferrerPolicy
const invalidAccept = ["redirect"] as unknown as Page.GotoOptions["accept"]

interface CallCounts {
  navigate: number
  reload: number
  traverse: number
  evaluate: number
}

const makeBackend = (capabilities: ReadonlyArray<Browser.CapabilityEntry> = []) => {
  const counts: CallCounts = { navigate: 0, reload: 0, traverse: 0, evaluate: 0 }
  let emitFact: ((fact: Adapter.Fact) => Effect.Effect<void>) | undefined
  const layer = BrowserImpl.layer((sink) =>
    Fake.connect([], {
      info: new Browser.Info(Fake.info),
      capabilities: new Browser.CapabilitySet({ entries: [...Fake.capabilities, ...capabilities] })
    })(sink).pipe(Effect.map((fake): Adapter.AdapterConnection => {
      emitFact = sink
      return {
        ...fake,
        navigate: (id, url, options) => {
          counts.navigate++
          return fake.navigate(id, url, options)
        },
        reload: (id, options) => {
          counts.reload++
          return fake.reload(id, options)
        },
        traverse: (id, delta) => {
          counts.traverse++
          return fake.traverse(id, delta)
        },
        realm: (document) => Effect.succeed(Target.RealmId.make(`test-realm:${document}`)),
        evaluate: () => {
          counts.evaluate++
          return Effect.succeed({ _tag: "Value" as const, value: { type: "undefined" as const } })
        }
      }
    }))
  )
  const emit = (fact: Adapter.Fact) =>
    Effect.suspend(() => emitFact === undefined ? Effect.die("backend not connected") : emitFact(fact))
  return { layer, counts, emit }
}

const assertNoCalls = (counts: CallCounts) => {
  assert.deepStrictEqual(counts, { navigate: 0, reload: 0, traverse: 0, evaluate: 0 })
}

const assertPageInvalidInput = (exit: Exit.Exit<unknown, unknown>, input: string) => {
  assert(Exit.isFailure(exit), `expected PageError(${input}), got ${String(exit)}`)
  const error = Cause.squash(exit.cause)
  assert(Page.isPageError(error), String(error))
  assert.deepInclude(error.reason, { _tag: "InvalidInput", input })
  assert.include(error.message, input)
}

const assertFrameInvalidInput = (exit: Exit.Exit<unknown, unknown>, input: string) => {
  assert(Exit.isFailure(exit), `expected FrameError(${input}), got ${String(exit)}`)
  const error = Cause.squash(exit.cause)
  assert(Frame.isFrameError(error), String(error))
  assert.deepInclude(error.reason, { _tag: "InvalidInput", input })
  assert.include(error.message, input)
}

const addChildFrame = Effect.fnUntraced(function*(
  emit: (fact: Adapter.Fact) => Effect.Effect<void>,
  page: Page.Page,
  child: Target.NavigableId
) {
  yield* emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
  yield* emit({
    _tag: "DocumentCommitted",
    navigable: child,
    document: `doc:${child}` as Target.DocumentId,
    url: "https://example.test/child" as Url.Url,
    origin: "https://example.test",
    name: Option.none(),
    createdBy: { _tag: "InitialBlank" },
    replaced: Option.none(),
    evidence: "test: child frame"
  })
  return yield* page.frameById(child)
})

describe("Navigation options validation", () => {
  it.effect("page.goto rejects unknown waitUntil without calling the adapter", () => {
    const { counts, layer } = makeBackend()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const exit = yield* Effect.exit(page.goto("https://example.test/", { waitUntil: invalidWaitUntil }))
      assertPageInvalidInput(exit, "waitUntil")
      assertNoCalls(counts)
    })).pipe(Effect.provide(layer))
  })

  it.effect("page.goto rejects unknown referrerPolicy without calling the adapter", () => {
    const { counts, layer } = makeBackend()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const exit = yield* Effect.exit(page.goto("https://example.test/", { referrerPolicy: invalidReferrerPolicy }))
      assertPageInvalidInput(exit, "referrerPolicy")
      assertNoCalls(counts)
    })).pipe(Effect.provide(layer))
  })

  it.effect("page.goto rejects unknown accept values without calling the adapter", () => {
    const { counts, layer } = makeBackend()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const exit = yield* Effect.exit(page.goto("https://example.test/", { accept: invalidAccept }))
      assertPageInvalidInput(exit, "accept")
      assertNoCalls(counts)
    })).pipe(Effect.provide(layer))
  })

  it.effect("frame.goto rejects unknown waitUntil on a top frame without calling the adapter", () => {
    const { counts, layer } = makeBackend()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const top = yield* page.frameById(page.id)
      const exit = yield* Effect.exit(top.goto("https://example.test/", { waitUntil: invalidWaitUntil }))
      assertFrameInvalidInput(exit, "waitUntil")
      assertNoCalls(counts)
    })).pipe(Effect.provide(layer))
  })

  it.effect("frame.goto rejects unknown waitUntil on a child frame without calling the adapter", () => {
    const { counts, emit, layer } = makeBackend()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const child = yield* addChildFrame(emit, page, "child-frame" as Target.NavigableId)
      const exit = yield* Effect.exit(child.goto("https://example.test/next", { waitUntil: invalidWaitUntil }))
      assertFrameInvalidInput(exit, "waitUntil")
      assertNoCalls(counts)
    })).pipe(Effect.provide(layer))
  })

  it.effect(
    "frame.goto rejects unknown waitUntil with InvalidInput before frames.readiness Unsupported on a child frame",
    () => {
      const { counts, emit, layer } = makeBackend([
        {
          name: "frames.readiness",
          status: "unsupported",
          evidence: "test",
          limitations: ["child frame readiness is unsupported"]
        }
      ])
      return Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const child = yield* addChildFrame(emit, page, "child-frame-unsupported" as Target.NavigableId)
        const exit = yield* Effect.exit(child.goto("https://example.test/next", { waitUntil: invalidWaitUntil }))
        assertFrameInvalidInput(exit, "waitUntil")
        assertNoCalls(counts)
      })).pipe(Effect.provide(layer))
    }
  )

  it.effect("page.reload rejects unknown waitUntil without calling the adapter", () => {
    const { counts, layer } = makeBackend()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const exit = yield* Effect.exit(page.reload({ waitUntil: invalidWaitUntil }))
      assertPageInvalidInput(exit, "waitUntil")
      assertNoCalls(counts)
    })).pipe(Effect.provide(layer))
  })

  it.effect("page.back rejects unknown waitUntil without calling the adapter", () => {
    const { counts, layer } = makeBackend()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const exit = yield* Effect.exit(page.back({ waitUntil: invalidWaitUntil }))
      assertPageInvalidInput(exit, "waitUntil")
      assertNoCalls(counts)
    })).pipe(Effect.provide(layer))
  })

  it.effect("page.forward rejects unknown waitUntil without calling the adapter", () => {
    const { counts, layer } = makeBackend()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const exit = yield* Effect.exit(page.forward({ waitUntil: invalidWaitUntil }))
      assertPageInvalidInput(exit, "waitUntil")
      assertNoCalls(counts)
    })).pipe(Effect.provide(layer))
  })

  it.effect("page.setContent rejects unknown waitUntil without calling the adapter", () => {
    const { counts, layer } = makeBackend()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const exit = yield* Effect.exit(page.setContent("<p>hello</p>", { waitUntil: invalidWaitUntil }))
      assertPageInvalidInput(exit, "waitUntil")
      assertNoCalls(counts)
    })).pipe(Effect.provide(layer))
  })

  it.effect("PageNavigation.next rejects unknown waitUntil with SubscriptionError(InvalidInput)", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const exit = yield* Effect.exit(PageNavigation.next(page, { waitUntil: invalidWaitUntil }))
      assert(Exit.isFailure(exit), `expected SubscriptionError(filter.waitUntil), got ${String(exit)}`)
      const error = Cause.squash(exit.cause)
      assert(Subscription.isSubscriptionError(error), String(error))
      assert.deepInclude(error.reason, { _tag: "InvalidInput", input: "filter.waitUntil" })
      assert.include(error.message, "waitUntil")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.live("Expect.toHaveURL dies with an error naming waitUntil on unknown waitUntil", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const exit = yield* Expect.toHaveURL(page, /example/, { waitUntil: invalidWaitUntil }).pipe(
        Deadline.within("100 millis"),
        Effect.exit
      )
      assert(Exit.isFailure(exit) && Exit.hasDies(exit), `expected die, got ${String(exit)}`)
      const defect = Cause.squash(exit.cause)
      assert.instanceOf(defect, Error)
      assert.include(defect.message, "waitUntil")
    })).pipe(Effect.provide(Browser.layerTest(""))))
})
