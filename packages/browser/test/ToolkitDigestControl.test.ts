/** Shared contexts publish events for every tab; only explicitly controlled tabs enter this session's digest. */
import { assert, describe, it } from "@effect/vitest"
import { Browser, ConsoleMessage, Diagnostics, Target, UncaughtException } from "@usestrider/browser"
import { CapturePolicy } from "@usestrider/browser/ai"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { TestClock } from "effect/testing"
import * as Adapter from "../src/internal/adapter.ts"
import * as Events from "../src/internal/events.ts"
import * as Handles from "../src/internal/handles.ts"
import * as Toolkit from "../src/internal/toolkit.ts"
import { ToolFailure } from "../src/internal/tools.ts"

const digest = (session: Toolkit.Session) =>
  session.toolkit.handle("pages", {}).pipe(
    Effect.flatMap(Stream.runLast),
    Effect.map((last) => {
      const result = Option.getOrThrow(last).result
      if (result instanceof ToolFailure || !("sinceLast" in result)) return assert.fail("pages returned no digest")
      return result.sinceLast
    })
  )

describe("Shared-context digest control", () => {
  for (const preset of ["strict", "local"] as const) {
    it.effect(`formats a control mismatch and the open tabs under ${preset}`, () =>
      Effect.gen(function*() {
        const browser = yield* Browser.Browser
        const context = yield* Browser.newContext()
        const page = yield* context.newPage
        const openUrl = "https://example.test/open?token=open-tab-query-marker"
        const requestedUrl = "https://example.test/missing?token=requested-tab-query-marker"
        yield* page.goto(openUrl)
        const session = yield* Toolkit.makeSession({
          context,
          browser,
          secrets: {},
          capture: CapturePolicy.local,
          discoverContextPages: false
        })
        const last = yield* session.toolkit.handle("control", { url: requestedUrl }).pipe(
          Effect.flatMap(Stream.runLast),
          Diagnostics.withPreset(preset)
        )
        const result = Option.getOrThrow(last).result
        assert(result instanceof ToolFailure)
        assert.include(result.message, "No tab matched")
        assert.include(result.message, String(page.id))
        if (preset === "local") {
          assert.include(result.message, requestedUrl)
          assert.include(result.message, openUrl)
        } else {
          assert.notMatch(result.message, /requested-tab-query-marker|open-tab-query-marker/)
        }
      }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))
  }

  it.effect("reports page and worker events only between control and release", () =>
    Effect.gen(function*() {
      const browser = yield* Browser.Browser
      const context = yield* Browser.newContext()
      const page = yield* context.newPage
      const other = yield* context.newPage
      const session = yield* Toolkit.makeSession({
        context,
        browser,
        secrets: {},
        capture: CapturePolicy.local,
        discoverContextPages: false
      })
      const publish = (source: typeof page, label: string, worker = false) =>
        Effect.sync(() => {
          const entry = Handles.page(source).entry
          const origin: Target.EventOrigin = worker
            ? { _tag: "Worker", realm: Schema.decodeUnknownSync(Target.RealmId)("owned-worker") }
            : { _tag: "Page", page: source.id }
          const message = new ConsoleMessage.ConsoleMessage({
            level: "error",
            text: label,
            location: Option.none(),
            stackTrace: [],
            origin,
            frame: Option.none(),
            source: { _tag: "Page", method: "error" },
            timestamp: DateTime.makeUnsafe(0),
            at: Adapter.now()
          })
          const exception = new UncaughtException.UncaughtException({
            kind: "thrown",
            name: "Error",
            message: label,
            stack: Option.none(),
            stackTrace: [],
            location: Option.none(),
            origin,
            at: Adapter.now()
          })
          // Match fold.publish: the same event goes to the owning page and to its shared context.
          Events.publish(entry.events.console, message)
          Events.publish(entry.contextEntry.events.console, message)
          Events.publish(entry.events.exception, exception)
          Events.publish(entry.contextEntry.events.exception, exception)
        })
      yield* publish(page, "before-control")
      yield* TestClock.adjust("1 millis")
      assert.deepStrictEqual(yield* digest(session), [])
      yield* session.toolkit.handle("control", { tab: String(page.id), name: "remote" }).pipe(
        Effect.flatMap(Stream.runDrain)
      )
      yield* TestClock.adjust("1 millis")
      assert.deepStrictEqual(yield* digest(session), [], "control does not replay earlier messages")
      yield* publish(page, "during-control")
      yield* publish(page, "owned-worker-error", true)
      yield* publish(other, "uncontrolled-tab")
      yield* TestClock.adjust("1 millis")
      const during = yield* digest(session)
      assert.includeMembers(
        [...during],
        [
          "console error on remote: during-control",
          "uncaught Error: during-control on remote",
          "console error on a worker: owned-worker-error",
          "uncaught Error: owned-worker-error on a worker"
        ]
      )
      assert.isFalse(during.some((line) => line.includes("uncontrolled-tab")))
      yield* session.toolkit.handle("release", { page: "remote" }).pipe(Effect.flatMap(Stream.runDrain))
      yield* publish(page, "after-release")
      yield* publish(page, "released-worker", true)
      yield* TestClock.adjust("1 millis")
      assert.deepStrictEqual(yield* digest(session), [])
      assert.deepStrictEqual(yield* session.pages, [])
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest(""))))
})
