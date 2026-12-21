/** The hint of an event wait that times out: what it waited for, and what it missed. */
import { assert, describe, it } from "@effect/vitest"
import {
  AutoResolution,
  Browser,
  BrowserWorker,
  ConsoleMessage,
  Deadline,
  Diagnostics,
  Dialog,
  DialogClose,
  NetworkConnection,
  NetworkRequest,
  NetworkRequestEnd,
  Operation,
  PageLifecycle,
  PageNavigation,
  UncaughtException
} from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as Events from "../src/internal/events.ts"
import * as Redaction from "../src/internal/redaction.ts"
import type * as Page from "../src/Page.ts"

const kind: Events.Kind<string, string> = { operation: "test.next", noun: "an event", deliver: (value) => value }
const channel = () => Events.make<string>({ _tag: "Browser" }, () => 10)

const hintOf = Effect.fnUntraced(function*<E>(wait: Effect.Effect<unknown, E>) {
  const error = yield* Effect.flip(wait)
  assert(Deadline.isTimeout(error))
  assert.strictEqual(error.phase, "waitingForEvent")
  return Option.getOrUndefined(error.hint)
})

describe("event wait hints", () => {
  it.live("name the event a wait was for when nothing matched", () =>
    Effect.scoped(Effect.gen(function*() {
      const wait = yield* Events.next<string, string, never, never>(kind, channel(), () => true, undefined).pipe(
        Deadline.within("20 millis")
      )
      assert.strictEqual(yield* hintOf(wait), "waited for an event")
    })))

  it.live("follow it with an event that came before the wait subscribed", () =>
    Effect.scoped(Effect.gen(function*() {
      const events = channel()
      Events.publish(events, "early")
      const wait = yield* Events.next<string, string, never, never>(kind, events, () => true, undefined).pipe(
        Deadline.within("20 millis")
      )
      assert.match(
        (yield* hintOf(wait)) ?? "",
        /^waited for an event; an event came \d+ ms before test\.next subscribed; call test\.next before the action that causes it$/
      )
    })))

  it.live("name a module's event and its filter", () =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      const all = yield* ConsoleMessage.next(page).pipe(Deadline.within("20 millis"))
      assert.strictEqual(yield* hintOf(all), "waited for a console message")
      const filtered = yield* ConsoleMessage.next(page, { level: "error", text: "boom" }).pipe(
        Deadline.within("20 millis")
      )
      assert.strictEqual(
        yield* hintOf(filtered),
        "waited for a console message at level error, whose text contains \"boom\""
      )
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.live("does not diagnose an earlier event from a frame the predicate excludes", () =>
    Effect.scoped(Effect.gen(function*() {
      const events = Events.make<{ readonly frame: string }>({ _tag: "Browser" }, () => 10)
      Events.publish(events, { frame: "other-frame" })
      const wait = yield* Events.next(
        {
          operation: "PageNavigation.next",
          noun: "a navigation",
          deliver: (value: { readonly frame: string }) => value
        },
        events,
        () => true,
        (event) => Effect.succeed(event.frame === "wanted-frame")
      ).pipe(Deadline.within("20 millis"))
      const hint = (yield* hintOf(wait)) ?? ""
      assert.match(
        hint,
        /^waited for a navigation, which a predicate also had to accept; a navigation the filter accepted, which the predicate wasn't checked against, came \d+ ms before PageNavigation\.next subscribed; if it was the one waited for, call PageNavigation\.next before the action that causes it$/
      )
      assert.notInclude(hint, "matched")
    })))

  for (const preset of ["strict", "local"] as const) {
    it.live(`formats the NetworkRequest URL filter under ${preset}`, () =>
      Effect.scoped(Effect.gen(function*() {
        const pattern = "https://example.test/api?token=filter-query-marker#filter-fragment-marker"
        const page = yield* Browser.newPage()
        const wait = yield* NetworkRequest.next(page, { url: pattern }).pipe(
          Deadline.within("20 millis"),
          Diagnostics.withPreset(preset)
        )
        const error = yield* Effect.flip(wait)
        assert(Deadline.isTimeout(error))
        assert.strictEqual(error.phase, "waitingForEvent")
        const hint = Option.getOrThrow(error.hint)
        assert.include(hint, "whose URL matches")
        assert.include(error.message, hint)
        const strictMessage = Redaction.errorMessage(error, error.message, "strict")
        const localMessage = Redaction.errorMessage(error, error.message, "local")
        assert.include(strictMessage, "whose URL matches")
        assert.notMatch(strictMessage, /filter-query-marker|filter-fragment-marker/)
        assert.include(localMessage, pattern)
        if (preset === "local") assert.include(hint, pattern)
        else assert.notMatch(hint, /filter-query-marker|filter-fragment-marker/)

        const adopted = yield* Effect.flip(Operation.named("observe request")(wait))
        assert(Deadline.isTimeout(adopted))
        assert.strictEqual(adopted.operation, "observe request")
        assert.include(Redaction.errorMessage(adopted, adopted.message, "local"), pattern)
        assert.notMatch(
          Redaction.errorMessage(adopted, adopted.message, "strict"),
          /filter-query-marker|filter-fragment-marker/
        )
      })).pipe(Effect.provide(Browser.layerTest(""))))
  }

  const filteredWaits: ReadonlyArray<
    {
      readonly name: string
      readonly next: (page: Page.Page) => Effect.Effect<Effect.Effect<unknown, unknown>, unknown, Scope.Scope>
      readonly text: string
    }
  > = [
    {
      name: "Dialog kind",
      next: (page: Page.Page) => Dialog.next(page, { kind: "Prompt" }),
      text: "Prompt"
    },
    {
      name: "BrowserWorker URL",
      next: (page: Page.Page) => BrowserWorker.next(page, { url: "**/worker.js" }),
      text: "**/worker.js"
    },
    {
      name: "PageNavigation URL",
      next: (page: Page.Page) => PageNavigation.next(page, { url: "**/destination" }),
      text: "**/destination"
    },
    {
      name: "NetworkConnection URL",
      next: (page: Page.Page) => NetworkConnection.next(page, { url: "**/socket" }),
      text: "**/socket"
    },
    {
      name: "NetworkRequestEnd URL",
      next: (page: Page.Page) => NetworkRequestEnd.next(page, { url: "**/api" }),
      text: "**/api"
    },
    {
      name: "UncaughtException message",
      next: (page: Page.Page) => UncaughtException.next(page, { message: "missing setting" }),
      text: "missing setting"
    },
    {
      name: "PageLifecycle event",
      next: (page: Page.Page) => PageLifecycle.next(page, { events: "Loaded" }),
      text: "Loaded"
    },
    {
      name: "DialogClose decider",
      next: (page: Page.Page) => DialogClose.next(page, { decidedBy: "Outside" }),
      text: "Outside"
    },
    {
      name: "AutoResolution subject",
      next: (page: Page.Page) => AutoResolution.next(page, { subject: "PausedRequest" }),
      text: "PausedRequest"
    }
  ]
  for (const test of filteredWaits) {
    it.live(`describes the ${test.name} filter`, () =>
      Effect.scoped(Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const wait = yield* test.next(page).pipe(Deadline.within("20 millis"), Diagnostics.withPreset("local"))
        assert.include((yield* hintOf(wait)) ?? "", test.text)
      })).pipe(Effect.provide(Browser.layerTest(""))))
  }
})
