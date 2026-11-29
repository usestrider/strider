/** Drop failures preserve the typed action contract and dispatch evidence. */
import { assert, it } from "@effect/vitest"
import { Browser, Deadline, FileInput, Target } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { vi } from "vitest"
import * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as Execution from "../src/internal/execution.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Runtime from "../src/internal/runtime.ts"

for (
  const scenario of [
    "missing collector",
    "missing upload collector",
    "unanswered data drop",
    "unanswered file drop"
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
      const element = vi.spyOn(Runtime, "element").mockReturnValue(Effect.succeed({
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
      const page = yield* Browser.newPage()
      const action = scenario === "missing upload collector"
        ? page.locator("#zone").setInputFiles(FileInput.bytes("large.txt", "text/plain", new Uint8Array(65_537)))
        : page.locator("#zone").drop(
          scenario === "unanswered data drop"
            ? { data: { "text/plain": "hello" } }
            : { files: FileInput.bytes("hello.txt", "text/plain", new TextEncoder().encode("hello")) }
        )
      const error = yield* action.pipe(Deadline.within("200 millis"), Effect.flip)
      if (scenario.startsWith("missing")) {
        assert.strictEqual(error._tag, "LocatorError")
        if (scenario === "missing upload collector" && error._tag === "LocatorError") {
          assert.strictEqual(error.reason._tag, "InvalidInput")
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
