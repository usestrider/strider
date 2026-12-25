/**
 * A round that its iframe blocks: the frame's answer already holds the reason, and watching the iframe for a change
 * must end in time for the failure to say it.
 */
import { assert, describe, it } from "@effect/vitest"
import { Browser, Deadline, Expect, type PageNavigation, Target, type Url } from "@usestrider/browser"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as TestClock from "effect/testing/TestClock"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Engine from "../src/internal/engine.ts"
import * as Fake from "../src/internal/fake.ts"

const mainDocument = Target.DocumentId.make("main-doc")
const childDocument = Target.DocumentId.make("child-doc")

const json = (value: unknown) => ({ _tag: "Value", value: { type: "string", value: JSON.stringify(value) } }) as const

/**
 * A page with one iframe, shown and inert as given. The frame answers each check with the next of `answers`, the last
 * one from then on, and the last one's first answer comes 600 ms late, as one does when the engine is still being
 * loaded.
 */
const harness = Effect.fnUntraced(function*(iframe: {
  readonly shown: Engine.FrameShown
  readonly inert: Engine.NotReady | null
}, ...answers: readonly [Engine.Response, ...Array<Engine.Response>]) {
  const clock = BrowserClock.fromClock(yield* Effect.service(Clock.Clock))
  const asked = yield* Deferred.make<void>()
  let emit!: (fact: Adapter.Fact) => Effect.Effect<void>
  let answered = 0
  const layer = BrowserImpl.layer((sink) =>
    Fake.connect([], {
      info: new Browser.Info(Fake.info),
      capabilities: new Browser.CapabilitySet({ entries: [...Fake.capabilities] })
    })(sink).pipe(Effect.map((fake): Adapter.AdapterConnection => {
      emit = sink
      return {
        ...fake,
        realm: (document, world) =>
          Effect.succeed(Target.RealmId.make(`${document}:${world._tag === "Main" ? "main" : world.name}`)),
        contentFrame: () => Effect.succeedSome(Target.NavigableId.make("child")),
        evaluate: Effect.fnUntraced(function*(realm, call) {
          if (call.functionDeclaration === Engine.install) {
            return { _tag: "Value", value: { type: "string", value: "installed" } } as const
          }
          if (call.functionDeclaration === Engine.element) {
            return {
              _tag: "Value",
              value: {
                type: "array",
                value: [
                  { type: "node", node: { document: mainDocument, binding: "iframe" } },
                  { type: "string", value: "iframe-identity" },
                  { type: "string", value: iframe.shown },
                  iframe.inert === null
                    ? { type: "null" }
                    : { type: "string", value: JSON.stringify(iframe.inert) }
                ]
              }
            } as const
          }
          const argument = call.arguments[0]
          assert(argument?._tag === "Value" && argument.value.type === "string")
          const request = JSON.parse(argument.value.value) as Engine.Request
          if (request.op === "frameVisibility") {
            // The iframe never changes: the watch lasts as long as it is given, and its answer takes a moment to come back
            yield* BrowserClock.timeoutOption(request.cap + 10)(Effect.never)
            return json({ _tag: "FrameVisibility", changed: false })
          }
          assert(realm.startsWith(childDocument), realm)
          const index = answered++
          if (index === answers.length - 1) {
            yield* Deferred.succeed(asked, undefined)
            yield* BrowserClock.timeoutOption(600)(Effect.never)
          }
          return json(answers[Math.min(index, answers.length - 1)])
        })
      }
    }))
  )
  const run = Effect.fnUntraced(
    function*<A, E>(operation: (page: Effect.Success<ReturnType<typeof Browser.newPage>>) => Effect.Effect<A, E>) {
      const page = yield* Browser.newPage()
      const child = Target.NavigableId.make("child")
      yield* emit({ _tag: "FrameAdded", frame: child, parent: page.id, page: page.id })
      const navigation = "loaded" as PageNavigation.Id
      yield* emit({
        _tag: "DocumentCommitted",
        navigable: child,
        document: childDocument,
        url: "https://example.com/child" as Url.Url,
        origin: "https://example.com",
        name: Option.none(),
        createdBy: { _tag: "Navigation", navigation },
        replaced: Option.none(),
        evidence: "test"
      })
      yield* emit({
        _tag: "NavigationEnded",
        navigation,
        outcome: { _tag: "Committed", document: childDocument, response: Option.none() },
        evidence: "test"
      })
      const fiber = yield* operation(page).pipe(Deadline.within("1 second"), Effect.flip, Effect.forkScoped)
      yield* Deferred.await(asked)
      yield* TestClock.adjust("2 seconds")
      return yield* Fiber.join(fiber)
    },
    Effect.scoped,
    Effect.provide(layer),
    Effect.provideService(BrowserClock.CurrentClock, clock)
  )
  return run
})

const tags = (error: unknown) => {
  assert(Deadline.isTimeout(error), String(error))
  return error.history.map((entry) => (entry.value as { readonly _tag: string })._tag)
}

const notReady = (reason: Engine.NotReady): Engine.Response => ({
  _tag: "NotReady",
  reason,
  history: [reason],
  scrolled: false,
  checked: true
})

describe("a round its iframe blocks", () => {
  it.effect("says an inert iframe's action is inert when the frame answers late", () =>
    Effect.gen(function*() {
      const run = yield* harness(
        { shown: "visible", inert: { _tag: "Inert", by: "iframe" } },
        notReady({ _tag: "Inert", by: "" })
      )
      const error = yield* run((page) => page.frame(page.locator("iframe")).locator("button").click())
      assert.include(tags(error), "Inert", String(error))
    }))

  it.effect("says a hidden iframe's action isn't visible when the frame answers late", () =>
    Effect.gen(function*() {
      const run = yield* harness({ shown: "hidden", inert: null }, notReady({ _tag: "NotVisible" }))
      const error = yield* run((page) => page.frame(page.locator("iframe")).locator("button").click())
      assert.include(tags(error), "NotVisible", String(error))
    }))

  it.effect("says what a hidden iframe's expectation last saw when the frame answers late", () =>
    Effect.gen(function*() {
      // An expectation samples once before it watches the iframe, so the late answer is the watched round's
      const expected = (matches: number): Engine.Response => ({
        _tag: "Expected",
        passed: false,
        observed: { matches, visible: 0 },
        changed: false
      })
      const run = yield* harness({ shown: "hidden", inert: null }, expected(0), expected(1))
      const error = yield* run((page) => page.frame(page.locator("iframe")).locator("button").pipe(Expect.toBeVisible))
      assert(Expect.isExpectationFailed(error), String(error))
      assert.deepStrictEqual(error.history.map((entry) => entry.value), [
        { matches: 0, visible: 0 },
        { matches: 1, visible: 0 }
      ])
    }))
})
