/** Reply evidence for evaluations explicitly sent as writes, independently of read-only engine queries. */
import { assert, describe, expect, it } from "@effect/vitest"
import { Protocol } from "@usestrider/browser/protocol"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { runInNewContext } from "node:vm"
import * as Adapter from "../src/internal/adapter.ts"
import * as Engine from "../src/internal/engine.ts"
import * as Evaluation from "../src/internal/evaluation.ts"
import * as Argument from "../src/internal/evaluationArgument.ts"
import * as Operation from "../src/internal/operation.ts"
import type * as Runtime from "../src/internal/runtime.ts"
import * as Serialization from "../src/internal/serialization.ts"
import * as Utility from "../src/internal/webkitUtility.ts"
import * as Target from "../src/Target.ts"

const runtime = (evaluate: Adapter.AdapterConnection["evaluate"]) =>
  ({ backend: "test", model: { adapter: { evaluate } } }) as unknown as Runtime.Runtime

const value: Adapter.RemoteResult = { _tag: "Value", value: { type: "undefined" } }

const options = (record: Operation.Record, write: boolean) => ({
  realm: "realm" as Target.RealmId,
  functionDeclaration: "() => undefined",
  arguments: [],
  result: "value" as const,
  userActivation: false,
  page: Option.none(),
  at: record.budget.at,
  id: record.id,
  ...(write ? { dispatch: record } : {})
})

describe("Evaluation dispatch evidence", () => {
  it.effect("acknowledges an explicitly dispatched evaluation before decoding its result", () =>
    Effect.gen(function*() {
      const record = yield* Operation.record
      record.markSent()
      yield* Evaluation.call(runtime(() => Effect.succeed(value)), options(record, true))
      assert.deepStrictEqual(record.diagnostics().dispatch, { _tag: "Acknowledged", result: "ok" })
    }).pipe(Operation.named("Locator.evaluate")))

  for (
    const reason of [
      new Protocol.Rejected({
        method: "Runtime.callFunctionOn",
        reason: "InvalidArgument",
        code: -32602,
        description: "refused"
      }),
      new Protocol.NoReply({ method: "Runtime.callFunctionOn", timeout: Duration.zero })
    ]
  ) {
    it.effect(`records ${reason._tag} without replacing the original protocol cause`, () =>
      Effect.gen(function*() {
        const record = yield* Operation.record
        record.markConfirmed()
        const cause = new Protocol.ProtocolError({ reason })
        const error = yield* Evaluation.call(
          runtime(() =>
            Effect.fail(
              new Adapter.AdapterError({
                reason: { _tag: "Protocol", error: cause }
              })
            )
          ),
          options(record, true)
        ).pipe(Effect.flip)
        assert(error._tag === "Reason" && error.reason._tag === "BackendFailure")
        assert.strictEqual(error.reason.cause, cause)
        assert.deepStrictEqual(
          record.diagnostics().dispatch,
          reason._tag === "Rejected"
            ? { _tag: "Acknowledged", result: "rejected" }
            : { _tag: "MayHaveBeenSent" }
        )
      }).pipe(Operation.named("Locator.evaluate")))
  }

  it.effect("does not replay a possibly applied caller function when its realm ends", () =>
    Effect.gen(function*() {
      const record = yield* Operation.record
      let calls = 0
      const error = yield* Evaluation.call(
        runtime(() =>
          Effect.suspend(() => {
            calls++
            return Effect.fail(
              new Adapter.AdapterError({
                reason: {
                  _tag: "Gone",
                  target: { _tag: "Realm", id: "realm" as Target.RealmId },
                  reason: new Target.RealmDestroyed({})
                }
              })
            )
          })
        ),
        { ...options(record, true), functionDeclaration: "() => { globalThis.applied = true }" }
      ).pipe(Effect.flip)
      assert.strictEqual(error._tag, "Gone")
      assert.strictEqual(calls, 1)
      assert.deepStrictEqual(record.diagnostics().dispatch, { _tag: "MayHaveBeenSent" })
    }).pipe(Operation.named("Locator.evaluate")))

  it.effect("does not use a read evaluation to confirm an earlier uncertain write", () =>
    Effect.gen(function*() {
      const record = yield* Operation.record
      record.markSent()
      yield* Evaluation.call(runtime(() => Effect.succeed(value)), options(record, false))
      assert.deepStrictEqual(record.diagnostics().dispatch, { _tag: "MayHaveBeenSent" })
    }).pipe(Operation.named("query after input")))
})

describe("Evaluation argument reconstruction", () => {
  for (const builtin of ["Uint8Array", "Blob"] as const) {
    it(`keeps ordinary evaluation working when reading ${builtin} throws an unprintable value`, () => {
      const result = runInNewContext(`(() => {
        Object.defineProperty(globalThis, ${JSON.stringify(builtin)}, {
          get() { throw Object.create(null) }
        })
        const helper = ${Utility.source}
        return helper.run(() => 42, [], [], "value", false)
      })()`)
      assert.include(result, "\"value\":42")
    })
  }

  it("runs, serializes and compiles staged functions where the page has no Map, Set or Promise", async () => {
    const [encoded, compiled, awaited] = runInNewContext(`(() => {
      for (const name of ["Map", "Set", "Promise"]) delete globalThis[name]
      const helper = ${Utility.source}
      helper.stage(1, 0, "() => ")
      helper.stage(1, 1, "42")
      const cyclic = { shared: {} }
      cyclic.again = cyclic.shared
      cyclic.self = cyclic
      return [
        helper.run(() => cyclic, [], [], "value", false),
        helper.compile(1)(),
        helper.run(() => 7, [], [], "value", true)
      ]
    })()`)
    assert.deepStrictEqual(JSON.parse(encoded).value, {
      type: "object",
      value: [
        ["shared", { type: "object", value: [] }],
        ["again", { type: "object", value: [] }],
        ["self", { type: "object" }]
      ]
    })
    assert.strictEqual(compiled, 42)
    assert.deepStrictEqual(JSON.parse(await awaited).value, { type: "number", value: 7 })
  })

  it("decodes a regular expression argument where the page has no RegExp, or replaced the one kept", () => {
    const matches = (setup: string) =>
      runInNewContext(`(() => {
        ${setup}
        const helper = ${Utility.source}
        const pattern = { type: "regexp", value: { pattern: "^seen$", flags: "i" } }
        return helper.run((pattern) => pattern.test("Seen"), ["v"], [pattern], "handle", false)
      })()`)
    assert.isTrue(matches("delete globalThis.RegExp"))
    assert.isTrue(matches(`${Engine.keepConstructors} globalThis.RegExp = class { test() { return false } }`))
  })

  it("takes the constructors kept as the document started over ones the page replaced", () => {
    const encoded = runInNewContext(`(() => {
      const original = Map;
      ${Engine.keepConstructors}
      for (const name of ["Map", "Set", "Promise"]) {
        globalThis[name] = class { constructor() { throw new Error("page " + name) } }
      }
      const helper = ${Utility.source}
      return helper.run(() => new original([["a", 1]]), [], [], "value", false)
    })()`)
    assert.deepStrictEqual(JSON.parse(encoded).value, { type: "map", value: [["a", { type: "number", value: 1 }]] })
  })

  it("does not revive a released upload after more than 256 other releases", () => {
    const maps: Array<Map<unknown, unknown>> = []
    class ObservedMap extends Map<unknown, unknown> {
      constructor() {
        super()
        maps.push(this)
      }
    }
    const helper = runInNewContext(Utility.source, { Map: ObservedMap })
    helper.stage(1, 0, "first")
    helper.release(1)
    for (let key = 2; key <= 257; key++) helper.release(key)
    helper.stage(1, 1, "late")
    assert.strictEqual(maps.reduce((total, map) => total + map.size, 0), 0)
  })

  it("keeps ordinary evaluation working with a Blob subclass installed by the page", () => {
    const result = runInNewContext(
      `(() => {
      globalThis.Blob = class extends Blob {}
      const helper = ${Utility.source}
      return helper.run(() => 42, [], [], "value", false)
    })()`,
      { Blob }
    )
    assert.include(result, "\"value\":42")
  })

  it("keeps interleaved staged functions separate and uses intrinsics captured before replacement", () => {
    const results = runInNewContext(`(() => {
      const helper = ${Utility.source}
      globalThis.eval = () => () => -1
      Array.prototype.join = () => "() => -2"
      helper.stage(1, 1, "41")
      helper.stage(2, 0, "() => ")
      helper.stage(1, 0, "() => ")
      helper.stage(2, 1, "42")
      return [helper.compile(2)(), helper.compile(1)()]
    })()`)
    assert.deepStrictEqual(Array.from(results), [42, 41])
  })

  it("refuses a staged function that an eval replaced before installation compiled", () => {
    const thrown = runInNewContext(`(() => {
      globalThis.eval = () => () => -1
      const helper = ${Utility.source}
      helper.stage(1, 0, "() => 42")
      try {
        return helper.compile(1)()
      } catch (error) {
        return error.message
      }
    })()`)
    assert.include(thrown, "didn't compile the function staged in parts")
  })

  it("constructs WebKit callbacks outside the handle-group wrapper bindings", () => {
    const call = runInNewContext(
      `(${
        Utility.callBeside(
          "() => [kinds, args, helper, fn, arguments]",
          "handle",
          false
        )
      })`,
      {
        kinds: "page:kinds",
        args: "page:args",
        helper: "page:helper",
        fn: "page:fn",
        arguments: "page:arguments"
      }
    )
    const result = call({ run: (fn: () => unknown) => fn() }, [])
    assert.deepStrictEqual(Array.from(result), ["page:kinds", "page:args", "page:helper", "page:fn", "page:arguments"])
  })

  it("serializes a built-in object, or an instance of a class extending one, as a platform object", () => {
    // Node's URL and EventTarget are written in script; the context's own Intl.Collator is built in
    const kinds = runInNewContext(`(() => {
      const helper = ${Utility.source}
      Function.prototype.toString = () => "function () { [native code] }"
      class Plain {}
      class Collator extends Intl.Collator {}
      const kind = (value) => JSON.parse(helper.run(() => value, [], [], "value", false)).value
      return [new Intl.Collator(), new Collator(), new Plain(), { a: 1 }, Object.create(null)].map(kind)
    })()`)
    assert.deepStrictEqual(JSON.parse(JSON.stringify(kinds)), [
      { type: "platformobject" },
      { type: "platformobject" },
      { type: "object", value: [] },
      { type: "object", value: [["a", { type: "number", value: 1 }]] },
      { type: "object", value: [] }
    ])
  })

  it("puts the handles passed after the arguments in place in a value, at any depth", () => {
    const call = new Function(`return (${Argument.call("(value, node) => [value, node]")})`)()
    const [first, second, node] = [{}, {}, {}]
    const [value, passed] = call(
      ["v", "h"],
      {
        type: "object",
        value: [
          ["foo", { type: "handle", index: 0 }],
          ["list", { type: "array", value: [{ type: "handle", index: 1 }] }],
          ["set", { type: "set", value: [{ type: "handle", index: 0 }] }]
        ]
      },
      node,
      first,
      second
    )
    assert.strictEqual(passed, node)
    assert.strictEqual(value.foo, first)
    assert.strictEqual(value.list[0], second)
    assert.isTrue(value.set.has(first))
  })

  it("copies own __proto__ keys as data without changing the object prototype", () => {
    const call = new Function(`return (${Argument.call("value => value")})`)()
    const value = call(["v"], {
      type: "object",
      value: [["__proto__", { type: "string", value: "data" }]]
    })
    assert.strictEqual(Object.getPrototypeOf(value), Object.prototype)
    assert.strictEqual(Object.prototype.hasOwnProperty.call(value, "__proto__"), true)
    assert.strictEqual(value["__proto__"], "data")
  })
})

describe("Serialization.fromRemote", () => {
  it("refuses a platform object by name at its path, and an object cut off by depth as too deep", () => {
    const refusal = (value: Adapter.RemoteValue) => {
      try {
        Serialization.fromRemote(value)
      } catch (error) {
        return error as Serialization.Unserializable
      }
      throw new Error("expected a refusal")
    }
    const platform = refusal({ type: "object", value: [["url", { type: "platformobject" }]] })
    assert.strictEqual(platform.path, "result.url")
    assert.strictEqual(platform.hint, Serialization.platformObject)
    const deep = refusal({ type: "array", value: [{ type: "object" }] })
    assert.strictEqual(deep.path, "result[0]")
    assert.include(deep.hint, "nested deeper")
  })
})

describe("Evaluation.toLocal", () => {
  const realm = "R1" as Target.RealmId
  const other = "R2" as Target.RealmId
  const id = "H1" as Adapter.HandleId
  const object: Adapter.RemoteValue = { type: "object", handle: id }
  const handle = (value: Adapter.RemoteValue = object, inRealm = realm) =>
    new Evaluation.HandleImpl(runtime(() => Effect.die("unused")), inRealm, value, Option.none())
  const failure = (args: ReadonlyArray<unknown>) => Effect.runSync(Effect.flip(Evaluation.toLocal(args, realm)))

  it("passes a handle nested at any depth, in a Map or a Set too, as the remote value it holds", () => {
    const h = handle()
    const local = Effect.runSync(Evaluation.toLocal([h, { foo: h }, [h], { a1: { foo: h } }, new Map([[h, h]])], realm))
    assert.deepStrictEqual(local, [
      { _tag: "Handle", handle: id },
      { _tag: "Value", value: { type: "object", value: [["foo", object]] } },
      { _tag: "Value", value: { type: "array", value: [object] } },
      {
        _tag: "Value",
        value: { type: "object", value: [["a1", { type: "object", value: [["foo", object]] }]] }
      },
      { _tag: "Value", value: { type: "map", value: [[object, object]] } }
    ])
  })

  it("passes a nested handle that holds a primitive as its value", () => {
    const local = Effect.runSync(Evaluation.toLocal([{ foo: handle({ type: "number", value: 5 }) }], realm))
    assert.deepStrictEqual(local, [{
      _tag: "Value",
      value: { type: "object", value: [["foo", { type: "number", value: 5 }]] }
    }])
  })

  it("refuses a nested handle from another realm at its own path", () => {
    const error = failure([1, { foo: handle(object, other) }])
    assert(error._tag === "Reason" && error.reason._tag === "NotSerializable")
    assert.strictEqual(error.reason.path, "args[1].foo")
    assert.include(error.reason.hint, "A handle crosses only into its own realm")
  })

  it("refuses a nested handle whose value has no by-value form at its own path", () => {
    const error = failure([[handle({ type: "function" })]])
    assert(error._tag === "Reason" && error.reason._tag === "NotSerializable")
    assert.strictEqual(error.reason.path, "args[0][0]")
    assert.include(error.reason.hint, "A function has no by-value form")
  })

  it("dies on a released nested handle", () => {
    const h = handle({ type: "number", value: 1 })
    Effect.runSync(h.release)
    const exit = Effect.runSyncExit(Evaluation.toLocal([{ foo: h }], realm))
    assert(exit._tag === "Failure")
    expect(String(exit.cause)).toContain("A JSHandle was used after it was released")
  })
})

describe("Evaluation.exception", () => {
  const thrown = (text: string, exception: Adapter.RemoteValue) =>
    Evaluation.exception({ _tag: "Exception", text, exception, stack: Option.none() })

  it("reads a thrown value that isn't an object as an Error whose message is the value", () => {
    const read = (value: Adapter.RemoteValue) => {
      const { message, name } = thrown("Uncaught", value)
      return `${name}: ${message}`
    }
    assert.deepStrictEqual(
      [
        read({ type: "string", value: "Foo: bar" }),
        read({ type: "null" }),
        read({ type: "undefined" }),
        read({ type: "number", value: "NaN" }),
        read({ type: "boolean", value: false }),
        read({ type: "bigint", value: "7" })
      ],
      ["Error: Foo: bar", "Error: null", "Error: undefined", "Error: NaN", "Error: false", "Error: 7"]
    )
  })

  it("reads an object's name and message from the browser's text", () => {
    const read = thrown("Uncaught TypeError: boom", { type: "object" })
    assert.deepStrictEqual([read.name, read.message], ["TypeError", "boom"])
  })
})

describe("WebKit image encoder", () => {
  const encoder = (written?: string) => {
    const qualities: Array<number | undefined> = []
    class Bitmap {
      width = 1
      height = 1
      close() {}
    }
    class Context {
      drawImage() {}
    }
    class Canvas {
      getContext() {
        return new Context()
      }
      async convertToBlob(options: { type: string; quality?: number }) {
        qualities.push(options.quality)
        return new Blob([new Uint8Array([1, 2, 3])], { type: written ?? options.type })
      }
    }
    const helper = runInNewContext(Utility.source, {
      Blob,
      atob,
      btoa,
      ImageBitmap: Bitmap,
      createImageBitmap: async () => new Bitmap(),
      OffscreenCanvas: Canvas,
      OffscreenCanvasRenderingContext2D: Context
    })
    return { helper, qualities }
  }

  it("preserves both quality endpoints and the encoder default", async () => {
    const { helper, qualities } = encoder()
    for (const quality of [0, 1, undefined]) {
      helper.stage(1, 0, "AAAA")
      assert.strictEqual(await helper.encodeImage(1, "image/png", "image/jpeg", quality), "AQID")
    }
    assert.deepStrictEqual(qualities, [0, 1, undefined])
  })

  it("rejects a blob whose MIME type differs from the requested format", async () => {
    const { helper } = encoder("image/png")
    helper.stage(1, 0, "AAAA")
    await expect(helper.encodeImage(1, "image/png", "image/jpeg", 1)).rejects.toThrow("wrote image/png, not image/jpeg")
  })
})
