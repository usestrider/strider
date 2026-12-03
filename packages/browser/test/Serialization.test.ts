import { assert, describe, it } from "@effect/vitest"
import * as Serialization from "../src/internal/serialization.ts"

const refusal = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    assert.instanceOf(error, Serialization.Unserializable)
    return error
  }
  return assert.fail("expected the value to be refused")
}

describe("Serialization.fromRemote", () => {
  it("refuses an Error with the fix the type names", () => {
    const error = refusal(() => Serialization.fromRemote({ type: "error" }))
    assert.strictEqual(error.path, "result")
    assert.strictEqual(
      error.hint,
      "Errors don't cross by value; return { name, message, stack } yourself, or use evaluateHandle"
    )
  })

  it("names the path of a nested Error", () => {
    const error = refusal(() => Serialization.fromRemote({ type: "object", value: [["e", { type: "error" }]] }))
    assert.strictEqual(error.path, "result.e")
  })

  it("keeps the generic hint for other values", () => {
    const error = refusal(() => Serialization.fromRemote({ type: "weakmap" }))
    assert.strictEqual(error.hint, "A weakmap doesn't cross by value; use evaluateHandle")
  })
})
