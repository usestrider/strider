import { assert, describe, it } from "@effect/vitest"
import type * as Adapter from "../src/internal/adapter.ts"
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
  it("carries array arguments by index even when a data property shadows Symbol.iterator", () => {
    const items = Object.assign([1, 2], { [Symbol.iterator]: 0 })
    assert.deepStrictEqual(Serialization.toRemote(items), Serialization.toRemote([1, 2]))
  })

  it("carries the indexed values of an array argument with a custom iterator", () => {
    const items = Object.assign([1, 2], { [Symbol.iterator]: Array.prototype.keys })
    assert.deepStrictEqual(Serialization.toRemote(items), Serialization.toRemote([1, 2]))
  })

  it("carries a sparse argument's empty slots as undefined", () => {
    assert.deepStrictEqual(Serialization.toRemote(new Array(2)), Serialization.toRemote([undefined, undefined]))
  })

  it("carries an array argument even when a data property shadows map", () => {
    assert.deepStrictEqual(Serialization.toRemote(Object.assign([1], { map: null })), Serialization.toRemote([1]))
  })

  it("carries a valid date even when data properties shadow its methods", () => {
    const date = Object.assign(new Date(0), { getTime: 0, toISOString: 0 })
    const expected: Adapter.RemoteValue = { type: "date", value: "1970-01-01T00:00:00.000Z" }
    assert.deepStrictEqual(Serialization.toRemote(date), expected)
    assert.deepStrictEqual(Serialization.result(date), expected)
  })

  it("refuses an invalid date even when data properties shadow its methods", () => {
    const date = Object.assign(new Date(NaN), { getTime: 0, toISOString: 0 })
    assert.strictEqual(refusedAt(date), "args[0]")
    assert.strictEqual(refusal(() => Serialization.result(date)).path, "result")
  })

  it("refuses a function or symbol anywhere inside an argument, at its path", () => {
    assert.strictEqual(refusedAt({ cb: () => 1 }), "args[0].cb")
    assert.strictEqual(refusedAt({ nested: { s: Symbol("s") } }), "args[0].nested.s")
    assert.strictEqual(refusedAt([1, () => 1]), "args[0][1]")
    assert.strictEqual(refusedAt(new Map([["k", () => 1]])), "args[0].get(k)")
    assert.strictEqual(refusedAt(new Set([1, Symbol("s")])), "args[0].<set 1>")
    assert.strictEqual(refusedAt([{ list: [new Set([() => 1])] }]), "args[0][0].list[0].<set 0>")
  })

  it("refuses a deeply nested argument before running out of stack", () => {
    let value: unknown = 0
    for (let i = 0; i < 5000; i++) value = { child: value }
    const error = refusal(() => Serialization.toRemote(value, "args[0]"))
    assert.match(error.path, /^args\[0\](\.child)+$/)
  })

  it("carries an argument nested 296 levels, and refuses the first object, array, map or set below that", () => {
    const within = (levels: number, leaf: unknown) => {
      let value = leaf
      for (let i = 0; i < levels; i++) value = { a: value }
      return value
    }
    for (const leaf of [0, new Date(0), /a/]) Serialization.toRemote(within(296, leaf), "args[0]")
    for (const leaf of [{}, [], new Map(), new Set()]) {
      Serialization.toRemote(within(295, leaf), "args[0]")
      const error = refusal(() => Serialization.toRemote(within(296, leaf), "args[0]"))
      assert.strictEqual(error.path, `args[0]${".a".repeat(296)}`)
      assert.match(error.hint, /pass less of it/)
    }
  })

  it("refuses an invalid date in an argument or a result, at its path", () => {
    const invalid = new Date(NaN)
    const cases: ReadonlyArray<readonly [unknown, string]> = [
      [invalid, ""],
      [{ list: [{ when: invalid }] }, ".list[0].when"],
      [new Set([invalid]), ".<set 0>"],
      [new Map([["when", invalid]]), ".get(when)"],
      [new Map([[invalid, 1]]), ".<key>"]
    ]
    for (const [value, path] of cases) {
      const argument = refusal(() => Serialization.toRemote(value, "args[0]"))
      assert.strictEqual(argument.path, `args[0]${path}`)
      assert.include(argument.hint, "invalid Date")
      const result = refusal(() => Serialization.result(value))
      assert.strictEqual(result.path, `result${path}`)
      assert.strictEqual(result.hint, argument.hint)
    }
  })

  it("carries a map key that has no string form, and names its entry without one", () => {
    const key = Object.create(null)
    const crossed: Adapter.RemoteValue = {
      type: "map",
      value: [[{ type: "object", value: [] }, { type: "number", value: 1 }]]
    }
    assert.deepStrictEqual(Serialization.toRemote(new Map([[key, 1]])), crossed)
    assert.deepStrictEqual(Serialization.result(new Map([[key, 1]])), crossed)
    assert.strictEqual(refusedAt(new Map([[key, () => 1]])), "args[0].get(…)")
    assert.strictEqual(refusedAt(new Map([[1, () => 1]])), "args[0].get(1)")
    assert.strictEqual(refusedAt(new Map([[null, () => 1]])), "args[0].get(null)")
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

describe("Serialization.fromRemote of a __proto__ key", () => {
  const object = (entries: ReadonlyArray<readonly [string, Adapter.RemoteValue]>): Adapter.RemoteValue => ({
    type: "object",
    value: entries
  })
  const admin = object([["isAdmin", { type: "boolean", value: true }]])

  const isData = (given: any) => {
    assert.deepStrictEqual(Object.keys(given), ["__proto__"])
    assert.strictEqual(Object.getPrototypeOf(given), Object.prototype)
    assert.isUndefined(given.isAdmin)
  }

  it("keeps a __proto__ key of a result as data", () => {
    const given = Serialization.fromRemote(object([["__proto__", admin]])) as any
    isData(given)
    assert.deepStrictEqual(Object.getOwnPropertyDescriptor(given, "__proto__"), {
      value: { isAdmin: true },
      enumerable: true,
      writable: true,
      configurable: true
    })
  })

  it("keeps a __proto__ key of an object nested in an array and a Map", () => {
    const value = object([["__proto__", admin]])
    const given = Serialization.fromRemote({
      type: "array",
      value: [value, { type: "map", value: [["entry", value]] }]
    }) as [unknown, Map<string, unknown>]
    isData(given[0])
    isData(given[1].get("entry"))
  })

  it("keeps a primitive value under a __proto__ key", () => {
    const given = Serialization.fromRemote(object([["__proto__", { type: "string", value: "data" }]])) as any
    assert.deepStrictEqual(Object.entries(given), [["__proto__", "data"]])
    assert.strictEqual(Object.getPrototypeOf(given), Object.prototype)
  })
})

describe("Serialization.fromRemote of an object in several places", () => {
  const one: Adapter.RemoteValue = { type: "number", value: 1 }
  const full: Adapter.RemoteValue = { type: "object", ref: 1, value: [["a", one]] }
  const again: Adapter.RemoteValue = { type: "object", ref: 1 }
  const decode = (value: Adapter.RemoteValue) => Serialization.fromRemote(value) as any

  it("gives one object for each place that refers to it, whatever contains it", () => {
    for (const type of ["object", "array", "map", "set"] as const) {
      const value = type === "object" || type === "map" ? [["a", one] as const] : [one]
      const [first, second] = decode({
        type: "array",
        value: [{ type, ref: 1, value } as Adapter.RemoteValue, { type, ref: 1 }]
      })
      assert.strictEqual(second, first)
    }
  })

  it("finds the contents wherever in the reply they are", () => {
    const later = decode({ type: "array", value: [again, full] })
    assert.deepStrictEqual(later, [{ a: 1 }, { a: 1 }])
    assert.strictEqual(later[0], later[1])
    // A map's entry whose value is a function is left out, and its key may hold the only contents
    const dropped = decode({
      type: "object",
      value: [["m", { type: "map", value: [[full, { type: "function" }]] }], ["y", again]]
    })
    assert.deepStrictEqual(dropped, { m: new Map(), y: { a: 1 } })
  })

  it("refuses as too deep an object the reply holds no contents of", () => {
    const error = refusal(() => decode({ type: "array", value: [again, again] }))
    assert.strictEqual(error.path, "result[0]")
    assert.include(error.hint, "nested deeper")
  })

  it("refuses a cycle through any container as one, at its path", () => {
    const back = (type: "object" | "array" | "map" | "set"): Adapter.RemoteValue => ({ type, ref: 1 })
    const cycles: ReadonlyArray<readonly [Adapter.RemoteValue, string]> = [
      [{ type: "object", ref: 1, value: [["self", back("object")]] }, "result.self"],
      [{ type: "array", ref: 1, value: [back("array")] }, "result[0]"],
      [{ type: "set", ref: 1, value: [back("set")] }, "result.<set>"],
      [{ type: "map", ref: 1, value: [["k", back("map")]] }, "result.get(k)"],
      [{ type: "map", ref: 1, value: [[back("map"), one]] }, "result.<key>"]
    ]
    for (const [value, path] of cycles) {
      const error = refusal(() => decode(value))
      assert.strictEqual(error.path, path)
      assert.strictEqual(error.hint, "The value refers to itself, which can't cross by value")
    }
  })

  it("makes a repeated date and regexp anew, with the contents sent once", () => {
    const dates = decode({ type: "array", value: [{ type: "date", ref: 1, value: 0 }, { type: "date", ref: 1 }] })
    assert.deepStrictEqual(dates, [new Date(0), new Date(0)])
    assert.notStrictEqual(dates[0], dates[1])
    const patterns = decode({
      type: "array",
      value: [{ type: "regexp", ref: 2, value: { pattern: "a", flags: "g" } }, { type: "regexp", ref: 2 }]
    })
    assert.deepStrictEqual(patterns, [/a/g, /a/g])
    assert.notStrictEqual(patterns[0], patterns[1])
  })

  it("reads 60 nested pairs of one object in time linear in the reply", () => {
    let value: Adapter.RemoteValue = { type: "array", ref: 0, value: [] }
    for (let ref = 1; ref <= 60; ref++) {
      value = { type: "array", ref, value: [value, { type: "array", ref: ref - 1 }] }
    }
    let result = decode(value)
    for (let depth = 0; depth < 60; depth++) {
      assert.strictEqual(result[0], result[1])
      result = result[0]
    }
  })
})
