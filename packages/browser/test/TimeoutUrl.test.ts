import { assert, describe, it } from "@effect/vitest"
import { Deadline, Diagnostics } from "@usestrider/browser"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Operation from "../src/internal/operation.ts"

const fields = {
  operation: "Test.wait",
  phase: "resolving" as const,
  budget: Duration.seconds(1),
  last: Option.none(),
  history: [],
  hint: Option.none(),
  diagnostics: new Diagnostics.Diagnostics({
    operationId: Diagnostics.OperationId.make("test"),
    dispatch: { _tag: "NotSent" },
    progress: [],
    lastObserved: Option.none(),
    cleanup: { _tag: "NotNeeded" }
  })
}

describe("Timeout URL compatibility", () => {
  it("keeps accepting constructor fields from before URLs were added", () => {
    const timeout = Reflect.construct(Deadline.Timeout, [fields]) as Deadline.Timeout
    assert.deepStrictEqual(timeout.url, Option.none())
    assert.strictEqual(timeout.message, "Test.wait timed out while resolving")
  })

  it("preserves the URL and message through the JSON codec", () => {
    const timeout = new Deadline.Timeout({ ...fields, url: Option.some("https://example.com/") })
    const codec = Schema.toCodecJson(Deadline.Timeout)
    const decoded = Schema.decodeSync(codec)(Schema.encodeSync(codec)(timeout))
    assert.deepStrictEqual(decoded.url, timeout.url)
    assert.strictEqual(decoded.message, timeout.message)
  })

  it("decodes a Timeout serialized before URLs were added, with no URL and its message unchanged", () => {
    const codec = Schema.toCodecJson(Deadline.Timeout)
    const encoded = Schema.encodeSync(codec)(new Deadline.Timeout({ ...fields, hint: Option.some("never found") }))
    const { url, ...earlier } = encoded as Record<string, unknown>
    assert.isDefined(url)
    const decoded = Schema.decodeUnknownSync(codec)(JSON.parse(JSON.stringify(earlier)))
    assert.isTrue(Deadline.isTimeout(decoded))
    assert.deepStrictEqual(decoded.url, Option.none())
    assert.strictEqual(decoded.message, "Test.wait timed out while resolving: never found")
  })

  it.effect("captures the opening preset before the body changes it", () =>
    Effect.gen(function*() {
      const record = yield* Operation.record
      return yield* Effect.sync(() => record.timeout(Option.none())).pipe(Diagnostics.withPreset("local"))
    }).pipe(
      Operation.named("Test.goto", { attributes: { "url.full": "https://user:secret@example.com/?token=abc#top" } }),
      Diagnostics.withPreset("strict"),
      Effect.tap((timeout) =>
        Effect.sync(() => {
          assert.deepStrictEqual(timeout.url, Option.some("https://example.com/?token=REDACTED"))
        })
      )
    ))
})
