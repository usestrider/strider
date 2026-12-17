import { assert, describe, it } from "@effect/vitest"
import * as Serialization from "../src/internal/serialization.ts"

const refusedAt = (value: unknown) => {
  try {
    Serialization.toRemote(value, "args[0]")
  } catch (error) {
    assert.instanceOf(error, Serialization.Unserializable)
    return (error as Serialization.Unserializable).path
  }
  assert.fail("the argument crossed")
}

const refusal = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    assert.instanceOf(error, Serialization.Unserializable)
    return error
  }
  return assert.fail("expected the value to be refused")
}

describe("Serialization", () => {
  it("refuses a function or symbol anywhere inside an argument, at its path", () => {
    assert.strictEqual(refusedAt({ cb: () => 1 }), "args[0].cb")
    assert.strictEqual(refusedAt({ nested: { s: Symbol("s") } }), "args[0].nested.s")
    assert.strictEqual(refusedAt([1, () => 1]), "args[0][1]")
    assert.strictEqual(refusedAt(new Map([["k", () => 1]])), "args[0].get(k)")
    assert.strictEqual(refusedAt(new Set([1, Symbol("s")])), "args[0].<set 1>")
    assert.strictEqual(refusedAt([{ list: [new Set([() => 1])] }]), "args[0][0].list[0].<set 0>")
  })

  it("leaves functions and symbols out of a result's objects, maps and sets, and as undefined in its arrays", () => {
    assert.deepStrictEqual(
      Serialization.result({ keep: 1, cb: () => 1, s: Symbol("s") }),
      { type: "object", value: [["keep", { type: "number", value: 1 }]] }
    )
    assert.deepStrictEqual(
      Serialization.result(new Map<string, unknown>([["a", 1], ["b", () => 1]])),
      { type: "map", value: [["a", { type: "number", value: 1 }]] }
    )
    assert.deepStrictEqual(
      Serialization.result(new Set([Symbol("s"), 2])),
      { type: "set", value: [{ type: "number", value: 2 }] }
    )
    assert.deepStrictEqual(
      Serialization.result([() => 1]),
      { type: "array", value: [{ type: "undefined" }] }
    )
  })
})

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
