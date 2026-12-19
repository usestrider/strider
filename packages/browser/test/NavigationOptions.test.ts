/** Navigation options validate `waitUntil`, `referrerPolicy`, and `accept` before contacting the browser. */
import { assert, describe, it } from "@effect/vitest"
import {
  Browser,
  Deadline,
  Diagnostics,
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
import * as Schema from "effect/Schema"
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
  it("exports schemas that round-trip supported load states and referrer policies", () => {
    const decodeLoadState = Schema.decodeUnknownSync(PageNavigation.LoadState)
    const encodeLoadState = Schema.encodeSync(PageNavigation.LoadState)
    for (const state of ["commit", "domContentLoaded", "load"] as const) {
      assert.strictEqual(encodeLoadState(decodeLoadState(state)), state)
    }
    assert.isTrue(Option.isNone(Schema.decodeUnknownOption(PageNavigation.LoadState)("networkidle2")))

    const decodeReferrerPolicy = Schema.decodeUnknownSync(Page.ReferrerPolicy)
    const encodeReferrerPolicy = Schema.encodeSync(Page.ReferrerPolicy)
    for (const policy of ["no-referrer", "origin", "strict-origin-when-cross-origin", "unsafe-url"] as const) {
      assert.strictEqual(encodeReferrerPolicy(decodeReferrerPolicy(policy)), policy)
    }
    assert.isTrue(Option.isNone(Schema.decodeUnknownOption(Page.ReferrerPolicy)("never")))
  })

  it.effect("page.goto rejects malformed load states, including circular values", () => {
    const { counts, layer } = makeBackend()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const circular: { self?: unknown } = {}
      circular.self = circular
      for (const value of [null, 1, Symbol("load"), 1n, circular]) {
        const waitUntil = value as unknown as PageNavigation.LoadState
        const exit = yield* Effect.exit(page.goto("https://example.test/", { waitUntil }))
        assertPageInvalidInput(exit, "waitUntil")
      }
      assertNoCalls(counts)
    })).pipe(Effect.provide(layer))
  })

  it.effect("page and frame goto reject non-array accept and non-string referer", () => {
    const { counts, layer } = makeBackend()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const frame = yield* page.frameById(page.id)
      const url = "https://example.test/"
      const malformed = [
        ["accept", { accept: "download" }],
        ["referer", { referer: new URL(url) }],
        ["referer", { referer: Symbol("referer") }]
      ] as const
      for (const [input, options] of malformed) {
        const supplied = options as unknown as Page.GotoOptions
        assertPageInvalidInput(yield* Effect.exit(page.goto(url, supplied)), input)
        assertFrameInvalidInput(yield* Effect.exit(frame.goto(url, supplied)), input)
      }
      assertFrameInvalidInput(yield* Effect.exit(frame.goto(url, { accept: invalidAccept })), "accept")
      assertFrameInvalidInput(
        yield* Effect.exit(frame.goto(url, { referrerPolicy: invalidReferrerPolicy })),
        "referrerPolicy"
      )
      assertNoCalls(counts)
    })).pipe(Effect.provide(layer))
  })

  it.effect("page and frame operations reject non-object options", () => {
    const { counts, layer } = makeBackend()
    return Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const frame = yield* page.frameById(page.id)
      const url = "https://example.test/"
      for (const value of [null, 42, []]) {
        const options = value as unknown as Page.GotoOptions
        assertPageInvalidInput(yield* Effect.exit(page.goto(url, options)), "options")
        assertPageInvalidInput(yield* Effect.exit(page.reload(options)), "options")
        assertPageInvalidInput(yield* Effect.exit(page.back(options)), "options")
        assertPageInvalidInput(yield* Effect.exit(page.forward(options)), "options")
        assertPageInvalidInput(yield* Effect.exit(page.setContent("", options)), "options")
        assertFrameInvalidInput(yield* Effect.exit(frame.goto(url, options)), "options")
        const exit = yield* Effect.exit(Expect.toHaveURL(page, url, options))
        assert(Exit.isFailure(exit) && Exit.hasDies(exit))
        assert.instanceOf(Cause.squash(exit.cause), Error)
        assert.include(String(Cause.squash(exit.cause)), "options")
      }
      assertNoCalls(counts)
    })).pipe(Effect.provide(layer))
  })

  it.effect("PageNavigation.next reports malformed filters and load states through its effect", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const malformed = [
        ["filter", null],
        ["filter", []],
        ["filter", 42],
        ["filter.waitUntil", { waitUntil: Symbol("load") }],
        ["filter.waitUntil", { waitUntil: 1n }]
      ] as const
      for (const [input, filter] of malformed) {
        const exit = yield* Effect.exit(PageNavigation.next(page, filter as unknown as PageNavigation.NextFilter))
        assert(Exit.isFailure(exit))
        const error = Cause.squash(exit.cause)
        assert(Subscription.isSubscriptionError(error))
        assert.deepInclude(error.reason, { _tag: "InvalidInput", input })
      }
    })).pipe(Effect.provide(Browser.layerTest(""))))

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

  it.effect("PageNavigation.stream and history ignore a waitUntil their filter doesn't declare", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      // Only `next` waits for readiness; `stream` and `history` take a `Filter`, which has no `waitUntil`
      const filter = { waitUntil: invalidWaitUntil } as unknown as PageNavigation.Filter
      const stream = yield* Effect.exit(PageNavigation.stream(page, filter))
      assert(Exit.isSuccess(stream), `PageNavigation.stream: ${String(stream)}`)
      const history = yield* Effect.exit(PageNavigation.history(page, filter))
      assert(Exit.isSuccess(history), `PageNavigation.history: ${String(history)}`)
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("PageNavigation.stream and history accept legacy filter shapes and still validate URLs", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      for (const value of [null, [], 42]) {
        const filter = value as unknown as PageNavigation.Filter
        const stream = yield* Effect.exit(PageNavigation.stream(page, filter))
        assert(Exit.isSuccess(stream), `PageNavigation.stream with ${JSON.stringify(value)}: ${String(stream)}`)
        const history = yield* Effect.exit(PageNavigation.history(page, filter))
        assert(Exit.isSuccess(history), `PageNavigation.history with ${JSON.stringify(value)}: ${String(history)}`)
      }
      const invalidUrl = Object.assign([], { url: null }) as unknown as PageNavigation.Filter
      const stream = yield* Effect.exit(PageNavigation.stream(page, invalidUrl))
      const history = yield* Effect.exit(PageNavigation.history(page, invalidUrl))
      for (const exit of [stream, history]) {
        assert(Exit.isFailure<unknown, Subscription.SubscriptionError>(exit))
        const error = Cause.squash(exit.cause)
        assert(Subscription.isSubscriptionError(error))
        assert.deepInclude(error.reason, { _tag: "InvalidInput", input: "filter.url" })
      }
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("a URL string passed as options or filter isn't echoed under the strict preset", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const frame = yield* page.frameById(page.id)
      const secret = "https://user:hunter2@example.test/login?token=s3cr3t#frag"
      const message = (exit: Exit.Exit<unknown, unknown>) => {
        assert(Exit.isFailure(exit), `expected a failure, got ${String(exit)}`)
        return (Cause.squash(exit.cause) as Error).message
      }
      const messages = [
        message(yield* Effect.exit(page.goto("https://example.test/", secret as unknown as Page.GotoOptions))),
        message(yield* Effect.exit(frame.goto("https://example.test/", secret as unknown as Page.GotoOptions))),
        message(yield* Effect.exit(PageNavigation.next(page, secret as unknown as PageNavigation.NextFilter)))
      ]
      for (const text of messages) {
        assert.include(text, "Invalid")
        for (const leaked of ["hunter2", "s3cr3t", "#frag"]) assert.notInclude(text, leaked)
      }
    })).pipe(Effect.provide(Browser.layerTest(""))))

  const marker = "private-option-marker"
  const privateOptionCases = [
    ["waitUntil", marker, "\"commit\" or \"domContentLoaded\" or \"load\"", "a string"],
    ["referrerPolicy", Symbol(marker), "\"no-referrer\"", "a symbol"],
    ["accept", [marker], "an array of \"download\" or \"noContent\"", "an array"]
  ] as const
  for (const [input, value, expected, shape] of privateOptionCases) {
    it.effect(`invalid ${input} reports the received type or shape under both presets`, () =>
      Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        for (const preset of ["strict", "local"] as const) {
          const options = { [input]: value } as Page.GotoOptions
          const error = yield* page.goto("https://example.test/", options).pipe(
            Diagnostics.withPreset(preset),
            Effect.flip
          )
          assert(Page.isPageError(error))
          assert(error.reason._tag === "InvalidInput")
          assert.strictEqual(error.reason.input, input)
          assert.include(error.reason.expected, expected)
          assert.notInclude(error.message, marker)
          assert.strictEqual(error.reason.hint, `received ${shape}`)
        }
      })).pipe(Effect.provide(Browser.layerTest(""))))
  }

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
