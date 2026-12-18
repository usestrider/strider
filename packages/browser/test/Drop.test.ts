/** Drop failures preserve the typed action contract and dispatch evidence. */
import { assert, it } from "@effect/vitest"
import { Browser, Deadline, FileInput, type Target } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { vi } from "vitest"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as Evaluation from "../src/internal/evaluation.ts"
import * as Execution from "../src/internal/execution.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Runtime from "../src/internal/runtime.ts"

for (
  const scenario of [
    "missing collector",
    "missing upload collector",
    "unexpected drop result",
    "unexpected bigint drop result",
    "unexpected opaque drop result",
    "unanswered data drop",
    "unanswered file drop",
    "unanswered data drop, at the operation's deadline",
    "unanswered file drop, at the operation's deadline"
  ] as const
) {
  it.live(`Locator.drop: ${scenario}`, () => {
    let dispatched = 0
    const document = "drop-document" as Target.DocumentId
    const routed: Runtime.Routed = { document, hops: [] }
    const connection = BrowserImpl.layer((sink) =>
      Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
        ...adapter,
        realm: () => Effect.succeed("drop-realm" as Target.RealmId),
        evaluate: (_realm, call) => {
          if (call.functionDeclaration.includes("function dropCollected")) {
            dispatched++
            if (scenario === "unexpected bigint drop result") {
              return Effect.succeed({ _tag: "Value", value: { type: "bigint", value: "1" } })
            }
            if (scenario === "unexpected opaque drop result") {
              return Effect.succeed({ _tag: "Value", value: { type: "object", handle: "opaque" as Adapter.HandleId } })
            }
            if (scenario.startsWith("unexpected")) {
              return Effect.succeed({ _tag: "Value", value: { type: "undefined" } })
            }
            return Effect.never
          }
          return Effect.succeed({
            _tag: "Value",
            value: call.result === "handle" && !scenario.startsWith("missing")
              ? { type: "object", handle: "collector" as Adapter.HandleId }
              : { type: "undefined" }
          })
        }
      })))
    )
    return Effect.scoped(Effect.gen(function*() {
      const ready = vi.spyOn(Execution.ordinary, "action").mockReturnValue(Effect.succeed({
        routed,
        response: {
          _tag: "Ready",
          element: "zone",
          scrolled: false,
          point: null,
          draggable: false,
          checked: null,
          fill: null,
          selected: null
        }
      }))
      const element = vi.spyOn(Runtime, "elementOrNavigating").mockReturnValue(Effect.succeed({
        _tag: "Found",
        routed,
        node: { document, binding: "zone" }
      }))
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          ready.mockRestore()
          element.mockRestore()
        })
      )
      // The drop's own wait for its reply and the operation's wait end at one instant, and either may end first.
      // Here the drop's call is sent and never ends on its own, so the operation's wait always ends it.
      if (scenario.endsWith("at the operation's deadline")) {
        const call = Evaluation.call
        const unbounded = vi.spyOn(Evaluation, "call").mockImplementation((runtime, options) =>
          options.functionDeclaration.includes("function dropCollected")
            ? Effect.suspend(() => {
              dispatched++
              options.dispatch?.markSent()
              return Effect.never
            })
            : call(runtime, options)
        )
        yield* Effect.addFinalizer(() => Effect.sync(() => unbounded.mockRestore()))
      }
      const page = yield* Browser.newPage()
      const action = scenario === "missing upload collector"
        ? page.locator("#zone").setInputFiles(FileInput.bytes("large.txt", "text/plain", new Uint8Array(65_537)))
        : page.locator("#zone").drop(
          scenario.startsWith("unanswered data drop") || scenario.startsWith("unexpected")
            ? { data: { "text/plain": "hello" } }
            : { files: FileInput.bytes("hello.txt", "text/plain", new TextEncoder().encode("hello")) }
        )
      const result = yield* action.pipe(Deadline.within("200 millis"), Effect.result)
      assert.strictEqual(result._tag, "Failure", "an unexpected backend reply must not make the drop succeed")
      if (result._tag !== "Failure") return
      const error = result.failure
      if (scenario.startsWith("unexpected")) {
        assert.strictEqual(dispatched, 1)
        assert.strictEqual(error._tag, "LocatorError")
        if (error._tag === "LocatorError") {
          assert.strictEqual(error.reason._tag, "BackendFailure")
          if (error.reason._tag === "BackendFailure") {
            assert.strictEqual(error.reason.kind, "IncompatibleResponse")
            assert.strictEqual(error.reason.method, "Locator.drop")
          }
          assert.notStrictEqual(error.diagnostics.dispatch._tag, "NotSent")
        }
        return
      }
      if (scenario.startsWith("missing")) {
        assert.strictEqual(error._tag, "LocatorError")
        if (scenario === "missing upload collector" && error._tag === "LocatorError") {
          assert.strictEqual(error.reason._tag, "InvalidInput")
        }
        if (scenario === "missing collector" && error._tag === "LocatorError") {
          assert.strictEqual(error.reason._tag, "BackendFailure")
          if (error.reason._tag === "BackendFailure") {
            assert.strictEqual(error.reason.kind, "IncompatibleResponse")
            assert.strictEqual(error.reason.method, "Locator.drop")
          }
        }
        assert.strictEqual(dispatched, 0)
      } else {
        assert.strictEqual(dispatched, 1)
        assert.strictEqual(error._tag, "Timeout")
        if (error._tag === "Timeout") {
          assert.strictEqual(error.phase, "dispatchedUnconfirmed")
          assert.include(Option.getOrElse(error.hint, () => ""), "drop's events may have been sent")
        }
      }
    })).pipe(Effect.provide(connection))
  })
}

it.live("Locator.dragTo: an unexpected synthetic drag result fails typed, keeping its dispatch evidence", () => {
  let dispatched = 0
  const document = "drag-document" as Target.DocumentId
  const routed: Runtime.Routed = { document, hops: [] }
  const connection = BrowserImpl.layer((sink) =>
    Fake.connect([], {
      info: new Browser.Info(Fake.info),
      capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
    })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
      ...adapter,
      realm: () => Effect.succeed("drag-realm" as Target.RealmId),
      evaluate: (_realm, call) => {
        if (call.functionDeclaration.includes("\"dragstart\"")) dispatched++
        return Effect.succeed({ _tag: "Value", value: { type: "undefined" } })
      }
    })))
  )
  return Effect.scoped(Effect.gen(function*() {
    const ready = vi.spyOn(Execution.ordinary, "action").mockReturnValue(Effect.succeed({
      routed,
      response: {
        _tag: "Ready",
        element: "card",
        scrolled: false,
        point: { x: 10, y: 10 },
        draggable: true,
        checked: null,
        fill: null,
        selected: null
      }
    }))
    const element = vi.spyOn(Runtime, "elementOrNavigating").mockReturnValue(Effect.succeed({
      _tag: "Found",
      routed,
      node: { document, binding: "card" }
    }))
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        ready.mockRestore()
        element.mockRestore()
      })
    )
    const page = yield* Browser.newPage()
    const error = yield* page.locator("#card").dragTo(page.locator("#bin"), { html: "synthetic" }).pipe(
      Deadline.within("200 millis"),
      Effect.flip
    )
    assert.strictEqual(dispatched, 1)
    assert.strictEqual(error._tag, "LocatorError")
    if (error._tag !== "LocatorError") return
    assert.strictEqual(error.reason._tag, "BackendFailure")
    if (error.reason._tag === "BackendFailure") {
      assert.strictEqual(error.reason.kind, "IncompatibleResponse")
      assert.strictEqual(error.reason.method, "Locator.dragTo")
    }
    assert.notStrictEqual(error.diagnostics.dispatch._tag, "NotSent")
  })).pipe(Effect.provide(connection))
})
