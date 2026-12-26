/** The host's side of the storage read that the integration checks run in a page. */
import { assert, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type * as Target from "../src/Target.ts"
import * as StorageLeft from "./integration/storageLeft.ts"

const answering = (value: string) =>
  StorageLeft.readRealm(
    () => Effect.succeed({ _tag: "Value" as const, value: { type: "string" as const, value } }),
    "realm-1" as Target.RealmId
  )

const counts = (localStorage: unknown) =>
  JSON.stringify({ origin: "https://example.test", localStorage, databases: 0, registrations: 0 })

for (
  const [answer, text] of [
    ["text that isn't JSON", "{\"origin\":\"https://example.test\",\"localStorage\":undefined}"],
    ["a count that's missing", counts(undefined)],
    ["a count that isn't a number", counts("1")],
    ["a count that isn't whole", counts(0.5)],
    ["no object", "null"]
  ] as const
) {
  it.effect(`leaves a realm unread where it answers with ${answer}`, () =>
    Effect.gen(function*() {
      assert.isUndefined(yield* answering(text))
    }))
}

it.effect("names what a realm's answer holds", () =>
  Effect.gen(function*() {
    assert.deepStrictEqual(yield* answering(counts(1)), {
      origin: "https://example.test",
      found: ["1 localStorage item(s) on https://example.test"]
    })
  }))
