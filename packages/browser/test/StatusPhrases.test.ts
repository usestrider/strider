import { assert, it } from "@effect/vitest"
import * as StatusPhrases from "../src/internal/statusPhrases.ts"

it("keeps the registered phrase for the obsolete status 510", () => {
  assert.strictEqual(StatusPhrases.of(510), "Not Extended")
})
